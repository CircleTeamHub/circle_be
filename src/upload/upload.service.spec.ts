import { PassThrough } from 'node:stream';
import {
  PUBLIC_READ_UPLOAD_FOLDERS,
  UploadService,
  buildPublicReadBucketPolicy,
  matchesCorsWildcard,
} from './upload.service';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { sanitizeLogValue } from '../logging/log-sanitizer';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

describe('UploadService', () => {
  it('HEAD reads private object metadata without downloading or exposing a URL', async () => {
    const service = new UploadService({ get: () => null } as any);
    const send = jest
      .fn()
      .mockResolvedValue({ ContentType: 'image/png', ContentLength: 100 });
    Object.assign(service, { enabled: true, client: { send } });
    await expect(service.headObject('stickers/alice/a.png')).resolves.toEqual({
      contentType: 'image/png',
      size: 100,
    });
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
    expect(send.mock.calls[0][0].input.Key).toBe('stickers/alice/a.png');
  });
  it.each([
    ['video/mp4', 100],
    ['image/png', 5 * 1024 * 1024 + 1],
  ])('rejects unsupported sticker upload %s/%d', async (contentType, size) => {
    const service = new UploadService({ get: () => null } as any);
    Object.assign(service, {
      enabled: true,
      ensureReady: jest.fn().mockResolvedValue(true),
    });
    await expect(
      service.presign('sticker.png', contentType, size, 'stickers', 'alice'),
    ).rejects.toThrow();
  });
  const privateMinioHost = ['10', '0', '0', '195'].join('.');
  const privateMinioUrl = `http://${privateMinioHost}:9000`;

  // 公开目录只有一份事实源:桶策略与 presign 接口文档都从它派生。此前文档对所有目录
  // 都说 fileUrl 是「永久访问地址」,而 chat/notes 早已移出匿名可读 —— 直连只会 403。
  it('derives the public-read bucket policy from the single public folder list', () => {
    expect([...PUBLIC_READ_UPLOAD_FOLDERS]).toEqual([
      'avatars',
      'covers',
      'posts',
      'friends',
      'uploads',
    ]);
    expect(PUBLIC_READ_UPLOAD_FOLDERS).not.toContain('chat');
    expect(PUBLIC_READ_UPLOAD_FOLDERS).not.toContain('notes');

    const policy = JSON.parse(buildPublicReadBucketPolicy('circle')) as {
      Statement: Array<{ Resource: string[] }>;
    };

    expect(policy.Statement[0].Resource).toEqual(
      PUBLIC_READ_UPLOAD_FOLDERS.map(
        (folder) => `arn:aws:s3:::circle/${folder}/*`,
      ),
    );
  });

  it('builds a bucket policy that allows public reads for uploaded objects', () => {
    const policy = JSON.parse(buildPublicReadBucketPolicy('circle'));

    expect(policy).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'PublicReadGetObject',
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: [
            'arn:aws:s3:::circle/avatars/*',
            'arn:aws:s3:::circle/covers/*',
            'arn:aws:s3:::circle/posts/*',
            'arn:aws:s3:::circle/friends/*',
            'arn:aws:s3:::circle/uploads/*',
          ],
        },
      ],
    });
    expect(JSON.stringify(policy)).not.toContain('note-exports');
    // notes/* 不再匿名公开：私有笔记(available:false)的媒体改由读取时的短时签名 URL
    // 提供(见 note.service 的 presign-on-read)。
    expect(JSON.stringify(policy)).not.toContain('circle/notes/*');
    // chat/* 同理：自研聊天栈存 key 不存 URL，读取走 ChatMediaService 的 presign-on-read。
    // 一旦回潮，发送侧的 chat/{senderId}/ 归属校验和读取侧的短时签名会同时失效 ——
    // 拿到过 key 的人可以绕过会话成员校验直连对象存储，所以这条断言不能删。
    expect(JSON.stringify(policy)).not.toContain('circle/chat/*');
  });

  // /readyz 与 circle_object_store_up 用的真实往返：HeadBucket，带中止信号。
  describe('objectStoreReachable', () => {
    const configured = (key: string) =>
      (
        ({
          MINIO_ENDPOINT: 'http://localhost:9000',
          MINIO_ACCESS_KEY: 'minioadmin',
          MINIO_SECRET_KEY: 'minioadmin123',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: 'http://localhost:9000',
        }) as Record<string, string>
      )[key] ?? null;

    it('checks the bucket with an abortable HeadBucket', async () => {
      const send = jest.fn().mockResolvedValue({});
      const service = new UploadService({ get: configured } as any);
      (service as any).client = { send };

      await expect(service.objectStoreReachable()).resolves.toBe(true);
      expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
      expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'circle' });
      expect(send.mock.calls[0][1]).toEqual({
        abortSignal: expect.any(AbortSignal),
      });
    });

    it('reports false when the bucket cannot be reached', async () => {
      const send = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const service = new UploadService({ get: configured } as any);
      (service as any).client = { send };

      await expect(service.objectStoreReachable()).resolves.toBe(false);
    });

    it('reports null (not configured) without touching the network', async () => {
      const send = jest.fn();
      const service = new UploadService({ get: () => null } as any);
      (service as any).client = { send };

      await expect(service.objectStoreReachable()).resolves.toBeNull();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('applies a public-read bucket policy during module init', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: 'http://localhost:9000',
          }) as Record<string, string>
        )[key] ?? null,
    } as any);
    (service as any).ready = true;

    (service as any).client = { send };

    await service.onModuleInit();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
    expect(send.mock.calls[1][0].constructor.name).toBe(
      'PutBucketPolicyCommand',
    );
    expect(send.mock.calls[1][0].input).toMatchObject({
      Bucket: 'circle',
      Policy: buildPublicReadBucketPolicy('circle'),
    });
  });

  // 桶策略是白名单且 notes/ 已被移出 —— 「应用策略」正是让私有笔记媒体变私有的
  // 那个动作。它在启动时是 best-effort：失败只打日志、应用照常起来，旧策略继续
  // 生效、桶仍匿名可读，而读取路径照发预签名 URL。这个「以为修好了其实没修」的
  // 状态必须能被 readiness 探针观测到。
  describe('objectStoreStatus', () => {
    const buildService = (send: jest.Mock) => {
      const service = new UploadService({
        get: (key: string) =>
          (
            ({
              MINIO_ENDPOINT: 'http://localhost:9000',
              MINIO_ACCESS_KEY: 'minioadmin',
              MINIO_SECRET_KEY: 'minioadmin123',
              MINIO_BUCKET: 'circle',
              MINIO_PUBLIC_URL: 'http://localhost:9000',
            }) as Record<string, string>
          )[key] ?? null,
      } as any);
      (service as any).client = { send };
      return service;
    };
    const muteLogger = (service: UploadService) => {
      (service as any).logger = {
        error: jest.fn(),
        log: jest.fn(),
        warn: jest.fn(),
      };
    };

    it('reports ok once the bucket policy is applied', async () => {
      const service = buildService(jest.fn().mockResolvedValue({}));

      await service.onModuleInit();

      expect(service.objectStoreStatus()).toBe('ok');
    });

    it('reports policy-unconfirmed when applying the policy failed', async () => {
      // MinIO 启动时不可达 / 缺 s3:PutBucketPolicy 权限。
      const service = buildService(
        jest
          .fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(new Error('nope')),
      );
      muteLogger(service);

      await service.onModuleInit();

      expect(service.objectStoreStatus()).toBe('policy-unconfirmed');
    });

    it('creates the bucket when HeadBucket reports that it is missing', async () => {
      const missingBucket = Object.assign(new Error(''), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      });
      const send = jest
        .fn()
        .mockRejectedValueOnce(missingBucket)
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      const service = buildService(send);
      muteLogger(service);

      await service.onModuleInit();

      expect(send).toHaveBeenCalledTimes(3);
      expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
      expect(send.mock.calls[1][0].constructor.name).toBe(
        'CreateBucketCommand',
      );
      expect(send.mock.calls[1][0].input).toEqual({ Bucket: 'circle' });
      expect(send.mock.calls[2][0].constructor.name).toBe(
        'PutBucketPolicyCommand',
      );
      expect(service.objectStoreStatus()).toBe('ok');
    });

    it('sets LocationConstraint when creating an AWS bucket outside us-east-1', async () => {
      const missingBucket = Object.assign(new Error(''), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      });
      const send = jest
        .fn()
        .mockRejectedValueOnce(missingBucket)
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      const service = new UploadService({
        get: (key: string) =>
          ({
            MINIO_ENDPOINT: 'https://s3.eu-west-1.amazonaws.com',
            MINIO_ACCESS_KEY: 'access-key',
            MINIO_SECRET_KEY: 'secret-key',
            MINIO_BUCKET: 'circle-eu',
            MINIO_PUBLIC_URL: 'https://s3.eu-west-1.amazonaws.com',
            OBJECT_STORAGE_REGION: 'eu-west-1',
            OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          })[key] ?? null,
      } as any);
      (service as any).client = { send };
      muteLogger(service);

      await service.onModuleInit();

      expect(send.mock.calls[1][0].input).toEqual({
        Bucket: 'circle-eu',
        CreateBucketConfiguration: { LocationConstraint: 'eu-west-1' },
      });
    });

    it('preserves the bootstrap failure step and status through error sanitization', async () => {
      const policyError = Object.assign(new Error(''), {
        name: 'AccessDenied',
        Code: 'AccessDenied',
        $metadata: {
          httpStatusCode: 403,
          requestId: 'req-123',
          attempts: 1,
          totalRetryDelay: 0,
        },
      });
      const service = buildService(
        jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(policyError),
      );
      const logger = {
        error: jest.fn(),
        log: jest.fn(),
        warn: jest.fn(),
      };
      (service as any).logger = logger;

      await service.onModuleInit();

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'object_storage_bootstrap_failed',
          operation: 'put_bucket_policy',
          providerCode: 'AccessDenied',
          providerRequestId: 'req-123',
          attempts: 1,
          upstreamStatus: 403,
        }),
      );
      expect(
        sanitizeLogValue({ level: 'error', ...logger.error.mock.calls[0][0] }),
      ).toMatchObject({
        event: 'object_storage_bootstrap_failed',
        operation: 'put_bucket_policy',
        providerCode: 'AccessDenied',
        providerRequestId: 'req-123',
        attempts: 1,
        upstreamStatus: 403,
      });
    });

    it('drops malformed object-store correlation metadata', async () => {
      const failure = Object.assign(new Error('private'), {
        Code: 'Access Denied: private',
        $metadata: {
          httpStatusCode: 503,
          requestId: 'Bearer private-token',
          attempts: 1000,
        },
      });
      const service = buildService(
        jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(failure),
      );
      const logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
      (service as any).logger = logger;

      await service.onModuleInit();

      expect(logger.error.mock.calls[0][0]).toMatchObject({
        providerCode: null,
        providerRequestId: null,
        attempts: null,
        upstreamStatus: 503,
      });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
        'private-token',
      );
    });

    it('never passes provider messages, payloads or stack prose to a logger', async () => {
      const failure = Object.assign(
        new Error('private recipient 15551234567'),
        {
          payload: 'private-body',
        },
      );
      failure.stack =
        'Error: private recipient 15551234567\n    at send (/app/src/storage.ts:5:2)';
      const service = buildService(
        jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(failure),
      );
      const logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
      (service as any).logger = logger;

      await service.onModuleInit();

      const entry = logger.error.mock.calls[0][0];
      expect(entry).toMatchObject({
        event: 'object_storage_bootstrap_failed',
        operation: 'put_bucket_policy',
        error: {
          name: 'Error',
          message: '[redacted]',
          stack: 'at storage.ts:5:2',
        },
      });
      expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(
        /private|15551234567/,
      );
    });

    it('does not try to create the bucket when HeadBucket fails for a non-missing bucket error', async () => {
      const headError = Object.assign(new Error(''), {
        name: 'AccessDenied',
        Code: 'AccessDenied',
        $metadata: { httpStatusCode: 403, requestId: 'head-req' },
      });
      const send = jest.fn().mockRejectedValueOnce(headError);
      const service = buildService(send);
      const logger = {
        error: jest.fn(),
        log: jest.fn(),
        warn: jest.fn(),
      };
      (service as any).logger = logger;

      await service.onModuleInit();

      expect(send).toHaveBeenCalledTimes(1);
      expect(logger.log).not.toHaveBeenCalledWith(
        expect.stringContaining('not found'),
      );
      expect(service.objectStoreStatus()).toBe('policy-unconfirmed');
    });

    it('reports disabled when MinIO is not configured at all', () => {
      const service = new UploadService({ get: () => null } as any);

      expect(service.objectStoreStatus()).toBe('disabled');
    });
  });

  it('rejects production startup when the bucket policy cannot be applied', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('policy denied'));
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'http://localhost:9000',
          MINIO_ACCESS_KEY: 'minioadmin',
          MINIO_SECRET_KEY: 'minioadmin123',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: 'http://localhost:9000',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };
    (service as any).logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
    };

    await expect(service.onModuleInit()).rejects.toMatchObject({
      status: 503,
    });
  });

  it('rejects production startup when MinIO is not configured', async () => {
    const service = new UploadService({
      get: (key: string) => (key === 'NODE_ENV' ? 'production' : null),
    } as any);

    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
  });

  it('signs upload urls with the public MinIO host when configured', async () => {
    const signedUrlMock = jest.mocked(getSignedUrl);
    signedUrlMock.mockResolvedValueOnce(
      `${privateMinioUrl}/circle/avatars/test.jpeg?signature=123`,
    );

    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: privateMinioUrl,
          }) as Record<string, string>
        )[key] ?? null,
    } as any);
    (service as any).ready = true;

    const result = await service.presign(
      'avatar.jpeg',
      'image/jpeg',
      1024,
      'avatars',
    );
    const signingClient = signedUrlMock.mock.calls[0]?.[0] as {
      config: { endpoint: () => Promise<{ hostname: string }> };
    };
    const signingEndpoint = await signingClient.config.endpoint();

    expect(signingEndpoint.hostname).toBe(privateMinioHost);
    expect(result.uploadUrl).toBe(
      `${privateMinioUrl}/circle/avatars/test.jpeg?signature=123`,
    );
    expect(
      result.fileUrl.startsWith(`${privateMinioUrl}/circle/avatars/`),
    ).toBe(true);
    expect(result.fileUrl.endsWith('.jpeg')).toBe(true);
    const command = signedUrlMock.mock.calls[0]?.[1] as {
      input: { ContentLength?: number; IfNoneMatch?: string };
    };
    expect(command.input.ContentLength).toBe(1024);
    expect(command.input.IfNoneMatch).toBe('*');
    expect(signedUrlMock.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        signableHeaders: new Set(['content-type']),
      }),
    );
    expect(result.requiredHeaders).toEqual({
      'Content-Type': 'image/jpeg',
      'Content-Length': '1024',
      'If-None-Match': '*',
    });
  });

  it('uses virtual-hosted COS addressing and the configured region', async () => {
    const signedUrlMock = jest.mocked(getSignedUrl);
    signedUrlMock.mockResolvedValueOnce(
      'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com/avatars/test.jpeg?signature=123',
    );
    const config = {
      MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
      MINIO_ACCESS_KEY: 'cos-secret-id',
      MINIO_SECRET_KEY: 'cos-secret-key',
      MINIO_BUCKET: 'windnote-1234567890',
      MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
      OBJECT_STORAGE_REGION: 'ap-tokyo',
      OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
      OBJECT_STORAGE_MANAGE_BUCKET: 'false',
      OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
    };
    const service = new UploadService({
      get: (key: string) => (config as Record<string, string>)[key] ?? null,
    } as any);
    (service as any).ready = true;

    const result = await service.presign(
      'avatar.jpeg',
      'image/jpeg',
      1024,
      'avatars',
    );
    const signingClient = signedUrlMock.mock.lastCall?.[0] as {
      config: {
        region: () => Promise<string>;
        forcePathStyle: boolean;
      };
    };

    await expect(signingClient.config.region()).resolves.toBe('ap-tokyo');
    expect(signingClient.config.forcePathStyle).toBe(false);
    expect(result.uploadUrl).toContain(
      'windnote-1234567890.cos.ap-tokyo.myqcloud.com/',
    );
    expect(result.fileUrl).toBe(
      `https://media.example.com/circle/${result.key}`,
    );
    expect(service.objectKeyFromPublicUrl(result.fileUrl)).toBe(result.key);
  });

  describe('externally attested R2 bucket configuration', () => {
    const endpoint = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
    const config = {
      NODE_ENV: 'production',
      MINIO_ENDPOINT: endpoint,
      MINIO_ACCESS_KEY: 'bucket-only-access-key',
      MINIO_SECRET_KEY: 'bucket-only-secret-key',
      MINIO_BUCKET: 'circle',
      MINIO_PUBLIC_URL: endpoint,
      OBJECT_STORAGE_REGION: 'auto',
      OBJECT_STORAGE_FORCE_PATH_STYLE: true,
      OBJECT_STORAGE_MANAGE_BUCKET: false,
      OBJECT_STORAGE_BUCKET_CONFIG_VERIFIED_EXTERNALLY: true,
      OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com',
      ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com',
    };
    const accessDenied = Object.assign(new Error('Access denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
    const createService = (overrides: Record<string, unknown> = {}) => {
      const values: Record<string, unknown> = { ...config, ...overrides };
      const service = new UploadService({
        get: (key: string) => values[key] ?? null,
      } as any);
      const send = jest.fn().mockImplementation((command) => {
        if (command.constructor.name === 'HeadBucketCommand') return {};
        throw accessDenied;
      });
      const logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
      Object.assign(service, { client: { send }, logger });
      return { service, send, logger };
    };
    const preflightResponse = (
      origin: string,
      headers: Record<string, string> = {},
      status = 204,
    ) =>
      new Response(null, {
        status,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': 'GET, PUT, HEAD',
          'access-control-allow-headers': 'content-type, if-none-match',
          ...headers,
        },
      });

    afterEach(() => jest.restoreAllMocks());

    it('boots with bucket-only credentials and verifies every browser origin on the signing object base', async () => {
      const { service, send } = createService();
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (_url, init) =>
          preflightResponse((init?.headers as Record<string, string>).Origin),
        );

      await expect(service.onModuleInit()).resolves.toBeUndefined();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [index, origin] of [
        'https://app.example.com',
        'https://admin.example.com',
      ].entries()) {
        expect(fetchMock).toHaveBeenNthCalledWith(
          index + 1,
          `${endpoint}/circle/uploads/__cors_probe__`,
          {
            method: 'OPTIONS',
            redirect: 'error',
            signal: expect.any(AbortSignal),
            headers: {
              Origin: origin,
              'Access-Control-Request-Method': 'PUT',
              'Access-Control-Request-Headers': 'content-type,if-none-match',
            },
          },
        );
      }
      expect(service.objectStoreStatus()).toBe('external-unverified');
    });

    it.each([
      { name: 'denied status', headers: {}, status: 403 },
      {
        name: 'wrong origin',
        headers: { 'access-control-allow-origin': 'https://other.example.com' },
        status: 204,
      },
      {
        name: 'missing PUT',
        headers: { 'access-control-allow-methods': 'GET' },
        status: 204,
      },
      {
        name: 'missing if-none-match',
        headers: { 'access-control-allow-headers': 'content-type' },
        status: 204,
      },
    ])(
      'rejects a failed browser preflight: $name',
      async ({ headers, status }) => {
        const { service, send, logger } = createService();
        const fetchMock = jest
          .spyOn(global, 'fetch')
          .mockResolvedValueOnce(preflightResponse('https://app.example.com'))
          .mockResolvedValueOnce(
            preflightResponse('https://admin.example.com', headers, status),
          );

        await expect(service.onModuleInit()).rejects.toMatchObject({
          status: 503,
        });

        expect(send).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: 'verify_upload_cors',
          }),
        );
        expect(service.objectStoreStatus()).toBe('external-unverified');
      },
    );

    it('fails closed when the preflight request fails', async () => {
      const { service, send } = createService();
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new TypeError('fetch failed'));

      await expect(service.onModuleInit()).rejects.toMatchObject({
        status: 503,
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('still requires bucket access before probing CORS', async () => {
      const { service, send } = createService();
      send.mockRejectedValue(accessDenied);
      const fetchMock = jest.spyOn(global, 'fetch');

      await expect(service.onModuleInit()).rejects.toMatchObject({
        status: 503,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('still requires controlled delivery for external production media', async () => {
      const { service, send } = createService({
        OBJECT_STORAGE_DELIVERY_URL: undefined,
      });
      const fetchMock = jest.spyOn(global, 'fetch');

      await expect(service.onModuleInit()).rejects.toMatchObject({
        startupCode: 'OBJECT_STORAGE_DELIVERY_URL_REQUIRED',
      });
      expect(send).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([endpoint, 'https://s3.us-east-1.amazonaws.com'])(
      'does not ignore lifecycle AccessDenied without attestation on %s',
      async (storageEndpoint) => {
        const { service, send } = createService({
          MINIO_ENDPOINT: storageEndpoint,
          MINIO_PUBLIC_URL: storageEndpoint,
          OBJECT_STORAGE_BUCKET_CONFIG_VERIFIED_EXTERNALLY: undefined,
        });
        const fetchMock = jest.spyOn(global, 'fetch');

        await expect(service.onModuleInit()).rejects.toMatchObject({
          status: 503,
        });
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][0].constructor.name).toBe(
          'GetBucketLifecycleConfigurationCommand',
        );
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });

  it('checks but does not mutate an externally managed COS bucket', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Rules: [
          {
            ID: 'expire-note-exports',
            Status: 'Enabled',
            Filter: { And: { Prefix: 'note-exports/', Tags: [] } },
            Expiration: { Days: 1 },
          },
        ],
      })
      .mockResolvedValueOnce({
        CORSRules: [
          {
            AllowedOrigins: ['https://*.example.com'],
            AllowedMethods: ['PUT'],
            AllowedHeaders: ['content-*', 'if-none-match'],
          },
        ],
      });
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
          ALLOWED_ORIGINS: 'https://app.example.com',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };
    const logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
    };
    (service as any).logger = logger;

    await service.onModuleInit();

    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
    expect(send.mock.calls[1][0].constructor.name).toBe(
      'GetBucketLifecycleConfigurationCommand',
    );
    expect(send.mock.calls[2][0].constructor.name).toBe('GetBucketCorsCommand');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cannot verify externally managed bucket policy'),
    );
    expect(service.objectStoreStatus()).toBe('external-unverified');
  });

  it('rejects production external storage that exposes direct provider URLs', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Rules: [
          {
            Status: 'Enabled',
            Filter: { Prefix: 'note-exports/' },
            Expiration: { Days: 1 },
          },
        ],
      })
      .mockResolvedValueOnce({
        CORSRules: [
          {
            AllowedOrigins: ['https://app.example.com'],
            AllowedMethods: ['PUT'],
            AllowedHeaders: ['*'],
          },
        ],
      });
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          ALLOWED_ORIGINS: 'https://app.example.com',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };

    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
  });

  it.each([
    'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com:443',
    'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com/media',
    'https://cos.ap-tokyo.myqcloud.com/circle',
  ])('rejects provider-equivalent delivery URL %s', async (deliveryUrl) => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: deliveryUrl,
          ALLOWED_ORIGINS: 'https://app.example.com',
        })[key] ?? null,
    } as any);

    await expect(service.onModuleInit()).rejects.toMatchObject({
      status: 503,
    });
  });

  it('rejects production startup when external storage lacks browser upload CORS', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Rules: [
          {
            Status: 'Enabled',
            Filter: { Prefix: 'note-exports/' },
            Expiration: { Days: 1 },
          },
        ],
      })
      .mockResolvedValueOnce({ CORSRules: [] });
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
          ALLOWED_ORIGINS: 'https://app.example.com',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };
    (service as any).logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
    };

    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
    expect(send.mock.calls[2][0].constructor.name).toBe('GetBucketCorsCommand');
  });

  it('rejects production startup when external storage lacks note-export expiry', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Rules: [] });
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };
    (service as any).logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
    };

    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(service.objectStoreStatus()).toBe('external-unverified');
  });

  it.each([
    {
      name: 'object tags',
      filter: {
        And: {
          Prefix: 'note-exports/',
          Tags: [{ Key: 'expire', Value: 'true' }],
        },
      },
    },
    {
      name: 'object size',
      filter: {
        And: {
          Prefix: 'note-exports/',
          ObjectSizeGreaterThan: 1024,
        },
      },
    },
  ])(
    'rejects an external expiry rule narrowed by $name',
    async ({ filter }) => {
      const send = jest
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          Rules: [
            {
              Status: 'Enabled',
              Filter: filter,
              Expiration: { Days: 1 },
            },
          ],
        });
      const service = new UploadService({
        get: (key: string) =>
          ({
            NODE_ENV: 'production',
            MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
            MINIO_ACCESS_KEY: 'cos-secret-id',
            MINIO_SECRET_KEY: 'cos-secret-key',
            MINIO_BUCKET: 'windnote-1234567890',
            MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
            OBJECT_STORAGE_REGION: 'ap-tokyo',
            OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
            OBJECT_STORAGE_MANAGE_BUCKET: 'false',
            OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
          })[key] ?? null,
      } as any);
      (service as any).client = { send };
      (service as any).logger = {
        error: jest.fn(),
        log: jest.fn(),
        warn: jest.fn(),
      };

      await expect(service.onModuleInit()).rejects.toMatchObject({
        status: 503,
      });
    },
  );

  it('does not create an externally managed COS bucket when it is missing', async () => {
    const missingBucket = Object.assign(new Error('missing'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
    const send = jest.fn().mockRejectedValueOnce(missingBucket);
    const service = new UploadService({
      get: (key: string) =>
        ({
          NODE_ENV: 'production',
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
        })[key] ?? null,
    } as any);
    (service as any).client = { send };
    (service as any).logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
    };

    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
  });

  // 访客那份 filename 正则为了放行 Unicode 名称,只禁路径分隔符与控制字符 ——
  // `?`/`#`/空格照样能进来。扩展名会裸拼进 object key(公开目录还会拼进 fileUrl),
  // 不在这里收口就会造出解析错位的 URL。
  it('sanitizes the filename extension before it reaches the object key', async () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'http://localhost:9000',
          MINIO_ACCESS_KEY: 'minioadmin',
          MINIO_SECRET_KEY: 'minioadmin123',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: 'https://api.example.com',
        })[key] ?? null,
    } as any);
    (service as any).ready = true;

    const hostile = await service.presign(
      '\u6d4b\u8bd5 clip.mp4?x=1#frag',
      'video/mp4',
      1024,
      'chat',
      'guest-1',
    );
    expect(hostile.key).toMatch(/^chat\/guest-1\/[0-9a-f-]{36}\.mp4x1frag$/);
    // chat 是私有目录 —— 没有直链可发。同一个名字进公开目录时,收口后的扩展名
    // 才会原样出现在 fileUrl 里。
    expect(hostile.fileUrl).toBeNull();

    const publicGrant = await service.presign(
      '\u6d4b\u8bd5 clip.mp4?x=1#frag',
      'video/mp4',
      1024,
      'posts',
      'user-1',
    );
    expect(publicGrant.fileUrl).toBe(
      `https://api.example.com/circle/${publicGrant.key}`,
    );

    const noExtension = await service.presign(
      '\u6d4b\u8bd5',
      'image/jpeg',
      1024,
      'chat',
      'guest-1',
    );
    expect(noExtension.key).toMatch(/^chat\/guest-1\/[0-9a-f-]{36}\.bin$/);
  });

  it('rejects oversized images before signing', async () => {
    const callsBefore = jest.mocked(getSignedUrl).mock.calls.length;
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'http://localhost:9000',
          MINIO_ACCESS_KEY: 'minioadmin',
          MINIO_SECRET_KEY: 'minioadmin123',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: 'https://api.example.com',
        })[key] ?? null,
    } as any);
    (service as any).ready = true;

    await expect(
      service.presign('huge.jpg', 'image/jpeg', 20 * 1024 * 1024 + 1, 'posts'),
    ).rejects.toMatchObject({ status: 413 });
    expect(jest.mocked(getSignedUrl)).toHaveBeenCalledTimes(callsBefore);
  });

  it('fails presign closed while bucket bootstrap is unavailable', async () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'http://localhost:9000',
          MINIO_ACCESS_KEY: 'minioadmin',
          MINIO_SECRET_KEY: 'minioadmin123',
          MINIO_BUCKET: 'circle',
        })[key] ?? null,
    } as any);
    const bootstrap = jest
      .spyOn(service as any, 'bootstrap')
      .mockResolvedValue(false);

    await expect(
      service.presign('asset.png', 'image/png', 10, 'posts'),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      service.presign('asset.png', 'image/png', 10, 'posts'),
    ).rejects.toMatchObject({ status: 503 });
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it('rejects downloads whose content length exceeds the caller byte cap', async () => {
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: 'http://localhost:9000',
          }) as Record<string, string>
        )[key] ?? null,
    } as any);
    const destroy = jest.fn();
    const send = jest.fn().mockResolvedValue({
      ContentLength: 10,
      Body: { destroy },
    });
    (service as any).client = { send };

    await expect(
      service.downloadObjectBuffer('notes/user-1/large.jpg', 5),
    ).rejects.toThrow('Object exceeds maximum download size');
    expect(destroy).toHaveBeenCalled();
  });

  it('stops streaming downloads when chunks exceed the caller byte cap', async () => {
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: 'http://localhost:9000',
          }) as Record<string, string>
        )[key] ?? null,
    } as any);
    const destroy = jest.fn();
    async function* chunks() {
      yield Buffer.alloc(3);
      yield Buffer.alloc(3);
    }
    const body = Object.assign(chunks(), { destroy });
    const send = jest.fn().mockResolvedValue({
      Body: body,
    });
    (service as any).client = { send };

    await expect(
      service.downloadObjectBuffer('notes/user-1/stream.jpg', 5),
    ).rejects.toThrow('Object exceeds maximum download size');
    expect(destroy).toHaveBeenCalled();
  });

  it('cancels an object request and destroys a stalled response body', async () => {
    const service = new UploadService({ get: () => null } as any);
    const body = new PassThrough();
    const send = jest.fn().mockResolvedValue({ Body: body });
    Object.assign(service, { enabled: true, client: { send } });
    const controller = new AbortController();
    const outcome = Promise.allSettled([
      service.downloadObjectBuffer(
        'notes/user-1/picture.png',
        8,
        controller.signal,
      ),
    ]);

    try {
      await Promise.resolve();
      expect(send).toHaveBeenCalledWith(expect.anything(), {
        abortSignal: controller.signal,
      });
      controller.abort();
      expect(body.destroyed).toBe(true);
      expect(await outcome).toMatchObject([
        { status: 'rejected', reason: { name: 'AbortError' } },
      ]);
    } finally {
      body.destroy();
      await outcome;
    }
  });

  it('createPresignedGetUrl forwards a fixed signingDate so windowed URLs stay byte-identical', async () => {
    const signedUrlMock = jest.mocked(getSignedUrl);
    signedUrlMock.mockClear();
    signedUrlMock.mockResolvedValueOnce(
      `${privateMinioUrl}/circle/notes/u/x.jpg?X-Amz-Signature=abc`,
    );
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: privateMinioUrl,
          }) as Record<string, string>
        )[key] ?? null,
    } as any);

    const signingDate = new Date('2026-07-17T10:00:00.000Z');
    const result = await service.createPresignedGetUrl(
      'notes/u/x.jpg',
      7200,
      signingDate,
    );

    // 传入固定 signingDate → 同窗口内同一 key 的 X-Amz-Date/签名不变 → URL 字节相同，
    // 客户端(expo-image)按-URL 缓存才能命中，否则每次刷新重下所有笔记图。
    expect(signedUrlMock.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ expiresIn: 7200, signingDate }),
    );
    expect(result.url).toBe(
      `${privateMinioUrl}/circle/notes/u/x.jpg?X-Amz-Signature=abc`,
    );
  });

  it('objectKeyFromPublicUrl reverses a fileUrl and strips any signature query', () => {
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: privateMinioUrl,
          }) as Record<string, string>
        )[key] ?? null,
    } as any);

    expect(
      service.objectKeyFromPublicUrl(`${privateMinioUrl}/circle/notes/u/x.jpg`),
    ).toBe('notes/u/x.jpg');
    // 读取路径给回的会是签名 url，反推 key 时必须 strip query。
    expect(
      service.objectKeyFromPublicUrl(
        `${privateMinioUrl}/circle/notes/u/x.jpg?X-Amz-Signature=abc&X-Amz-Date=1`,
      ),
    ).toBe('notes/u/x.jpg');
    // off-origin / 空 → null（不误把外链当成本站 key）。
    expect(
      service.objectKeyFromPublicUrl(
        'https://evil.example.com/circle/notes/x.jpg',
      ),
    ).toBeNull();
    expect(service.objectKeyFromPublicUrl(null)).toBeNull();
    expect(service.objectKeyFromPublicUrl(undefined)).toBeNull();
  });

  it('copies a private object without exposing a new public URL', async () => {
    const send = jest.fn().mockResolvedValue({});
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: privateMinioUrl,
          MINIO_ACCESS_KEY: 'ak',
          MINIO_SECRET_KEY: 'sk',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: privateMinioUrl,
        })[key],
    } as never);
    (service as any).enabled = true;
    (service as any).ready = true;
    (service as any).client = { send };

    await service.copyObjectToKey(
      'chat/u2/source image.jpg',
      'chat/u1/copied.jpg',
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].constructor.name).toBe('CopyObjectCommand');
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'circle',
      Key: 'chat/u1/copied.jpg',
      CopySource: 'circle/chat/u2/source%20image.jpg',
    });
  });

  // 自研聊天接受 voice / file 消息,并要求它们带 chat/{userId}/ 的 object key ——
  // 而唯一能签出这种 key 的 presign 此前只放行 image/video:这两个"已支持"的
  // 消息类型在拿到上传授权之前就被拒了,实际根本发不出去。
  it('presigns voice and document uploads for the chat folder', async () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: privateMinioUrl,
          MINIO_ACCESS_KEY: 'ak',
          MINIO_SECRET_KEY: 'sk',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: privateMinioUrl,
        })[key],
    } as never);
    (service as any).enabled = true;
    (service as any).ready = true;
    jest.mocked(getSignedUrl).mockResolvedValue('https://signed.example/put');

    await expect(
      service.presign('note.m4a', 'audio/mp4', 1024, 'chat', 'user-1'),
    ).resolves.toMatchObject({ key: expect.stringContaining('chat/user-1/') });
    await expect(
      service.presign('spec.pdf', 'application/pdf', 1024, 'chat', 'user-1'),
    ).resolves.toMatchObject({ key: expect.stringContaining('chat/user-1/') });
  });

  // DTO 的白名单是全局的:只放宽它等于让头像/封面/圈子帖目录也能收 pdf、zip。
  // 目录收口必须在 service 里再做一次。
  it.each(['avatars', 'posts', 'notes', 'friends'])(
    'refuses chat-only content types in the %s folder',
    async (folder) => {
      const service = new UploadService({
        get: (key: string) =>
          ({
            MINIO_ENDPOINT: privateMinioUrl,
            MINIO_ACCESS_KEY: 'ak',
            MINIO_SECRET_KEY: 'sk',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: privateMinioUrl,
          })[key],
      } as never);
      (service as any).enabled = true;
      (service as any).ready = true;

      await expect(
        service.presign('x.pdf', 'application/pdf', 1024, folder, 'user-1'),
      ).rejects.toMatchObject({
        response: { errorCode: 'UPLOAD_INVALID_CONTENT_TYPE' },
      });
    },
  );

  it('refuses to start when a configured delivery URL is unusable', async () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'http://minio:9000',
          MINIO_ACCESS_KEY: 'key',
          MINIO_SECRET_KEY: 'secret',
          MINIO_BUCKET: 'circle',
          MINIO_PUBLIC_URL: 'http://minio:9000',
          OBJECT_STORAGE_DELIVERY_URL:
            'https://media.example.com/circle?token=secret',
        })[key] ?? null,
    } as any);

    // 不能静默回落到直连域名 —— 那正是这份契约要禁掉的地址。
    await expect(service.onModuleInit()).rejects.toMatchObject({ status: 503 });
  });

  it('still resolves keys for URLs stored before the delivery cutover', () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
          MINIO_ACCESS_KEY: 'cos-secret-id',
          MINIO_SECRET_KEY: 'cos-secret-key',
          MINIO_BUCKET: 'windnote-1234567890',
          MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
          OBJECT_STORAGE_REGION: 'ap-tokyo',
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
          OBJECT_STORAGE_MANAGE_BUCKET: 'false',
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
        })[key] ?? null,
    } as any);

    expect(
      service.objectKeyFromPublicUrl(
        'https://media.example.com/circle/notes/u1/a.jpg',
      ),
    ).toBe('notes/u1/a.jpg');
    // 切换之前存下的地址 —— 认不出来就意味着旧媒体删不掉、还会被审计当孤儿。
    expect(
      service.objectKeyFromPublicUrl(
        'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com/notes/u1/a.jpg',
      ),
    ).toBe('notes/u1/a.jpg');
    expect(
      service.objectKeyFromPublicUrl('https://evil.example.com/notes/u1/a.jpg'),
    ).toBeNull();
  });

  it('extracts historical COS keys after changing the signing provider and bucket', () => {
    const service = new UploadService({
      get: (key: string) =>
        ({
          MINIO_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
          MINIO_ACCESS_KEY: 'test-access-key',
          MINIO_SECRET_KEY: 'test-secret-key',
          MINIO_BUCKET: 'circle-media',
          OBJECT_STORAGE_FORCE_PATH_STYLE: true,
          OBJECT_STORAGE_DELIVERY_URL: 'https://media.example.com/circle',
          OBJECT_STORAGE_LEGACY_PUBLIC_URLS: [
            'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com',
          ],
        })[key],
    } as never);

    expect(
      service.objectKeyFromPublicUrl(
        'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com/notes/u1/a.jpg?signature=old',
      ),
    ).toBe('notes/u1/a.jpg');
    expect(
      service.objectKeyFromPublicUrl(
        'https://windnote-1234567890.cos.ap-tokyo.myqcloud.com.attacker.test/notes/u1/a.jpg',
      ),
    ).toBeNull();
    expect(
      service.objectKeyFromPublicUrl(
        'https://media.example.com/circle/notes/u1/a.jpg',
      ),
    ).toBe('notes/u1/a.jpg');
    expect(
      service.objectKeyFromPublicUrl(
        'https://account.r2.cloudflarestorage.com/circle-media/notes/u1/a.jpg',
      ),
    ).toBe('notes/u1/a.jpg');
  });

  it('retains the relative public-base fallback when storage is unconfigured', () => {
    const service = new UploadService({ get: () => null } as never);

    expect(service.objectKeyFromPublicUrl('/circle/notes/u1/a.jpg')).toBe(
      'notes/u1/a.jpg',
    );
  });

  it.each([
    'https://other-bucket.cos.ap-tokyo.myqcloud.com',
    'https://windnote-1234567890.cos.accelerate.myqcloud.com/media',
    'https://circle-media.s3.amazonaws.com',
    'https://pub-abc123.r2.dev',
  ])(
    'refuses a delivery URL that is still a direct provider origin: %s',
    async (deliveryUrl) => {
      const service = new UploadService({
        get: (key: string) =>
          ({
            NODE_ENV: 'production',
            MINIO_ENDPOINT: 'https://cos.ap-tokyo.myqcloud.com',
            MINIO_ACCESS_KEY: 'cos-secret-id',
            MINIO_SECRET_KEY: 'cos-secret-key',
            MINIO_BUCKET: 'windnote-1234567890',
            MINIO_PUBLIC_URL: 'https://cos.ap-tokyo.myqcloud.com',
            OBJECT_STORAGE_REGION: 'ap-tokyo',
            OBJECT_STORAGE_FORCE_PATH_STYLE: 'false',
            OBJECT_STORAGE_MANAGE_BUCKET: 'false',
            OBJECT_STORAGE_DELIVERY_URL: deliveryUrl,
            ALLOWED_ORIGINS: 'https://app.example.com',
          })[key] ?? null,
      } as any);

      await expect(service.onModuleInit()).rejects.toMatchObject({
        status: 503,
      });
    },
  );

  // 私有目录(notes/、chat/)不在匿名可读白名单里 —— 直连对象一定 403。给出一条必然
  // 坏掉的地址比给 null 更糟:客户端会把它当持久地址存进笔记/消息体,坏在读取那天。
  // 私有目录读取一律凭 key 走各自读路径的短时签名 GET。
  it('returns fileUrl only for publicly readable folders', async () => {
    jest
      .mocked(getSignedUrl)
      .mockResolvedValue(`${privateMinioUrl}/circle/put?signature=1`);
    const service = new UploadService({
      get: (key: string) =>
        (
          ({
            MINIO_ENDPOINT: 'http://localhost:9000',
            MINIO_ACCESS_KEY: 'minioadmin',
            MINIO_SECRET_KEY: 'minioadmin123',
            MINIO_BUCKET: 'circle',
            MINIO_PUBLIC_URL: privateMinioUrl,
          }) as Record<string, string>
        )[key] ?? null,
    } as any);
    (service as any).ready = true;

    const publicGrant = await service.presign(
      'photo.jpg',
      'image/jpeg',
      1024,
      'posts',
      'user-1',
    );
    expect(publicGrant.fileUrl).toBe(
      `${privateMinioUrl}/circle/${publicGrant.key}`,
    );

    for (const folder of ['notes', 'chat']) {
      const privateGrant = await service.presign(
        'photo.jpg',
        'image/jpeg',
        1024,
        folder,
        'user-1',
      );
      expect(privateGrant.fileUrl).toBeNull();
      // key 仍然带用户命名空间 —— 私有目录的读取和归属校验全靠它。
      expect(privateGrant.key.startsWith(`${folder}/user-1/`)).toBe(true);
    }
  });
});

describe('matchesCorsWildcard', () => {
  it.each([
    ['https://*.example.com', 'https://app.example.com'],
    ['https://app.example.com', 'https://app.example.com'],
    ['*', 'https://anything.example.com'],
    ['content-*', 'content-type'],
    // 需要回溯的两例：逐段扫描会少匹配，云厂商实际放行。
    ['https://*.co', 'https://evil.co.co'],
    ['https://*.example.com', 'https://a.example.com.example.com'],
  ])('matches provider wildcard %s against %s', (pattern, value) => {
    expect(matchesCorsWildcard(pattern, value)).toBe(true);
  });

  it.each([
    ['https://app.example.com', 'https://app.example.com.evil.com'],
    ['https://*.example.com', 'https://example.com'],
    ['content-type', 'if-none-match'],
    // 模式里的 `.` 必须按字面量匹配，不能当成正则的任意字符。
    ['https://a.example.com', 'https://axexample.com'],
  ])('does not match %s against %s', (pattern, value) => {
    expect(matchesCorsWildcard(pattern, value)).toBe(false);
  });
});
