import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ChatErrorCode } from 'src/common/app-error-codes';
import type { Prisma } from 'src/generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';
import { SensitiveWordService } from 'src/sensitive-word/sensitive-word.service';
import { isGroupManager } from './chat-group-roles';
import { ChatGroupSettingsService } from './chat-group-settings.service';
import { ChatSystemMessageService } from './chat-system-message.service';
import type { ChatGroupAutoMessagesDto, ChatMessageDto } from './chat.types';

export const GROUP_WELCOME_MAX_LENGTH = 200;
export const GROUP_AUTO_REPLY_MAX = 20;
export const GROUP_AUTO_REPLY_KEYWORD_MAX_LENGTH = 20;
export const GROUP_AUTO_REPLY_TEXT_MAX_LENGTH = 200;
/** 同一条关键词规则两次回复的最小间隔:防止成员连发关键词把群刷屏。 */
export const GROUP_AUTO_REPLY_COOLDOWN_MS = 30_000;
// 一次入座超过这么多人不发欢迎语:管理台恢复圈子会让全员重新入座,不设上限就是一条
// @ 全圈、穿透免打扰推送的消息。正常的审批/入圈一批远小于这个数。
const GROUP_WELCOME_MAX_NEWCOMERS = 50;

const KEYWORD_SOURCE_TYPES = new Set(['text', 'quote']);

export interface GroupAutoReplyRuleInput {
  keyword: string;
  replyText: string;
}

/** guard 里抛它 = 这次不发(冷却中/群主已不在座),整笔回滚、不算失败。 */
class SkipAutoMessage extends Error {}

/**
 * 群欢迎语 + 关键词自动回复(飞书 11.16 清单:群主/管理员设置,以群主名义发)。
 *
 * 发出去的是群主名下的普通文字消息,走 insertServerMessage(与客户端发送同一把
 * 会话行锁、同一个 height 计数器)。都是尽力而为的礼貌消息:失败只记日志,不重试。
 * 内容在保存时和发送时各过一次敏感词 —— insertServerMessage 自己不过滤,而词库
 * 可能在保存之后才加了新词。
 */
@Injectable()
export class ChatGroupAutoMessageService {
  private readonly logger = new Logger(ChatGroupAutoMessageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemMessage: ChatSystemMessageService,
    private readonly sensitiveWords: SensitiveWordService,
    private readonly groupSettings: ChatGroupSettingsService,
  ) {}

  // ── 配置(群主/管理员) ─────────────────────────────────────────────────

  async getConfig(
    actorId: string,
    conversationId: string,
  ): Promise<ChatGroupAutoMessagesDto> {
    await this.assertManager(conversationId, actorId);
    return this.loadConfig(conversationId);
  }

  async setWelcome(
    actorId: string,
    conversationId: string,
    rawText: string,
  ): Promise<ChatGroupAutoMessagesDto> {
    await this.assertManager(conversationId, actorId);
    const welcomeText = rawText.trim();
    if (welcomeText.length > GROUP_WELCOME_MAX_LENGTH) throw invalidPayload();
    this.assertClean(welcomeText);
    return this.prisma.$transaction(async (tx) => {
      await this.groupSettings.lockGroupForManager(tx, conversationId, actorId);
      await tx.chatGroupAutoMessage.upsert({
        where: { conversationID: conversationId },
        create: {
          conversationID: conversationId,
          welcomeText,
          updatedByID: actorId,
        },
        update: { welcomeText, updatedByID: actorId },
      });
      return this.loadConfig(conversationId, tx);
    });
  }

  async setReplies(
    actorId: string,
    conversationId: string,
    rawRules: readonly GroupAutoReplyRuleInput[],
    expectedRevision: string,
  ): Promise<ChatGroupAutoMessagesDto> {
    await this.assertManager(conversationId, actorId);
    const rules = normalizeRules(rawRules);
    for (const rule of rules)
      this.assertClean(`${rule.keyword} ${rule.replyText}`);
    return this.prisma.$transaction(async (tx) => {
      await this.groupSettings.lockGroupForManager(tx, conversationId, actorId);
      const current = await this.loadConfig(conversationId, tx);
      if (current.replyRevision !== expectedRevision) {
        throw new ConflictException('自动回复规则已更新，请刷新后重试');
      }

      const existingByKeyword = new Map(
        current.autoReplies.map((rule, position) => [
          rule.keyword,
          { ...rule, position },
        ]),
      );
      const retainedIds = new Set<string>();
      const newRules: Prisma.ChatGroupAutoReplyCreateManyInput[] = [];
      for (const [position, rule] of rules.entries()) {
        const existing = existingByKeyword.get(rule.keyword);
        if (existing?.replyText === rule.replyText) {
          // Keep the cooldown for rules whose keyword and reply did not change.
          retainedIds.add(existing.id);
          if (existing.position !== position) {
            await tx.chatGroupAutoReply.update({
              where: { id: existing.id },
              data: { position },
            });
          }
        } else {
          newRules.push({ ...rule, conversationID: conversationId, position });
        }
      }

      const removedIds = current.autoReplies
        .filter((rule) => !retainedIds.has(rule.id))
        .map((rule) => rule.id);
      if (removedIds.length) {
        await tx.chatGroupAutoReply.deleteMany({
          where: { id: { in: removedIds } },
        });
      }
      if (newRules.length) {
        await tx.chatGroupAutoReply.createMany({ data: newRules });
      }
      return this.loadConfig(conversationId, tx);
    });
  }

