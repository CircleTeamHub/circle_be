import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { ChatGroupAutoMessageService } from 'src/chat/chat-group-auto-message.service';
import { ChatGroupSettingsService } from 'src/chat/chat-group-settings.service';
import { ChatSystemMessageService } from 'src/chat/chat-system-message.service';
import type { ChatMessageDto } from 'src/chat/chat.types';
import { describePostgres } from './pg-test-db';
import { openLiveSchema, type LiveSchema } from './live-prisma';

/**
 * 群关键词自动回复的冷却是一次条件 UPDATE(在会话行锁之后抢占)。两个成员几乎
 * 同时发出关键词 —— 或者两个后端实例各收到一条 —— 只能有一条回复落库。mock
 * 测不出这条互斥,只有真库能钉住。顺带钉住欢迎语以群主名义 @ 新人落库。
 */
describePostgres('group auto messages (PostgreSQL)', () => {
  let live: LiveSchema;
  let service: ChatGroupAutoMessageService;
  const owner = randomUUID();
  const memberA = randomUUID();
  const memberB = randomUUID();
  const group = randomUUID();

  const source = (id: string, senderId: string): ChatMessageDto =>
    ({
      id,
      conversationId: group,
      height: 1,
      type: 'text',
      content: { text: '请问地址在哪' },
      sender: { id: senderId, nickname: senderId, avatarUrl: null },
    }) as unknown as ChatMessageDto;

  beforeAll(async () => {
    live = await openLiveSchema('group_auto_messages');
    const people = [owner, memberA, memberB];
    await live.prisma.accountIdentifier.createMany({
      data: people.map((value) => ({ value })),
    });
    await live.prisma.user.createMany({
      data: people.map((id, n) => ({
        id,
        accountId: id,
        inviteCode: id,
        passwordHash: 'test-only',
        nickname: ['群主', '小王', '小李'][n],
      })),
    });
    await live.prisma.chatConversation.create({
      data: {
        id: group,
        type: 'GROUP',
        name: 'test',
        ownerID: owner,
        members: { create: people.map((userID) => ({ userID })) },
      },
    });
    await live.prisma.chatGroupAutoReply.create({
      data: {
        conversationID: group,
        keyword: '地址',
        replyText: '上海市某路 1 号',
        position: 0,
      },
    });
    await live.prisma.chatGroupAutoMessage.create({
      data: {
        conversationID: group,
        welcomeText: '欢迎入群',
        updatedByID: owner,
      },
    });
    const systemMessage = new ChatSystemMessageService(
      live.prisma as never,
      { emitMessage: async () => undefined } as never,
      { onMessageBroadcast: async () => undefined } as never,
      { attachMediaUrls: async () => undefined } as never,
    );
    service = new ChatGroupAutoMessageService(
      live.prisma as never,
      systemMessage,
      { check: () => ({ blocked: false }) } as never,
      new ChatGroupSettingsService(
        live.prisma as never,
        new ConfigService({}),
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      ),
    );
  }, 60_000);

  afterAll(async () => {
    await live?.close();
  });

  it('lets only one of two concurrent keyword hits reply within the cooldown', async () => {
    await Promise.all([
      service.replyToKeyword(source(randomUUID(), memberA)),
      service.replyToKeyword(source(randomUUID(), memberB)),
    ]);
    const replies = await live.prisma.chatMessage.findMany({
      where: { conversationID: group, senderID: owner },
    });
    expect(replies).toHaveLength(1);
    expect(replies[0].content).toEqual({
      text: '上海市某路 1 号',
      autoReply: true,
    });
    const rule = await live.prisma.chatGroupAutoReply.findFirstOrThrow({
      where: { conversationID: group },
    });
    expect(rule.lastRepliedAt).not.toBeNull();
  });

  it('serializes list writes and retains the existing rule cooldown', async () => {
    const current = await service.getConfig(owner, group);
    const rule = current.autoReplies[0];
    const before = await live.prisma.chatGroupAutoReply.update({
      where: { id: rule.id },
      data: { lastRepliedAt: new Date() },
    });
    const writes = await Promise.allSettled(
      ['营业时间', '联系方式'].map((keyword) =>
        service.setReplies(
          owner,
          group,
          [
            { keyword: rule.keyword, replyText: rule.replyText },
            { keyword, replyText: '群公告' },
          ],
          current.replyRevision,
        ),
      ),
    );

    expect(writes.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(writes.filter(({ status }) => status === 'rejected')).toMatchObject([
      { reason: { status: 409 } },
    ]);
    const saved = await service.getConfig(owner, group);
    expect(saved.autoReplies).toHaveLength(2);
    expect(saved.replyRevision).not.toBe(current.replyRevision);
    expect(saved.autoReplies[0].id).toBe(rule.id);
    const after = await live.prisma.chatGroupAutoReply.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(after.lastRepliedAt).toEqual(before.lastRepliedAt);
  });

  it('posts the welcome from the owner and @-mentions the newcomer', async () => {
    await service.welcome(group, [memberA]);
    const welcome = await live.prisma.chatMessage.findFirstOrThrow({
      where: { conversationID: group, senderID: owner },
      orderBy: { height: 'desc' },
    });
    expect(welcome.content).toEqual({
      text: '@小王 欢迎入群',
      mentions: [{ userId: memberA, nickname: '小王' }],
    });
    const conversation = await live.prisma.chatConversation.findUniqueOrThrow({
      where: { id: group },
      select: { nextHeight: true },
    });
    expect(conversation.nextHeight).toBe(welcome.height);
  });
});
