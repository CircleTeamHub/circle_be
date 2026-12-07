import { ForbiddenException, HttpException } from '@nestjs/common';
import { ChatErrorCode } from 'src/common/app-error-codes';
import { CHAT_SEND_MAX_IN_FLIGHT, ChatGateway } from './chat.gateway';
import type { ChatMetrics } from './chat-metrics';
import { foregroundDeviceMarker } from './chat-presence.registry';
import * as errorAggregation from '../logging/error-aggregation.service';
import { sanitizeLogValue } from '../logging/log-sanitizer';

type Handler = (...args: unknown[]) => void;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeSocket(overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, Handler>();
  return {
    id: 'socket-1',
    // 网关会往 data 上钉 guestConversationId / sessionId / issuedAtMs。
    data: {
      userId: 'u1',
      authPayload: { sub: 'u1', accountId: 'acc1', aud: 'APP' },
    } as Record<string, unknown>,
    rooms: new Set<string>(['socket-1', 'c:conv-1']),
    handshake: {
      auth: {
        token: 'jwt',
        traceId: 'ws-22222222-2222-4222-8222-222222222222',
      },
      headers: {
        'x-connection-trace-id': 'ws-11111111-1111-4111-8111-111111111111',
      },
    },
    join: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn(),
    disconnect: jest.fn(),
    disconnected: false,
    on: jest.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
    }),
    handlers,
    ...overrides,
  };
}