  // ── 触发 ─────────────────────────────────────────────────────────────

  /**
   * 成员发的文字消息提交之后调用(网关 fire-and-forget)。没配规则的会话只多一次
   * 按 conversationID 走索引的查询。
   */
  async replyToKeyword(message: ChatMessageDto): Promise<void> {
    if (!KEYWORD_SOURCE_TYPES.has(message.type)) return;
    const content = message.content as Record<string, unknown> | null;
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text || content?.autoReply === true) return;
    const rules = await this.prisma.chatGroupAutoReply.findMany({
      where: { conversationID: message.conversationId },
      orderBy: { position: 'asc' },
      select: { id: true, keyword: true, replyText: true, lastRepliedAt: true },
    });
    if (rules.length === 0) return;
    const haystack = text.toLocaleLowerCase();
    const rule = rules.find((candidate) =>
      haystack.includes(candidate.keyword.toLocaleLowerCase()),
    );
    if (!rule) return;
    // 冷却期内直接返回，不去抢会话行锁;事务里的条件 UPDATE 仍是最终裁决。
    if (
      rule.lastRepliedAt &&
      Date.now() - rule.lastRepliedAt.getTime() < GROUP_AUTO_REPLY_COOLDOWN_MS
    )
      return;
    const ownerId = await this.resolveSeatedOwner(message.conversationId);
    if (!ownerId || ownerId === message.sender?.id) return;
    if (this.sensitiveWords.check(rule.replyText).blocked) return;
    await this.sendAsOwner(
      message.conversationId,
      ownerId,
      {
        senderID: ownerId,
        type: 'text',
        // autoReply 标记:客户端不能自己带(validateSendPayload 拒),这条也就
        // 永远不会再触发关键词匹配。
        content: { text: rule.replyText, autoReply: true },
        clientMessageId: `group-auto-reply:${message.id}`,
      },
      async (tx) => {
        const claimed = await tx.chatGroupAutoReply.updateMany({
          where: {
            id: rule.id,
            OR: [
              { lastRepliedAt: null },
              {
                lastRepliedAt: {
                  lt: new Date(Date.now() - GROUP_AUTO_REPLY_COOLDOWN_MS),
                },
              },
            ],
          },
          data: { lastRepliedAt: new Date() },
        });
        if (claimed.count === 0) throw new SkipAutoMessage();
      },
    );
  }

  /** 新成员入座提交之后调用:一批新人合成一条,@ 每个人。 */
  async welcome(
    conversationId: string,
    joinedUserIds: readonly string[],
  ): Promise<void> {
    const config = await this.prisma.chatGroupAutoMessage.findUnique({
      where: { conversationID: conversationId },
      select: { welcomeText: true },
    });
    const welcomeText = config?.welcomeText.trim() ?? '';
    if (!welcomeText) return;
    const ownerId = await this.resolveSeatedOwner(conversationId);
    if (!ownerId) return;
    const newcomerIds = [...new Set(joinedUserIds)].filter(
      (id) => id !== ownerId,
    );
    if (
      newcomerIds.length === 0 ||
      newcomerIds.length > GROUP_WELCOME_MAX_NEWCOMERS
    )
      return;
    if (this.sensitiveWords.check(welcomeText).blocked) return;
    const [users, seats] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: newcomerIds } },
        select: { id: true, nickname: true },
      }),
      this.prisma.chatMember.findMany({
        where: { conversationID: conversationId, userID: { in: newcomerIds } },
        select: { userID: true, alias: true },
      }),
    ]);
    const aliases = new Map(
      seats.map((seat) => [seat.userID, seat.alias?.trim()]),
    );
    // 群里叫什么就 @ 什么:有群昵称用群昵称,与气泡上显示的名字一致。
    const mentions = newcomerIds.flatMap((userId) => {
      const user = users.find((candidate) => candidate.id === userId);
      const nickname = aliases.get(userId) || user?.nickname.trim();
      return nickname ? [{ userId, nickname }] : [];
    });
    if (mentions.length === 0) return;
    const prefix = mentions.map((mention) => `@${mention.nickname}`).join(' ');
    await this.sendAsOwner(conversationId, ownerId, {
      senderID: ownerId,
      type: 'text',
      content: { text: `${prefix} ${welcomeText}`, mentions },
      push: true,
    });
  }

  // ── 内部 ─────────────────────────────────────────────────────────────

  private async sendAsOwner(
    conversationId: string,
    ownerId: string,
    input: Parameters<ChatSystemMessageService['insertServerMessage']>[1],
    claim?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    try {
      await this.systemMessage.insertServerMessage(conversationId, input, {
        // 拿到会话行锁之后复核群主仍在座,再抢冷却:两者都过了才落库。
        guard: async (tx) => {
          const seat = await tx.chatMember.findUnique({
            where: {
              conversationID_userID: {
                conversationID: conversationId,
                userID: ownerId,
              },
            },
            select: { leftAt: true },
          });
          if (!seat || seat.leftAt) throw new SkipAutoMessage();
          await claim?.(tx);
        },
      });
    } catch (error) {
      if (error instanceof SkipAutoMessage) return;
      throw error;
    }
  }

  /** 独立群看 ChatConversation.ownerID,圈子群看 Circle.ownerID;不在座返回 null。 */
  private async resolveSeatedOwner(
    conversationId: string,
  ): Promise<string | null> {
    const conversation = await this.prisma.chatConversation.findUnique({
      where: { id: conversationId },
      select: { type: true, ownerID: true, circleID: true },
    });
    if (conversation?.type !== 'GROUP') return null;
    const ownerId = conversation.circleID
      ? (
          await this.prisma.circle.findUnique({
            where: { id: conversation.circleID },
            select: { ownerID: true },
          })
        )?.ownerID
      : conversation.ownerID;
    if (!ownerId) return null;
    const seat = await this.prisma.chatMember.findUnique({
      where: {
        conversationID_userID: {
          conversationID: conversationId,
          userID: ownerId,
        },
      },
      select: { leftAt: true },
    });
    return seat && !seat.leftAt ? ownerId : null;
  }

  private async loadConfig(
    conversationId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<ChatGroupAutoMessagesDto> {
    const [config, autoReplies] = await Promise.all([
      client.chatGroupAutoMessage.findUnique({
        where: { conversationID: conversationId },
        select: { welcomeText: true },
      }),
      client.chatGroupAutoReply.findMany({
        where: { conversationID: conversationId },
        orderBy: { position: 'asc' },
        select: { id: true, keyword: true, replyText: true },
      }),
    ]);
    const replyRevision = createHash('sha256')
      .update(
        JSON.stringify(
          autoReplies.map(({ id, keyword, replyText }) => [
            id,
            keyword,
            replyText,
          ]),
        ),
      )
      .digest('hex');
    return {
      welcomeText: config?.welcomeText ?? '',
      autoReplies,
      replyRevision,
    };
  }

  private async assertManager(
    conversationId: string,
    actorId: string,
  ): Promise<void> {
    const { actorRole } = await this.groupSettings.preflightGroup(
      conversationId,
      actorId,
    );
    if (!isGroupManager(actorRole)) {
      throw new ForbiddenException({
        message: '仅群主或管理员可操作',
        errorCode: ChatErrorCode.GroupManagerOnly,
      });
    }
  }

  private assertClean(text: string): void {
    if (text && this.sensitiveWords.check(text).blocked) {
      throw new BadRequestException({
        message: '内容包含敏感词',
        errorCode: ChatErrorCode.SensitiveWord,
      });
    }
  }
}

/** 去首尾空白、校验长度/条数,关键词不分大小写去重(重复直接 400,不静默合并)。 */
function normalizeRules(
  rawRules: readonly GroupAutoReplyRuleInput[],
): GroupAutoReplyRuleInput[] {
  if (rawRules.length > GROUP_AUTO_REPLY_MAX) throw invalidPayload();
  const seen = new Set<string>();
  return rawRules.map((raw) => {
    const keyword = raw.keyword.trim();
    const replyText = raw.replyText.trim();
    const folded = keyword.toLocaleLowerCase();
    if (
      !keyword ||
      !replyText ||
      keyword.length > GROUP_AUTO_REPLY_KEYWORD_MAX_LENGTH ||
      replyText.length > GROUP_AUTO_REPLY_TEXT_MAX_LENGTH ||
      seen.has(folded)
    ) {
      throw invalidPayload();
    }
    seen.add(folded);
    return { keyword, replyText };
  });
}

function invalidPayload(): BadRequestException {
  return new BadRequestException({
    message: '自动消息设置不合法',
    errorCode: ChatErrorCode.InvalidPayload,
  });
}
