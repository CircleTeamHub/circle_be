import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ChatErrorCode } from 'src/common/app-error-codes';
import { ChatGroupEventService } from './chat-group-event.service';

/**
 * 群日志的读侧闸门与分页契约:圈子群同成员目录(圈主/管理员),独立群聊全员;
 * (createdAt, id) 复合游标,坏游标 400 而不是静默从头翻;尽力而为的 record()
 * 吞错,事务内的 recordInTx 抛错。
 */
describe('ChatGroupEventService', () => {
  const prisma = {
    $queryRaw: jest.fn(),
    chatMember: { findUnique: jest.fn(), findMany: jest.fn() },
    circleMember: { findUnique: jest.fn() },
    chatGroupEvent: { findMany: jest.fn(), create: jest.fn() },
    user: { findMany: jest.fn() },
  };
  const service = new ChatGroupEventService(prisma as never);

  const seat = (overrides: Record<string, unknown> = {}) => ({
    leftAt: null,
    role: 'ADMIN',
    conversation: { type: 'GROUP', circleID: null, ownerID: 'owner-1' },
    ...overrides,
  });
  const row = (n: number, overrides: Record<string, unknown> = {}) => ({
    id: `event-${n}`,
    conversationID: 'conv-1',
    kind: 'member-joined',
    actorID: 'owner-1',
    targetIDs: ['u-2'],
    payload: null,
    createdAt: new Date(Date.UTC(2026, 8, 8, 0, 0, n)),
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.chatMember.findUnique.mockResolvedValue(seat());
    // 群日志的人名与气泡同口径:默认没人设群昵称。
    prisma.chatMember.findMany.mockResolvedValue([]);
    prisma.chatGroupEvent.findMany.mockResolvedValue([]);
    prisma.user.findMany.mockResolvedValue([]);
  });

  it.each([
    'group-renamed',
    'group-avatar-updated',
    'group-notice-updated',
    'group-created',
    'history-cleared',
  ] as const)(
    'does not persist routine %s edits as group log notifications',
    async (kind) => {
      await service.recordInTx(prisma as never, 'conv-1', {
        kind,
        actorId: 'owner',
      });
      expect(prisma.chatGroupEvent.create).not.toHaveBeenCalled();
    },
  );

  it('filters historical routine edits before cursor pagination', async () => {
    await service.listEvents('owner-1', 'conv-1', { limit: 2 });
    const where = prisma.chatGroupEvent.findMany.mock.calls[0][0].where;
    expect(where.kind.in).toContain('member-removed');
    expect(where.kind.in).not.toEqual(
      expect.arrayContaining([
        'group-renamed',
        'group-avatar-updated',
        'group-notice-updated',
      ]),
    );
  });

  // 产品口径(11.16 清单第 48 条):群日志看成员进出(加入/退出/被踢/入群申请/
  // 拉黑)和管理操作(禁言/权限/群主/进群开关);建群、清空群记录不进群日志,
  // 旧行也不再列出。
  it('lists only member movement and moderation events, hiding old created/cleared rows', async () => {
    await service.listEvents('owner-1', 'conv-1', { limit: 2 });
    const where = prisma.chatGroupEvent.findMany.mock.calls[0][0].where;
    expect(where.kind.in).toEqual(
      expect.arrayContaining([
        'admission-reviewed',
        'member-banned',
        'member-joined',
        'member-left',
        'member-removed',
        'member-role-changed',
        'member-silenced',
        'member-unsilenced',
        'mute-all-changed',
        'owner-transferred',
        'policy-changed',
      ]),
    );
    expect(where.kind.in).toHaveLength(11);
  });

  it('searches the requested person role in the database before pagination', async () => {
    prisma.$queryRaw.mockResolvedValue([{ id: 'event-1' }]);
    prisma.chatGroupEvent.findMany.mockResolvedValue([row(1)]);
    await service.listEvents('owner-1', 'conv-1', {
      keyword: "name'--",
      person: 'actor',
      limit: 2,
    });
    const sql = prisma.$queryRaw.mock.calls[0][0];
    expect(sql.values).toContain("%name'--%");
    expect(sql.strings.join('')).toContain('operatorId');
    expect(sql.strings.join('')).not.toContain("name'--");
    expect(prisma.chatGroupEvent.findMany.mock.calls[0][0].where.id).toEqual({
      in: ['event-1'],
    });
  });

  it('returns real invitation and operator identities for a reviewed admission', async () => {
    prisma.chatGroupEvent.findMany.mockResolvedValue([
      row(1, {
        payload: {
          status: 'JOINED',
          source: 'INVITE',
          inviterId: 'inviter',
          operatorId: 'operator',
        },
      }),
    ]);
    prisma.user.findMany.mockResolvedValue([
      { id: 'inviter', nickname: 'Inviter', avatarUrl: null },
      { id: 'operator', nickname: 'Operator', avatarUrl: null },
    ]);
    const page = await service.listEvents('owner-1', 'conv-1', {});
    expect(page.events[0].review).toMatchObject({
      status: 'JOINED',
      source: 'INVITE',
      inviter: { id: 'inviter' },
      operator: { id: 'operator' },
    });
  });

  it('rejects callers without an active seat', async () => {
    prisma.chatMember.findUnique.mockResolvedValue(null);
    await expect(service.listEvents('u-1', 'conv-1', {})).rejects.toMatchObject(
      {
        constructor: ForbiddenException,
        response: { errorCode: ChatErrorCode.NotMember },
      },
    );
    expect(prisma.chatGroupEvent.findMany).not.toHaveBeenCalled();
  });

  it('keeps standalone management logs private from ordinary members', async () => {
    prisma.chatMember.findUnique.mockResolvedValue(seat({ role: 'MEMBER' }));
    await expect(
      service.listEvents('u-2', 'conv-1', {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.chatGroupEvent.findMany).not.toHaveBeenCalled();
  });

  it('gates circle groups like the member directory (owner/admin only)', async () => {
    prisma.chatMember.findUnique.mockResolvedValue(
      seat({ conversation: { type: 'GROUP', circleID: 'circle-1' } }),
    );
    prisma.circleMember.findUnique.mockResolvedValue({
      role: 'MEMBER',
      status: 'ACTIVE',
    });
    await expect(service.listEvents('u-1', 'conv-1', {})).rejects.toMatchObject(
      {
        constructor: ForbiddenException,
        response: { errorCode: ChatErrorCode.MemberDirectoryForbidden },
      },
    );

    prisma.circleMember.findUnique.mockResolvedValue({
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await expect(service.listEvents('u-1', 'conv-1', {})).resolves.toEqual({
      events: [],
      nextCursor: null,
    });
  });

  it('lets standalone managers read the log', async () => {
    prisma.chatGroupEvent.findMany.mockResolvedValue([row(1)]);
    prisma.user.findMany.mockResolvedValue([
      { id: 'owner-1', nickname: 'Owner', avatarUrl: null },
    ]);
    const page = await service.listEvents('u-2', 'conv-1', {});
    expect(prisma.circleMember.findUnique).not.toHaveBeenCalled();
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      id: 'event-1',
      kind: 'member-joined',
      actor: { id: 'owner-1', nickname: 'Owner', alias: null },
      // 查不到的账号保留 id、昵称空串,由客户端兜底文案。
      targets: [{ id: 'u-2', nickname: '', avatarUrl: null, alias: null }],
      payload: null,
    });
    expect(page.nextCursor).toBeNull();
  });

  it('shows the group nickname of the people in the log', async () => {
    prisma.chatGroupEvent.findMany.mockResolvedValue([row(1)]);
    prisma.user.findMany.mockResolvedValue([
      { id: 'owner-1', nickname: 'Owner', avatarUrl: null },
    ]);
    prisma.chatMember.findMany.mockResolvedValue([
      { conversationID: 'conv-1', userID: 'owner-1', alias: '群主本人' },
    ]);
    const page = await service.listEvents('u-2', 'conv-1', {});
    expect(page.events[0].actor).toMatchObject({
      id: 'owner-1',
      nickname: 'Owner',
      alias: '群主本人',
    });
    // 群昵称按 (会话, 用户) 取:只查本会话、只取设了昵称的座位。
    expect(prisma.chatMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ alias: { not: null } }),
      }),
    );
  });

  it('paginates with a (createdAt, id) keyset cursor', async () => {
    prisma.chatGroupEvent.findMany.mockResolvedValue([row(3), row(2), row(1)]);
    const first = await service.listEvents('u-2', 'conv-1', { limit: 2 });
    expect(prisma.chatGroupEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 3,
      }),
    );
    expect(first.events.map((e) => e.id)).toEqual(['event-3', 'event-2']);
    expect(first.nextCursor).toEqual(expect.any(String));

    prisma.chatGroupEvent.findMany.mockResolvedValue([row(1)]);
    const second = await service.listEvents('u-2', 'conv-1', {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    const where = prisma.chatGroupEvent.findMany.mock.calls[1][0].where;
    expect(where.OR).toEqual([
      { createdAt: { lt: row(2).createdAt } },
      { createdAt: row(2).createdAt, id: { lt: 'event-2' } },
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it('rejects a cursor it cannot decode instead of restarting from the top', async () => {
    await expect(
      service.listEvents('u-2', 'conv-1', { cursor: 'not-a-cursor' }),
    ).rejects.toMatchObject({
      constructor: BadRequestException,
      response: { errorCode: ChatErrorCode.InvalidPayload },
    });
    expect(prisma.chatGroupEvent.findMany).not.toHaveBeenCalled();
  });

  it('dedupes targets and stores the payload on recordInTx', async () => {
    await service.recordInTx(prisma as never, 'conv-1', {
      kind: 'member-joined',
      actorId: 'owner-1',
      targetIds: ['u-2', 'u-2', 'u-3'],
      payload: { via: 'qr' },
    });
    expect(prisma.chatGroupEvent.create).toHaveBeenCalledWith({
      data: {
        conversationID: 'conv-1',
        kind: 'member-joined',
        actorID: 'owner-1',
        targetIDs: ['u-2', 'u-3'],
        payload: { via: 'qr' },
      },
    });
  });

  it('record() is best-effort while recordInTx propagates failures', async () => {
    prisma.chatGroupEvent.create.mockRejectedValue(new Error('db down'));
    await expect(
      service.record('conv-1', { kind: 'member-left', actorId: 'u-2' }),
    ).resolves.toBeUndefined();
    await expect(
      service.recordInTx(prisma as never, 'conv-1', {
        kind: 'member-left',
        actorId: 'u-2',
      }),
    ).rejects.toThrow('db down');
  });
});
