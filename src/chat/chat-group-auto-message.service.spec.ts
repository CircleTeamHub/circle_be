import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ChatErrorCode } from 'src/common/app-error-codes';
import {
  ChatGroupAutoMessageService,
  GROUP_AUTO_REPLY_MAX,
} from './chat-group-auto-message.service';
import type { ChatMessageDto } from './chat.types';

/**
 * 群欢迎语 + 关键词自动回复(飞书 11.16 清单:群主/管理员可设置,以群主名义发)。
 * 钉住:只有群主/管理员能读写配置;关键词不分大小写包含匹配、群主自己的消息和
 * 自动回复本身不触发、冷却抢占失败就不发;欢迎语 @ 新人、不 @ 群主、空串不发。
 */
describe('ChatGroupAutoMessageService', () => {
  const tx = {
    chatGroupAutoReply: { updateMany: jest.fn() },
    chatMember: { findUnique: jest.fn() },
  };
  const prisma = {
    $transaction: jest.fn(),
    chatConversation: { findUnique: jest.fn() },
    circle: { findUnique: jest.fn() },
    chatMember: { findUnique: jest.fn(), findMany: jest.fn() },
    chatGroupAutoMessage: { findUnique: jest.fn(), upsert: jest.fn() },
    chatGroupAutoReply: {
      findMany: jest.fn(),
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
    user: { findMany: jest.fn() },
  };
  const systemMessage = { insertServerMessage: jest.fn() };
  const sensitiveWords = { check: jest.fn() };
  const groupSettings = {
    preflightGroup: jest.fn(),
    lockGroupForManager: jest.fn(),
  };
  const service = new ChatGroupAutoMessageService(
    prisma as never,
    systemMessage as never,
    sensitiveWords as never,
    groupSettings as never,
  );

  const textMessage = (
    overrides: Partial<ChatMessageDto> = {},
  ): ChatMessageDto =>
    ({
      id: 'msg-1',
      conversationId: 'conv-1',
      height: 5,
      type: 'text',
      content: { text: '请问店铺地址在哪' },
      sender: { id: 'member-1', nickname: 'M', avatarUrl: null },
      ...overrides,
    }) as ChatMessageDto;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(
      (fn: (client: typeof prisma) => unknown) => fn(prisma),
    );
    groupSettings.preflightGroup.mockResolvedValue({
      circleID: null,
      actorRole: 'ADMIN',
    });
    sensitiveWords.check.mockReturnValue({ blocked: false });
    prisma.chatConversation.findUnique.mockResolvedValue({
      type: 'GROUP',
      ownerID: 'owner-1',
      circleID: null,
    });
    prisma.chatMember.findUnique.mockResolvedValue({ leftAt: null });
    tx.chatMember.findUnique.mockResolvedValue({ leftAt: null });
    tx.chatGroupAutoReply.updateMany.mockResolvedValue({ count: 1 });
    prisma.chatGroupAutoMessage.findUnique.mockResolvedValue(null);
    prisma.chatGroupAutoReply.findMany.mockResolvedValue([]);
    prisma.chatMember.findMany.mockResolvedValue([]);
    prisma.user.findMany.mockResolvedValue([]);
    systemMessage.insertServerMessage.mockImplementation(
      async (
        _conversationId: string,
        _input: unknown,
        options: { guard?: (client: typeof tx) => Promise<void> } = {},
      ) => {
        await options.guard?.(tx);
        return {};
      },
    );
  });

  describe('config', () => {
    it('is closed to ordinary members', async () => {
      groupSettings.preflightGroup.mockResolvedValue({
        circleID: null,
        actorRole: 'MEMBER',
      });
      await expect(service.getConfig('u-1', 'conv-1')).rejects.toMatchObject({
        response: { errorCode: ChatErrorCode.GroupManagerOnly },
      });
      await expect(
        service.setWelcome('u-1', 'conv-1', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.chatGroupAutoMessage.upsert).not.toHaveBeenCalled();
    });

    it('returns the welcome text and rules in their saved order', async () => {
      prisma.chatGroupAutoMessage.findUnique.mockResolvedValue({
        welcomeText: '欢迎',
      });
      prisma.chatGroupAutoReply.findMany.mockResolvedValue([
        { id: 'r1', keyword: '地址', replyText: '上海' },
      ]);
      await expect(service.getConfig('admin', 'conv-1')).resolves.toEqual({
        welcomeText: '欢迎',
        autoReplies: [{ id: 'r1', keyword: '地址', replyText: '上海' }],
        replyRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(prisma.chatGroupAutoReply.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { conversationID: 'conv-1' },
          orderBy: { position: 'asc' },
        }),
      );
    });

    it('saves a trimmed welcome text and refuses blocked words', async () => {
      await service.setWelcome('admin', 'conv-1', '  欢迎新朋友  ');
      expect(prisma.chatGroupAutoMessage.upsert).toHaveBeenCalledWith({
        where: { conversationID: 'conv-1' },
        create: {
          conversationID: 'conv-1',
          welcomeText: '欢迎新朋友',
          updatedByID: 'admin',
        },
        update: { welcomeText: '欢迎新朋友', updatedByID: 'admin' },
      });

      sensitiveWords.check.mockReturnValue({ blocked: true, word: 'x' });
      await expect(
        service.setWelcome('admin', 'conv-1', 'bad'),
      ).rejects.toMatchObject({
        response: { errorCode: ChatErrorCode.SensitiveWord },
      });
    });

    it('replaces the whole rule list in one transaction, keeping order', async () => {
      const previous = await service.getConfig('admin', 'conv-1');
      await service.setReplies(
        'admin',
        'conv-1',
        [
          { keyword: ' 地址 ', replyText: ' 上海 ' },
          { keyword: '营业时间', replyText: '10-22' },
        ],
        previous.replyRevision,
      );
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(groupSettings.lockGroupForManager).toHaveBeenCalledWith(
        prisma,
        'conv-1',
        'admin',
      );
      expect(prisma.chatGroupAutoReply.deleteMany).not.toHaveBeenCalled();
      expect(prisma.chatGroupAutoReply.createMany).toHaveBeenCalledWith({
        data: [
          {
            conversationID: 'conv-1',
            keyword: '地址',
            replyText: '上海',
            position: 0,
          },
          {
            conversationID: 'conv-1',
            keyword: '营业时间',
            replyText: '10-22',
            position: 1,
          },
        ],
      });
    });

    it('rejects a stale revision before changing stored rules', async () => {
      prisma.chatGroupAutoReply.findMany.mockResolvedValue([
        { id: 'other-admin-rule', keyword: '价格', replyText: '见公告' },
      ]);
      await expect(
        service.setReplies('admin', 'conv-1', [], 'stale'),
      ).rejects.toMatchObject({ status: 409 });
      expect(prisma.chatGroupAutoReply.deleteMany).not.toHaveBeenCalled();
      expect(prisma.chatGroupAutoReply.createMany).not.toHaveBeenCalled();
    });

    it('rejects duplicate keywords (case-insensitive) and oversize lists', async () => {
      await expect(
        service.setReplies(
          'admin',
          'conv-1',
          [
            { keyword: 'Wifi', replyText: 'a' },
            { keyword: 'wifi ', replyText: 'b' },
          ],
          'unused',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      const tooMany = Array.from(
        { length: GROUP_AUTO_REPLY_MAX + 1 },
        (_, n) => ({ keyword: `k${n}`, replyText: 'r' }),
      );
      await expect(
        service.setReplies('admin', 'conv-1', tooMany, 'unused'),
      ).rejects.toMatchObject({
        response: { errorCode: ChatErrorCode.InvalidPayload },
      });
      expect(prisma.chatGroupAutoReply.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('keyword replies', () => {
    beforeEach(() => {
      prisma.chatGroupAutoReply.findMany.mockResolvedValue([
        { id: 'r1', keyword: 'WiFi', replyText: '密码 8888' },
        { id: 'r2', keyword: '地址', replyText: '上海市某路 1 号' },
      ]);
    });

    it('replies as the group owner when a member message contains a keyword', async () => {
      await service.replyToKeyword(textMessage());
      expect(systemMessage.insertServerMessage).toHaveBeenCalledWith(
        'conv-1',
        {
          senderID: 'owner-1',
          type: 'text',
          content: { text: '上海市某路 1 号', autoReply: true },
          clientMessageId: 'group-auto-reply:msg-1',
        },
        { guard: expect.any(Function) },
      );
      // 冷却在会话行锁之后抢占:30 秒内同一条规则只有一个回复能落库。
      expect(tx.chatGroupAutoReply.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'r2',
          OR: [
            { lastRepliedAt: null },
            { lastRepliedAt: { lt: expect.any(Date) } },
          ],
        },
        data: { lastRepliedAt: expect.any(Date) },
      });
    });

    it('matches keywords ignoring case', async () => {
      await service.replyToKeyword(
        textMessage({ content: { text: 'wifi 是多少' } }),
      );
      expect(systemMessage.insertServerMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({
          content: { text: '密码 8888', autoReply: true },
        }),
        expect.anything(),
      );
    });

    it('stays quiet within the cooldown', async () => {
      tx.chatGroupAutoReply.updateMany.mockResolvedValue({ count: 0 });
      systemMessage.insertServerMessage.mockImplementation(
        async (
          _id: string,
          _input: unknown,
          options: { guard: (client: typeof tx) => Promise<void> },
        ) => {
          await options.guard(tx);
          throw new Error('guard should have stopped the insert');
        },
      );
      await expect(
        service.replyToKeyword(textMessage()),
      ).resolves.toBeUndefined();
    });

    it('returns early within the cooldown without locking the conversation', async () => {
      prisma.chatGroupAutoReply.findMany.mockResolvedValue([
        {
          id: 'r2',
          keyword: '地址',
          replyText: '上海市某路 1 号',
          lastRepliedAt: new Date(),
        },
      ]);
      await service.replyToKeyword(textMessage());
      expect(prisma.chatConversation.findUnique).not.toHaveBeenCalled();
      expect(systemMessage.insertServerMessage).not.toHaveBeenCalled();
    });

    it.each([
      ['the owner', textMessage({ sender: { id: 'owner-1' } as never })],
      [
        'an auto reply',
        textMessage({ content: { text: '地址', autoReply: true } }),
      ],
      ['no keyword', textMessage({ content: { text: '大家好' } })],
    ])('does not reply to %s', async (_label, message) => {
      await service.replyToKeyword(message);
      expect(systemMessage.insertServerMessage).not.toHaveBeenCalled();
    });

    it('skips non-text messages without touching the database', async () => {
      await service.replyToKeyword(textMessage({ type: 'image' }));
      expect(prisma.chatGroupAutoReply.findMany).not.toHaveBeenCalled();
    });

    it('does not reply when the owner has left or the reply is now blocked', async () => {
      prisma.chatMember.findUnique.mockResolvedValue({ leftAt: new Date() });
      await service.replyToKeyword(textMessage());
      prisma.chatMember.findUnique.mockResolvedValue({ leftAt: null });
      sensitiveWords.check.mockReturnValue({ blocked: true, word: 'x' });
      await service.replyToKeyword(textMessage());
      expect(systemMessage.insertServerMessage).not.toHaveBeenCalled();
    });
  });

  describe('welcome', () => {
    beforeEach(() => {
      prisma.chatGroupAutoMessage.findUnique.mockResolvedValue({
        welcomeText: '欢迎入群,先看群公告',
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'new-1', nickname: '小王' },
        { id: 'new-2', nickname: '小李' },
      ]);
      prisma.chatMember.findMany.mockResolvedValue([
        { userID: 'new-2', alias: '李同学' },
      ]);
    });

    it('@-mentions the newcomers in one message from the owner', async () => {
      await service.welcome('conv-1', ['new-1', 'new-2', 'new-1', 'owner-1']);
      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['new-1', 'new-2'] } },
        select: { id: true, nickname: true },
      });
      expect(systemMessage.insertServerMessage).toHaveBeenCalledWith(
        'conv-1',
        {
          senderID: 'owner-1',
          type: 'text',
          content: {
            text: '@小王 @李同学 欢迎入群,先看群公告',
            mentions: [
              { userId: 'new-1', nickname: '小王' },
              { userId: 'new-2', nickname: '李同学' },
            ],
          },
          push: true,
        },
        { guard: expect.any(Function) },
      );
    });

    it('uses the circle owner for circle groups', async () => {
      prisma.chatConversation.findUnique.mockResolvedValue({
        type: 'GROUP',
        ownerID: null,
        circleID: 'circle-1',
      });
      prisma.circle.findUnique.mockResolvedValue({ ownerID: 'circle-owner' });
      await service.welcome('conv-1', ['new-1']);
      expect(systemMessage.insertServerMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({ senderID: 'circle-owner' }),
        expect.anything(),
      );
    });

    // 回归:管理台恢复圈子让全员重新入座,不能发一条 @ 全圈的欢迎语。
    it('stays quiet when a whole circle is reseated at once', async () => {
      const everyone = Array.from({ length: 51 }, (_, i) => `member-${i}`);
      await service.welcome('conv-1', everyone);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
      expect(systemMessage.insertServerMessage).not.toHaveBeenCalled();
    });

    it('sends nothing without a welcome text or when only the owner joined', async () => {
      await service.welcome('conv-1', ['owner-1']);
      prisma.chatGroupAutoMessage.findUnique.mockResolvedValue({
        welcomeText: '',
      });
      await service.welcome('conv-1', ['new-1']);
      expect(systemMessage.insertServerMessage).not.toHaveBeenCalled();
    });
  });
});
