import { UploadErrorCode } from 'src/common/app-error-codes';
import { CHAT_ONLY_UPLOAD_TYPES } from './dto/presign.dto';
import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CreateBucketCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutBucketPolicyCommand,
  ListObjectsV2Command,
  type BucketLocationConstraint,
  type CORSRule,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import { createLoggingConfig } from 'src/logging/logging.config';
import { logExternalCallFailure } from 'src/logging/external-service.logger';
import { instrumentObjectStorageClient } from './object-storage-metrics';
import { createCachedProbe } from 'src/utils/cached-probe';
import { logExternalCallSlow } from 'src/logging/performance-event.logger';
import { reportOperationalError } from 'src/logging/error-aggregation.service';
import { sanitizeLogValue } from 'src/logging/log-sanitizer';
import {
  buildStoragePublicObjectBase,
  storagePublicObjectBaseFromConfig,
  storagePublicObjectBasesFromConfig,
  type ObjectStoreStatus,
} from 'src/utils/storage-url';

export interface PresignResult {
  uploadUrl: string;
  /**
   * 对象直链,只有 PUBLIC_READ_UPLOAD_FOLDERS 里的目录才有。notes/、chat/ 是私有
   * 对象(直连 403),一律返回 null:发一条注定 403 的地址比不发更糟 —— 客户端会把它
   * 当持久地址存进笔记/消息体,坏在读取那天。私有目录只保存 key,读取凭 key 走各自
   * 读路径(笔记详情 / 聊天媒体)签发的短时 GET。
   */
  fileUrl: string | null;
  key: string;
  requiredHeaders: Record<string, string>;
}

export interface UploadBufferInput {
  key: string;
  body: Buffer;
  contentType: string;
  expiresInSeconds?: number;
}

export interface UploadBufferResult {
  url: string;
  key: string;
  size: number;
  expiresAt: Date | null;
}

export interface PresignedDownloadResult {
  url: string;
  expiresAt: Date;
}

/**
 * 匿名可读的上传目录 —— 唯一事实源:桶策略(buildPublicReadBucketPolicy)与 presign
 * 接口文档都从它派生,免得文档把私有目录的 fileUrl 说成「永久访问地址」。
 * 'uploads' 不是 App 可选目录(PresignDto 不放行),是服务端内部上传的默认目录。
 */
export const PUBLIC_READ_UPLOAD_FOLDERS = [
  'avatars',
  'covers',
  'posts',
  // 'notes' 已移除：私有笔记(available:false)的媒体不再匿名可读，改由 note.service
  // 读取时发短时签名 URL(presign-on-read)。历史直链 url 仍在库里但不再被读取路径返回。
  // 'chat' 已移除：原先保留的唯一理由是「图 URL 固化在 OpenIM 消息体、无法迁移历史」，
  // 而自研聊天栈落地后 OpenIM 已出清，ChatMessage 存的是 key 而不是 URL，读取一律走
  // ChatMediaService 的 presign-on-read。留着 chat/* 匿名可读的话，发送侧的归属校验
  // (chat/{senderId}/ 命名空间)和读取侧的短时签名就全是摆设 —— 拿到过 key 的人可以
  // 无限期直连对象存储，绕过所有会话成员校验。
  'friends',
  'uploads',
] as const;

/** 同一份白名单的查表形态，presign 每次都要判一下目录是否匿名可读。 */
const PUBLIC_READ_UPLOAD_FOLDER_SET: ReadonlySet<string> = new Set(
  PUBLIC_READ_UPLOAD_FOLDERS,
);

export function buildPublicReadBucketPolicy(bucket: string) {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PublicReadGetObject',
        Effect: 'Allow',
        Principal: '*',
        Action: ['s3:GetObject'],
        Resource: PUBLIC_READ_UPLOAD_FOLDERS.map(
          (prefix) => `arn:aws:s3:::${bucket}/${prefix}/*`,
        ),
      },
    ],
  });
}