/** sendMessage 首次落库、什么任务都没入队时带回的值。 */
const NOTHING_ENQUEUED = {
  directAutoReplyJobId: null,
  supportRechargeJobId: null,
};
describe('ChatGateway', () => {
  const jwtService = { verify: jest.fn(), decode: jest.fn() };
  const sessionVerifier = {
    verify: jest.fn(),
    verifyWithIdentity: jest.fn(),
  };
  // 连接时一次读回全部在座会话和它们的类型(在线状态不进群房间);默认都是单聊。
  const seats = (...ids: string[]) =>
    ids.map((conversationId) => ({ conversationId, type: 'DIRECT' }));
  const chatService = {
    listConversationSeats: jest.fn(),
    sendMessage: jest.fn(),
    markRead: jest.fn(),
    editMessage: jest.fn(),
    toggleReaction: jest.fn(),
    getActiveTempChat: jest.fn(),
    hasSeat: jest.fn(),
    filterVisiblePresenceTargets: jest.fn(),
    // 上下线广播要剔掉互相拉黑的人;默认无拉黑关系。
    listBlockedCounterparties: jest.fn().mockResolvedValue([]),
    // 「显示在线时间」默认开着;最近在线的读写默认空。
    isPresenceVisible: jest.fn().mockResolvedValue(true),
    touchLastOnline: jest.fn().mockResolvedValue(undefined),
    getLastSeenAt: jest.fn().mockResolvedValue(new Map()),
    // 「正在输入」的服务端闸门;默认两个开关都开。
    getTypingPolicy: jest.fn().mockResolvedValue({ direct: true, group: true }),
    getConversationType: jest.fn().mockResolvedValue('DIRECT'),
  };
  const broadcast = {
    setServer: jest.fn(),
    emitMessage: jest.fn(),
    emitRead: jest.fn(),
    emitTyping: jest.fn(),
    emitEdit: jest.fn(),
    emitReaction: jest.fn(),
    emitPresence: jest.fn(),
    isUserOnline: jest.fn().mockResolvedValue(false),
  };

  const chatPush = {
    onMessageBroadcast: jest.fn().mockResolvedValue(undefined),
  };
  const redisService = {
    subscribePattern: jest.fn().mockResolvedValue(true),
    isEnabled: jest.fn().mockReturnValue(false),
    // Redis 缺省:限流回退本地、注册表全 null、adapter 不挂 —— 单实例语义。
    slidingWindowAcquire: jest.fn().mockResolvedValue(null),
    getAdapterClients: jest.fn().mockResolvedValue(null),
  };
  const prisma = {
    sessionScopeGeneration: {
      findUnique: jest.fn(),
    },
  };
  const configService = { get: jest.fn().mockReturnValue('guest-secret') };
  const presence = {
    registerSocket: jest.fn().mockResolvedValue(null),
    registerConversations: jest.fn().mockResolvedValue(undefined),
    socketDisconnected: jest.fn().mockResolvedValue(undefined),
    setSocketBackground: jest.fn().mockResolvedValue(undefined),
    conversationJoined: jest.fn().mockResolvedValue(undefined),
    conversationLeft: jest.fn().mockResolvedValue(undefined),
    getOnlineUserIds: jest.fn().mockResolvedValue(null),
    isOnline: jest.fn().mockResolvedValue(null),
  };
  const supportRecharge = {
    processMessage: jest.fn().mockResolvedValue(undefined),
    processEnqueuedJob: jest.fn().mockResolvedValue(undefined),
  };
  const directAutoReply = {
    processMessage: jest.fn().mockResolvedValue(undefined),
    processEnqueuedJob: jest.fn().mockResolvedValue(undefined),
  };
  const groupAutoMessages = {
    replyToKeyword: jest.fn().mockResolvedValue(undefined),
  };
  const metrics: jest.Mocked<ChatMetrics> = {
    registry: {} as ChatMetrics['registry'],
    observeConnectionOpened: jest.fn(),
    observeConnectionClosed: jest.fn(),
    observeConnectionRejected: jest.fn(),
    observeAuthFailure: jest.fn(),
    observeEvent: jest.fn(),
    observeAckDuration: jest.fn(),
    observeBroadcast: jest.fn(),
  };

  const gateway = new ChatGateway(
    jwtService as never,
    sessionVerifier as never,
    chatService as never,
    broadcast as never,
    chatPush as never,
    redisService as never,
    prisma as never,
    configService as never,
    presence as never,
    supportRecharge as never,
    directAutoReply as never,
    groupAutoMessages as never,
  );
  (gateway as any).metrics = metrics;

  beforeEach(() => {
    jest.clearAllMocks();
    sessionVerifier.verifyWithIdentity.mockResolvedValue({
      verdict: 'active',
      identity: null,
    });
    sessionVerifier.verify.mockResolvedValue('active');
    prisma.sessionScopeGeneration.findUnique.mockResolvedValue({
      generation: 1,
      exemptFamilyId: null,
    });
    configService.get.mockReturnValue('guest-secret');
    // 默认不是访客 token:app 分支的既有用例不受分流影响。
    jwtService.decode.mockReturnValue({ sub: 'u1' });
    // clearAllMocks 会连实现一起清掉,这里重设默认「无拉黑关系」。
    chatService.listBlockedCounterparties.mockResolvedValue([]);
    chatService.isPresenceVisible.mockResolvedValue(true);
    chatService.touchLastOnline.mockResolvedValue(undefined);
    chatService.getLastSeenAt.mockResolvedValue(new Map());
    chatService.getTypingPolicy.mockResolvedValue({
      direct: true,
      group: true,
    });
    chatService.getConversationType.mockResolvedValue('DIRECT');
    // 开关与会话类型都有缓存,逐例之间要清掉,否则上一条用例的值会漏过来。
    (gateway as any).typingPolicyCache.clear();
    (gateway as any).conversationTypeCache.clear();
    (gateway as any).connectionsByUser.clear();
  });

  afterEach(() => jest.restoreAllMocks());

  describe('authenticate', () => {
    it('accepts a valid access token and returns the userId', async () => {
      jwtService.verify.mockReturnValue({
        sub: 'u1',
        accountId: 'acc1',
        aud: 'APP',
      });
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBe('u1');
    });

    it('rejects missing/invalid/revoked tokens', async () => {
      const missing = fakeSocket({ handshake: { auth: {}, headers: {} } });
      await expect(
        gateway['authenticate'](missing as never),
      ).resolves.toBeNull();
      expect(missing.data.authFailureReason).toBe('missing_token');

      jwtService.verify.mockImplementation(() => {
        throw new Error('bad signature');
      });
      const invalid = fakeSocket();
      await expect(
        gateway['authenticate'](invalid as never),
      ).resolves.toBeNull();
      expect(invalid.data.authFailureReason).toBe('invalid_token');

      // 缺 accountId = 非 access token(如伪造载荷),同样拒绝。
      jwtService.verify.mockReturnValue({ sub: 'u1' });
      const claims = fakeSocket();
      await expect(
        gateway['authenticate'](claims as never),
      ).resolves.toBeNull();
      expect(claims.data.authFailureReason).toBe('invalid_claims');

      jwtService.verify.mockReturnValue({
        sub: 'u1',
        accountId: 'acc1',
        aud: 'APP',
      });
      sessionVerifier.verifyWithIdentity.mockResolvedValue({
        verdict: 'revoked',
        identity: null,
      });
      const revoked = fakeSocket();
      await expect(
        gateway['authenticate'](revoked as never),
      ).resolves.toBeNull();
      expect(revoked.data.authFailureReason).toBe('revoked');
    });

    // Redis 与数据库都答不上来：不是吊销，而是暂时核验不了。握手照样拒绝，但原因单列，
    // 回给客户端的错误带 data.status 503 —— circle-im 的 socket-manager 据此归为
    // server_error，而不是 unauthorized。
    it('rejects an unverifiable session with its own reason and a retryable 503 error', async () => {
      jwtService.verify.mockReturnValue({
        sub: 'u1',
        accountId: 'acc1',
        aud: 'APP',
      });
      sessionVerifier.verifyWithIdentity.mockResolvedValue({
        verdict: 'unavailable',
        identity: null,
      });
      const socket = fakeSocket();

      await expect(
        gateway['authenticate'](socket as never),
      ).resolves.toBeNull();
      expect(socket.data.authFailureReason).toBe('session_unverifiable');

      const error = gateway['handshakeError'](socket as never) as Error & {
        data?: { status?: number };
      };
      expect(error.message).toBe('service_unavailable');
      expect(error.data).toEqual({ status: 503 });
    });

    it('keeps the plain unauthorized handshake error for revoked sessions', () => {
      const socket = fakeSocket();
      socket.data.authFailureReason = 'revoked';

      const error = gateway['handshakeError'](socket as never) as Error & {
        data?: unknown;
      };
      expect(error.message).toBe('unauthorized');
      expect(error.data).toBeUndefined();
    });

    // 管理台走 /auth/admin/login 拿的是 ADMIN audience,它同样能过签名校验,
    // 而管理台压根没有消息 UI。拆 OpenIM 前这道闸在 /auth/im-token 里(显式拒
    // ADMIN),自研栈直接复用 app JWT 连 socket,闸随端点一起没了。
    it('rejects an admin-audience token (chat is an app-only capability)', async () => {
      jwtService.verify.mockReturnValue({
        sub: 'admin-1',
        accountId: 'acc-admin',
        aud: 'ADMIN',
      });
      const socket = fakeSocket();
      await expect(
        gateway['authenticate'](socket as never),
      ).resolves.toBeNull();
      expect(socket.data.authFailureReason).toBe('wrong_audience');
      // 连吊销检查都不该走到 —— 这类 token 根本不该进入聊天面。
      expect(sessionVerifier.verifyWithIdentity).not.toHaveBeenCalled();
    });

    it('rejects a token with no audience claim at all', async () => {
      jwtService.verify.mockReturnValue({ sub: 'u1', accountId: 'acc1' });
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBeNull();
    });
  });

  describe('connection observability', () => {
    it('uses the same validated connection trace from the proxy header', () => {
      const socket = fakeSocket();
      expect(gateway['connectionTraceId'](socket as never)).toBe(
        'ws-11111111-1111-4111-8111-111111111111',
      );
      expect(socket.data.connectionTraceId).toBe(
        'ws-11111111-1111-4111-8111-111111111111',
      );
    });

    it('ignores client-controlled auth traces even when they look like UUIDs', () => {
      const socket = fakeSocket({
        handshake: {
          auth: {
            token: 'jwt',
            traceId: 'ws-33333333-3333-4333-8333-333333333333',
          },
          headers: {
            'x-connection-trace-id': 'Bearer attacker-controlled-secret',
          },
        },
      });

      const traceId = gateway['connectionTraceId'](socket as never);
      expect(traceId).toMatch(
        /^ws-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(traceId).not.toContain('33333333-3333-4333-8333-333333333333');
    });

    it('rejects account and phone-shaped connection trace values', () => {
      for (const traceId of ['ws-john-smith-account', 'ws-15551234567']) {
        const socket = fakeSocket({
          handshake: {
            auth: { token: 'jwt', traceId },
            headers: { 'x-connection-trace-id': traceId },
          },
        });
        expect(gateway['connectionTraceId'](socket as never)).toMatch(
          /^ws-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
      }
    });

    it('records a bounded auth rejection without user or token data', () => {
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const socket = fakeSocket();
      socket.data.authFailureReason = 'wrong_audience';

      gateway['observeAuthRejection'](socket as never, 'ws-auth-rejected');

      expect(metrics.observeAuthFailure).toHaveBeenCalledWith('wrong_audience');
      expect(warn).toHaveBeenCalledWith({
        event: 'ws_auth_rejected',
        stage: 'auth',
        reason: 'wrong_audience',
        traceId: 'ws-auth-rejected',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/jwt|u1|account/i);
    });

    it('bounds auth-rejection warnings while still counting every failure', () => {
      // /chat-ws 是公网端点:过期 token 的自动重连客户端能无限触发认证失败。
      // 指标必须条条都计,日志不能 —— 否则 30MB 日志配额会被冲掉。
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);

      for (let i = 0; i < 50; i += 1) {
        const socket = fakeSocket();
        socket.data.authFailureReason = 'revoked';
        gateway['observeAuthRejection'](socket as never, `ws-trace-${i}`);
      }

      expect(metrics.observeAuthFailure).toHaveBeenCalledTimes(50);
      const rejected = warn.mock.calls.filter(
        ([record]) =>
          (record as { event?: string }).event === 'ws_auth_rejected',
      );
      expect(rejected).toHaveLength(5);
      // 压掉的不能无声消失:窗口翻页时汇总补报一次。
      const base = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(base + 61_000);
      const socket = fakeSocket();
      socket.data.authFailureReason = 'revoked';
      gateway['observeAuthRejection'](socket as never, 'ws-next-window');
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'ws_auth_rejected_suppressed',
          reason: 'revoked',
          suppressed: 45,
        }),
      );
      (Date.now as jest.Mock).mockRestore();
    });

    it('never samples away an internal auth error', () => {
      // 'error' 是服务端内部/配置故障,客户端触发不了,条条都要记。
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);

      for (let i = 0; i < 20; i += 1) {
        const socket = fakeSocket();
        socket.data.authFailureReason = 'error';
        gateway['observeAuthRejection'](socket as never, `ws-err-${i}`);
      }

      const rejected = warn.mock.calls.filter(
        ([record]) =>
          (record as { event?: string }).event === 'ws_auth_rejected',
      );
      expect(rejected).toHaveLength(20);
    });

    it('classifies engine upgrade failures without logging raw request data', () => {
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);

      gateway['observeEngineConnectionError']({
        req: {
          headers: {
            'x-connection-trace-id': 'ws-44444444-4444-4444-8444-444444444444',
            authorization: 'Bearer private-token',
          },
        },
        code: 4,
        message: 'Forbidden private-token',
        context: { status: 403 },
      } as never);

      expect(metrics.observeConnectionRejected).toHaveBeenCalledWith(
        'engine_forbidden',
      );
      expect(warn).toHaveBeenCalledWith({
        event: 'ws_connection_rejected',
        stage: 'upgrade',
        reason: 'engine_forbidden',
        errorCode: 4,
        statusCode: 403,
        traceId: 'ws-44444444-4444-4444-8444-444444444444',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /private-token|authorization/i,
      );
    });

    // 回归：断开时的在线判定是 fire-and-forget，注释写着「尽力而为」，但
    // `void p.then(...)` 少了 .catch —— 一旦 reject 就是未捕获 rejection，
    // Node 直接终止进程。2026-09-08 本地实测：Redis 抖一下 + 有人断开
    // WebSocket = 整个后端退出。
    it('断开时的在线判定失败不能变成未捕获 rejection（会打死进程）', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const socket = fakeSocket({
          conn: { transport: { name: 'websocket' } },
        });
        chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
        broadcast.isUserOnline.mockRejectedValue(
          new Error('Connection is closed.'),
        );

        await gateway['handleConnection'](socket as never);
        socket.handlers.get('disconnect')?.('transport error');

        // 跨一次宏任务，让 Node 有机会判定「这个 rejection 没人接」。
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      expect(unhandled).toEqual([]);
    });

    it('logs ready and disconnect lifecycle events with one trace id', async () => {
      const log = jest
        .spyOn((gateway as any).logger, 'log')
        .mockImplementation(() => undefined);
      const socket = fakeSocket({
        conn: { transport: { name: 'websocket' } },
      });
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));

      await gateway['handleConnection'](socket as never);
      socket.handlers.get('disconnect')?.('transport error');

      expect(log).toHaveBeenCalledWith({
        event: 'ws_connection_ready',
        stage: 'ready',
        transport: 'websocket',
        traceId: 'ws-11111111-1111-4111-8111-111111111111',
      });
      expect(log).toHaveBeenCalledWith({
        event: 'ws_connection_closed',
        stage: 'ready',
        reason: 'transport_error',
        traceId: 'ws-11111111-1111-4111-8111-111111111111',
      });
    });

    it('does not label a rejected connection as ready when it closes', async () => {
      // disconnect 监听器在全局配额校验和入房之前就装上了。一律记 'ready' 的话,
      // 被拒的 socket 在生命周期分析里会显示成「接纳成功之后才断开」。
      const log = jest
        .spyOn((gateway as any).logger, 'log')
        .mockImplementation(() => undefined);
      jest
        .spyOn((gateway as any).logger, 'error')
        .mockImplementation(() => undefined);
      const socket = fakeSocket({ conn: { transport: { name: 'websocket' } } });
      chatService.listConversationSeats.mockRejectedValue(new Error('db down'));

      await gateway['handleConnection'](socket as never);
      socket.handlers.get('disconnect')?.('transport error');

      expect(log).not.toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'ws_connection_ready',
        }),
      );
      expect(log).toHaveBeenCalledWith({
        event: 'ws_connection_closed',
        stage: 'pre_ready',
        reason: 'transport_error',
        traceId: 'ws-11111111-1111-4111-8111-111111111111',
      });
    });
  });

  describe('app state (background / foreground)', () => {
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    // 网关实例在整个文件里共用,每个用户有连接数上限:不断开就会占掉后面用例的名额。
    const opened: Array<ReturnType<typeof fakeSocket>> = [];
    afterEach(() => {
      for (const socket of opened.splice(0)) {
        socket.handlers.get('disconnect')?.('client namespace disconnect');
      }
    });

    async function connect(overrides: Record<string, unknown> = {}) {
      const socket = fakeSocket({
        conn: { transport: { name: 'websocket' } },
        ...overrides,
      });
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      await gateway['handleConnection'](socket as never);
      opened.push(socket);
      return socket;
    }

    it('marks the connection backgrounded, then foregrounded again, and acks both', async () => {
      const socket = await connect();
      const ack = jest.fn();

      socket.handlers.get('chat:background')?.({}, ack);
      await settle();
      expect(presence.setSocketBackground).toHaveBeenCalledWith(
        'u1',
        'socket-1',
        true,
      );
      expect(socket.data.background).toBe(true);
      expect(ack).toHaveBeenCalledWith({ ok: true });

      socket.handlers.get('chat:foreground')?.({}, ack);
      await settle();
      expect(presence.setSocketBackground).toHaveBeenLastCalledWith(
        'u1',
        'socket-1',
        false,
      );
      expect(socket.data.background).toBe(false);
    });

    it('applies rapid switches in arrival order so the last one wins', async () => {
      const socket = await connect();
      let release: () => void = () => undefined;
      presence.setSocketBackground.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );

      socket.handlers.get('chat:background')?.({});
      socket.handlers.get('chat:foreground')?.({});
      await settle();
      // 第一次写还卡着:第二次不能抢先落地,否则慢的那次后写会把状态改回后台。
      expect(presence.setSocketBackground).toHaveBeenCalledTimes(1);

      release();
      await settle();
      expect(presence.setSocketBackground.mock.calls).toEqual([
        ['u1', 'socket-1', true],
        ['u1', 'socket-1', false],
      ]);
    });

    it('accepts an ack passed without a payload', async () => {
      const socket = await connect();
      const ack = jest.fn();

      socket.handlers.get('chat:background')?.(ack);
      await settle();

      expect(ack).toHaveBeenCalledWith({ ok: true });
    });

    it('registers a connection opened in the background as backgrounded before it joins any online set', async () => {
      const socket = await connect({
        handshake: {
          auth: {
            token: 'jwt',
            traceId: 'ws-22222222-2222-4222-8222-222222222222',
            appState: 'background',
          },
          headers: {
            'x-connection-trace-id': 'ws-11111111-1111-4111-8111-111111111111',
          },
        },
      });
      await settle();

      expect(socket.data.background).toBe(true);
      expect(presence.setSocketBackground).toHaveBeenCalledWith(
        'u1',
        'socket-1',
        true,
      );
      expect(
        presence.setSocketBackground.mock.invocationCallOrder[0],
      ).toBeLessThan(
        presence.registerConversations.mock.invocationCallOrder[0],
      );
    });

    it('keeps a normal connection in the foreground', async () => {
      const socket = await connect();
      await settle();

      expect(socket.data.background).toBeUndefined();
      expect(presence.setSocketBackground).not.toHaveBeenCalled();
    });
  });

  describe('access token expiry', () => {
    afterEach(() => jest.useRealTimers());

    it('tells the client the session expired before disconnecting it', () => {
      jest.useFakeTimers();
      const socket = fakeSocket({
        data: { userId: 'u1', expMs: Date.now() + 1_000 },
      });

      gateway['scheduleExpiryDisconnect'](socket as never);
      jest.advanceTimersByTime(1_000);

      // 服务端主动断开的连接 socket.io 客户端不会自动重连;只给一个 disconnect,
      // App 分不清「token 过期、刷新后重连」和「被踢」。
      expect(socket.emit).toHaveBeenCalledWith('chat:session_expired', {
        reason: 'token_expired',
      });
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.emit.mock.invocationCallOrder[0]).toBeLessThan(
        socket.disconnect.mock.invocationCallOrder[0],
      );
    });

    it('says the same thing when the token is already expired at connect', () => {
      const socket = fakeSocket({
        data: { userId: 'u1', expMs: Date.now() - 1 },
      });

      gateway['scheduleExpiryDisconnect'](socket as never);

      expect(socket.emit).toHaveBeenCalledWith('chat:session_expired', {
        reason: 'token_expired',
      });
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('authenticate (temp-chat guest)', () => {
    const guestPayload = {
      kind: 'temp-chat-guest',
      guestId: 'g1',
      tcId: 'tc-1',
      conversationId: 'conv-9',
    };

    beforeEach(() => {
      jwtService.decode.mockReturnValue({ kind: 'temp-chat-guest' });
      jwtService.verify.mockReturnValue(guestPayload);
      chatService.getActiveTempChat.mockResolvedValue(true);
      chatService.hasSeat.mockResolvedValue(true);
    });

    it('accepts a guest chatToken and pins it to its single conversation', async () => {
      const socket = fakeSocket();
      await expect(gateway['authenticate'](socket as never)).resolves.toBe(
        'g1',
      );
      // 用访客秘钥验签,不是 app 的 SECRET。
      expect(jwtService.verify).toHaveBeenCalledWith('jwt', {
        secret: 'guest-secret',
      });
      expect(socket.data.guestConversationId).toBe('conv-9');
      // 访客没有 app 会话,吊销广播的两个判据都不该命中它。
      expect(socket.data.sessionId).toBeNull();
      expect(socket.data.issuedAtMs).toBeNull();
      expect(sessionVerifier.verifyWithIdentity).not.toHaveBeenCalled();
    });

    it('rejects once the room is no longer active', async () => {
      chatService.getActiveTempChat.mockResolvedValue(false);
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBeNull();
      expect(chatService.hasSeat).not.toHaveBeenCalled();
    });

    it('rejects a guest whose seat was cleared', async () => {
      chatService.hasSeat.mockResolvedValue(false);
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBeNull();
    });

    it('rejects a forged kind claim (it still needs the guest signing key)', async () => {
      jwtService.verify.mockImplementation(() => {
        throw new Error('bad signature');
      });
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBeNull();
    });

    it('rejects every guest handshake when the secret is unconfigured', async () => {
      configService.get.mockReturnValue(undefined);
      await expect(
        gateway['authenticate'](fakeSocket() as never),
      ).resolves.toBeNull();
      expect(jwtService.verify).not.toHaveBeenCalled();
    });
  });

  describe('handleConnection', () => {
    it('rejects revocation between handshake verification and admission without joining any room', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      sessionVerifier.verify.mockResolvedValueOnce('revoked');
      await gateway['handleConnection'](socket as never);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
      const ack = jest.fn();
      socket.handlers.get('chat:send')?.({ conversationId: 'conv-1' }, ack);
      await Promise.resolve();
      expect(chatService.sendMessage).not.toHaveBeenCalled();
    });

    it('finds pending connections during user revocation before room membership exists', async () => {
      const socket = fakeSocket();
      socket.data.issuedAtMs = 100;
      const io = { local: { fetchSockets: jest.fn().mockResolvedValue([]) } };
      (gateway as any).io = io;
      (gateway as any).connectionsByUser.set('u1', new Set([socket]));
      await gateway['handleRevocation'](
        JSON.stringify({ kind: 'user', userId: 'u1', revokedAtMs: 200 }),
      );
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      (gateway as any).io = null;
      (gateway as any).connectionsByUser.clear();
    });

    it('rechecks an app session after namespace admission before joining rooms', async () => {
      const socket = fakeSocket({
        data: {
          userId: 'u1',
          sessionId: 'session-a',
          issuedAtMs: 100,
        },
      });
      sessionVerifier.verify.mockResolvedValue('revoked');

      await gateway['handleConnection'](socket as never);

      expect(sessionVerifier.verify).toHaveBeenCalledWith({
        sub: 'u1',
        sid: 'session-a',
        issuedAtMs: 100,
      });
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(presence.registerSocket).toHaveBeenCalled();
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('uses a reconnectable transport close when the final verifier is unavailable', async () => {
      const close = jest.fn();
      const socket = fakeSocket({
        conn: { close },
        data: {
          userId: 'u1',
          sessionId: 'session-a',
          issuedAtMs: 100,
        },
      });
      sessionVerifier.verify.mockResolvedValue('unavailable');

      await gateway['handleConnection'](socket as never);

      expect(close).toHaveBeenCalled();
      expect(socket.disconnect).not.toHaveBeenCalled();
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects an authenticated socket even before it joins the user room', async () => {
      const socket = fakeSocket({
        data: {
          userId: 'u1',
          sessionId: 'session-a',
          issuedAtMs: 100,
          familyId: 'family-a',
          audience: 'APP',
          deviceKey: 'device-a',
        },
      });
      const fetchSockets = jest.fn().mockResolvedValue([socket]);
      const roomFetchSockets = jest.fn().mockResolvedValue([]);
      (gateway as any).io = {
        local: { fetchSockets },
        in: jest.fn(() => ({ fetchSockets: roomFetchSockets })),
      };

      await gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'DEVICE',
          scopeKey: 'device-a',
          exemptFamilyId: null,
          generation: 1,
        }),
      );

      expect(fetchSockets).toHaveBeenCalled();
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });

    it('applies scoped revocation to registered pending sockets missing from the adapter', async () => {
      const socket = fakeSocket({
        data: {
          userId: 'u1',
          sessionId: 'session-a',
          familyId: 'family-a',
          audience: 'APP',
          deviceKey: 'device-a',
        },
      });
      prisma.sessionScopeGeneration.findUnique.mockResolvedValue({
        generation: 1,
        exemptFamilyId: null,
      });
      (gateway as any).io = {
        local: { fetchSockets: jest.fn().mockResolvedValue([]) },
      };
      (gateway as any).connectionsByUser.set('u1', new Set([socket]));
      await gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'DEVICE',
          scopeKey: 'device-a',
          exemptFamilyId: null,
          generation: 1,
        }),
      );
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });

    it('ignores a scoped broadcast superseded by a newer durable generation', async () => {
      const socket = fakeSocket({
        data: {
          userId: 'u1',
          sessionId: 'session-b',
          issuedAtMs: 100,
          familyId: 'family-b',
          audience: 'APP',
          deviceKey: 'device-b',
        },
      });
      prisma.sessionScopeGeneration.findUnique.mockResolvedValue({
        generation: 2,
        exemptFamilyId: 'family-b',
      });
      const fetchSockets = jest.fn().mockResolvedValue([socket]);
      (gateway as any).io = {
        local: { fetchSockets },
        in: jest.fn(() => ({ fetchSockets: jest.fn() })),
      };

      await gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'ACCOUNT',
          scopeKey: '*',
          exemptFamilyId: 'family-a',
          generation: 1,
        }),
      );

      expect(socket.disconnect).not.toHaveBeenCalled();
    });

    it('does not let an older concurrent scope handler override a newer exemption', async () => {
      const familyA = fakeSocket({
        id: 'socket-a',
        data: {
          userId: 'u1',
          familyId: 'family-a',
          audience: 'APP',
          deviceKey: 'device-a',
        },
      });
      const familyB = fakeSocket({
        id: 'socket-b',
        data: {
          userId: 'u1',
          familyId: 'family-b',
          audience: 'APP',
          deviceKey: 'device-b',
        },
      });
      const generation1 = deferred<{
        generation: number;
        exemptFamilyId: string;
      }>();
      const generation2 = deferred<{
        generation: number;
        exemptFamilyId: string;
      }>();
      prisma.sessionScopeGeneration.findUnique
        .mockReturnValueOnce(generation1.promise)
        .mockReturnValueOnce(generation2.promise);
      (gateway as any).io = {
        local: {
          fetchSockets: jest.fn().mockResolvedValue([familyA, familyB]),
        },
      };

      const older = gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'ACCOUNT',
          scopeKey: '*',
          exemptFamilyId: 'family-a',
          generation: 1,
        }),
      );
      await Promise.resolve();
      const newer = gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'ACCOUNT',
          scopeKey: '*',
          exemptFamilyId: 'family-b',
          generation: 2,
        }),
      );
      await Promise.resolve();

      generation2.resolve({ generation: 2, exemptFamilyId: 'family-b' });
      await newer;
      generation1.resolve({ generation: 1, exemptFamilyId: 'family-a' });
      await older;

      expect(familyA.disconnect).toHaveBeenCalledWith(true);
      expect(familyB.disconnect).not.toHaveBeenCalled();
    });

    it('skips the scope generation lookup when this instance has no target socket', async () => {
      (gateway as any).io = {
        local: { fetchSockets: jest.fn().mockResolvedValue([]) },
      };

      await gateway['handleRevocation'](
        JSON.stringify({
          kind: 'scope',
          userId: 'u1',
          scope: 'ACCOUNT',
          scopeKey: '*',
          exemptFamilyId: null,
          generation: 1,
        }),
      );

      expect(prisma.sessionScopeGeneration.findUnique).not.toHaveBeenCalled();
    });

    it('joins the personal room plus every membership conversation room', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue(
        seats('conv-1', 'conv-2'),
      );
      await gateway['handleConnection'](socket as never);
      expect(socket.join).toHaveBeenCalledWith('u:u1');
      expect(socket.join).toHaveBeenCalledWith(['c:conv-1', 'c:conv-2']);
      expect(socket.handlers.has('chat:send')).toBe(true);
      expect(socket.handlers.has('chat:read')).toBe(true);
      expect(socket.handlers.has('chat:typing')).toBe(true);
      expect(metrics.observeConnectionOpened).toHaveBeenCalledWith(1);
    });

    it('disconnects instead of leaving a silent no-room connection on join failure', async () => {
      const report = jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      const socket = fakeSocket();
      chatService.listConversationSeats.mockRejectedValue(new Error('db down'));
      await gateway['handleConnection'](socket as never);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(metrics.observeConnectionRejected).toHaveBeenCalledWith(
        'join_failed',
      );
      // 监听现在是同步注册的(在入房之前),所以这里不再断言 handlers 为空 ——
      // 要保证的是它们「注册了但不干活」:入房失败后事件一律不落到业务处理器。
      const ack = jest.fn();
      socket.handlers.get('chat:send')?.({ conversationId: 'c' }, ack);
      await Promise.resolve();
      await Promise.resolve();
      expect(chatService.sendMessage).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledWith(expect.any(Error), {
        component: 'ChatGateway',
        operation: 'joinRooms',
        kind: 'websocket',
      });
      report.mockRestore();
    });

    // 入房要 await,而监听若在 await 之后注册,这段窗口里到达的 chat:send
    // 没有任何监听者 —— Socket.IO 直接丢弃且不回 ack,客户端表现为「刚连上
    // 发的第一条消息石沉大海」。所以监听必须先于第一个 await 注册。
    // 查询侧已经按拉黑收口了,广播侧不收口等于换个通道把同一份信息免费送出去,
    // 而且是推的、连轮询都不用。拉黑不动 ChatMember,座位一直在。
    // 关了「显示在线时间」的人:上线不广播,下线也不广播,但最近在线照记
    // (开关翻回来时要有数可显示)。
    it('stays silent on connect and disconnect when the user hid presence', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      chatService.isPresenceVisible.mockResolvedValue(false);
      broadcast.isUserOnline.mockResolvedValue(false);

      await gateway['handleConnection'](socket as never);
      expect(broadcast.emitPresence).not.toHaveBeenCalled();
      expect(chatService.touchLastOnline).toHaveBeenCalledWith('u1');

      socket.handlers.get('disconnect')?.('transport close');
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(chatService.touchLastOnline).toHaveBeenCalledWith(
        'u1',
        expect.any(Date),
      );
      expect(broadcast.emitPresence).not.toHaveBeenCalled();
    });

    it('records last-seen and broadcasts offline with that timestamp on the last disconnect', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      broadcast.isUserOnline.mockResolvedValue(false);

      await gateway['handleConnection'](socket as never);
      broadcast.emitPresence.mockClear();
      socket.handlers.get('disconnect')?.('transport close');
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const [, payload] = broadcast.emitPresence.mock.calls[0] as [
        string[],
        { userId: string; online: boolean; lastSeenAt: string },
        string[],
      ];
      expect(payload).toEqual({
        userId: 'u1',
        online: false,
        lastSeenAt: expect.any(String),
      });
      // 广播里的时刻就是落库的那一刻,两边不能各取一次 now。
      const touched = chatService.touchLastOnline.mock.calls.find(
        ([, at]) => at instanceof Date,
      ) as [string, Date];
      expect(touched[1].toISOString()).toBe(payload.lastSeenAt);
    });

    // 访客不是 User 行:下线照常广播,但没有 lastOnline 可记。
    it('never touches lastOnline for temp-chat guests', async () => {
      const socket = fakeSocket({
        data: { userId: 'guest-1', guestConversationId: 'temp-1' },
      });
      broadcast.isUserOnline.mockResolvedValue(false);

      await gateway['handleConnection'](socket as never);
      socket.handlers.get('disconnect')?.('transport close');
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(chatService.touchLastOnline).not.toHaveBeenCalled();
      expect(chatService.isPresenceVisible).not.toHaveBeenCalled();
      // 访客没有 User 行,不落库也就没有「最近在线」—— 带时间戳会让客户端渲染出
      // 看着像真的「刚刚在线」,而下一次查询拿到的是 null。
      expect(broadcast.emitPresence).toHaveBeenLastCalledWith(
        ['temp-1'],
        { userId: 'guest-1', online: false, lastSeenAt: null },
        [],
      );
    });

    // 在线状态只在单聊头部和资料页用(资料页打开时另查一次)。每次上下线都向
    // 所有群房间广播,千人在线的群就是在线人数平方级的帧;群房间只照常入房。
    it('keeps group rooms out of online and offline presence broadcasts', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue([
        { conversationId: 'dm-1', type: 'DIRECT' },
        { conversationId: 'group-1', type: 'GROUP' },
        { conversationId: 'support-1', type: 'SUPPORT' },
      ]);
      broadcast.isUserOnline.mockResolvedValue(false);

      await gateway['handleConnection'](socket as never);
      expect(socket.join).toHaveBeenCalledWith([
        'c:dm-1',
        'c:group-1',
        'c:support-1',
      ]);
      expect(broadcast.emitPresence).toHaveBeenCalledWith(
        ['dm-1', 'support-1'],
        { userId: 'u1', online: true },
        [],
      );

      broadcast.emitPresence.mockClear();
      socket.handlers.get('disconnect')?.('transport close');
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(broadcast.emitPresence).toHaveBeenCalledWith(
        ['dm-1', 'support-1'],
        expect.objectContaining({ userId: 'u1', online: false }),
        [],
      );
    });

    // 推送按设备跳过「正开着 App 的那台」,靠的是握手里带上的推送 token。只收 Expo
    // token 的形状:它会写进在线登记表的租约成员(用 | 分隔)。
    it('registers the device push token from the handshake, rejecting anything else', async () => {
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      const phone = fakeSocket({
        handshake: {
          auth: { token: 'jwt', pushToken: 'ExponentPushToken[abc-123_x]' },
          headers: {},
        },
      });
      await gateway['handleConnection'](phone as never);
      expect(presence.registerSocket).toHaveBeenLastCalledWith(
        'u1',
        'socket-1',
        'ExponentPushToken[abc-123_x]',
      );
      phone.handlers.get('disconnect')?.('client namespace disconnect');

      for (const pushToken of [
        'ExponentPushToken[a|b]',
        'not-a-token',
        42,
        `ExponentPushToken[${'x'.repeat(300)}]`,
      ]) {
        const socket = fakeSocket({
          handshake: { auth: { token: 'jwt', pushToken }, headers: {} },
        });
        await gateway['handleConnection'](socket as never);
        expect(presence.registerSocket).toHaveBeenLastCalledWith(
          'u1',
          'socket-1',
          null,
        );
        socket.handlers.get('disconnect')?.('client namespace disconnect');
      }
    });

    // 网页版没有 Expo token:按会话的设备标识登记,推送时只跳过这台设备的 Web Push。
    it('registers the session device for a connection without an Expo token', async () => {
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      // 握手中间件按校验过的会话把 deviceKey 钉在 socket.data 上。
      const data = {
        userId: 'u1',
        authPayload: { sub: 'u1', accountId: 'acc1', aud: 'APP' },
        deviceKey: 'browser-key',
      };
      const browser = fakeSocket({ data: { ...data } });
      await gateway['handleConnection'](browser as never);
      expect(presence.registerSocket).toHaveBeenLastCalledWith(
        'u1',
        'socket-1',
        foregroundDeviceMarker('browser-key'),
      );
      browser.handlers.get('disconnect')?.('client namespace disconnect');

      const phone = fakeSocket({
        data: { ...data, deviceKey: 'phone-key' },
        handshake: {
          auth: { token: 'jwt', pushToken: 'ExponentPushToken[abc-123_x]' },
          headers: {},
        },
      });
      await gateway['handleConnection'](phone as never);
      expect(presence.registerSocket).toHaveBeenLastCalledWith(
        'u1',
        'socket-1',
        'ExponentPushToken[abc-123_x]',
      );
      phone.handlers.get('disconnect')?.('client namespace disconnect');
    });

    it('excludes blocked counterparties from the online broadcast', async () => {
      const socket = fakeSocket();
      chatService.listConversationSeats.mockResolvedValue(seats('conv-1'));
      chatService.listBlockedCounterparties.mockResolvedValue(['blocked-1']);

      await gateway['handleConnection'](socket as never);

      expect(broadcast.emitPresence).toHaveBeenCalledWith(
        ['conv-1'],
        { userId: 'u1', online: true },
        ['blocked-1'],
      );
    });

    it('registers event handlers before awaiting room setup', async () => {
      const socket = fakeSocket();
      let handlersAtLookup = 0;
      chatService.listConversationSeats.mockImplementation(() => {
        handlersAtLookup = socket.handlers.size;
        return Promise.resolve(seats('conv-1'));
      });
      await gateway['handleConnection'](socket as never);
      expect(handlersAtLookup).toBeGreaterThan(0);
    });

    it('registers and queues event handlers before awaiting global presence registration', async () => {
      const socket = fakeSocket();
      let finishRegistration!: (count: number | null) => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockResolvedValue(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const earlyHandler = socket.handlers.get('chat:send');
      expect(earlyHandler).toBeDefined();

      earlyHandler?.({ conversationId: 'conv-1' }, jest.fn());
      expect(handleSend).not.toHaveBeenCalled();

      finishRegistration(null);
      await pending;
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(1);
      handleSend.mockRestore();
    });

    // 就绪之后队列只为保序而存在:准入期攒下的积压还在排空时,后到的事件必须
    // 排在它后面,否则先发的消息会后落库。这时队满代表 drain 慢(数据库/Redis
    // 抖动),不代表客户端在洪泛 —— 各 handler 自己有限流器。把整条会话断开,
    // 等于把一次延迟事件放大成连接故障,还会丢掉已受理的那 64 条。
    it('rejects one event without dropping an established session when the drain backlog is full', async () => {
      const socket = fakeSocket({ disconnected: false });
      socket.disconnect.mockImplementation(() => {
        socket.disconnected = true;
      });
      let finishRegistration!: (count: number | null) => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      // 排空时的第一条卡住,drain 就一直在跑,后到的事件只能排队。
      let releaseFirst!: () => void;
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseFirst = resolve;
            }),
        )
        .mockResolvedValue(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const handler = socket.handlers.get('chat:send');
      handler?.({ conversationId: 'conv-lead' }, jest.fn());

      finishRegistration(null);
      await pending;
      await Promise.resolve();

      for (let i = 0; i < ChatGateway['MAX_PRE_READY_EVENTS']; i += 1) {
        handler?.({ conversationId: `conv-${i}` }, jest.fn());
      }
      const overflowAck = jest.fn();
      handler?.({ conversationId: 'conv-overflow' }, overflowAck);

      expect(socket.disconnect).not.toHaveBeenCalled();
      expect(socket.disconnected).toBe(false);
      expect(metrics.observeConnectionRejected).toHaveBeenCalledWith(
        'drain_backlog_overflow',
      );
      expect(metrics.observeConnectionRejected).not.toHaveBeenCalledWith(
        'pre_ready_overflow',
      );
      expect(overflowAck).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, code: ChatErrorCode.RateLimited }),
      );

      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // 已受理的那批照常排空,不因为一次溢出被清掉。
      expect(handleSend.mock.calls.length).toBeGreaterThan(1);
      handleSend.mockRestore();
    });

    it('disconnects when the shared pre-ready queue exceeds its fixed cap', async () => {
      const socket = fakeSocket({ disconnected: false });
      socket.disconnect.mockImplementation(() => {
        socket.disconnected = true;
      });
      let finishRegistration!: (count: number | null) => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockResolvedValue(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const earlyHandler = socket.handlers.get('chat:send');
      const acknowledgements = Array.from({ length: 65 }, () => jest.fn());
      acknowledgements.forEach((ack, index) => {
        earlyHandler?.({ conversationId: `conv-${index}` }, ack);
      });

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(metrics.observeConnectionRejected).toHaveBeenCalledWith(
        'pre_ready_overflow',
      );
      expect(acknowledgements[64]).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, code: ChatErrorCode.RateLimited }),
      );
      finishRegistration(null);
      await pending;
      await Promise.resolve();
      expect(handleSend).not.toHaveBeenCalled();
      handleSend.mockRestore();
    });

    it('drains accepted pre-ready events sequentially after admission', async () => {
      const socket = fakeSocket();
      let finishRegistration!: (count: number | null) => void;
      let finishFirst!: () => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishFirst = resolve;
            }),
        )
        .mockResolvedValueOnce(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const earlyHandler = socket.handlers.get('chat:send');
      earlyHandler?.({ conversationId: 'conv-first' }, jest.fn());
      earlyHandler?.({ conversationId: 'conv-second' }, jest.fn());

      finishRegistration(null);
      await pending;
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(1);

      finishFirst();
      await Promise.resolve();
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(2);
      handleSend.mockRestore();
    });

    it('keeps ready-time events behind the draining pre-ready FIFO', async () => {
      const socket = fakeSocket();
      let finishRegistration!: (count: number | null) => void;
      let finishFirst!: () => void;
      let finishSecond!: () => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishFirst = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSecond = resolve;
            }),
        )
        .mockResolvedValueOnce(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const send = socket.handlers.get('chat:send');
      send?.({ conversationId: 'conv-first' }, jest.fn());
      send?.({ conversationId: 'conv-second' }, jest.fn());

      finishRegistration(null);
      await pending;
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(1);

      send?.({ conversationId: 'conv-third' }, jest.fn());
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(1);

      finishFirst();
      await Promise.resolve();
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(2);
      expect(handleSend.mock.calls[1][2]).toEqual(
        expect.objectContaining({ conversationId: 'conv-second' }),
      );

      finishSecond();
      await Promise.resolve();
      await Promise.resolve();
      expect(handleSend).toHaveBeenCalledTimes(3);
      expect(handleSend.mock.calls[2][2]).toEqual(
        expect.objectContaining({ conversationId: 'conv-third' }),
      );
      handleSend.mockRestore();
    });

    // 串行 drain 的代价是共享失败面:一条排队事件把 rejection 漏出来就会中止
    // 整个循环,而 admissionState 仍是 ready —— 没人再回来排空剩下的积压,那些
    // 消息既不执行也不回 ack。限流器的 tryAcquire 就在各 handler 的 try 之外,
    // Redis 抖一下就能触发。
    it('keeps draining the pre-ready queue after one event rejects', async () => {
      const socket = fakeSocket();
      let finishRegistration!: (count: number | null) => void;
      presence.registerSocket.mockImplementationOnce(
        () =>
          new Promise<number | null>((resolve) => {
            finishRegistration = resolve;
          }),
      );
      const handleSend = jest
        .spyOn(gateway as any, 'handleSend')
        .mockRejectedValueOnce(new Error('rate limiter unavailable'))
        .mockResolvedValueOnce(undefined);

      const pending = gateway['handleConnection'](socket as never);
      const earlyHandler = socket.handlers.get('chat:send');
      earlyHandler?.({ conversationId: 'conv-first' }, jest.fn());
      earlyHandler?.({ conversationId: 'conv-second' }, jest.fn());

      finishRegistration(null);
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(handleSend).toHaveBeenCalledTimes(2);
      expect(handleSend.mock.calls[1][2]).toEqual(
        expect.objectContaining({ conversationId: 'conv-second' }),
      );
      handleSend.mockRestore();
    });

    // opened/closed 是一对 Gauge inc/dec。disconnect 监听器现在同步注册,早于
    // 全局上限那一步 —— 如果 opened 还留在 await 之后,被拒的连接就会只发 closed,
    // chat_connections_active 一路 dec 成负数。
    it('never emits a connection close without a matching open', async () => {
      const socket = fakeSocket();
      presence.registerSocket.mockResolvedValueOnce(999);

      await gateway['handleConnection'](socket as never);
      socket.handlers.get('disconnect')?.(undefined as never, jest.fn());

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(metrics.observeConnectionOpened).toHaveBeenCalledTimes(1);
      expect(metrics.observeConnectionClosed).toHaveBeenCalledTimes(1);
    });

    // 访客只进自己的个人房：消息与编辑按在座成员逐个个人房投递，照样送得到。会话房里
    // 的已读 / 正在输入 / 在线状态 / 表情 / 撤回广播都带着房主真实 userId，访客页一个
    // 都不消费，却会把房主账号 UUID 与在线规律交给匿名访客。
    it('confines a guest socket to its personal room and keeps it out of the conversation room', async () => {
      const socket = fakeSocket({
        data: { userId: 'g1', guestConversationId: 'conv-9' },
      });
      await gateway['handleConnection'](socket as never);
      expect(chatService.listConversationSeats).not.toHaveBeenCalled();
      expect(socket.join).toHaveBeenCalledWith('u:g1');
      expect(socket.join).not.toHaveBeenCalledWith(['c:conv-9']);
    });
  });

  describe('handlePresenceQuery', () => {
    it('only answers for users sharing a conversation with the requester', async () => {
      chatService.filterVisiblePresenceTargets.mockResolvedValue(['u2']);
      broadcast.isUserOnline.mockResolvedValue(true);
      const ack = jest.fn();

      await gateway['handlePresenceQuery'](
        fakeSocket() as never,
        { userIds: ['u2', 'stranger', 'blocked'] } as never,
        ack,
      );

      expect(chatService.filterVisiblePresenceTargets).toHaveBeenCalledWith(
        'u1',
        ['u2', 'stranger', 'blocked'],
      );
      // 不过滤的话,任何登录账号都能拿 UUID 长期轮询陌生人的在线状态。
      expect(ack).toHaveBeenCalledWith({ u2: true });
    });

    // 旧客户端只认 boolean,形状由请求方的 detail 声明;最近在线只查离线那几位。
    it('returns online flag plus last-seen when the client asks for detail', async () => {
      chatService.filterVisiblePresenceTargets.mockResolvedValue(['u2', 'u3']);
      broadcast.isUserOnline.mockImplementation(
        async (id: string) => id === 'u2',
      );
      chatService.getLastSeenAt.mockResolvedValue(
        new Map([['u3', '2026-09-11T08:00:00.000Z']]),
      );
      const ack = jest.fn();

      await gateway['handlePresenceQuery'](
        fakeSocket() as never,
        { userIds: ['u2', 'u3'], detail: true } as never,
        ack,
      );

      expect(chatService.getLastSeenAt).toHaveBeenCalledWith(['u3']);
      expect(ack).toHaveBeenCalledWith({
        u2: { online: true, lastSeenAt: null },
        u3: { online: false, lastSeenAt: '2026-09-11T08:00:00.000Z' },
      });
    });

    // 不可见的人要显式回 null:省略的话客户端分不清「对方关了显示在线时间」
    // 和「这次限流/出错没答上来」(两者都是 ack({})),旧状态会一直挂着。
    it('answers null for requested users that are not visible', async () => {
      chatService.filterVisiblePresenceTargets.mockResolvedValue(['u2']);
      broadcast.isUserOnline.mockResolvedValue(true);
      const ack = jest.fn();

      await gateway['handlePresenceQuery'](
        fakeSocket() as never,
        { userIds: ['u2', 'hidden', 'stranger'], detail: true } as never,
        ack,
      );

      expect(ack).toHaveBeenCalledWith({
        u2: { online: true, lastSeenAt: null },
        hidden: null,
        stranger: null,
      });
      broadcast.isUserOnline.mockResolvedValue(false);
      broadcast.isUserOnline.mockResolvedValue(false);
    });

    // 访客凭证只该看得见自己那间临时房。在线状态查询直接按 socket 身份在网关拒掉,
    // 不进限流、不查可见性、不碰在线注册表 —— 访客页(temp-chat-web)也从不发这个事件。
    it('refuses temp-chat guests before any presence lookup', async () => {
      const ack = jest.fn();
      const socket = fakeSocket();
      socket.data.guestConversationId = 'conv-temp';

      await gateway['handlePresenceQuery'](
        socket as never,
        { userIds: ['host-1'], detail: true } as never,
        ack,
      );

      expect(ack).toHaveBeenCalledWith({
        ok: false,
        code: ChatErrorCode.InvalidPayload,
        message: expect.any(String),
      });
      expect(chatService.filterVisiblePresenceTargets).not.toHaveBeenCalled();
      expect(chatService.getLastSeenAt).not.toHaveBeenCalled();
      expect(broadcast.isUserOnline).not.toHaveBeenCalled();
    });

    it('answers empty without touching presence when nothing was requested', async () => {
      const ack = jest.fn();
      await gateway['handlePresenceQuery'](
        fakeSocket() as never,
        { userIds: [] } as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith({});
      expect(chatService.filterVisiblePresenceTargets).not.toHaveBeenCalled();
    });
  });

  // 默认 2000 是按慢核定的;核更快的机器靠 WS_MAX_CONNECTIONS 调大,不用白开实例。
  describe('connection budget', () => {
    const build = (value: unknown) => {
      const config = {
        get: jest.fn((key: string) =>
          key === 'WS_MAX_CONNECTIONS' ? value : 'guest-secret',
        ),
      };
      return new ChatGateway(
        jwtService as never,
        sessionVerifier as never,
        chatService as never,
        broadcast as never,
        chatPush as never,
        redisService as never,
        prisma as never,
        config as never,
        presence as never,
        supportRecharge as never,
        directAutoReply as never,
        groupAutoMessages as never,
      );
    };

    it('takes the per-instance connection cap from WS_MAX_CONNECTIONS', () => {
      expect((build('5000') as any).admission.maxConnections).toBe(5000);
    });

    it('keeps 2000 when the variable is missing or malformed', () => {
      expect((build(undefined) as any).admission.maxConnections).toBe(2000);
      expect((build('lots') as any).admission.maxConnections).toBe(2000);
    });
  });

  describe('handleSend', () => {
    const payload = {
      conversationId: 'conv-1',
      type: 'text',
      content: { text: 'hi' },
      d: 'd1',
    };

    it('acks persisted message and broadcasts once', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      const ack = jest.fn();
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith({
        ok: true,
        messageId: 'msg-1',
        height: 7,
        d: 'd1',
      });
      expect(broadcast.emitMessage).toHaveBeenCalledTimes(1);
      expect(metrics.observeEvent).toHaveBeenCalledWith('send', 'success');
      expect(metrics.observeBroadcast).toHaveBeenCalledWith(
        'message',
        expect.any(Number),
      );
    });

    it('keeps push and durable follow-up after authorized realtime delivery fails closed', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: {
          directAutoReplyJobId: 'auto-job-1',
          supportRechargeJobId: 'recharge-job-1',
        },
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      broadcast.emitMessage.mockRejectedValueOnce(
        new Error('membership read failed'),
      );
      const ack = jest.fn();

      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );

      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({ ok: true, messageId: 'msg-1' }),
      );
      expect(chatPush.onMessageBroadcast).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'msg-1' }),
      );
      expect(supportRecharge.processEnqueuedJob).toHaveBeenCalledWith(
        'recharge-job-1',
      );
      expect(directAutoReply.processEnqueuedJob).toHaveBeenCalledWith(
        'auto-job-1',
      );
      // 已知任务 id:不再按消息 id 各查一次任务表。
      expect(supportRecharge.processMessage).not.toHaveBeenCalled();
      expect(directAutoReply.processMessage).not.toHaveBeenCalled();
    });

    // 群关键词自动回复:首次投递后尽力而为地交给服务匹配;幂等重发不再触发。
    it('hands a freshly sent message to the group keyword auto-reply', async () => {
      const message = {
        id: 'msg-k',
        conversationId: 'grp',
        height: 4,
        d: 'd1',
      };
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message,
      });
      groupAutoMessages.replyToKeyword.mockRejectedValueOnce(new Error('db'));
      const ack = jest.fn();
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
      expect(groupAutoMessages.replyToKeyword).toHaveBeenCalledWith(message);

      groupAutoMessages.replyToKeyword.mockClear();
      chatService.sendMessage.mockResolvedValue({
        reused: true,
        enqueuedJobs: null,
        message,
      });
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        jest.fn(),
      );
      expect(groupAutoMessages.replyToKeyword).not.toHaveBeenCalled();
    });

    // 原来每条消息(含群消息)都无条件按消息 id 各查一次两张任务表。
    it('kicks nothing when the send enqueued no job', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'msg-g', conversationId: 'grp', height: 3, d: 'd1' },
      });
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        jest.fn(),
      );
      for (const processor of [supportRecharge, directAutoReply]) {
        expect(processor.processMessage).not.toHaveBeenCalled();
        expect(processor.processEnqueuedJob).not.toHaveBeenCalled();
      }
    });

    it('kicks only the job that was actually enqueued', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: {
          directAutoReplyJobId: null,
          supportRechargeJobId: 'recharge-job-1',
        },
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        jest.fn(),
      );
      expect(supportRecharge.processEnqueuedJob).toHaveBeenCalledWith(
        'recharge-job-1',
      );
      expect(directAutoReply.processEnqueuedJob).not.toHaveBeenCalled();
      expect(directAutoReply.processMessage).not.toHaveBeenCalled();
    });

    // 幂等重发不知道首次发送入了什么:按消息 id 兜底查一次,首次发送若恰好在
    // 提交与 kick 之间宕机,重发能立刻补上。
    it('falls back to a lookup by message id for a direct idempotent replay', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: true,
        enqueuedJobs: null,
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        jest.fn(),
      );
      expect(supportRecharge.processMessage).toHaveBeenCalledWith('msg-1');
      expect(directAutoReply.processMessage).toHaveBeenCalledWith('msg-1');
      expect(supportRecharge.processEnqueuedJob).not.toHaveBeenCalled();
    });

    it('keeps the successful ack and redacts an immediate auto-reply kick failure', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: {
          directAutoReplyJobId: 'auto-job-1',
          supportRechargeJobId: null,
        },
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      directAutoReply.processEnqueuedJob.mockRejectedValueOnce(
        new Error('private message body for user u2'),
      );
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const ack = jest.fn();

      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );
      await Promise.resolve();

      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({ ok: true, messageId: 'msg-1' }),
      );
      expect(warn).toHaveBeenCalledWith({
        event: 'direct_auto_reply_immediate_kick_failed',
        category: 'PROCESSING_FAILED',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /private message body|user u2/,
      );
    });

    it('does not rebroadcast idempotent replays', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: true,
        enqueuedJobs: null,
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      const ack = jest.fn();
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
      expect(broadcast.emitMessage).not.toHaveBeenCalled();
    });

    it('maps service errorCode exceptions into the ack instead of throwing', async () => {
      const report = jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      chatService.sendMessage.mockRejectedValue(
        new ForbiddenException({
          message: '不是会话成员',
          errorCode: ChatErrorCode.NotMember,
        }),
      );
      const ack = jest.fn();
      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, code: ChatErrorCode.NotMember }),
      );
      expect(broadcast.emitMessage).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
      report.mockRestore();
    });

    it('reports a 5xx HttpException even when its body includes an errorCode', async () => {
      const report = jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      chatService.sendMessage.mockRejectedValue(
        new HttpException(
          {
            message: 'database failed',
            errorCode: ChatErrorCode.InvalidPayload,
          },
          500,
        ),
      );
      const ack = jest.fn();

      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        ack,
      );

      expect(report).toHaveBeenCalledWith(expect.any(HttpException), {
        component: 'ChatGateway',
        operation: 'send',
        kind: 'websocket',
      });
      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          code: ChatErrorCode.InvalidPayload,
        }),
      );
      report.mockRestore();
    });

    it('reports an unexpected send failure without user, conversation, or message content', async () => {
      const report = jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      chatService.sendMessage.mockRejectedValue(
        new Error('private message blue pineapple'),
      );
      const ack = jest.fn();

      await gateway['handleSend'](
        fakeSocket() as never,
        'unexpected-user',
        payload as never,
        ack,
      );

      expect(report).toHaveBeenCalledWith(expect.any(Error), {
        component: 'ChatGateway',
        operation: 'send',
        kind: 'websocket',
      });
      expect(JSON.stringify(report.mock.calls[0]?.[1])).not.toMatch(
        /unexpected-user|conv-1|blue pineapple|hi/,
      );
      report.mockRestore();
    });

    // 生产日志的格式化器会把 error 级别的整条字符串抹成 [redacted]:原来这条日志
    // 拼的是「用户 + 会话 + 堆栈」的字符串,压垮那次 6696 条里一条原因都看不到。
    it('logs an unexpected failure as structured fields that survive the log sanitizer', async () => {
      jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      const logged = jest
        .spyOn((gateway as any).logger, 'error')
        .mockImplementation(() => undefined);
      const failure = Object.assign(
        new Error(
          'timeout exceeded when trying to connect; text=blue pineapple',
        ),
        { code: 'P2024' },
      );
      failure.name = 'PrismaClientKnownRequestError';
      chatService.sendMessage.mockRejectedValue(failure);

      await gateway['handleSend'](
        fakeSocket() as never,
        'unexpected-user',
        payload as never,
        jest.fn(),
      );

      expect(logged).toHaveBeenCalledTimes(1);
      const entry = logged.mock.calls[0][0] as Record<string, unknown>;
      // 与 winston 的 safeFormat 同一道脱敏:对象连同 level / context 一起过。
      const written = sanitizeLogValue({
        ...entry,
        level: 'error',
        context: 'ChatGateway',
      });
      expect(written).toMatchObject({
        event: 'chat_action_failed',
        action: 'send',
        errorName: 'PrismaClientKnownRequestError',
        errorCode: 'P2024',
      });
      expect(JSON.stringify(written)).not.toMatch(
        /unexpected-user|conv-1|blue pineapple|timeout exceeded/,
      );
    });

    it('leaves the error code out of the log when it is not a short machine code', async () => {
      jest
        .spyOn(errorAggregation, 'reportOperationalError')
        .mockImplementation(() => undefined);
      const logged = jest
        .spyOn((gateway as any).logger, 'error')
        .mockImplementation(() => undefined);
      chatService.sendMessage.mockRejectedValue(
        Object.assign(new Error('boom'), {
          code: 'user u1 said blue pineapple',
        }),
      );

      await gateway['handleSend'](
        fakeSocket() as never,
        'u1',
        payload as never,
        jest.fn(),
      );

      expect(logged.mock.calls[0][0]).toMatchObject({
        errorName: 'Error',
        errorCode: undefined,
      });
    });

    describe('in-flight budget', () => {
      const sent = {
        // reused:不广播,名额在 sendMessage 落定后立刻归还。
        reused: true,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'm', conversationId: 'conv-1', height: 1, d: 'd1' },
      };
      type Settle = {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      };

      /** 把在途名额占满:每个发送都停在 sendMessage 上,返回各自的落定开关。 */
      async function fillBudget(): Promise<{
        settles: Settle[];
        running: Promise<void>[];
      }> {
        const settles: Settle[] = [];
        chatService.sendMessage.mockImplementation(
          () =>
            new Promise((resolve, reject) => settles.push({ resolve, reject })),
        );
        // 每个发送用不同的用户,避开逐用户的发送限流(20 条 / 10 秒)。
        const running = Array.from(
          { length: CHAT_SEND_MAX_IN_FLIGHT },
          (_, i) =>
            gateway['handleSend'](
              fakeSocket() as never,
              `busy-${i}`,
              payload as never,
              jest.fn(),
            ),
        );
        while (settles.length < CHAT_SEND_MAX_IN_FLIGHT) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        return { settles, running };
      }

      it('sheds a new send at once when the budget is full, without touching the service', async () => {
        const { settles, running } = await fillBudget();
        const ack = jest.fn();

        await gateway['handleSend'](
          fakeSocket() as never,
          'late-user',
          payload as never,
          ack,
        );

        expect(ack).toHaveBeenCalledWith(
          expect.objectContaining({
            ok: false,
            code: ChatErrorCode.RateLimited,
          }),
        );
        expect(chatService.sendMessage).toHaveBeenCalledTimes(
          CHAT_SEND_MAX_IN_FLIGHT,
        );
        // 与逐用户限流分开计数:这一条是「后端扛不住了」,不是「这个人发太快」。
        expect(metrics.observeEvent).toHaveBeenCalledWith('send', 'overloaded');
        expect(metrics.observeEvent).not.toHaveBeenCalledWith(
          'send',
          'rate_limited',
        );

        settles.forEach(({ resolve }) => resolve(sent));
        await Promise.all(running);
      });

      it('returns the slot when a send finishes, whether it succeeded or failed', async () => {
        jest
          .spyOn(errorAggregation, 'reportOperationalError')
          .mockImplementation(() => undefined);
        jest
          .spyOn((gateway as any).logger, 'error')
          .mockImplementation(() => undefined);
        const { settles, running } = await fillBudget();
        settles[0].resolve(sent);
        settles[1].reject(new Error('db down'));
        await Promise.all(running.slice(0, 2));

        // 腾出两个名额:接下来两条照常进服务层。
        chatService.sendMessage.mockResolvedValue(sent);
        const acks = [jest.fn(), jest.fn()];
        const admitted = acks.map((ack, i) =>
          gateway['handleSend'](
            fakeSocket() as never,
            `next-${i}`,
            payload as never,
            ack,
          ),
        );
        await Promise.all(admitted);
        for (const ack of acks) {
          expect(ack).toHaveBeenCalledWith(
            expect.objectContaining({ ok: true }),
          );
        }

        settles.slice(2).forEach(({ resolve }) => resolve(sent));
        await Promise.all(running);
        expect((gateway as any).sendsInFlight).toBe(0);
      });

      // 进了 handleSend 又没走到服务层的两条早退路径,同样要把名额还回去。
      it('keeps no slot for a send turned away by the per-user limiter or the guest gate', async () => {
        chatService.sendMessage.mockResolvedValue(sent);
        for (let i = 0; i < 21; i += 1) {
          await gateway['handleSend'](
            fakeSocket() as never,
            'flood-user-2',
            payload as never,
            jest.fn(),
          );
        }
        const guestAck = jest.fn();
        await gateway['handleSend'](
          fakeSocket({
            data: { userId: 'guest-1', guestConversationId: 'conv-1' },
          }) as never,
          'guest-1',
          { ...payload, type: 'note-card' } as never,
          guestAck,
        );

        expect(metrics.observeEvent).toHaveBeenCalledWith(
          'send',
          'rate_limited',
        );
        expect(guestAck).toHaveBeenCalledWith(
          expect.objectContaining({
            ok: false,
            code: ChatErrorCode.InvalidPayload,
          }),
        );
        expect((gateway as any).sendsInFlight).toBe(0);
      });
    });

    it('rate limits per authenticated user with an explicit ack code', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'm', conversationId: 'conv-1', height: 1, d: 'd' },
      });
      const socket = fakeSocket({ id: 'flooder' });
      const acks: unknown[] = [];
      for (let i = 0; i < 21; i += 1) {
        await gateway['handleSend'](
          socket as never,
          'flood-user',
          payload as never,
          (a: unknown) => acks.push(a),
        );
      }
      expect(acks[20]).toMatchObject({
        ok: false,
        code: ChatErrorCode.RateLimited,
      });
      expect(chatService.sendMessage).toHaveBeenCalledTimes(20);
      expect(metrics.observeEvent).toHaveBeenCalledWith('send', 'rate_limited');
    });

    // 配额按用户算,不按连接算。按 socket.id 计数的话,发满就重连是一个免费的
    // 配额重置 —— 限流形同虚设。换一条 socket 继续发,必须仍然被拒。
    it('keeps the budget across reconnects (a new socket does not reset it)', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'm', conversationId: 'conv-1', height: 1, d: 'd' },
      });
      for (let i = 0; i < 20; i += 1) {
        await gateway['handleSend'](
          fakeSocket({ id: `sock-${i}` }) as never,
          'reconnect-user',
          payload as never,
          () => {},
        );
      }
      chatService.sendMessage.mockClear();

      const ack = jest.fn();
      await gateway['handleSend'](
        fakeSocket({ id: 'brand-new-socket' }) as never,
        'reconnect-user',
        payload as never,
        ack,
      );

      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({ code: ChatErrorCode.RateLimited }),
      );
      expect(chatService.sendMessage).not.toHaveBeenCalled();
    });

    it('survives a missing ack callback', async () => {
      chatService.sendMessage.mockResolvedValue({
        reused: false,
        enqueuedJobs: NOTHING_ENQUEUED,
        message: { id: 'msg-1', conversationId: 'conv-1', height: 7, d: 'd1' },
      });
      await expect(
        gateway['handleSend'](fakeSocket() as never, 'u1', payload as never),
      ).resolves.toBeUndefined();
    });

    // 访客页只会产出 text/image/video。卡片类消息是指针:一条伪造的 note-card
    // 会让访客经 GET /temp-chat/guest/messages/:id/note 读到任意 available 笔记。
    // 类型闸门必须在网关按 socket 身份收口,不能指望 validateSendPayload。
    describe('temp-chat guest sockets', () => {
      const guestSocket = () =>
        fakeSocket({
          data: { userId: 'guest-send-1', guestConversationId: 'conv-9' },
        });

      it('rejects a card type from a guest before it reaches the service', async () => {
        const ack = jest.fn();
        await gateway['handleSend'](
          guestSocket() as never,
          'guest-send-1',
          {
            conversationId: 'conv-9',
            type: 'note-card',
            content: { noteId: 'note-1' },
            d: 'd1',
          } as never,
          ack,
        );
        expect(ack).toHaveBeenCalledWith(
          expect.objectContaining({
            ok: false,
            code: ChatErrorCode.InvalidPayload,
          }),
        );
        expect(chatService.sendMessage).not.toHaveBeenCalled();
      });

      it('still lets a guest send plain text', async () => {
        chatService.sendMessage.mockResolvedValue({
          reused: false,
          enqueuedJobs: NOTHING_ENQUEUED,
          message: {
            id: 'msg-g',
            conversationId: 'conv-9',
            height: 1,
            d: 'd1',
          },
        });
        const ack = jest.fn();
        await gateway['handleSend'](
          guestSocket() as never,
          'guest-send-1',
          { ...payload, conversationId: 'conv-9' } as never,
          ack,
        );
        expect(chatService.sendMessage).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledWith(
          expect.objectContaining({ ok: true, messageId: 'msg-g' }),
        );
      });

      it('does not narrow the type list for an app member', async () => {
        chatService.sendMessage.mockResolvedValue({
          reused: false,
          enqueuedJobs: NOTHING_ENQUEUED,
          message: {
            id: 'msg-m',
            conversationId: 'conv-1',
            height: 1,
            d: 'd1',
          },
        });
        const ack = jest.fn();
        await gateway['handleSend'](
          fakeSocket({ data: { userId: 'member-send-1' } }) as never,
          'member-send-1',
          {
            conversationId: 'conv-1',
            type: 'note-card',
            content: { noteId: 'note-1' },
            d: 'd1',
          } as never,
          ack,
        );
        expect(chatService.sendMessage).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledWith(
          expect.objectContaining({ ok: true, messageId: 'msg-m' }),
        );
      });
    });
  });

  describe('handleEdit', () => {
    it('keeps the committed success ack and fails closed when authorized edit delivery rejects', async () => {
      chatService.editMessage.mockResolvedValue({
        height: 3,
        content: { text: 'updated private content' },
        editedAt: '2026-09-03T00:00:00.000Z',
        revision: 8,
      });
      broadcast.emitEdit.mockRejectedValueOnce(
        new Error('private edit adapter detail'),
      );
      const warn = jest
        .spyOn((gateway as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const ack = jest.fn();

      await gateway['handleEdit'](
        'u1',
        {
          conversationId: 'conv-1',
          messageId: 'message-1',
          content: { text: 'updated private content' },
        },
        ack,
      );

      expect(ack).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith({ ok: true });
      expect(broadcast.emitEdit).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        messageId: 'message-1',
        height: 3,
        content: { text: 'updated private content' },
        editedAt: '2026-09-03T00:00:00.000Z',
        // 客户端据此推进本会话的同步游标。
        revision: 8,
      });
      expect(broadcast.emitMessage).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'edit realtime broadcast failed after commit (Error)',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(
        'private edit adapter detail',
      );
      warn.mockRestore();
    });
  });

  describe('handleReaction', () => {
    it('broadcasts the new revision the reaction was assigned', async () => {
      chatService.toggleReaction.mockResolvedValue({
        changed: true,
        revision: 12,
      });
      const ack = jest.fn();

      await gateway['handleReaction'](
        'u1',
        {
          conversationId: 'conv-1',
          messageId: 'message-1',
          emoji: '👍',
          op: 'add',
        },
        ack,
      );

      expect(ack).toHaveBeenCalledWith({ ok: true });
      expect(broadcast.emitReaction).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        messageId: 'message-1',
        emoji: '👍',
        op: 'add',
        userId: 'u1',
        revision: 12,
      });
    });

    it('stays silent when nothing changed', async () => {
      chatService.toggleReaction.mockResolvedValue({
        changed: false,
        revision: null,
      });

      await gateway['handleReaction'](
        'u1',
        {
          conversationId: 'conv-1',
          messageId: 'message-1',
          emoji: '👍',
          op: 'add',
        },
        jest.fn(),
      );

      expect(broadcast.emitReaction).not.toHaveBeenCalled();
    });
  });

  describe('handleRead', () => {
    it('acks and broadcasts only when the watermark advanced', async () => {
      chatService.markRead.mockResolvedValue({
        advanced: true,
        height: 5,
        conversationType: 'DIRECT',
      });
      const ack = jest.fn();
      await gateway['handleRead'](
        fakeSocket() as never,
        'u1',
        { conversationId: 'conv-1', height: 5 },
        ack,
      );
      expect(ack).toHaveBeenCalledWith({ ok: true });
      expect(broadcast.emitRead).toHaveBeenCalledWith(
        { conversationId: 'conv-1', userId: 'u1', height: 5 },
        { readerOnly: false },
      );

      broadcast.emitRead.mockClear();
      chatService.markRead.mockResolvedValue({
        advanced: false,
        height: 4,
        conversationType: 'DIRECT',
      });
      await gateway['handleRead'](
        fakeSocket() as never,
        'u1',
        { conversationId: 'conv-1', height: 4 },
        jest.fn(),
      );
      expect(broadcast.emitRead).not.toHaveBeenCalled();
    });

    // 群聊的「已读」只在本人的未读和逐条已读(按需查询)里用,别人的界面不渲染
    // 谁读到了哪 —— 广播给全群就是每读一次向每个在线成员投一帧。只同步本人的其它设备。
    it('sends group read receipts only to the reader own devices', async () => {
      chatService.markRead.mockResolvedValue({
        advanced: true,
        height: 7,
        conversationType: 'GROUP',
      });
      await gateway['handleRead'](
        fakeSocket() as never,
        'u1',
        { conversationId: 'group-1', height: 7 },
        jest.fn(),
      );
      expect(broadcast.emitRead).toHaveBeenCalledWith(
        { conversationId: 'group-1', userId: 'u1', height: 7 },
        { readerOnly: true },
      );
    });

    // 其他带 ack 的处理器都先做 typeof 校验;read 把 payload.conversationId 原样
    // 塞进 Prisma,一个数字就换来 PrismaClientValidationError → 500 分支 + 每条
    // 事件一次 Sentry 上报。
    it('acks InvalidPayload for a non-string conversationId without touching the service', async () => {
      const ack = jest.fn();
      await gateway['handleRead'](
        fakeSocket() as never,
        'u-read-bad',
        { conversationId: 123, height: 1 } as never,
        ack,
      );
      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          code: ChatErrorCode.InvalidPayload,
        }),
      );
      expect(chatService.markRead).not.toHaveBeenCalled();
    });
  });

  describe('handleTyping', () => {
    it('forwards typing only for rooms the socket actually joined', async () => {
      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });
      expect(broadcast.emitTyping).toHaveBeenCalledWith(
        { conversationId: 'conv-1', userId: 'u1' },
        'socket-1',
      );

      broadcast.emitTyping.mockClear();
      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-other',
      });
      expect(broadcast.emitTyping).not.toHaveBeenCalled();
    });

    // 客户端已经按同一份设置门禁过一次,但设置存在服务端、还能多端登录:
    // 在 A 设备关掉之后 B 设备的缓存到下次连接才追平,这中间它照样上报。
    it('drops typing in a direct chat once the direct switch is off', async () => {
      chatService.getTypingPolicy.mockResolvedValue({
        direct: false,
        group: true,
      });
      chatService.getConversationType.mockResolvedValue('DIRECT');

      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });

      expect(broadcast.emitTyping).not.toHaveBeenCalled();
    });

    it('still forwards group typing while only the direct switch is off', async () => {
      chatService.getTypingPolicy.mockResolvedValue({
        direct: false,
        group: true,
      });
      chatService.getConversationType.mockResolvedValue('GROUP');

      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });

      expect(broadcast.emitTyping).toHaveBeenCalledTimes(1);
    });

    it('drops typing in a group once the group switch is off', async () => {
      chatService.getTypingPolicy.mockResolvedValue({
        direct: true,
        group: false,
      });
      chatService.getConversationType.mockResolvedValue('GROUP');

      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });

      expect(broadcast.emitTyping).not.toHaveBeenCalled();
    });

    // 两个开关同为开 / 同为关时不需要知道类型 —— 绝大多数用户落在第一种,
    // 常态下一次类型查询都不该发生。
    it('never looks up the conversation type when both switches agree', async () => {
      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });
      expect(chatService.getConversationType).not.toHaveBeenCalled();

      chatService.getTypingPolicy.mockResolvedValue({
        direct: false,
        group: false,
      });
      (gateway as any).typingPolicyCache.clear();
      broadcast.emitTyping.mockClear();

      await gateway['handleTyping'](fakeSocket() as never, 'u1', {
        conversationId: 'conv-1',
      });
      expect(broadcast.emitTyping).not.toHaveBeenCalled();
      expect(chatService.getConversationType).not.toHaveBeenCalled();
    });

    // 这两条各用自己的 userId:typing 限流器按 userId 记额度,而 gateway 实例是
    // 整个 describe 共用的,沿用 'u1' 会把前面用例消耗掉的额度算进来。
    it('caches the policy so typing bursts do not hit the database per event', async () => {
      for (let i = 0; i < 5; i += 1) {
        await gateway['handleTyping'](fakeSocket() as never, 'u-burst', {
          conversationId: 'conv-1',
        });
      }
      expect(chatService.getTypingPolicy).toHaveBeenCalledTimes(1);
      expect(broadcast.emitTyping).toHaveBeenCalledTimes(5);
    });

    // 隐私闸读不出来时不转发:放行的代价是一次数据库抖动就让关掉开关的人重新
    // 开始泄漏「正在输入」,而且没人会注意到。与 presence 查询失败 ack({}) 同规则。
    it('drops typing when the policy lookup fails', async () => {
      chatService.getTypingPolicy.mockRejectedValue(new Error('db down'));

      await gateway['handleTyping'](fakeSocket() as never, 'u-policy-fail', {
        conversationId: 'conv-1',
      });

      expect(broadcast.emitTyping).not.toHaveBeenCalled();
    });

    it('drops typing when the conversation type cannot be resolved', async () => {
      chatService.getTypingPolicy.mockResolvedValue({
        direct: false,
        group: true,
      });
      chatService.getConversationType.mockRejectedValue(new Error('db down'));

      await gateway['handleTyping'](fakeSocket() as never, 'u-type-fail', {
        conversationId: 'conv-1',
      });

      expect(broadcast.emitTyping).not.toHaveBeenCalled();
    });

    // 缓存靠 TTL 追平的话,PATCH 落在别的实例时会留出一段仍在转发的窗口。
    // 隐私变更通过 Redis 频道广播失效,收到就丢掉那个用户那一份。
    it('drops the cached policy when a privacy change arrives from another instance', async () => {
      let handler: ((channel: string, message: string) => void) | null = null;
      redisService.isEnabled.mockReturnValue(true);
      redisService.subscribePattern.mockImplementation(
        async (_pattern: string, cb: (c: string, m: string) => void) => {
          handler = cb;
          return true;
        },
      );
      (gateway as any).privacySubscribed = false;
      gateway['ensurePrivacySubscription']();
      await Promise.resolve();
      await Promise.resolve();

      (gateway as any).typingPolicyCache.set('u9', {
        direct: true,
        group: true,
        expiresAt: Date.now() + 30_000,
      });
      handler?.('circle:privacy:changed', 'u9');

      expect((gateway as any).typingPolicyCache.has('u9')).toBe(false);
      redisService.isEnabled.mockReturnValue(false);
      redisService.subscribePattern.mockResolvedValue(true);
    });
  });
});
