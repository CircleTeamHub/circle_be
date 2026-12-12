import {
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { IncomingMessage, Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import type { JwtPayload } from 'src/auth/types';
import { SessionVerifier } from 'src/auth/session-verifier.service';
import {
  SESSION_REVOCATION_CHANNEL,
  ScopeRevocationFence,
  parseSessionRevocationBroadcast,
  type SessionRevocationBroadcast,
} from 'src/auth/session-revocation.broadcast';
import { RedisService } from 'src/redis/redis.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatErrorCode, type AppErrorCode } from 'src/common/app-error-codes';
import { reportOperationalError } from 'src/logging/error-aggregation.service';
import { sanitizeLogValue } from 'src/logging/log-sanitizer';
import {
  CONNECTION_TRACE_HEADER,
  resolveConnectionTraceId,
} from 'src/logging/connection-trace-id';
import {
  CHAT_EVENTS,
  CHAT_RATE_LIMITS,
  CHAT_WS_PATH,
  GUEST_CLIENT_MESSAGE_TYPES,
  TEMP_CHAT_GUEST_TOKEN_KIND,
  conversationRoom,
  userRoom,
} from './chat.constants';
import { DistributedRateLimiter } from './chat-rate-limiter';
import { PRIVACY_SETTINGS_CHANGED_CHANNEL } from 'src/privacy/privacy-events';
import {
  ChatPresenceRegistry,
  foregroundDeviceMarker,
} from './chat-presence.registry';
import { createAdapter } from '@socket.io/redis-adapter';
import { ChatBroadcastService } from './chat-broadcast.service';
import { ChatPushService } from './chat-push.service';
import { ChatSupportRechargeProcessor } from './chat-support-recharge.processor';
import { ChatDirectAutoReplyProcessor } from './chat-direct-auto-reply.processor';
import { ChatGroupAutoMessageService } from './chat-group-auto-message.service';
import { ChatService, type EnqueuedSendJobs } from './chat.service';
import {
  resolveWsMaxConnections,
  SocketAdmission,
} from 'src/realtime/socket-admission';
import {
  chatMetrics as defaultChatMetrics,
  type ChatAuthFailureReason,
  type ChatConnectionRejectionReason,
  type ChatMetrics,
} from './chat-metrics';
import type {
  ChatAckError,
  GuestChatTokenPayload,
  ChatPresenceDetail,
  ChatPresenceQuery,
  ChatReadAck,
  ChatReadPayload,
  ChatDeliveredPayload,
  ChatHandshakeAuth,
  ChatEditPayload,
  ChatReactionPayload,
  ChatRevokePayload,
  ChatSendAck,
  ChatSendPayload,
  ChatTypingPayload,
} from './chat.types';

/** 握手 auth 帧的字段名来自共享类型(改名会编译失败),值一律当不可信输入读。 */
type UntrustedHandshakeAuth = { [K in keyof ChatHandshakeAuth]?: unknown };

type CorsOrigin = (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
) => void;

export function buildChatCorsOptions(corsOrigin: CorsOrigin) {
  return {
    cors: { origin: corsOrigin, credentials: true },
    // Socket.IO 的 `cors` 只保护 HTTP long-polling；浏览器 WebSocket upgrade
    // 不受浏览器 CORS 机制约束，必须用 allowRequest 复用同一来源白名单。
    allowRequest: (
      request: IncomingMessage,
      callback: (error: string | null | undefined, success: boolean) => void,
    ) => {
      const header = request.headers.origin;
      const origin = Array.isArray(header) ? header[0] : header;
      corsOrigin(origin, (error, allow) => {
        callback(null, error === null && allow === true);
      });
    },
  };
}

type AckFn<T> = (response: T) => void;

type EngineConnectionError = {
  req?: IncomingMessage;
  code?: number;
  context?: { status?: unknown };
};

const GUEST_CLIENT_TYPE_SET = new Set<string>(GUEST_CLIENT_MESSAGE_TYPES);

/**
 * 同时在处理的 chat:send 上限(每进程)。到了上限,新来的发送立刻被拒收,不进服务层。
 *
 * 为什么要有:后端只有一个核,发得比处理得快时,请求不会被拒绝,只会越堆越多 ——
 * 每条都要等数据库连接(池默认 10 个),等满 10 秒才超时。压测里每秒 40 条时一切
 * 正常,到 50 条就成了断崖:堆了一千多个在等连接的请求,65% 的发送超时,连拉会话
 * 列表都要 12 秒。堆积本身还在吃 CPU,越堆越处理不过来。
 *
 * 取 64 的依据:稳定档(每秒 40 条,确认 p95 约 0.5 秒)的在途数平均个位数、瞬时
 * 二十出头,64 留了约三倍余量,正常流量碰不到;碰到的时候排在最后的那条最多再等
 * 一两秒(64 条 ÷ 每秒约 40 条),而不是 10 秒。
 *
 * 名额从进 handleSend 占到投递结束才还,不是 ack 发出就还:ack 之后的实时投递还要
 * 查一次收件人,同样占数据库和这一个核。被拒的客户端收到的是限流码,App 会在几秒
 * 后用同一个幂等键自动重发,不会丢消息。
 */
export const CHAT_SEND_MAX_IN_FLIGHT = 64;
const CHAT_AUTH_FAILURE_REASONS: ReadonlySet<ChatAuthFailureReason> = new Set([
  'missing_token',
  'invalid_token',
  'invalid_claims',
  'wrong_audience',
  'revoked',
  'session_unverifiable',
  'guest_secret_missing',
  'guest_invalid_token',
  'guest_invalid_claims',
  'guest_inactive',
  'guest_no_seat',
  'error',
]);

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function engineRejectionReason(code: unknown): ChatConnectionRejectionReason {
  switch (code) {
    case 0:
      return 'engine_transport_unknown';
    case 1:
      return 'engine_session_unknown';
    case 2:
      return 'engine_bad_handshake_method';
    case 3:
      return 'engine_bad_request';
    case 4:
      return 'engine_forbidden';
    case 5:
      return 'engine_unsupported_protocol';
    default:
      return 'engine_unknown';
  }
}

function boundedDisconnectReason(value: unknown): string {
  switch (value) {
    case 'io server disconnect':
      return 'server_disconnect';
    case 'io client disconnect':
      return 'client_disconnect';
    case 'ping timeout':
      return 'ping_timeout';
    case 'transport close':
      return 'transport_close';
    case 'transport error':
      return 'transport_error';
    default:
      return 'unknown';
  }
}

function boundedTransportName(value: unknown): string {
  return value === 'websocket' || value === 'polling' ? value : 'unknown';
}

/** 毫秒级签发时间:优先显式声明,回退 iat;与 RealtimeGateway 同一取法。 */
function issuedAtMsOf(payload: JwtPayload): number | null {
  if (typeof payload.issuedAtMs === 'number') return payload.issuedAtMs;
  if (typeof payload.iat === 'number') return payload.iat * 1000;
  return null;
}

/**
 * 自研聊天网关(squady websocket.gateway 的移植,收窄到 circle 需要的事件面)。
 * 仿 RealtimeGateway 的挂载方式:普通 @Injectable + main.ts 里 attach 到
 * 同一 HTTP server,路径 /chat-ws(/realtime 已被 raw-ws 网关占用)。
 *
 * 鉴权:握手 auth.token 里带 app JWT(不走 URL query,不进访问日志),
 * 验签 + 吊销检查通过才建立连接 —— 复用 app 会话,没有 OpenIM 式双 token。
 */
@Injectable()
export class ChatGateway implements OnModuleDestroy {
  private readonly logger = new Logger(ChatGateway.name);
  private metrics: ChatMetrics = defaultChatMetrics;
  private io: Server | null = null;
  private readonly admission: SocketAdmission;
  /** 正在处理的 chat:send 条数,见 CHAT_SEND_MAX_IN_FLIGHT。 */
  private sendsInFlight = 0;

  // G-04:限流走 Redis ZSET 滑动窗口(跨实例全局配额),Redis 缺席回退每实例本地。
  private readonly sendLimiter: DistributedRateLimiter;
  private readonly readLimiter: DistributedRateLimiter;
  private readonly typingLimiter: DistributedRateLimiter;
  private readonly presenceLimiter: DistributedRateLimiter;
  private readonly revokeLimiter: DistributedRateLimiter;
  private readonly deliveredLimiter: DistributedRateLimiter;
  private readonly reactionLimiter: DistributedRateLimiter;
  private readonly editLimiter: DistributedRateLimiter;
  private readonly appStateLimiter: DistributedRateLimiter;
  /**
   * 同一连接上的前后台切换串行生效。两次切换的 Redis 写交错时,慢的那次后落地
   * 会把状态改回去 —— 回到前台的人被当成还在后台(多推),或者反过来锁屏的人
   * 一条推送都收不到。
   */
  private readonly appStateChains = new WeakMap<Socket, Promise<void>>();

  private static readonly SUBSCRIBE_RETRY_BASE_MS = 1_000;
  private static readonly SUBSCRIBE_RETRY_MAX_MS = 30_000;
  /**
   * /chat-ws 是公网端点,过期 token 的自动重连客户端和分布式的无效握手流量
   * 都能无限制地触发认证失败。指标是有界的(固定基数的计数器),日志不是:
   * 每条失败都 warn 一次,后端 30MB 的日志配额会被迅速轮转掉,真正有用的
   * 运维记录反而被挤没。按原因采样,压掉的条数在窗口结束时汇总补报一次。
   * key 空间是 CHAT_AUTH_FAILURE_REASONS 的固定集合,不会无界增长。
   */
  private static readonly AUTH_WARN_WINDOW_MS = 60_000;
  private static readonly AUTH_WARN_PER_WINDOW = 5;
  private readonly authWarnWindows = new Map<
    ChatAuthFailureReason,
    { until: number; emitted: number; suppressed: number }
  >();
  private revocationSubscribed = false;
  private revocationRetryAttempt = 0;
  private revocationRetryTimer: NodeJS.Timeout | null = null;
  /** Redis adapter 挂载重试(启动时 Redis 不可用 → 房间广播会退化成单实例)。 */
  private static readonly ADAPTER_RETRY_BASE_MS = 5_000;
  private static readonly ADAPTER_RETRY_MAX_MS = 60_000;
  /** 连续失败到这个次数时报一次 error(之后只静默退避,不刷屏)。 */
  private static readonly ADAPTER_WARN_AFTER_ATTEMPTS = 5;
  private adapterAttempts = 0;
  private adapterRetryTimer: NodeJS.Timeout | null = null;
  /** access token 到期即断连的计时器,按 socket 保存以便断开时清掉。 */
  private readonly expiryTimers = new Map<Socket, NodeJS.Timeout>();
  /** 多设备是正当需求,但单账号不该能开出无上限的连接来摊薄限流成本。 */
  private static readonly MAX_SOCKETS_PER_USER = 10;
  /** 初始化期间只保留一个小型 FIFO；超过它说明客户端正在洪泛而不是正常抢发。 */
  private static readonly MAX_PRE_READY_EVENTS = 64;
  private readonly connectionsByUser = new Map<string, Set<Socket>>();
  private readonly scopeRevocationFence = new ScopeRevocationFence();
  /**
   * 「正在输入」开关的短 TTL 缓存。typing 每人每 5 秒最多 10 条,30 秒的 TTL 把
   * 数据库读压到「每人每 30 秒一次」,同时把多端改设置的追平窗口收在 30 秒内。
   */
  private readonly typingPolicyCache = new Map<
    string,
    { direct: boolean; group: boolean; expiresAt: number }
  >();
  private static readonly TYPING_POLICY_TTL_MS = 30_000;
  /** 会话类型缓存。类型不可变,只需要一个上限防止无界增长。 */
  private readonly conversationTypeCache = new Map<string, string>();
  private static readonly CONVERSATION_TYPE_CACHE_MAX = 5_000;
  private privacySubscribed = false;

  constructor(
    private readonly jwtService: JwtService,
    private readonly sessionVerifier: SessionVerifier,
    private readonly chatService: ChatService,
    private readonly broadcast: ChatBroadcastService,
    private readonly chatPush: ChatPushService,
    private readonly redisService: RedisService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly presence: ChatPresenceRegistry,
    private readonly supportRecharge: ChatSupportRechargeProcessor,
    private readonly directAutoReply: ChatDirectAutoReplyProcessor,
    private readonly groupAutoMessages: ChatGroupAutoMessageService,
  ) {
    this.admission = new SocketAdmission(
      resolveWsMaxConnections(configService.get('WS_MAX_CONNECTIONS')),
      128,
      10_000,
      'chat',
    );
    const make = (
      name: keyof typeof CHAT_RATE_LIMITS,
    ): DistributedRateLimiter =>
      new DistributedRateLimiter(
        name,
        CHAT_RATE_LIMITS[name].limit,
        CHAT_RATE_LIMITS[name].windowMs,
        this.redisService,
      );
    this.sendLimiter = make('send');
    this.readLimiter = make('read');
    this.typingLimiter = make('typing');
    this.presenceLimiter = make('presence');
    this.revokeLimiter = make('revoke');
    this.deliveredLimiter = make('delivered');
    this.reactionLimiter = make('reaction');
    this.editLimiter = make('edit');
    this.appStateLimiter = make('appState');
  }

  /**
   * SIGTERM 时必须主动关掉 Socket.IO。
   *
   * app.close() 只关 HTTP server,而已经升级成 WebSocket 的连接不算在内 ——
   * 只要还有一个聊天客户端连着,close 就一直 pending,进程挂到编排器超时后被
   * SIGKILL:优雅退出的清理和日志 flush 全部跳过。任何一个连着的客户端都能
   * 单方面把发布卡在这一步。RealtimeGateway 早就有这个钩子,chat 侧漏了。
   *
   * 计时器也要一并清:退避重试和 token 到期断连都是 setTimeout,虽然都
   * unref 过(不阻止退出),但留着会在关闭后继续对已销毁的 io 动手。
   */
  onModuleDestroy(): void {
    this.admission.destroy();
    if (this.revocationRetryTimer) {
      clearTimeout(this.revocationRetryTimer);
      this.revocationRetryTimer = null;
    }
    if (this.adapterRetryTimer) {
      clearTimeout(this.adapterRetryTimer);
      this.adapterRetryTimer = null;
    }
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    this.connectionsByUser.clear();
    this.io?.close();
    this.io = null;
  }

  attach(httpServer: HttpServer, options: { corsOrigin: CorsOrigin }): void {
    const io = new Server(httpServer, {
      path: CHAT_WS_PATH,
      ...buildChatCorsOptions(options.corsOrigin),
      // 单条 socket 报文上限,与 content 8KB 上限同数量级留余量。
      maxHttpBufferSize: 64 * 1024,
    });
    io.engine.on('connection', (connection) => {
      if (!this.admission.acquire(connection, () => connection.close(true))) {
        connection.close(true);
        return;
      }
      connection.once('close', () => this.admission.release(connection));
    });
    io.engine.on('connection_error', (error) => {
      this.observeEngineConnectionError(error);
    });
    // G-04:Redis adapter 让房间广播跨实例;未配 Redis 保持单实例语义。
    void this.attachRedisAdapter(io);

    io.use((socket, next) => {
      const traceId = this.connectionTraceId(socket);
      void this.authenticate(socket)
        .then((userId) => {
          if (!userId) {
            this.observeAuthRejection(socket, traceId);
            next(this.handshakeError(socket));
            return;
          }
          socket.data.userId = userId;
          next();
        })
        .catch((error: unknown) => {
          this.metrics.observeAuthFailure('error');
          reportOperationalError(error, {
            component: 'ChatGateway',
            operation: 'handshakeAuth',
            kind: 'websocket',
          });
          this.logger.warn({
            event: 'ws_auth_rejected',
            stage: 'auth',
            reason: 'error',
            traceId,
          });
          next(new Error('unauthorized'));
        });
    });

    io.on('connection', (socket) => {
      void this.handleConnection(socket);
    });

    this.io = io;
    this.broadcast.setServer(io);
    this.ensureRevocationSubscription();
    this.ensurePrivacySubscription();
    this.logger.log(`chat gateway attached at ${CHAT_WS_PATH}`);
  }

  private connectionTraceId(socket: Socket): string {
    const existing = socket.data.connectionTraceId;
    if (typeof existing === 'string') return existing;
    const header = firstHeader(
      socket.handshake.headers[CONNECTION_TRACE_HEADER],
    );
    // Caddy overwrites this header with its request UUID. Auth payloads are
    // client-controlled and must never become log correlation identifiers.
    const traceId = resolveConnectionTraceId(header);
    socket.data.connectionTraceId = traceId;
    return traceId;
  }

  private observeEngineConnectionError(error: EngineConnectionError): void {
    const reason = engineRejectionReason(error.code);
    const traceId = resolveConnectionTraceId(
      firstHeader(error.req?.headers[CONNECTION_TRACE_HEADER]),
    );
    const statusCode =
      typeof error.context?.status === 'number' &&
      error.context.status >= 100 &&
      error.context.status <= 599
        ? error.context.status
        : undefined;
    this.metrics.observeConnectionRejected(reason);
    this.logger.warn({
      event: 'ws_connection_rejected',
      stage: 'upgrade',
      reason,
      errorCode: typeof error.code === 'number' ? error.code : undefined,
      statusCode,
      traceId,
    });
  }

  private authFailureReason(socket: Socket): ChatAuthFailureReason {
    const reason = socket.data.authFailureReason;
    return CHAT_AUTH_FAILURE_REASONS.has(reason as ChatAuthFailureReason)
      ? (reason as ChatAuthFailureReason)
      : 'invalid_token';
  }

  /**
   * 握手被拒时交给客户端的错误（connect_error）。会话暂时无法校验是可重试的服务端
   * 故障，不能和 unauthorized 混为一谈；socket.io 会把 Error.data 原样带到客户端的
   * err.data，status 503 与 REST 同义。
   */
  private handshakeError(socket: Socket): Error {
    if (this.authFailureReason(socket) === 'session_unverifiable') {
      return Object.assign(new Error('service_unavailable'), {
        data: { status: 503 },
      });
    }
    return new Error('unauthorized');
  }

  private observeAuthRejection(socket: Socket, traceId: string): void {
    const reason = this.authFailureReason(socket);
    // 指标每条都记:它基数固定,是「到底发生了多少次」的权威来源。
    this.metrics.observeAuthFailure(reason);
    // 'error' 是服务端内部/配置故障,客户端触发不了,不能采样掉。
    if (reason === 'error') {
      this.logger.warn({
        event: 'ws_auth_rejected',
        stage: 'auth',
        reason,
        traceId,
      });
      return;
    }
    const now = Date.now();
    let window = this.authWarnWindows.get(reason);
    if (!window || window.until <= now) {
      // 上一窗口压掉的条数在这里补报一次 —— 采样可以,静默丢弃不行。
      if (window && window.suppressed > 0) {
        this.logger.warn({
          event: 'ws_auth_rejected_suppressed',
          stage: 'auth',
          reason,
          suppressed: window.suppressed,
          windowMs: ChatGateway.AUTH_WARN_WINDOW_MS,
        });
      }
      window = {
        until: now + ChatGateway.AUTH_WARN_WINDOW_MS,
        emitted: 0,
        suppressed: 0,
      };
      this.authWarnWindows.set(reason, window);
    }
    if (window.emitted >= ChatGateway.AUTH_WARN_PER_WINDOW) {
      window.suppressed += 1;
      return;
    }
    window.emitted += 1;
    this.logger.warn({
      event: 'ws_auth_rejected',
      stage: 'auth',
      reason,
      traceId,
    });
  }

  private rejectAuth(
    socket: Socket,
    reason: Exclude<ChatAuthFailureReason, 'error'>,
  ): null {
    socket.data.authFailureReason = reason;
    return null;
  }

  /**
   * G-04:adapter 让 to(room).emit 跨实例投递。pub 复用命令连接、sub 独立连接,
   * 都由 RedisService 管生命周期;未配 Redis 就保持单实例语义。
   *
   * 配了 Redis 但启动那一刻连不上,必须重试。原来一次拿不到就放弃:进程活着、
   * RedisService 随后自己重连成功,于是**在线注册表是跨实例的、房间广播却仍是
   * 本实例的** —— 别的实例上的用户被判成在线(不推离线通知),消息又跨不过去,
   * 结果是这些人既收不到 socket 消息也收不到推送,直到重启。
   */
  private async attachRedisAdapter(io: Server): Promise<void> {
    if (!this.redisService.isEnabled()) return;
    // 重试**不设次数上限**,只做退避。
    //
    // 上一版封了 10 次 × 5 秒 = 50 秒就永久放弃 —— 而这正是最该坚持的场景:
    // Redis 停机往往不止一分钟,进程却活着,RedisService 随后自己就连上了。
    // 那之后在线注册表是跨实例的、房间广播却仍是本实例的:别的实例上的用户
    // 被判成在线(不推离线通知),消息又跨不过去,这些人既收不到 socket 消息
    // 也收不到推送,直到重启为止。宁可一直退避重试,也不能进入这个状态。
    let delay = ChatGateway.ADAPTER_RETRY_BASE_MS;
    for (;;) {
      const clients = await this.redisService.getAdapterClients();
      if (clients) {
        io.adapter(createAdapter(clients.pub, clients.sub));
        this.logger.log(
          'chat gateway: redis adapter attached (multi-instance)',
        );
        return;
      }
      this.adapterAttempts += 1;
      if (this.adapterAttempts === ChatGateway.ADAPTER_WARN_AFTER_ATTEMPTS) {
        this.logger.error(
          'chat gateway: redis adapter still unavailable; realtime is ' +
            'per-instance until it attaches (cross-instance delivery is lost)',
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
        this.adapterRetryTimer = timer;
      });
      // onModuleDestroy 之后不再重试(io 已销毁)。
      if (this.io === null) return;
      delay = Math.min(delay * 2, ChatGateway.ADAPTER_RETRY_MAX_MS);
    }
  }

  /**
   * 封禁/登出吊销 → 踢掉在线 chat socket(否则旧连接可继续收发到自然断开)。
   *
   * subscribePattern 从不 reject:连接/psubscribe 失败它自己吞掉并返回 false,
   * Redis 没配也返回 false。所以原来挂的 .catch() 是永远走不到的死代码 ——
   * 启动瞬间 Redis 恰好不可用,订阅就永久缺失,被封禁的人直到自己断线为止
   * 都能继续收发。改成认返回值 + 退避重试(照搬 RealtimeService 的做法)。
   */
  /**
   * 隐私设置变更 → 丢掉该用户缓存的「正在输入」开关。
   *
   * 与吊销订阅同样的语义:subscribePattern 从不 reject,失败只是返回 false。
   * 订阅不上时退回 TTL 追平(最坏 30 秒),所以这里不做重试,只记一次。
   */
  private ensurePrivacySubscription(): void {
    if (this.privacySubscribed || !this.redisService.isEnabled()) return;
    void this.redisService
      .subscribePattern(
        PRIVACY_SETTINGS_CHANGED_CHANNEL,
        (_channel, message) => {
          if (typeof message === 'string' && message.length > 0) {
            this.typingPolicyCache.delete(message);
          }
        },
      )
      .then((subscribed) => {
        this.privacySubscribed = subscribed;
        if (!subscribed) {
          this.logger.warn(
            'privacy settings subscription unavailable; typing policy falls back to its TTL',
          );
        }
      });
  }

  private ensureRevocationSubscription(): void {
    if (this.revocationSubscribed || this.revocationRetryTimer) return;
    // Redis 未配置是部署形态(单实例),不是故障:不重试、不刷日志。
    if (!this.redisService.isEnabled()) return;
    void this.redisService
      .subscribePattern(SESSION_REVOCATION_CHANNEL, (_channel, message) => {
        void this.handleRevocation(message).catch((error: unknown) => {
          reportOperationalError(error, {
            component: 'ChatGateway',
            operation: 'handleRevocation',
            kind: 'websocket',
          });
          this.logger.warn({
            event: 'session_revocation_delivery_failed',
            errorType: error instanceof Error ? error.name : typeof error,
          });
        });
      })
      .then((subscribed) => {
        if (subscribed) {
          this.revocationSubscribed = true;
          this.revocationRetryAttempt = 0;
          return;
        }
        this.scheduleRevocationRetry();
      });
  }

  private scheduleRevocationRetry(): void {
    if (this.revocationRetryTimer) return;
    const delay = Math.min(
      ChatGateway.SUBSCRIBE_RETRY_BASE_MS * 2 ** this.revocationRetryAttempt,
      ChatGateway.SUBSCRIBE_RETRY_MAX_MS,
    );
    this.revocationRetryAttempt += 1;
    this.logger.warn(
      `revocation subscribe failed; retrying in ${delay}ms (attempt ${this.revocationRetryAttempt})`,
    );
    this.revocationRetryTimer = setTimeout(() => {
      this.revocationRetryTimer = null;
      this.ensureRevocationSubscription();
      this.ensurePrivacySubscription();
    }, delay);
    // 重试计时器不应拖住进程退出。
    this.revocationRetryTimer.unref?.();
  }

  /**
   * 握手鉴权,两种形态共用 auth.token:
   * - app access token(sub + accountId 均为 string),与 RealtimeGateway.verifyToken
   *   同一判定,再过一次吊销检查;
   * - 临时房访客 chatToken(kind=temp-chat-guest,秘钥 TEMP_CHAT_LINK_SECRET)。
   *
   * 先用「未验签的 kind 声明」分流:分流只决定用哪把钥匙验签,伪造 kind
   * 只会被另一把钥匙拒掉,不构成绕过。
   */
  private async authenticate(socket: Socket): Promise<string | null> {
    const token = (socket.handshake.auth as UntrustedHandshakeAuth | undefined)
      ?.token;
    if (typeof token !== 'string' || token.length === 0) {
      return this.rejectAuth(socket, 'missing_token');
    }
    if (this.claimsGuestKind(token)) {
      return this.authenticateGuest(socket, token);
    }
    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(token);
    } catch {
      return this.rejectAuth(socket, 'invalid_token');
    }
    if (
      typeof payload?.sub !== 'string' ||
      typeof payload?.accountId !== 'string'
    ) {
      return this.rejectAuth(socket, 'invalid_claims');
    }
    // 管理台走 /auth/admin/login 拿的是 ADMIN audience,它同样能过签名校验 ——
    // 而管理台压根没有消息 UI。拆 OpenIM 之前这道闸在 /auth/im-token 里(显式拒
    // ADMIN),自研栈直接复用 app JWT 连 socket,闸随端点一起没了。这是迁移带回来
    // 的能力扩张,不是新需求。REST 侧同源判定见 AppAudienceGuard。
    if (payload.aud !== 'APP') {
      return this.rejectAuth(socket, 'wrong_audience');
    }
    // Redis 不可用时回退查库（SessionVerifier）。库也查不到才判「无法校验」：
    // 不放行可能已吊销的会话，也不把可重试的服务端故障说成未授权 ——
    // 与 REST（503）和 /realtime（close 1013）同一口径。
    const verification = await this.sessionVerifier.verifyWithIdentity(payload);
    if (verification.verdict === 'revoked') {
      return this.rejectAuth(socket, 'revoked');
    }
    if (verification.verdict === 'unavailable') {
      return this.rejectAuth(socket, 'session_unverifiable');
    }
    socket.data.sessionId =
      typeof payload.sid === 'string' ? payload.sid : null;
    socket.data.issuedAtMs = issuedAtMsOf(payload);
    socket.data.familyId = verification.identity?.familyId ?? null;
    socket.data.audience = verification.identity?.audience ?? null;
    socket.data.deviceKey = verification.identity?.deviceKey ?? null;
    socket.data.expMs =
      typeof payload.exp === 'number' ? payload.exp * 1000 : null;
    return payload.sub;
  }

  /**
   * access token 到期即断连。
   *
   * 握手只在连接建立那一刻验一次签,之后 socket 可以活到自然断开为止 ——
   * 不排期断连的话,一条长连接能在 token 过期后继续收发几小时甚至几天,
   * 「让 token 短命」这个前提就不成立了。RealtimeGateway 早就是这么做的
   * (realtime.gateway.ts 的 expiryTimers),chat 侧对齐。
   *
   * App 与访客 JWT 都按 exp 到期断连;临时房生命周期另由服务层检查。
   */
  private scheduleExpiryDisconnect(socket: Socket): void {
    const expMs = socket.data.expMs as number | null | undefined;
    if (typeof expMs !== 'number') return;
    // 先说原因再断开。服务端主动断开的连接 socket.io 客户端不会自动重连,
    // 只收到一个 disconnect 的话 App 分不清「token 过期、刷新后重连」和「被踢」,
    // 于是停在断开状态,直到下一次 REST 请求碰巧触发刷新。engine.io 关闭前会
    // 先把写缓冲刷完,这一帧一定排在断开之前送达。
    const expire = (): void => {
      socket.emit(CHAT_EVENTS.sessionExpired, { reason: 'token_expired' });
      socket.disconnect(true);
    };
    const ttl = expMs - Date.now();
    if (ttl <= 0) {
      expire();
      return;
    }
    const timer = setTimeout(() => {
      this.expiryTimers.delete(socket);
      expire();
    }, ttl);
    timer.unref?.();
    this.expiryTimers.set(socket, timer);
  }

  /** 不验签地读一下 kind,仅用于分流到对应的验签分支。 */
  private claimsGuestKind(token: string): boolean {
    try {
      const decoded: unknown = this.jwtService.decode(token);
      return (
        typeof decoded === 'object' &&
        decoded !== null &&
        (decoded as Record<string, unknown>).kind === TEMP_CHAT_GUEST_TOKEN_KIND
      );
    } catch {
      return false;
    }
  }

  /**
   * 访客握手:TEMP_CHAT_LINK_SECRET 验签 + 房间仍 ACTIVE 未过期 + 座位未离座。
   * 三道都过才放行,并把会话 id 钉在 socket.data 上 —— handleConnection 只让
   * 访客进这一个会话房,拿不到 listConversationIds 的全量会话。
   * 访客没有 app 会话,吊销广播按 sessionId/issuedAtMs 判定天然不命中它;
   * 房间结束/清退走 TempChatService 的 disconnectUser。
   */
  private async authenticateGuest(
    socket: Socket,
    token: string,
  ): Promise<string | null> {
    const secret = this.configService.get<string>('TEMP_CHAT_LINK_SECRET');
    if (!secret) {
      this.logger.warn('TEMP_CHAT_LINK_SECRET 未配置,访客握手一律拒绝');
      return this.rejectAuth(socket, 'guest_secret_missing');
    }
    let payload: GuestChatTokenPayload & { exp?: number };
    try {
      payload = this.jwtService.verify<GuestChatTokenPayload>(token, {
        secret,
      });
    } catch {
      return this.rejectAuth(socket, 'guest_invalid_token');
    }
    if (
      payload?.kind !== TEMP_CHAT_GUEST_TOKEN_KIND ||
      typeof payload.guestId !== 'string' ||
      typeof payload.tcId !== 'string' ||
      typeof payload.conversationId !== 'string'
    ) {
      return this.rejectAuth(socket, 'guest_invalid_claims');
    }
    if (!(await this.chatService.getActiveTempChat(payload.tcId))) {
      return this.rejectAuth(socket, 'guest_inactive');
    }
    if (
      !(await this.chatService.hasSeat(payload.conversationId, payload.guestId))
    )
      return this.rejectAuth(socket, 'guest_no_seat');
    socket.data.expMs =
      typeof payload.exp === 'number' ? payload.exp * 1000 : null;
    socket.data.guestConversationId = payload.conversationId;
    socket.data.sessionId = null;
    socket.data.issuedAtMs = null;
    return payload.guestId;
  }

  /** 与 RealtimeGateway 同源的吊销语义:user 级按签发时间比对,session 级按 sid。 */
  private async handleRevocation(message: string): Promise<void> {
    const io = this.io;
    if (!io) return;
    const broadcast = parseSessionRevocationBroadcast(message);
    if (!broadcast) return;
    const lease =
      broadcast.kind === 'scope'
        ? this.scopeRevocationFence.begin(broadcast)
        : null;
    try {
      // Include registered pending connections as well as admitted local sockets;
      // namespace-middleware connections are fenced by the final verifier.
      const admitted = await io.local.fetchSockets();
      const pending =
        broadcast.kind === 'session'
          ? [...this.connectionsByUser.values()].flatMap((connections) => [
              ...connections,
            ])
          : [...(this.connectionsByUser.get(broadcast.userId) ?? [])];
      const sockets = [...new Set([...admitted, ...pending])];
      const revoked = sockets.filter((socket) => {
        const data = socket.data as {
          userId?: string;
          sessionId?: string | null;
          issuedAtMs?: number | null;
          familyId?: string | null;
          audience?: 'APP' | 'ADMIN' | null;
          deviceKey?: string | null;
        };
        if (broadcast.kind !== 'session' && data.userId !== broadcast.userId) {
          return false;
        }
        return this.revocationMatchesSocket(broadcast, data);
      });
      if (revoked.length === 0) return;
      if (broadcast.kind === 'scope') {
        if (!lease?.isLatest()) return;
        if (!(await this.isCurrentScopeRevocation(broadcast))) return;
        // The durable lookup may have started before a newer broadcast reached
        // this process. Recheck the synchronous high-water mark after await.
        if (!lease.isLatest()) return;
      }
      for (const socket of revoked) socket.disconnect(true);
    } finally {
      lease?.release();
    }
  }

  private async isCurrentScopeRevocation(
    broadcast: Extract<SessionRevocationBroadcast, { kind: 'scope' }>,
  ): Promise<boolean> {
    try {
      const current = await this.prisma.sessionScopeGeneration.findUnique({
        where: {
          userId_scope_scopeKey: {
            userId: broadcast.userId,
            scope: broadcast.scope,
            scopeKey: broadcast.scopeKey,
          },
        },
        select: { generation: true, exemptFamilyId: true },
      });
      return (
        current?.generation === broadcast.generation &&
        current.exemptFamilyId === broadcast.exemptFamilyId
      );
    } catch (error) {
      this.logger.warn({
        event: 'scope_revocation_freshness_check_failed',
        scope: broadcast.scope,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return true;
    }
  }

  private revocationMatchesSocket(
    broadcast: SessionRevocationBroadcast,
    data: {
      sessionId?: string | null;
      issuedAtMs?: number | null;
      familyId?: string | null;
      audience?: 'APP' | 'ADMIN' | null;
      deviceKey?: string | null;
    },
  ): boolean {
    if (broadcast.kind === 'user') {
      return (
        data.issuedAtMs == null || data.issuedAtMs <= broadcast.revokedAtMs
      );
    }
    if (broadcast.kind === 'session') {
      return data.sessionId === broadcast.sessionId;
    }
    if (data.familyId === broadcast.exemptFamilyId) return false;
    switch (broadcast.scope) {
      case 'ACCOUNT':
        return true;
      case 'AUDIENCE':
        return data.audience === broadcast.scopeKey;
      case 'DEVICE':
        return data.deviceKey === broadcast.scopeKey;
      case 'FAMILY':
        return data.familyId === broadcast.scopeKey;
    }
  }

  private async handleConnection(socket: Socket): Promise<void> {
    const traceId = this.connectionTraceId(socket);
    const userId = socket.data.userId as string;
    const guestConversationId =
      typeof socket.data.guestConversationId === 'string'
        ? socket.data.guestConversationId
        : null;

    if (!this.claimConnectionSlot(userId, socket)) {
      this.metrics.observeConnectionRejected('per_user_limit');
      this.logger.warn({
        event: 'ws_connection_rejected',
        stage: 'admission',
        reason: 'per_user_limit',
        traceId,
      });
      socket.disconnect(true);
      return;
    }
    // opened 必须与 disconnect 监听器的 closed 配对,且**先于**它注册:反过来的话
    // presence 注册期间断开、或全局上限拒绝,都会在没有 opened 的情况下触发一次
    // closed —— chat_connections_active 这个 Gauge 会一路 dec 成负数。
    this.metrics.observeConnectionOpened(this.connectionsByUser.size);

    // 监听必须**同步**注册,在任何 await 之前。全局 presence 注册和入房都可能被
    // Redis/数据库拖慢；这段窗口里的首条消息要等 ready 后处理,不能被 Socket.IO
    // 当成无人监听的事件直接丢掉。
    let admissionState: 'pending' | 'ready' | 'failed' = 'pending';
    /**
     * 关闭日志用的「曾经就绪过吗」。不能拿 admissionState 判断:disconnect
     * 处理器第一件事就是 failAdmission(),到打日志时它必然是 'failed'。
     */
    let reachedReady = false;
    const preReadyQueue: Array<() => Promise<void>> = [];
    let drainingPreReadyQueue = false;
    let conversationIds: string[] = [];
    // 上下线广播只发往这些会话房:群房间不播。在线状态只在单聊头部和资料页用
    // (资料页打开时另查一次),每次上下线都向全部群房间广播,千人在线的群就是
    // 在线人数平方级的帧数。群房间照常入房,消息/输入状态不受影响。
    let presenceConversationIds: string[] = [];
    // 上下线广播要剔掉互相拉黑的人 —— 座位还在,不剔就等于换个通道继续推送。
    let blockedPeers: string[] = [];
    // 本人的「显示在线时间」开关:关着就不广播上线(下线那侧现读,见 announceOffline)。
    let presenceVisible = true;

    const failAdmission = (): void => {
      admissionState = 'failed';
      preReadyQueue.length = 0;
    };
    const drainPreReadyQueue = async (): Promise<void> => {
      if (drainingPreReadyQueue || admissionState !== 'ready') return;
      drainingPreReadyQueue = true;
      try {
        while (admissionState === 'ready' && preReadyQueue.length > 0) {
          const run = preReadyQueue.shift();
          if (!run) continue;
          // 单条排队事件失败不能带走整条队列。让它抛出去会中止 drain,而
          // admissionState 仍是 ready —— 之后的新事件直接走即时分支,没人再回来
          // 排空剩下的积压:那些消息既不执行也不回 ack,在客户端看就是凭空消失。
          // 各 handler 内部已各自回过错误 ack,这里只兜住漏到外面的 rejection
          // (限流器的 tryAcquire 就在各自的 try 之外)。
          try {
            await run();
          } catch (error) {
            this.logger.warn(
              `pre-ready event failed for user ${userId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      } finally {
        drainingPreReadyQueue = false;
      }
    };
    const whenReady = (run: () => Promise<void>): boolean => {
      if (
        admissionState === 'ready' &&
        !drainingPreReadyQueue &&
        preReadyQueue.length === 0
      ) {
        void run();
        return true;
      }
      if (admissionState === 'failed') return false;
      if (preReadyQueue.length >= ChatGateway.MAX_PRE_READY_EVENTS) {
        // 就绪之后队列存在的唯一理由是保序 —— 排空一开始,后到的事件就得排在
        // 积压后面,否则先发的消息会后落库。这时队满只说明 drain 慢(数据库/
        // Redis 抖动),不说明客户端在洪泛:各 handler 自己有限流器兜着。
        //
        // 所以这里只拒这一条(调用方会回 RateLimited ack),不再 failAdmission ——
        // 那会连同已受理的 64 条一起丢掉,还把一条早就连好的会话直接断开,
        // 把一次延迟事件放大成连接故障,并记成 pre_ready_overflow。
        if (admissionState === 'ready') {
          this.metrics.observeConnectionRejected('drain_backlog_overflow');
          return false;
        }
        // 准入期:还没连上就把队列打满,是洪泛而不是抢发,按原样断连。
        failAdmission();
        this.metrics.observeConnectionRejected('pre_ready_overflow');
        socket.disconnect(true);
        return false;
      }
      preReadyQueue.push(run);
      if (admissionState === 'ready') void drainPreReadyQueue();
      return true;
    };

    socket.on(
      CHAT_EVENTS.send,
      (payload: ChatSendPayload, ack?: AckFn<ChatSendAck>) => {
        if (!whenReady(() => this.handleSend(socket, userId, payload, ack))) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      },
    );
    socket.on(
      CHAT_EVENTS.read,
      (payload: ChatReadPayload, ack?: AckFn<ChatReadAck>) => {
        if (!whenReady(() => this.handleRead(socket, userId, payload, ack))) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      },
    );
    socket.on(CHAT_EVENTS.typing, (payload: ChatTypingPayload) => {
      whenReady(() => this.handleTyping(socket, userId, payload));
    });
    socket.on(
      CHAT_EVENTS.revoke,
      (payload: ChatRevokePayload, ack?: AckFn<ChatReadAck>) => {
        if (!whenReady(() => this.handleRevoke(userId, payload, ack))) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      },
    );
    socket.on(CHAT_EVENTS.delivered, (payload: ChatDeliveredPayload) => {
      whenReady(() => this.handleDelivered(userId, payload));
    });
    socket.on(
      CHAT_EVENTS.reaction,
      (payload: ChatReactionPayload, ack?: AckFn<ChatReadAck>) => {
        if (!whenReady(() => this.handleReaction(userId, payload, ack))) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      },
    );
    socket.on(
      CHAT_EVENTS.edit,
      (payload: ChatEditPayload, ack?: AckFn<ChatReadAck>) => {
        if (!whenReady(() => this.handleEdit(userId, payload, ack))) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      },
    );
    const onAppState =
      (background: boolean) =>
      (payload?: unknown, maybeAck?: AckFn<ChatReadAck>): void => {
        // 客户端不带载荷直接传 ack 时,ack 落在第一个参数上。
        const ack =
          typeof payload === 'function'
            ? (payload as AckFn<ChatReadAck>)
            : maybeAck;
        if (
          !whenReady(() => this.handleAppState(socket, userId, background, ack))
        ) {
          this.ackOnce(ack)(
            this.ackError(ChatErrorCode.RateLimited, '连接初始化请求过多'),
          );
        }
      };
    socket.on(CHAT_EVENTS.background, onAppState(true));
    socket.on(CHAT_EVENTS.foreground, onAppState(false));
    socket.on(
      CHAT_EVENTS.presence,
      (
        payload: ChatPresenceQuery,
        ack?: AckFn<
          Record<string, boolean | ChatPresenceDetail | null> | ChatAckError
        >,
      ) => {
        if (!whenReady(() => this.handlePresenceQuery(socket, payload, ack))) {
          if (typeof ack === 'function') ack({});
        }
      },
    );
    socket.on('disconnect', (reason: string) => {
      failAdmission();
      this.releaseConnectionSlot(userId, socket);
      void this.presence.socketDisconnected(userId, socket.id);
      this.metrics.observeConnectionClosed(this.connectionsByUser.size);
      const timer = this.expiryTimers.get(socket);
      if (timer) {
        clearTimeout(timer);
        this.expiryTimers.delete(socket);
      }
      // 限流窗口按用户保留:直接清掉等于「断开重连即重置配额」。
      this.sendLimiter.pruneExpired(userId);
      this.readLimiter.pruneExpired(userId);
      this.typingLimiter.pruneExpired(userId);
      this.presenceLimiter.pruneExpired(userId);
      if (!this.connectionsByUser.has(userId)) {
        this.typingPolicyCache.delete(userId);
      }
      this.revokeLimiter.pruneExpired(userId);
      this.deliveredLimiter.pruneExpired(userId);
      this.reactionLimiter.pruneExpired(userId);
      this.editLimiter.pruneExpired(userId);
      this.logger.log({
        event: 'ws_connection_closed',
        // 这个监听器在全局配额校验和入房之前就装上了:被 per_user_limit 拒掉、
        // pre-ready 队列溢出或入房失败的 socket 一样会走到这里。一律记成
        // 'ready' 会让被拒的连接在生命周期分析里显示成「成功接纳后才断开」,
        // 从而把接纳成功率算高。
        stage: reachedReady ? 'ready' : 'pre_ready',
        reason: boundedDisconnectReason(reason),
        traceId,
      });
      // 末个 socket 断开 = 用户下线:记一笔最近在线,再广播到其会话房(尽力而为)。
      // announceOffline 自己兜住全部失败 —— 这是 fire-and-forget,漏一次 reject
      // 就是未捕获 rejection,Node 直接终止进程(实测 Redis 抖一下 + 有人断开
      // WebSocket 就能把整个后端打死)。
      void this.announceOffline(
        userId,
        presenceConversationIds,
        blockedPeers,
        guestConversationId !== null,
      );
    });

    // G-04:上限还要按**全局**计一遍 —— 本实例的 Map 在多实例下会放大成 10×N。
    // 租约 id 用 socket.id:断开时按它精确摘除,不会误伤同一用户在别处
    // 那条活着的连接(共享标量 DECR 会)。
    // 这台设备登记的推送 token:它正开着 App 时,推送只跳过它(按设备,不按人)。
    // 网页版没有 Expo token,改登记会话的设备标识,跳过这台设备的 Web Push。
    const deviceKey: unknown = socket.data.deviceKey;
    const pushToken =
      this.handshakePushToken(socket) ??
      (typeof deviceKey === 'string'
        ? foregroundDeviceMarker(deviceKey)
        : null);
    socket.data.pushToken = pushToken;
    const globalCount = await this.presence.registerSocket(
      userId,
      socket.id,
      pushToken,
    );
    // presence 注册期间断开时,上面的监听器先清理一次；await 返回后再清一次,
    // 覆盖“删除先于注册落地”的时序,避免留下跨实例在线脏数据。
    if (socket.disconnected) {
      void this.presence.socketDisconnected(userId, socket.id);
      this.releaseConnectionSlot(userId, socket);
      return;
    }
    if (
      globalCount !== null &&
      globalCount > ChatGateway.MAX_SOCKETS_PER_USER
    ) {
      this.logger.warn({
        event: 'ws_connection_rejected',
        stage: 'admission',
        reason: 'per_user_limit',
        traceId,
      });
      this.metrics.observeConnectionRejected('per_user_limit');
      void this.presence.socketDisconnected(userId, socket.id);
      this.releaseConnectionSlot(userId, socket);
      failAdmission();
      socket.disconnect(true);
      return;
    }
    // Socket.IO does not expose namespace-middleware sockets through the
    // adapter. Once handleConnection starts the socket is visible to broadcast
    // scans; this second verifier closes the pre-connect race before room
    // membership or queued business events can become active. Presence is a
    // pending connection slot here, matching RealtimeGateway's admission fence.
    if (!guestConversationId) {
      const finalVerdict = await this.sessionVerifier.verify({
        sub: userId,
        sid:
          typeof socket.data.sessionId === 'string'
            ? socket.data.sessionId
            : undefined,
        issuedAtMs:
          typeof socket.data.issuedAtMs === 'number'
            ? socket.data.issuedAtMs
            : undefined,
      });
      if (socket.disconnected) return;
      if (finalVerdict !== 'active') {
        failAdmission();
        socket.data.authFailureReason =
          finalVerdict === 'revoked' ? 'revoked' : 'session_unverifiable';
        this.observeAuthRejection(socket, traceId);
        if (finalVerdict === 'unavailable') {
          // A transport failure is reconnectable. Socket.IO treats an explicit
          // server namespace disconnect as terminal, which would turn a brief
          // verifier outage into a connection that never retries.
          socket.conn.close();
        } else {
          socket.disconnect(true);
        }
        return;
      }
    }
    this.scheduleExpiryDisconnect(socket);
    // 在后台建立的连接(安卓后台重连、iOS 后台唤醒)一开始就按后台登记。等连上
    // 之后客户端再补发 chat:background 的话,中间这一段它会被当成收得到、不推送。
    if (this.handshakeAppState(socket) === 'background') {
      void this.applyAppState(socket, userId, true);
    }

    try {
      if (guestConversationId) {
        conversationIds = [guestConversationId];
        presenceConversationIds = [guestConversationId];
      } else {
        let seats: Awaited<ReturnType<ChatService['listConversationSeats']>> =
          [];
        [seats, blockedPeers, presenceVisible] = await Promise.all([
          this.chatService.listConversationSeats(userId),
          this.chatService.listBlockedCounterparties(userId),
          this.chatService.isPresenceVisible(userId),
        ]);
        conversationIds = seats.map((seat) => seat.conversationId);
        presenceConversationIds = seats
          .filter((seat) => seat.type !== 'GROUP')
          .map((seat) => seat.conversationId);
      }
      if (socket.disconnected) return;
      await socket.join(userRoom(userId));
      // 访客只进个人房:消息/编辑按在座成员逐个个人房投递,照样送得到;会话房里的
      // 已读、正在输入、在线状态、表情、撤回广播都带着房主真实 userId,访客页一个都
      // 不消费,进房只会把房主账号 UUID 与在线规律交给匿名访客。
      if (!guestConversationId && !socket.disconnected) {
        await socket.join(conversationIds.map(conversationRoom));
      }
    } catch (error) {
      // 房间加入失败的连接是"在线但收不到任何推送"的哑连接,直接断开让客户端重连。
      reportOperationalError(error, {
        component: 'ChatGateway',
        operation: 'joinRooms',
        kind: 'websocket',
      });
      this.logger.error({
        event: 'ws_connection_rejected',
        stage: 'room_join',
        reason: 'join_failed',
        traceId,
      });
      this.metrics.observeConnectionRejected('join_failed');
      failAdmission();
      socket.disconnect(true);
      return;
    }
    if (socket.disconnected) return;
    this.admission.authenticate(socket.conn);
    admissionState = 'ready';
    reachedReady = true;
    this.logger.log({
      event: 'ws_connection_ready',
      stage: 'ready',
      transport: boundedTransportName(socket.conn?.transport?.name),
      traceId,
    });
    void drainPreReadyQueue();
    // 会话房派生完成 → 挂进跨实例在线集合(推送分流/在线判定的数据源)。
    void this.presence.registerConversations(userId, conversationIds);
    // 「最近在线」从这一刻起算;访客不是 User 行,没有可记的地方。
    if (!guestConversationId) void this.chatService.touchLastOnline(userId);

    // 上线广播到其会话房(多设备重复连入时会重复广播 online=true,幂等无害)。
    // 关了「显示在线时间」的人不广播 —— 查询侧(filterVisiblePresenceTargets)
    // 已经把他摘掉了,广播侧再推就是换个通道把同一份信息送出去。
    if (presenceVisible) {
      this.observeBroadcast('presence', () =>
        this.broadcast.emitPresence(
          presenceConversationIds,
          { userId, online: true },
          blockedPeers,
        ),
      );
    }
  }

  /**
   * 末个连接断开后的收尾:先落一笔 lastOnline(「N 分钟前在线」的数据源),
   * 再按本人此刻的「显示在线时间」决定要不要广播下线。开关现读现用而不是连接
   * 时缓存:多实例下隐私 PATCH 落在哪个实例与这条 socket 无关,缓存会读到旧值。
   *
   * 全部失败都收在这里:调用方是 fire-and-forget。
   */
  private async announceOffline(
    userId: string,
    conversationIds: string[],
    excludeUserIds: string[],
    isGuest: boolean,
  ): Promise<void> {
    try {
      if (await this.broadcast.isUserOnline(userId)) return;
      const lastSeenAt = new Date();
      if (!isGuest) {
        await this.chatService.touchLastOnline(userId, lastSeenAt);
        if (!(await this.chatService.isPresenceVisible(userId))) return;
      }
      this.observeBroadcast('presence', () =>
        this.broadcast.emitPresence(
          conversationIds,
          {
            userId,
            online: false,
            // 访客没有 User 行,上面也就没落库 —— 带一个此刻的时间戳会让客户端
            // 渲染出看着像真的「刚刚在线」,而下一次查询拿到的是 null。
            lastSeenAt: isGuest ? null : lastSeenAt.toISOString(),
          },
          excludeUserIds,
        ),
      );
    } catch (error) {
      reportOperationalError(error, {
        component: 'ChatGateway',
        operation: 'presenceOnDisconnect',
        kind: 'websocket',
      });
    }
  }

  /**
   * 单用户并发连接上限。
   *
   * 限流改成按 userId 计数之后,单条连接吃不满配额了;但一个账号仍然可以开
   * 几百条 socket 摊薄每条的成本,并且每条都占着内存与房间订阅。多设备是正当
   * 需求,所以不是限 1,而是给一个宽松但有界的上限。
   */
  private claimConnectionSlot(userId: string, socket: Socket): boolean {
    const sockets = this.connectionsByUser.get(userId) ?? new Set<Socket>();
    if (sockets.size >= ChatGateway.MAX_SOCKETS_PER_USER) return false;
    sockets.add(socket);
    this.connectionsByUser.set(userId, sockets);
    return true;
  }

  private releaseConnectionSlot(userId: string, socket: Socket): void {
    const sockets = this.connectionsByUser.get(userId);
    if (!sockets) return;
    sockets.delete(socket);
    if (sockets.size === 0) this.connectionsByUser.delete(userId);
  }

  /**
   * 在线状态查询:一次最多 50 个 userId。ack 回 {userId: online};带 detail=true
   * 的新客户端回 {userId: {online, lastSeenAt}} —— 旧客户端只认 boolean,直接换
   * 形状会让它们的在线点全灭,所以按请求方声明分两种形状。
   */
  private async handlePresenceQuery(
    socket: Socket,
    payload: ChatPresenceQuery,
    ack?: AckFn<
      Record<string, boolean | ChatPresenceDetail | null> | ChatAckError
    >,
  ): Promise<void> {
    if (typeof ack !== 'function') return;
    // 访客凭证(临时房 chatToken)只该看得见自己那间房。在线状态说的是 App 用户之间
    // 「同处在座会话」的关系,访客页也从不发这个事件 —— 按 socket 身份在入口拒掉:
    // 不进限流、不查可见性、不碰在线注册表。
    if (typeof socket.data.guestConversationId === 'string') {
      this.metrics.observeEvent('presence', 'failure');
      ack(this.ackError(ChatErrorCode.InvalidPayload, '访客不能查询在线状态'));
      return;
    }
    const startedAt = process.hrtime.bigint();
    const userId = socket.data.userId as string;
    try {
      if (!(await this.presenceLimiter.tryAcquire(userId))) {
        this.metrics.observeEvent('presence', 'rate_limited');
        ack({});
        return;
      }
      const requested = Array.isArray(payload?.userIds)
        ? payload.userIds.filter((id) => typeof id === 'string').slice(0, 50)
        : [];
      if (requested.length === 0) {
        this.metrics.observeEvent('presence', 'success');
        ack({});
        return;
      }
      // 收窄到「与请求方同处在座会话」的用户。不过滤的话,任何登录账号都能
      // 拿任意 UUID(API 里到处都在返回)持续轮询别人的在线状态 —— 陌生人、
      // 被拉黑的人都能被长期追踪。上下线广播本身就只发到会话房,查询也对齐。
      // 依赖失败必须收在这里:监听侧是 void this.handlePresenceQuery(...),抛出去
      // 只会变成一条 unhandled rejection,而客户端的 ack 永远等不到 —— 界面上就是
      // 在线状态一直转圈。handleSend / handleRead 都已各自兜住,presence 是漏网的那个。
      const visible = await this.chatService.filterVisiblePresenceTargets(
        userId,
        requested,
      );
      const entries = await Promise.all(
        [...visible].map(
          async (id) => [id, await this.broadcast.isUserOnline(id)] as const,
        ),
      );
      if (payload?.detail !== true) {
        ack(Object.fromEntries(entries));
        this.metrics.observeEvent('presence', 'success');
        return;
      }
      // 只查离线那几位的最近在线;在线的人 lastSeenAt 恒为 null。
      const lastSeen = await this.chatService.getLastSeenAt(
        entries.filter(([, online]) => !online).map(([id]) => id),
      );
      const visibleDetail = new Map(
        entries.map(([id, online]) => [
          id,
          { online, lastSeenAt: online ? null : (lastSeen.get(id) ?? null) },
        ]),
      );
      // 为每个**被请求**的 id 都给条目:不可见的显式回 null。省略的话客户端分不清
      // 「对方关掉了显示在线时间」和「这次没答上来」,旧状态会一直挂着。
      ack(
        Object.fromEntries(
          requested.map((id) => [id, visibleDetail.get(id) ?? null]),
        ),
      );
      this.metrics.observeEvent('presence', 'success');
    } catch (error) {
      this.metrics.observeEvent('presence', 'failure');
      reportOperationalError(error, {
        component: 'ChatGateway',
        operation: 'presence',
        kind: 'websocket',
      });
      // 只记会话与用户 id,不带 requested 列表(那是一串他人 UUID)。
      this.logger.warn(
        `presence query failed user=${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      ack({});
    } finally {
      this.metrics.observeAckDuration(
        'presence',
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
  }

  private async handleSend(
    socket: Socket,
    userId: string,
    payload: ChatSendPayload,
    ack?: AckFn<ChatSendAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    // 放在逐用户限流之前:过载时连那一次 Redis 往返也省掉。错误码沿用限流那个 ——
    // 客户端对它的处理正是这里要的(提示稍后再试、不上报),不值得为此新增一个码。
    if (this.sendsInFlight >= CHAT_SEND_MAX_IN_FLIGHT) {
      this.metrics.observeEvent('send', 'overloaded');
      reply(this.ackError(ChatErrorCode.RateLimited, '服务繁忙,请稍后再试'));
      return;
    }
    this.sendsInFlight += 1;
    const startedAt = process.hrtime.bigint();
    try {
      if (!(await this.sendLimiter.tryAcquire(userId))) {
        this.metrics.observeEvent('send', 'rate_limited');
        reply(this.ackError(ChatErrorCode.RateLimited, '发送太频繁'));
        return;
      }
      // 访客只能发 text/image/video:卡片类是指针,一张自铸的 note-card 就能顺着
      // guest/messages/:id/note 读任意笔记。按 socket 身份收口,不靠 service 的
      // 通用类型白名单(它对所有发送者一视同仁)。
      if (
        typeof socket.data.guestConversationId === 'string' &&
        !GUEST_CLIENT_TYPE_SET.has(payload?.type)
      ) {
        this.metrics.observeEvent('send', 'failure');
        reply(
          this.ackError(ChatErrorCode.InvalidPayload, '访客不能发送该类型消息'),
        );
        return;
      }
      const result = await this.chatService.sendMessage(userId, payload);
      this.metrics.observeEvent('send', 'success');
      reply({
        ok: true,
        messageId: result.message.id,
        height: result.message.height,
        d: result.message.d ?? payload.d,
      });
      // 幂等复用(断线重发撞库)不再广播,首次投递时房间里已经收到过了。
      if (!result.reused) {
        // 离线成员推送:best-effort,不阻塞发送方 ack 路径。
        void this.chatPush.onMessageBroadcast(result.message);
        try {
          await this.observeAsyncBroadcast('message', () =>
            this.broadcast.emitMessage(result.message),
          );
        } catch (error) {
          // 消息已提交且 ack 已成功；授权收件人查询失败时实时投递安全地
          // fail closed，但不能连带跳过 push 或 durable support job。
          // 与下面的 edit 分支同一条口径：只记错误类名。这里的 error 来自
          // Prisma 或 socket.io adapter，message 里常带查询片段、参数值和
          // 连接串。conversationId 足够定位到会话。
          this.logger.warn(
            `message realtime broadcast failed conversation=${
              result.message.conversationId
            } (${error instanceof Error ? error.name : 'unknown error'})`,
          );
        }
        // 群关键词自动回复:在原消息广播之后再发,回复排在它后面。礼貌消息,丢了不补。
        void this.groupAutoMessages
          .replyToKeyword(result.message)
          .catch((error: unknown) =>
            this.logger.warn({
              event: 'group_auto_reply_failed',
              category: 'PROCESSING_FAILED',
              errorName: error instanceof Error ? error.name : 'unknown error',
            }),
          );
      }
      this.kickSendJobs(result.message.id, result.enqueuedJobs);
    } catch (error) {
      this.metrics.observeEvent('send', 'failure');
      reply(this.toAckError(error, 'send'));
    } finally {
      this.sendsInFlight -= 1;
      this.metrics.observeAckDuration(
        'send',
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
  }

  /**
   * 原消息和 durable job 已在同一事务提交。这里做低延迟 kick；若本次进程恰好
   * 退出或数据库短暂失败，processor 的定时扫描会继续补消费。
   *
   * 只 kick 这次真正入队的任务(sendMessage 带回任务 id)。原来每条消息(含群
   * 消息)都无条件按消息 id 各查一次两张任务表,绝大多数必然落空。
   * enqueuedJobs 为 null 表示幂等重发、不知道首次发送有没有入队:仍按消息 id 兜底
   * 查一次 —— 首次发送若恰好在提交与 kick 之间宕机,重发能立刻补上,不必等扫描。
   */
  private kickSendJobs(messageId: string, jobs: EnqueuedSendJobs | null): void {
    const onRechargeKickFailed = (error: unknown) =>
      this.logger.warn(
        `support recharge immediate kick failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    const onAutoReplyKickFailed = () =>
      this.logger.warn({
        event: 'direct_auto_reply_immediate_kick_failed',
        category: 'PROCESSING_FAILED',
      });
    if (jobs === null) {
      void this.supportRecharge
        .processMessage(messageId)
        .catch(onRechargeKickFailed);
      void this.directAutoReply
        .processMessage(messageId)
        .catch(onAutoReplyKickFailed);
      return;
    }
    if (jobs.supportRechargeJobId) {
      void this.supportRecharge
        .processEnqueuedJob(jobs.supportRechargeJobId)
        .catch(onRechargeKickFailed);
    }
    if (jobs.directAutoReplyJobId) {
      void this.directAutoReply
        .processEnqueuedJob(jobs.directAutoReplyJobId)
        .catch(onAutoReplyKickFailed);
    }
  }

  private async handleRead(
    socket: Socket,
    userId: string,
    payload: ChatReadPayload,
    ack?: AckFn<ChatReadAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    const startedAt = process.hrtime.bigint();
    try {
      if (!(await this.readLimiter.tryAcquire(userId))) {
        this.metrics.observeEvent('read', 'rate_limited');
        reply(this.ackError(ChatErrorCode.RateLimited));
        return;
      }
      const conversationId = payload?.conversationId;
      const height = Number(payload?.height);
      // 与 revoke/reaction/delivered 同款前置校验:非字符串原样进 Prisma 会变成
      // PrismaClientValidationError → 500 分支 + 每条事件一次 Sentry 上报。
      if (typeof conversationId !== 'string' || conversationId.length === 0) {
        this.metrics.observeEvent('read', 'failure');
        reply(this.ackError(ChatErrorCode.InvalidPayload));
        return;
      }
      const result = await this.chatService.markRead(
        userId,
        conversationId,
        height,
      );
      this.metrics.observeEvent('read', 'success');
      reply({ ok: true });
      if (result.advanced) {
        // 播落库后的高度,不是客户端报的那个 —— 后者可能被钳过。
        // 群聊只同步读者自己的其它设备,见 emitRead。
        this.observeBroadcast('read', () =>
          this.broadcast.emitRead(
            { conversationId, userId, height: result.height },
            { readerOnly: result.conversationType === 'GROUP' },
          ),
        );
      }
    } catch (error) {
      this.metrics.observeEvent('read', 'failure');
      reply(this.toAckError(error, 'read'));
    } finally {
      this.metrics.observeAckDuration(
        'read',
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
  }

  /** G-07 送达:无 ack 尽力而为(丢了影响小,下一条消息会再报更高水位)。 */
  private async handleDelivered(
    userId: string,
    payload: ChatDeliveredPayload,
  ): Promise<void> {
    if (!(await this.deliveredLimiter.tryAcquire(userId))) return;
    try {
      const conversationId = payload?.conversationId;
      const height = Number(payload?.height);
      if (typeof conversationId !== 'string' || conversationId.length === 0) {
        return;
      }
      const result = await this.chatService.markDelivered(
        userId,
        conversationId,
        height,
      );
      if (result.advanced) {
        this.broadcast.emitDelivered({
          conversationId,
          userId,
          height: result.height,
        });
      }
    } catch (error) {
      this.logger.debug(
        `delivered report dropped user=${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** G-07 表情回应:白名单与成员校验在 service;无变化不广播(幂等重放静默)。 */
  private async handleReaction(
    userId: string,
    payload: ChatReactionPayload,
    ack?: AckFn<ChatReadAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    if (!(await this.reactionLimiter.tryAcquire(userId))) {
      reply(this.ackError(ChatErrorCode.RateLimited));
      return;
    }
    try {
      const { conversationId, messageId, emoji, op } = payload ?? {};
      if (
        typeof conversationId !== 'string' ||
        typeof messageId !== 'string' ||
        typeof emoji !== 'string' ||
        (op !== 'add' && op !== 'remove')
      ) {
        reply(this.ackError(ChatErrorCode.InvalidPayload));
        return;
      }
      const result = await this.chatService.toggleReaction(
        userId,
        conversationId,
        messageId,
        emoji,
        op,
      );
      reply({ ok: true });
      if (result.changed && result.revision !== null) {
        this.broadcast.emitReaction({
          conversationId,
          messageId,
          emoji,
          op,
          userId,
          revision: result.revision,
        });
      }
    } catch (error) {
      reply(this.toAckError(error, 'reaction'));
    }
  }

  /** G-07 编辑:authz/窗口/敏感词在 service;成功即广播新 content。 */
  private async handleEdit(
    userId: string,
    payload: ChatEditPayload,
    ack?: AckFn<ChatReadAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    if (!(await this.editLimiter.tryAcquire(userId))) {
      reply(this.ackError(ChatErrorCode.RateLimited));
      return;
    }
    try {
      const conversationId = payload?.conversationId;
      const messageId = payload?.messageId;
      if (typeof conversationId !== 'string' || typeof messageId !== 'string') {
        reply(this.ackError(ChatErrorCode.InvalidPayload));
        return;
      }
      const dto = await this.chatService.editMessage(
        userId,
        conversationId,
        messageId,
        payload?.content,
      );
      reply({ ok: true });
      try {
        await this.broadcast.emitEdit({
          conversationId,
          messageId,
          height: dto.height,
          content: dto.content,
          editedAt: dto.editedAt ?? new Date().toISOString(),
          revision: dto.revision,
        });
      } catch (error) {
        // 编辑已经提交且 ack 已成功。授权查询/投递失败时安全地不广播，
        // 也不把可能含 adapter/DB 细节的错误正文写入日志。
        this.logger.warn(
          `edit realtime broadcast failed after commit (${error instanceof Error ? error.name : 'unknown error'})`,
        );
      }
    } catch (error) {
      reply(this.toAckError(error, 'edit'));
    }
  }

  /** G-02 撤回:权限与广播都在 service 内收口,这里只做限流与 ack。 */
  private async handleRevoke(
    userId: string,
    payload: ChatRevokePayload,
    ack?: AckFn<ChatReadAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    if (!(await this.revokeLimiter.tryAcquire(userId))) {
      reply(this.ackError(ChatErrorCode.RateLimited));
      return;
    }
    try {
      const conversationId = payload?.conversationId;
      const messageId = payload?.messageId;
      if (
        typeof conversationId !== 'string' ||
        conversationId.length === 0 ||
        typeof messageId !== 'string' ||
        messageId.length === 0
      ) {
        reply(this.ackError(ChatErrorCode.InvalidPayload));
        return;
      }
      await this.chatService.revokeMessage(userId, conversationId, messageId);
      reply({ ok: true });
    } catch (error) {
      reply(this.toAckError(error, 'revoke'));
    }
  }

  private handshakeAppState(socket: Socket): 'background' | 'foreground' {
    const auth = socket.handshake.auth as UntrustedHandshakeAuth | undefined;
    return auth?.appState === 'background' ? 'background' : 'foreground';
  }

  /**
   * 握手里带的 Expo 推送 token(App 登记过推送才有;网页版没有)。只接受 Expo token
   * 的形状:它会写进在线登记表的租约成员,那里用 | 分隔。
   */
  private handshakePushToken(socket: Socket): string | null {
    const auth = socket.handshake.auth as UntrustedHandshakeAuth | undefined;
    const token = auth?.pushToken;
    return typeof token === 'string' &&
      token.length <= 256 &&
      /^Expo(?:nent)?PushToken\[[^\]|]+\]$/.test(token)
      ? token
      : null;
  }

  private async handleAppState(
    socket: Socket,
    userId: string,
    background: boolean,
    ack?: AckFn<ChatReadAck>,
  ): Promise<void> {
    const reply = this.ackOnce(ack);
    if (!(await this.appStateLimiter.tryAcquire(userId))) {
      reply(this.ackError(ChatErrorCode.RateLimited));
      return;
    }
    await this.applyAppState(socket, userId, background);
    reply({ ok: true });
  }

  /** 记下期望状态并排进这条连接的切换队列;失败只记日志(最坏多推或少推几条)。 */
  private applyAppState(
    socket: Socket,
    userId: string,
    background: boolean,
  ): Promise<void> {
    socket.data.background = background;
    const previous = this.appStateChains.get(socket) ?? Promise.resolve();
    const next = previous
      .then(() =>
        this.presence.setSocketBackground(userId, socket.id, background),
      )
      .catch((error: unknown) => {
        reportOperationalError(error, {
          component: 'ChatGateway',
          operation: 'appState',
          kind: 'websocket',
        });
      });
    this.appStateChains.set(socket, next);
    return next;
  }

  private async handleTyping(
    socket: Socket,
    userId: string,
    payload: ChatTypingPayload,
  ): Promise<void> {
    if (!(await this.typingLimiter.tryAcquire(userId))) {
      this.metrics.observeEvent('typing', 'rate_limited');
      return;
    }
    const conversationId = payload?.conversationId;
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      this.metrics.observeEvent('typing', 'failure');
      return;
    }
    // typing 是尽力而为的提示,不做成员查询放大;但只对本人已在的房间转发,
    // socket.rooms 本身就是服务端派生的成员关系,非成员房不会命中。
    if (!socket.rooms.has(conversationRoom(conversationId))) {
      this.metrics.observeEvent('typing', 'failure');
      return;
    }
    if (!(await this.mayReportTyping(userId, conversationId))) {
      this.metrics.observeEvent('typing', 'rate_limited');
      return;
    }
    this.metrics.observeEvent('typing', 'success');
    this.observeBroadcast('typing', () =>
      this.broadcast.emitTyping({ conversationId, userId }, socket.id),
    );
  }

  /**
   * 本人这条 typing 能不能往外转发。客户端已经按同一份设置门禁过一次,这里是
   * 多端与改过客户端的兜底。
   *
   * 两个开关同为开 / 同为关时不需要知道会话类型,直接放行或直接丢 —— 绝大多数
   * 用户都落在第一种,常态下连一次类型查询都不会发生。
   */
  private async mayReportTyping(
    userId: string,
    conversationId: string,
  ): Promise<boolean> {
    let policy: { direct: boolean; group: boolean };
    try {
      policy = await this.resolveTypingPolicy(userId);
    } catch {
      // 读不到设置就不转发。这是隐私闸,答不上来时唯一安全的答案是「不透出」——
      // 与 presence 查询失败时 ack({}) 同一条规则。放行的代价是:一次数据库抖动
      // 就让关掉开关的人重新开始泄漏「正在输入」,而且没人会注意到。
      // 代价这边只是抖动期间大家都看不到输入提示,纯观感,可接受。
      return false;
    }
    if (policy.direct && policy.group) return true;
    if (!policy.direct && !policy.group) return false;
    let type = this.conversationTypeCache.get(conversationId);
    if (type === undefined) {
      try {
        type =
          (await this.chatService.getConversationType(conversationId)) ?? '';
      } catch {
        // 同上:类型查不到就无法判断该用哪个开关,不转发。
        return false;
      }
      if (
        this.conversationTypeCache.size >=
        ChatGateway.CONVERSATION_TYPE_CACHE_MAX
      ) {
        this.conversationTypeCache.clear();
      }
      this.conversationTypeCache.set(conversationId, type);
    }
    // DIRECT 与 TEMP 都是一对一的单聊语义;其余(GROUP)走群聊那个开关。
    return type === 'DIRECT' || type === 'TEMP' ? policy.direct : policy.group;
  }

  private async resolveTypingPolicy(
    userId: string,
  ): Promise<{ direct: boolean; group: boolean }> {
    const cached = this.typingPolicyCache.get(userId);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return { direct: cached.direct, group: cached.group };
    }
    const policy = await this.chatService.getTypingPolicy(userId);
    this.typingPolicyCache.set(userId, {
      ...policy,
      expiresAt: now + ChatGateway.TYPING_POLICY_TTL_MS,
    });
    return policy;
  }

  private observeBroadcast(
    action: 'message' | 'read' | 'typing' | 'presence',
    callback: () => void,
  ): void {
    const startedAt = process.hrtime.bigint();
    try {
      callback();
    } finally {
      this.metrics.observeBroadcast(
        action,
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
  }

  private async observeAsyncBroadcast(
    action: 'message',
    callback: () => Promise<void>,
  ): Promise<void> {
    const startedAt = process.hrtime.bigint();
    try {
      await callback();
    } finally {
      this.metrics.observeBroadcast(
        action,
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
  }

  /** ack 只回一次;缺省 ack(异常客户端)则丢弃,不让回调报错毁掉事件循环。 */
  private ackOnce<T>(ack?: AckFn<T>): AckFn<T> {
    let done = false;
    return (response: T) => {
      if (done || typeof ack !== 'function') return;
      done = true;
      try {
        ack(response);
      } catch (error) {
        this.logger.warn(
          `ack callback threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
  }

  private ackError(code: AppErrorCode, message?: string): ChatAckError {
    return { ok: false, code, ...(message ? { message } : {}) };
  }

  /**
   * 服务层的 Nest 异常({message, errorCode})→ socket ack。
   * REST 与 socket 共用同一套错误码,前端 serverErrors 词表一次覆盖两个面。
   */
  private toAckError(error: unknown, action: string): ChatAckError {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (error.getStatus() < 500) {
        if (
          typeof response === 'object' &&
          response !== null &&
          'errorCode' in response
        ) {
          const { errorCode, message } = response as {
            errorCode: AppErrorCode;
            message?: string;
          };
          return this.ackError(errorCode, message);
        }
        return this.ackError(ChatErrorCode.InvalidPayload, '请求失败');
      }
    }
    reportOperationalError(error, {
      component: 'ChatGateway',
      operation: action,
      kind: 'websocket',
    });
    // 结构化字段,不拼字符串:日志格式化器会把 error 级别的整条 message 抹成
    // [redacted],原来那句「用户 + 会话 + 堆栈」在生产日志里一个字都留不下来。
    // 只带能定位原因又不涉及人的东西:错误类名、短机器码(Prisma 的 P2024、
    // Postgres 的 SQLSTATE、Node 的 ETIMEDOUT 这类)、只剩「文件:行号」的堆栈。
    // 用户和会话不进日志,上面那次上报里有完整上下文。
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    this.logger.error({
      event: 'chat_action_failed',
      action,
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorCode:
        typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)
          ? code
          : undefined,
      error: error instanceof Error ? sanitizeLogValue(error) : undefined,
    });
    return this.ackError(ChatErrorCode.InvalidPayload, '请求失败');
  }
}