function stringField(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberField(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function errorRecord(error: unknown): Record<string, unknown> | null {
  return error && typeof error === 'object'
    ? (error as Record<string, unknown>)
    : null;
}

function errorName(error: unknown, record: Record<string, unknown> | null) {
  if (error instanceof Error && error.name.trim()) {
    return error.name.trim();
  }
  return record ? stringField(record, 'name') : null;
}

function errorCode(record: Record<string, unknown> | null) {
  if (!record) return null;
  return stringField(record, 'Code') ?? stringField(record, 'code');
}

function startupStorageError(code: string, message: string) {
  return Object.assign(new ServiceUnavailableException(message), {
    startupCode: code,
  });
}

function safeProviderCode(record: Record<string, unknown> | null) {
  const value = errorCode(record);
  return value && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : null;
}

function safeProviderRequestId(metadata: Record<string, unknown> | null) {
  if (!metadata) return null;
  const value = stringField(metadata, 'requestId');
  return value && /^[A-Za-z0-9._:/+-]{1,128}$/.test(value) ? value : null;
}

function safeProviderAttempts(metadata: Record<string, unknown> | null) {
  if (!metadata) return null;
  const value = numberField(metadata, 'attempts');
  return value !== null && Number.isInteger(value) && value >= 0 && value <= 100
    ? value
    : null;
}

function isMissingBucketError(error: unknown) {
  const record = errorRecord(error);
  const metadata = errorRecord(record?.['$metadata']);
  const status = metadata ? numberField(metadata, 'httpStatusCode') : null;
  const name = errorName(error, record);
  const code = errorCode(record);

  return (
    status === 404 ||
    name === 'NotFound' ||
    name === 'NoSuchBucket' ||
    code === 'NoSuchBucket'
  );
}

function readBooleanConfig(
  config: ConfigService,
  key: string,
  fallback: boolean,
): boolean {
  const value = config.get<boolean | string>(key);
  if (value === undefined || value === null || value === '') return fallback;
  return typeof value === 'boolean' ? value : value.toLowerCase() === 'true';
}

/**
 * S3/COS 的通配语义：`*` 匹配任意字符序列，整串必须完全匹配。
 *
 * 逐段扫描的写法在需要回溯的模式上会少匹配 —— `https://*.co` 对
 * `https://evil.co.co` 会判 false，而云厂商判 true。方向是「把本来放行的
 * 来源误报成缺失」，也就是把一次合法的外部存储部署卡在启动上，所以这里
 * 直接锚定成正则，与真实语义对齐。
 */
export function matchesCorsWildcard(pattern: string, value: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, (char) =>
      char === '*' ? '.*' : `\\${char}`,
    );
  // 模式来自桶自己的 CORS 配置（运维/云控制台，非用户输入），且每个元字符
  // 都已转义、整串锚定，剩下的只有 `.*`。
  // eslint-disable-next-line security/detect-non-literal-regexp
  return new RegExp(`^${escaped}$`).test(value.toLowerCase());
}

const REQUIRED_UPLOAD_CORS_HEADERS = ['content-type', 'if-none-match'];

function corsRuleAllowsBrowserPut(rule: CORSRule, origin: string): boolean {
  const methods = (rule.AllowedMethods ?? []).map((method) =>
    method.toUpperCase(),
  );
  if (!methods.includes('PUT')) return false;
  if (
    !(rule.AllowedOrigins ?? []).some((pattern) =>
      matchesCorsWildcard(pattern, origin),
    )
  ) {
    return false;
  }
  const headers = (rule.AllowedHeaders ?? []).map((header) =>
    header.toLowerCase(),
  );
  return REQUIRED_UPLOAD_CORS_HEADERS.every((header) =>
    headers.some((pattern) => matchesCorsWildcard(pattern, header)),
  );
}

/**
 * 常见对象存储服务商的直连域名后缀。
 *
 * 「投递地址不能等于签名端点」只挡住了完全同源那一种写法：同一个服务商下
 * 换个桶名、或者用它自带的加速域名，仍然是没有限流没有 WAF 的源站,而契约
 * 要求的是一个自己可控的 CDN/WAF 域名。这里按后缀直接拒。
 */
const DIRECT_PROVIDER_HOST_SUFFIXES = [
  'myqcloud.com',
  'amazonaws.com',
  'aliyuncs.com',
  'qiniucs.com',
  'bcebos.com',
  'ksyuncs.com',
  'blob.core.windows.net',
  'storage.googleapis.com',
  'r2.cloudflarestorage.com',
  'r2.dev',
  'digitaloceanspaces.com',
  'backblazeb2.com',
];

function isDirectProviderHost(value: string): boolean {
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  return DIRECT_PROVIDER_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

function storageOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

@Injectable()
export class UploadService implements OnModuleInit {
  private readonly logger = new Logger(UploadService.name);
  private readonly loggingConfig = createLoggingConfig();
  private readonly client: S3Client;
  private readonly publicClient: S3Client;
  private readonly bucket: string;
  private readonly publicUrl: string;
  private readonly publicObjectBase: string;
  private readonly directPublicObjectBase: string;
  private readonly signedDownloadProxyBase: string | undefined;
  private readonly signedDownloadProxyObjectBase: string | undefined;
  /** 认得出 key 的所有前缀（canonical 在前，切换前的直连域名在后）。 */
  private readonly publicObjectBases: string[];
  private readonly region: string;
  private readonly manageBucket: boolean;
  private readonly bucketConfigVerifiedExternally: boolean;
  private readonly allowedOrigins: string[];
  private readonly externalDeliveryConfigured: boolean;
  private readonly deliveryUrlUnusable: boolean;
  private readonly enabled: boolean;
  private readonly production: boolean;
  private reachabilityProbe: (() => Promise<boolean>) | null = null;
  private ready = false;
  // 与 `ready` 分开跟踪：ready 涵盖「桶存在 + 策略已应用」，而只有策略这一项关乎
  // 「私有笔记媒体是否真的私有」。见 objectStoreStatus()。
  private mediaPolicyApplied = false;
  private bootstrapPromise: Promise<boolean> | null = null;
  private nextBootstrapAttemptAt = 0;

  constructor(private config: ConfigService) {
    const endpoint = this.config.get<string>('MINIO_ENDPOINT') ?? '';
    const accessKey = this.config.get<string>('MINIO_ACCESS_KEY') ?? '';
    const secretKey = this.config.get<string>('MINIO_SECRET_KEY') ?? '';
    this.bucket = this.config.get<string>('MINIO_BUCKET') ?? 'circle';
    this.publicUrl = this.config.get<string>('MINIO_PUBLIC_URL') ?? endpoint;
    this.region =
      this.config.get<string>('OBJECT_STORAGE_REGION') ?? 'us-east-1';
    const forcePathStyle = readBooleanConfig(
      this.config,
      'OBJECT_STORAGE_FORCE_PATH_STYLE',
      true,
    );
    this.manageBucket = readBooleanConfig(
      this.config,
      'OBJECT_STORAGE_MANAGE_BUCKET',
      true,
    );
    this.bucketConfigVerifiedExternally = readBooleanConfig(
      this.config,
      'OBJECT_STORAGE_BUCKET_CONFIG_VERIFIED_EXTERNALLY',
      false,
    );
    this.allowedOrigins = (this.config.get<string>('ALLOWED_ORIGINS') ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    this.signedDownloadProxyBase = this.config.get<string>(
      'OBJECT_STORAGE_SIGNED_DOWNLOAD_PROXY_BASE',
    );
    this.directPublicObjectBase = buildStoragePublicObjectBase(
      this.publicUrl,
      this.bucket,
      forcePathStyle,
    );
    this.signedDownloadProxyObjectBase = this.signedDownloadProxyBase
      ? `${this.signedDownloadProxyBase}${new URL(this.directPublicObjectBase).pathname}`
      : undefined;
    // 公共地址只推导一次。笔记、头像等同源校验走的是
    // storagePublicObjectBaseFromConfig，这里再推一遍的话，同一个畸形投递地址
    // 会得到两个答案：helper 返回 null（拒绝），而这里静默回落到直连域名 ——
    // 恰好是本次要禁掉的那种地址。
    const configuredDeliveryUrl = this.config
      .get<string>('OBJECT_STORAGE_DELIVERY_URL')
      ?.trim();
    const sharedPublicObjectBase = storagePublicObjectBaseFromConfig(
      this.config,
    );
    this.deliveryUrlUnusable = Boolean(
      configuredDeliveryUrl && !sharedPublicObjectBase,
    );
    this.publicObjectBase =
      sharedPublicObjectBase ?? this.directPublicObjectBase;
    // 写入永远用 publicObjectBase；识别要连**切换之前**存下的直连地址一起认，
    // 否则开启投递域名的那一刻，所有历史 url 都会变成「不是本站存储」。
    this.publicObjectBases = storagePublicObjectBasesFromConfig(this.config);
    if (!this.publicObjectBases.includes(this.publicObjectBase)) {
      this.publicObjectBases.unshift(this.publicObjectBase);
    }
    const deliveryBase = configuredDeliveryUrl ? sharedPublicObjectBase : null;
    const deliveryOrigin = deliveryBase ? storageOrigin(deliveryBase) : null;
    this.externalDeliveryConfigured = Boolean(
      deliveryBase &&
      new URL(deliveryBase).protocol === 'https:' &&
      deliveryOrigin !== storageOrigin(this.publicUrl) &&
      deliveryOrigin !== storageOrigin(this.directPublicObjectBase) &&
      !isDirectProviderHost(deliveryBase),
    );
    this.production =
      (this.config.get<string>('NODE_ENV') ?? process.env.NODE_ENV) ===
      'production';

    this.enabled = Boolean(endpoint && accessKey && secretKey);

    this.client = new S3Client({
      endpoint,
      region: this.region,
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
      forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    // 服务端读写的成败计数（DependencyRequestsFailing）。publicClient 只用来
    // 预签名、从不发请求，不需要。
    instrumentObjectStorageClient(this.client);

    this.publicClient = new S3Client({
      endpoint: this.publicUrl,
      region: this.region,
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
      forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  async onModuleInit() {
    if (!this.enabled) {
      if (this.production) {
        throw startupStorageError(
          'OBJECT_STORAGE_NOT_CONFIGURED',
          'Private media storage is not configured',
        );
      }
      this.logger.warn(
        'MinIO is not configured (MINIO_ENDPOINT / MINIO_ACCESS_KEY / MINIO_SECRET_KEY missing). Upload features will be skipped.',
      );
      return;
    }
    // 显式配置了却解析不出可用地址，说明配置错了；静默回落到直连域名正是本次
    // 要禁掉的行为，所以任何环境都拒绝启动，而不是只在 production 拒绝。
    if (this.deliveryUrlUnusable) {
      throw startupStorageError(
        'OBJECT_STORAGE_DELIVERY_URL_INVALID',
        'OBJECT_STORAGE_DELIVERY_URL is not a usable https delivery base',
      );
    }
    if (
      this.production &&
      !this.manageBucket &&
      !this.externalDeliveryConfigured
    ) {
      throw startupStorageError(
        'OBJECT_STORAGE_DELIVERY_URL_REQUIRED',
        'External media must use an explicitly configured rate-limited delivery URL',
      );
    }
    // Bucket bootstrap must not crash the whole app: if MinIO is unreachable
    // at boot, log and continue — `presign` surfaces a clean 503 to callers,
    // the rest of the app stays up.
    try {
      this.ready = await this.bootstrap();
      if (!this.ready && this.production) {
        throw startupStorageError(
          'OBJECT_STORAGE_POLICY_UNAVAILABLE',
          'Private media storage policy could not be applied',
        );
      }
    } catch (error) {
      if (this.production) throw error;
      this.logger.error(
        `MinIO bucket bootstrap failed; upload features may be degraded: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 生成预签名上传 URL
   * @param filename    原始文件名，用于提取扩展名
   * @param contentType MIME type，例如 image/jpeg
   * @param folder      存储目录，例如 avatars、covers
   * @param userId      当前用户 ID。传入时 key 格式为 `folder/userId/uuid.ext`，
   *                    使 assertMediaOwnership 可以按用户前缀校验所有权。
   * @param expiresIn   URL 有效秒数，默认 300（5 分钟）
   */
  async presign(
    filename: string,
    contentType: string,
    sizeBytes: number,
    folder = 'uploads',
    userId?: string,
    expiresIn = contentType.startsWith('video/') ? 1800 : 300,
  ): Promise<PresignResult> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('File upload is not configured');
    }
    if (!(await this.ensureReady())) {
      throw new ServiceUnavailableException(
        'File upload is temporarily unavailable',
      );
    }

    // 语音/文件只对 chat 目录开放。DTO 的白名单是全局的,只放宽它等于让头像、
    // 封面、圈子帖目录也能收 pdf/zip —— 目录收口必须在这里再做一次。
    if (
      folder === 'stickers' &&
      ![
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/gif',
        'image/heic',
        'image/heif',
      ].includes(contentType)
    ) {
      throw new BadRequestException('Stickers only accept images');
    }
    const isAudio = contentType.startsWith('audio/');
    if (
      CHAT_ONLY_UPLOAD_TYPES.includes(contentType) &&
      (isAudio ? !['chat', 'notes'].includes(folder) : folder !== 'chat')
    ) {
      throw new BadRequestException({
        message: `${contentType} uploads are only allowed in chat or notes`,
        errorCode: UploadErrorCode.InvalidContentType,
      });
    }

    // 按类分档:视频 100 MiB 照旧;语音是几十秒的片段,给 20 MiB 已经很宽;
    // 文件给 50 MiB —— 比视频紧,避免 chat 目录变成通用网盘。
    const maxBytes =
      folder === 'stickers'
        ? 5 * 1024 * 1024
        : contentType.startsWith('video/')
          ? 100 * 1024 * 1024
          : contentType.startsWith('audio/')
            ? 20 * 1024 * 1024
            : CHAT_ONLY_UPLOAD_TYPES.includes(contentType)
              ? 50 * 1024 * 1024
              : 20 * 1024 * 1024;
    if (
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > maxBytes
    ) {
      throw new PayloadTooLargeException({
        message: `Upload exceeds the ${maxBytes / (1024 * 1024)} MiB limit`,
        errorCode: UploadErrorCode.PayloadTooLarge,
      });
    }

    // `split('.').pop()` returns the whole string when there is no dot, so
    // gate on an actual extension and fall back to `bin`.
    //
    // 扩展名会原样拼进 object key(公开目录还会拼进 `fileUrl`;裸字符串拼接,不做 URL 编码),
    // 所以这里必须自己收口,不能依赖调用方 DTO 的 filename 正则:访客那份为了
    // 放行 Unicode 文件名已经放宽到「只禁路径分隔符与控制字符」,`a.mp4?x=y`
    // 这种名字会造出带 `?`/`#` 的 key,让签名 URL 与公开 URL 的解析全部错位。
    const rawExt = filename.includes('.')
      ? (filename.split('.').pop() ?? '')
      : '';
    const ext = rawExt.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'bin';
    // Include userId in the path so the note service can enforce per-user
    // media ownership at write time without trusting the client-supplied key.
    const key = userId
      ? `${folder}/${userId}/${randomUUID()}.${ext}`
      : `${folder}/${randomUUID()}.${ext}`;

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: sizeBytes,
      IfNoneMatch: '*',
    });

    let uploadUrl: string;
    const start = Date.now();
    let result: 'success' | 'failure' = 'success';
    try {
      uploadUrl = await getSignedUrl(this.publicClient, command, {
        expiresIn,
        signableHeaders: new Set(['content-type']),
      });
    } catch (error) {
      result = 'failure';
      logExternalCallFailure(this.logger, {
        enabled: this.loggingConfig.externalLogOn,
        service: 'minio',
        operation: 'presign_put_object',
        durationMs: Date.now() - start,
        error,
      });
      throw error;
    } finally {
      logExternalCallSlow(this.logger, {
        enabled: this.loggingConfig.performanceLogOn,
        service: 'minio',
        operation: 'presign_put_object',
        durationMs: Date.now() - start,
        thresholdMs: this.loggingConfig.slowExternalMs,
        result,
      });
    }

    // 公开目录才给直链(内网地址换成公开访问地址);私有目录给 null,见 PresignResult。
    const fileUrl = PUBLIC_READ_UPLOAD_FOLDER_SET.has(folder)
      ? `${this.publicObjectBase}/${key}`
      : null;

    return {
      uploadUrl,
      fileUrl,
      key,
      requiredHeaders: {
        'Content-Type': contentType,
        'Content-Length': String(sizeBytes),
        'If-None-Match': '*',
      },
    };
  }

  /**
   * 分页列出某个前缀下的对象。目前只服务于存量盘点（StorageAuditService）。
   *
   * 刻意不提供删除方法：本仓库至今没有任何一处删除 MinIO 对象，先把「哪些对象没人
   * 引用」查清楚、人工核对过，再谈删。判错一个对象就是删掉用户的头像或笔记配图。
   */
  async listObjects(
    prefix: string,
    continuationToken?: string,
  ): Promise<{
    objects: { key: string; size: number; lastModified: Date | null }[];
    nextContinuationToken?: string;
  }> {
    return this.listObjectsPage(prefix, continuationToken);
  }

  /** 按 key 删除单个对象(撤回/焚毁配套)。存储未配置时 no-op。 */
  async deleteObjectByKey(key: string): Promise<void> {
    if (!this.enabled) return;
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  private async listObjectsPage(
    prefix: string,
    continuationToken?: string,
  ): Promise<{
    objects: { key: string; size: number; lastModified: Date | null }[];
    nextContinuationToken?: string;
  }> {
    if (!this.enabled) {
      return { objects: [] };
    }

    const response = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }),
    );

    return {
      objects: (response.Contents ?? [])
        .filter((item): item is typeof item & { Key: string } =>
          Boolean(item.Key),
        )
        .map((item) => ({
          key: item.Key,
          size: item.Size ?? 0,
          lastModified: item.LastModified ?? null,
        })),
      nextContinuationToken: response.IsTruncated
        ? response.NextContinuationToken
        : undefined,
    };
  }

  async uploadBuffer(input: UploadBufferInput): Promise<UploadBufferResult> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('File upload is not configured');
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: input.key,
      Body: input.body,
      ContentType: input.contentType,
    });

    const start = Date.now();
    let result: 'success' | 'failure' = 'success';
    try {
      await this.client.send(command);
    } catch (error) {
      result = 'failure';
      logExternalCallFailure(this.logger, {
        enabled: this.loggingConfig.externalLogOn,
        service: 'minio',
        operation: 'put_object',
        durationMs: Date.now() - start,
        error,
      });
      throw error;
    } finally {
      logExternalCallSlow(this.logger, {
        enabled: this.loggingConfig.performanceLogOn,
        service: 'minio',
        operation: 'put_object',
        durationMs: Date.now() - start,
        thresholdMs: this.loggingConfig.slowExternalMs,
        result,
      });
    }

    const ttl = input.expiresInSeconds ?? null;
    return {
      url: `${this.publicObjectBase}/${input.key}`,
      key: input.key,
      size: input.body.byteLength,
      expiresAt: ttl ? new Date(Date.now() + ttl * 1000) : null,
    };
  }

  /**
   * 桶内服务端拷贝(S3 CopyObject)：不经业务进程搬字节。
   * 「把笔记媒体转发进聊天」用它把 notes/{owner}/ 对象复制成
   * chat/{sender}/ 下的新对象 —— 聊天发送校验只认发送者自己的命名空间,
   * 且两侧生命周期独立(删笔记不影响聊天消息,撤回聊天不影响笔记)。
   * 来源 key 的读取授权由调用方负责,这里只做搬运。
   */
  async headObject(
    key: string,
  ): Promise<{ contentType: string; size: number }> {
    if (!this.enabled)
      throw new ServiceUnavailableException('File upload is not configured');
    const result = await this.client.send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    return {
      contentType: result.ContentType ?? '',
      size: result.ContentLength ?? 0,
    };
  }

  async copyObjectToKey(sourceKey: string, destKey: string): Promise<void> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('File upload is not configured');
    }

    const command = new CopyObjectCommand({
      Bucket: this.bucket,
      // CopySource 要求 URL 编码(键里出现空格/非 ASCII 时不编码会签名不匹配)。
      CopySource: `${this.bucket}/${sourceKey
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
      Key: destKey,
    });

    const start = Date.now();
    let result: 'success' | 'failure' = 'success';
    try {
      await this.client.send(command);
    } catch (error) {
      result = 'failure';
      logExternalCallFailure(this.logger, {
        enabled: this.loggingConfig.externalLogOn,
        service: 'minio',
        operation: 'copy_object',
        durationMs: Date.now() - start,
        error,
      });
      throw error;
    } finally {
      logExternalCallSlow(this.logger, {
        enabled: this.loggingConfig.performanceLogOn,
        service: 'minio',
        operation: 'copy_object',
        durationMs: Date.now() - start,
        thresholdMs: this.loggingConfig.slowExternalMs,
        result,
      });
    }
  }

  async createPresignedGetUrl(
    key: string,
    expiresInSeconds = 300,
    signingDate?: Date,
  ): Promise<PresignedDownloadResult> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('File upload is not configured');
    }

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    // signingDate 传入时用它做 X-Amz-Date：调用方(note.service presignNoteMedia)把它舍入到
    // 时间窗口，同窗口内同一 key 签出字节相同的 URL，客户端(expo-image)按-URL 缓存才能命中，
    // 否则每次请求 URL 都变、列表刷新就重下所有笔记图。
    const url = await getSignedUrl(this.publicClient, command, {
      expiresIn: expiresInSeconds,
      ...(signingDate ? { signingDate } : {}),
    });
    return {
      // Sign only for the storage endpoint. Keep the signed path/query bytes;
      // the read-only gateway removes its prefix and restores the storage Host.
      url: this.signedDownloadProxyBase
        ? `${this.signedDownloadProxyBase}${url.slice(url.indexOf('/', url.indexOf('://') + 3))}`
        : url,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
    };
  }

  /**
   * 从本站直链反推 object key（兼容 path-style 与 virtual-hosted-style）的逆。
   * presign-on-read 用它处理只有 url、没有独立 objectKey 的字段（如 NoteMedia.posterUrl）。
   * off-origin / 空 → null（不把外链误当本站 key）；读取路径回给的签名 url 里的 query 会被 strip。
   */
  objectKeyFromPublicUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    const proxyPrefix = this.signedDownloadProxyObjectBase
      ? `${this.signedDownloadProxyObjectBase}/`
      : undefined;
    if (proxyPrefix && url.startsWith(proxyPrefix)) {
      // Match the exact proxy bucket before a potentially broader public base.
      // SDK-encoded proxy URLs must recover the raw key for ownership checks.
      try {
        const decoded = decodeURIComponent(
          url.slice(proxyPrefix.length).split('?')[0],
        );
        return decoded.split('/').some((part) => part === '.' || part === '..')
          ? null
          : decoded;
      } catch {
        return null;
      }
    }
    // 历史地址也要认：投递域名启用之前存下的 url 指向直连域名，只认 canonical
    // 会让「按 url 回收对象」在切换那一刻整片失效（旧笔记媒体删不掉，存储审计
    // 反过来把它们当成孤儿）。
    for (const candidate of this.publicObjectBases) {
      const base = `${candidate}/`;
      if (url.startsWith(base)) return url.slice(base.length).split('?')[0];
    }
    return null;
  }

  async downloadObjectBuffer(
    key: string,
    maxBytes?: number,
    abortSignal?: AbortSignal,
  ): Promise<Buffer> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('File upload is not configured');
    }

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    const response = abortSignal
      ? await this.client.send(command, { abortSignal })
      : await this.client.send(command);
    if (
      typeof maxBytes === 'number' &&
      typeof response.ContentLength === 'number' &&
      response.ContentLength > maxBytes
    ) {
      const body = response.Body as { destroy?: () => void } | undefined;
      body?.destroy?.();
      throw new PayloadTooLargeException(
        'Object exceeds maximum download size',
      );
    }
    if (!response.Body) {
      return Buffer.alloc(0);
    }
    const stream = abortSignal
      ? addAbortSignal(abortSignal, response.Body as Readable)
      : response.Body;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      totalBytes += chunk.byteLength;
      if (typeof maxBytes === 'number' && totalBytes > maxBytes) {
        const body = response.Body as { destroy?: () => void } | undefined;
        body?.destroy?.();
        throw new PayloadTooLargeException(
          'Object exceeds maximum download size',
        );
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  private async ensureBucketExists() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if (!isMissingBucketError(error)) {
        throw error;
      }
      if (!this.manageBucket) throw error;
      this.logger.log(`Bucket "${this.bucket}" not found, creating...`);
      await this.client.send(
        new CreateBucketCommand({
          Bucket: this.bucket,
          ...(this.region === 'us-east-1'
            ? {}
            : {
                CreateBucketConfiguration: {
                  LocationConstraint: this.region as BucketLocationConstraint,
                },
              }),
        }),
      );
      this.logger.log(`Bucket "${this.bucket}" created.`);
    }
  }

  private async ensureReady(): Promise<boolean> {
    if (this.ready) return true;
    if (Date.now() < this.nextBootstrapAttemptAt) return false;
    if (!this.bootstrapPromise) {
      this.bootstrapPromise = this.bootstrap().finally(() => {
        this.bootstrapPromise = null;
      });
    }
    this.ready = await this.bootstrapPromise;
    if (!this.ready) this.nextBootstrapAttemptAt = Date.now() + 5_000;
    return this.ready;
  }

  private async bootstrap(): Promise<boolean> {
    let step:
      | 'ensure_bucket_exists'
      | 'put_bucket_policy'
      | 'verify_export_lifecycle'
      | 'verify_upload_cors' = 'ensure_bucket_exists';
    try {
      await this.ensureBucketExists();
      if (this.manageBucket) {
        step = 'put_bucket_policy';
        await this.ensureBucketIsPublicReadable();
      } else {
        // 外部对象存储（如腾讯 COS）的桶与匿名公开前缀由云控制台/CAM 管理。
        // HeadBucket 成功只证明凭据可访问目标桶，不能证明私有前缀策略正确；
        // 启动时不改 ACL/策略，因此 objectStoreStatus 保持 external-unverified。
        // Bucket-only R2 credentials cannot read lifecycle configuration. This
        // explicit operator attestation covers expiry and private bucket access;
        // browser upload CORS must still pass a functional preflight below.
        if (!this.bucketConfigVerifiedExternally) {
          step = 'verify_export_lifecycle';
          await this.ensureExternalExportLifecycle();
        }
        step = 'verify_upload_cors';
        await this.ensureExternalUploadCors();
        this.logger.warn(
          'Application cannot verify externally managed bucket policy; audit notes/ and chat/ anonymous access in the provider console.',
        );
      }
      return true;
    } catch (error) {
      // error（不是 warn）并且点名后果：这条失败意味着桶策略没换上，notes/* 可能
      // 仍然匿名可读，而应用照常发预签名 URL —— 表面上一切正常。readiness 探针
      // 的 objectStore 字段会同步报 policy-unconfirmed。
      const record = errorRecord(error);
      const metadata = errorRecord(record?.['$metadata']);
      this.logger.error(
        sanitizeLogValue({
          event: 'object_storage_bootstrap_failed',
          operation: step,
          providerCode: safeProviderCode(record),
          providerRequestId: safeProviderRequestId(metadata),
          attempts: safeProviderAttempts(metadata),
          upstreamStatus: metadata
            ? numberField(metadata, 'httpStatusCode')
            : null,
          error,
        }),
      );
      reportOperationalError(error, {
        component: 'UploadService',
        operation: 'bootstrap',
        kind: step,
      });
      return false;
    }
  }

  private async ensureBucketIsPublicReadable() {
    await this.client.send(
      new PutBucketPolicyCommand({
        Bucket: this.bucket,
        Policy: buildPublicReadBucketPolicy(this.bucket),
      }),
    );
    this.mediaPolicyApplied = true;
  }

  private async ensureExternalExportLifecycle(): Promise<void> {
    const response = await this.client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket }),
    );
    const hasExpiry = (response.Rules ?? []).some((rule) => {
      const filter = rule.Filter as
        | {
            Prefix?: string;
            Tag?: unknown;
            ObjectSizeGreaterThan?: number;
            ObjectSizeLessThan?: number;
            And?: {
              Prefix?: string;
              Tags?: unknown[];
              ObjectSizeGreaterThan?: number;
              ObjectSizeLessThan?: number;
            };
          }
        | undefined;
      const legacyPrefix = (rule as { Prefix?: string }).Prefix;
      const prefix = filter?.Prefix ?? filter?.And?.Prefix ?? legacyPrefix;
      const hasAdditionalPredicates = Boolean(
        filter?.Tag ||
        typeof filter?.ObjectSizeGreaterThan === 'number' ||
        typeof filter?.ObjectSizeLessThan === 'number' ||
        (filter?.And?.Tags?.length ?? 0) > 0 ||
        typeof filter?.And?.ObjectSizeGreaterThan === 'number' ||
        typeof filter?.And?.ObjectSizeLessThan === 'number',
      );
      const days = rule.Expiration?.Days;
      return (
        rule.Status === 'Enabled' &&
        prefix === 'note-exports/' &&
        !hasAdditionalPredicates &&
        typeof days === 'number' &&
        days > 0 &&
        days <= 1
      );
    });
    if (!hasExpiry) {
      throw new Error(
        'External object storage must expire note-exports/ objects within 1 day',
      );
    }
  }

  private async ensureExternalUploadCors(): Promise<void> {
    if (this.bucketConfigVerifiedExternally) {
      for (const origin of this.allowedOrigins) {
        const response = await fetch(
          `${this.directPublicObjectBase}/uploads/__cors_probe__`,
          {
            method: 'OPTIONS',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
            headers: {
              Origin: origin,
              'Access-Control-Request-Method': 'PUT',
              'Access-Control-Request-Headers': 'content-type,if-none-match',
            },
          },
        );
        const rule = {
          AllowedOrigins: [
            response.headers.get('access-control-allow-origin') ?? '',
          ],
          AllowedMethods: (
            response.headers.get('access-control-allow-methods') ?? ''
          )
            .split(',')
            .map((item) => item.trim()),
          AllowedHeaders: (
            response.headers.get('access-control-allow-headers') ?? ''
          )
            .split(',')
            .map((item) => item.trim()),
        };
        if (!response.ok || !corsRuleAllowsBrowserPut(rule, origin)) {
          throw new Error(
            'External R2 storage does not pass browser upload preflight',
          );
        }
      }
      return;
    }
    const response = await this.client.send(
      new GetBucketCorsCommand({ Bucket: this.bucket }),
    );
    const missingOrigins = this.allowedOrigins.filter(
      (origin) =>
        !(response.CORSRules ?? []).some((rule) =>
          corsRuleAllowsBrowserPut(rule, origin),
        ),
    );
    if (missingOrigins.length > 0) {
      throw new Error(
        'External object storage CORS does not allow browser uploads from every ALLOWED_ORIGINS entry',
      );
    }
  }

  /**
   * 桶策略是否确认应用成功 —— 供 readiness 探针观测。
   *
   * 为什么这个状态必须外露：buildPublicReadBucketPolicy 是**白名单**，`notes` 已被
   * 移出，所以「应用这条策略」正是让私有笔记媒体变私有的那个动作。它在启动时是
   * best-effort（失败只打日志、应用照常起来），一旦失败，**旧策略继续生效、桶仍然
   * 匿名可读**，而读取路径照发预签名 URL —— 从外部看毫无异样，P0 实际没修上。
   *
   * 刻意不用它去 gate 预签名：签名是本地 SigV4 计算，不需要 MinIO 在线；拿它挡读
   * 只会把「MinIO 短暂不可达」放大成「所有笔记媒体读取全挂」。
   */
  objectStoreStatus(): ObjectStoreStatus {
    if (!this.enabled) return 'disabled';
    if (!this.manageBucket) return 'external-unverified';
    return this.mediaPolicyApplied ? 'ok' : 'policy-unconfirmed';
  }

  /**
   * 对象存储此刻是否可达：一次真实的 HeadBucket 往返（/readyz 与
   * circle_object_store_up 用）。上面的 objectStoreStatus 是启动时算好的缓存值，
   * 存储真挂了它照样是 ok。
   *
   * 结果缓存 30 秒、超时 2 秒，避免健康检查和抓取把云存储打成高频。未启用对象
   * 存储时返回 null（不探测，也不该告警）。只报告、不参与就绪判断，理由同上。
   */
  objectStoreReachable(): Promise<boolean | null> {
    if (!this.enabled) return Promise.resolve(null);
    this.reachabilityProbe ??= createCachedProbe(
      async (abortSignal) => {
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), {
          abortSignal,
        });
        return true;
      },
      { ttlMs: 30_000, timeoutMs: 2_000 },
    );
    return this.reachabilityProbe();
  }
}
