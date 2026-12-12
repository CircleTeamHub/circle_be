import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatErrorCode } from 'src/common/app-error-codes';
import { PrismaService } from 'src/prisma/prisma.service';
import type {
  ChatMember,
  ChatPinnedMessage,
  Prisma,
} from 'src/generated/prisma';
import {
  isUrlFromStorage,
  storagePublicObjectBasesFromConfig,
} from 'src/utils/storage-url';
import { ChatBroadcastService } from './chat-broadcast.service';
import { ChatGroupEventService } from './chat-group-event.service';
import {
  circleGroupRole,
  type GroupRole,
  isGroupManager,
  standaloneGroupRole,
} from './chat-group-roles';
import { ChatSystemMessageService } from './chat-system-message.service';
import type {
  ChatGroupPoliciesDto,
  ChatMessageDto,
  ChatPinnedMessageDto,
} from './chat.types';
import { messagePreviewText } from './chat-message-preview';
import {
  CHAT_PINNED_MESSAGE_ORDER,
  CHAT_PINNED_MESSAGES_MAX,
} from './chat.constants';
import { CircleMemberLockService } from 'src/circle/circle-member-lock';

/** 锁后的会话行:群策略与全员禁言都从这份快照读、往这行写。 */
interface LockedGroupRow {
  id: string;
  type: string;
  circleID: string | null;
  ownerID: string | null;
  nextHeight: number;
  muteAllAt: Date | null;
  notice: string | null;
  noticePinned: boolean;
  avatarUrl: string | null;
  memberCanInvite: boolean;
  qrJoinEnabled: boolean;
  cardJoinEnabled: boolean;
  joinApprovalRequired: boolean;
  membersCanViewRoster: boolean;
  membersCanViewProfiles: boolean;
  membersCanAddFriends: boolean;
}

const PINNABLE_MESSAGE_SELECT = {
  id: true,
  conversationID: true,
  height: true,
  type: true,
  content: true,
  revokedAt: true,
  deleted: true,
  burnDurationSec: true,
  burnExpiresAt: true,
} as const;

type PinnableMessage = {
  id: string;
  conversationID: string;
  height: number;
  type: string;
  content: unknown;
  revokedAt: Date | null;
  deleted: boolean;
  burnDurationSec: number | null;
  burnExpiresAt: Date | null;
};

/**
 * 能置顶的消息:本会话里、没撤回没删、不是系统提示、在清空水位以上,
 * 且不是阅后即焚 —— 预览文案存在会话行上,焚毁之后横幅里还会留着原文。
 */
function assertPinnable(
  row: PinnableMessage | null,
  conversationId: string,
  floor: number,
): PinnableMessage {
  if (
    !row ||
    row.conversationID !== conversationId ||
    row.revokedAt ||
    row.deleted ||
    row.type === 'system' ||
    row.height <= floor ||
    row.burnExpiresAt ||
    (row.burnDurationSec ?? 0) > 0
  ) {
    throw new NotFoundException({
      message: '消息不存在',
      errorCode: ChatErrorCode.MessageNotFound,
    });
  }
  return row;
}

/** 置顶预览里笔记标题最多留几个字(和文本预览同一长度)。 */
const PIN_NOTE_TITLE_MAX = 40;

/**
 * 置顶栏的预览:笔记卡片带上标题 —— 一个群置顶好几篇笔记时,只看「[笔记]」分不出是哪篇。
 * 标题是发卡片那一刻的快照,和卡片本身一致。
 */
function pinPreviewText(type: string, content: unknown): string {
  const label = messagePreviewText(type, content);
  if (type !== 'note-card') return label;
  const raw = (content as Record<string, unknown> | null)?.['title'];
  const title = typeof raw === 'string' ? raw.trim() : '';
  if (!title) return label;
  return `${label} ${title.length > PIN_NOTE_TITLE_MAX ? `${title.slice(0, PIN_NOTE_TITLE_MAX)}…` : title}`;
}

/** 置顶行 → 置顶栏的一条(会话 DTO 也用它)。 */
export function toPinnedMessageDto(
  row: ChatPinnedMessage,
): ChatPinnedMessageDto {
  return {
    messageId: row.messageID,
    height: row.height,
    preview: row.preview,
    pinnedAt: row.pinnedAt.toISOString(),
  };
}

/** PATCH /policies 可改的键;圈子群的 memberCanInvite 写在 Circle 上。 */
export type GroupPolicyKey = keyof ChatGroupPoliciesDto;
const POLICY_KEYS: readonly GroupPolicyKey[] = [
  'memberCanInvite',
  'qrJoinEnabled',
  'cardJoinEnabled',
  'joinApprovalRequired',
  'membersCanViewRoster',
  'membersCanViewProfiles',
  'membersCanAddFriends',
];

/**
 * 只记群日志、不往聊天里写灰字的开关:进群渠道和邀请权限是管理设置,普通成员
 * 不需要看到谁改了它(群日志只有群主/管理员能看)。成员端的邀请按钮、群二维码
 * 入口仍要跟着变 —— 没有灰字带新状态,改由提交后逐个在座成员发个人房 updated。
 */
const LOG_ONLY_POLICY_KEYS: ReadonlySet<GroupPolicyKey> = new Set([
  'memberCanInvite',
  'qrJoinEnabled',
  'cardJoinEnabled',
  'joinApprovalRequired',
]);

/**
 * 群设置(第二批):全员禁言开关、群主转让、独立群公告/头像、群策略开关。
 *
 * 与 ChatGroupAdminService 同一套锁序:先用锁外快照鉴权(非管理员碰不到会话行锁),
 * 锁后再用锁后快照重做一遍;变更、系统提示、群日志同事务,广播在提交之后。
 * 全员禁言、公告和策略开关两种群都开放；转让与头像仍由独立群/圈子各自入口管理。
 */
@Injectable()
export class ChatGroupSettingsService {
  private readonly logger = new Logger(ChatGroupSettingsService.name);
  private readonly storagePublicObjectBases: string[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly broadcast: ChatBroadcastService,
    private readonly systemMessage: ChatSystemMessageService,
    private readonly groupEvents: ChatGroupEventService,
    private readonly circleMemberLock: CircleMemberLockService,
  ) {
    this.storagePublicObjectBases = storagePublicObjectBasesFromConfig(
      this.config,
    );
  }

  /** 全员禁言开关(两种群;群主/管理员)。已是目标状态时幂等,不写提示、不记事件。 */
  async setMuteAll(
    actorId: string,
    conversationId: string,
    enabled: boolean,
  ): Promise<{ muteAll: boolean }> {
    const preflight = await this.preflightGroup(conversationId, actorId);
    this.assertManager(preflight.actorRole);

    const notice = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockGroup(tx, conversationId);
      this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
      if ((locked.muteAllAt !== null) === enabled) return null;
      await tx.chatConversation.update({
        where: { id: locked.id },
        data: { muteAllAt: enabled ? new Date() : null },
      });
      const message =
        await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
          tx,
          locked.id,
          locked.nextHeight,
          { kind: 'mute-all-changed', actorId, enabled },
        );
      await this.groupEvents.recordInTx(tx, locked.id, {
        kind: 'mute-all-changed',
        actorId,
        payload: { enabled },
      });
      return message;
    });
    // 全员都要立刻知道:系统提示本身就播给整个会话房,客户端收到这条提示时
    // 顺手把会话的 muteAll 翻过来,不再逐人推 N 条个人房 updated。
    if (notice) await this.broadcastAfterCommit(notice);
    return { muteAll: enabled };
  }

  /**
   * 独立群聊:群主转让(圈子群的圈主转让牵涉会员配额与容量,不在这里)。
   * 新群主的座位管理员标记与禁言一并清零(群主不能对自己解禁);原群主降为普通成员。
   */
  async transferOwnership(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<void> {
    if (actorId === targetUserId) {
      throw new ForbiddenException({
        message: '不能转让给自己',
        errorCode: ChatErrorCode.GroupSelfTarget,
      });
    }
    const preflight = await this.preflightStandalone(conversationId, actorId);
    this.assertOwner(preflight.actorRole);

    const notice = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockGroup(tx, conversationId);
      this.assertStandalone(locked);
      if (locked.ownerID !== actorId) {
        throw new ForbiddenException({
          message: '仅群主可转让群聊',
          errorCode: ChatErrorCode.GroupOwnerOnly,
        });
      }
      const seats = await tx.chatMember.findMany({
        where: {
          conversationID: locked.id,
          userID: { in: [actorId, targetUserId] },
        },
      });
      const targetSeat = seats.find((seat) => seat.userID === targetUserId);
      const actorSeat = seats.find((seat) => seat.userID === actorId);
      if (!targetSeat || targetSeat.leftAt) {
        throw new NotFoundException({
          message: '对方不在群里',
          errorCode: ChatErrorCode.GroupMemberNotFound,
        });
      }
      // 转让是**单向不可撤销**的:交出去之后原群主就是普通成员,再也拿不回来。
      // 所以目标必须是一个真的能管群的人 —— 封禁/注销的账号接手等于这个群
      // 从此无人可管;互相拉黑的两个人之间也不该有这种托付关系(对端在本人的
      // 界面里本来就不可见,多半是误点或被诱导)。
      const target = await tx.user.findUnique({
        where: { id: targetUserId },
        select: { nickname: true, status: true },
      });
      if (!target || target.status !== 'ACTIVE') {
        throw new NotFoundException({
          message: '对方不存在或不可用',
          errorCode: ChatErrorCode.PeerNotFound,
        });
      }
      await this.assertNotBlockedInTx(tx, actorId, targetUserId);
      await tx.chatConversation.update({
        where: { id: locked.id },
        data: { ownerID: targetUserId },
      });
      await tx.chatMember.update({
        where: { id: targetSeat.id },
        data: { role: 'MEMBER', silencedAt: null, silencedUntil: null },
      });
      if (actorSeat) {
        await tx.chatMember.update({
          where: { id: actorSeat.id },
          data: { role: 'MEMBER' },
        });
      }
      const message =
        await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
          tx,
          locked.id,
          locked.nextHeight,
          {
            kind: 'owner-transferred',
            actorId,
            targetUserId,
            ...(target.nickname ? { name: target.nickname } : {}),
          },
        );
      await this.groupEvents.recordInTx(tx, locked.id, {
        kind: 'owner-transferred',
        actorId,
        targetIds: [targetUserId],
      });
      return message;
    });

    await this.broadcastAfterCommit(notice);
    // 双方的会话 DTO(myRole / ownerId)都变了:各推一条 updated 让客户端重拉。
    for (const userId of [targetUserId, actorId]) {
      this.broadcast.emitConversationChange(userId, {
        kind: 'updated',
        conversationId,
        userId,
      });
    }
  }

  /** 两种群的公告与播报开关同事务保存；旧客户端省略开关时沿用原值。 */
  async setNotice(
    actorId: string,
    conversationId: string,
    notice: string,
    pinned?: boolean,
  ): Promise<{ notice: string | null; noticePinned: boolean }> {
    const next = notice.trim() || null;
    const preflight = await this.preflightGroup(conversationId, actorId);
    this.assertManager(preflight.actorRole);

    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockGroup(tx, conversationId);
      if (locked.circleID)
        await this.circleMemberLock.lock(tx, locked.circleID, [actorId]);
      this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
      const circle = locked.circleID
        ? await tx.circle.findUnique({
            where: { id: locked.circleID },
            select: { description: true, deleted: true },
          })
        : null;
      if (locked.circleID && (!circle || circle.deleted)) {
        throw new NotFoundException({
          message: '群聊不存在',
          errorCode: ChatErrorCode.ConversationNotFound,
        });
      }
      const noticePinned = next !== null && (pinned ?? locked.noticePinned);
      const previous = circle
        ? circle.description || null
        : (locked.notice ?? null);
      if (previous === next && locked.noticePinned === noticePinned)
        return { noticePinned, message: null };
      if (circle && locked.circleID && previous !== next) {
        await tx.circle.update({
          where: { id: locked.circleID },
          data: { description: next ?? '' },
        });
      }
      await tx.chatConversation.update({
        where: { id: locked.id },
        data: { ...(circle ? {} : { notice: next }), noticePinned },
      });
      const message =
        await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
          tx,
          locked.id,
          locked.nextHeight,
          { kind: 'group-notice-updated', actorId },
        );
      await this.groupEvents.recordInTx(tx, locked.id, {
        kind: 'group-notice-updated',
        actorId,
      });
      return { noticePinned, message };
    });
    if (result.message) await this.broadcastAfterCommit(result.message);
    return { notice: next, noticePinned: result.noticePinned };
  }

  /**
   * 置顶 / 取消置顶一条消息。一个会话最多 CHAT_PINNED_MESSAGES_MAX 条,满了要先取消一条;
   * 已经置顶的再置顶、没置顶的取消都是空操作(不插提示)。
   * 群里只有群主/管理员能设,私聊双方都能设;会话里所有人都看得到置顶栏。
   * 同事务插一条系统提示,它随消息分发让各端刷新会话(和群公告同一条路)。
   * 返回置顶后的那条;取消置顶返回 null。
   */
  async setPinnedMessage(
    actorId: string,
    conversationId: string,
    ...[messageId, pin]:
      | [messageId: string, pin: boolean]
      | [messageId: null, pin: false]
  ): Promise<ChatPinnedMessageDto | null> {
    const seatKey = {
      conversationID_userID: {
        conversationID: conversationId,
        userID: actorId,
      },
    };
    const seat = await this.prisma.chatMember.findUnique({
      where: seatKey,
      include: { conversation: true },
    });
    if (!seat || seat.leftAt) {
      throw new ForbiddenException({
        message: '不是会话成员',
        errorCode: ChatErrorCode.NotMember,
      });
    }
    const isGroup = seat.conversation.type === 'GROUP';
    if (!isGroup && seat.conversation.type !== 'DIRECT') {
      throw new NotFoundException({
        message: '会话不支持置顶',
        errorCode: ChatErrorCode.ConversationNotFound,
      });
    }
    const floor = Math.max(
      seat.clearedBeforeHeight,
      seat.conversation.clearedBeforeHeight,
    );
    // 取消置顶不看消息本身:置顶之后它可能已经焚毁 / 清空到水位以下,照样要能取消。
    if (pin) {
      assertPinnable(
        await this.prisma.chatMessage.findUnique({
          where: { id: messageId },
          select: PINNABLE_MESSAGE_SELECT,
        }),
        conversationId,
        floor,
      );
    }
    let pinned: ChatPinnedMessageDto | null = null;

    const message = await this.prisma.$transaction(async (tx) => {
      let nextHeight: number;
      if (isGroup) {
        const locked = await this.lockGroup(tx, conversationId);
        if (locked.circleID)
          await this.circleMemberLock.lock(tx, locked.circleID, [actorId]);
        this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
        nextHeight = locked.nextHeight;
      } else {
        const rows = await tx.$queryRaw<Array<{ nextHeight: number }>>`
          SELECT "nextHeight" FROM "ChatConversation"
          WHERE "id" = ${conversationId} FOR UPDATE`;
        nextHeight = rows[0].nextHeight;
        // 拉黑不摘座位:被拉黑的一方不能再改对方看到的横幅、往对方会话里插提示。
        const peerId = seat.conversation.directKey
          ?.split(':')
          .find((id) => id !== actorId);
        if (peerId) await this.assertNotBlockedInTx(tx, actorId, peerId);
      }
      if (pin) {
        const existing = await tx.chatPinnedMessage.findUnique({
          where: {
            conversationID_messageID: {
              conversationID: conversationId,
              messageID: messageId,
            },
          },
        });
        if (existing) {
          pinned = toPinnedMessageDto(existing);
          return null;
        }
        // 上限在会话行锁内数,两个管理员同时置顶第 5、6 条也只进得去一条。
        // 会话级清空水位以下的置顶谁都看不到了,不占名额。
        const count = await tx.chatPinnedMessage.count({
          where: {
            conversationID: conversationId,
            height: { gt: seat.conversation.clearedBeforeHeight },
          },
        });
        if (count >= CHAT_PINNED_MESSAGES_MAX) {
          throw new ConflictException({
            message: `最多置顶 ${CHAT_PINNED_MESSAGES_MAX} 条消息`,
            errorCode: ChatErrorCode.PinLimitReached,
          });
        }
        // 锁内再核一次:锁外那次读到之后,这条消息可能刚被撤回 —— 撤回事务里
        // 「删掉指向它的置顶」那步跑在我们写入之前,就会留下一条指向已撤回消息的置顶。
        // 预览也用锁内这份算:中间若刚提交了一次编辑,置顶栏要是编辑后的文案。
        const fresh = assertPinnable(
          await tx.chatMessage.findUnique({
            where: { id: messageId },
            select: PINNABLE_MESSAGE_SELECT,
          }),
          conversationId,
          floor,
        );
        pinned = toPinnedMessageDto(
          await tx.chatPinnedMessage.create({
            data: {
              conversationID: conversationId,
              messageID: fresh.id,
              height: fresh.height,
              preview: pinPreviewText(fresh.type, fresh.content),
              pinnedByID: actorId,
            },
          }),
        );
      } else {
        let targetId = messageId;
        if (targetId === null) {
          // 旧客户端没有传消息 ID，按请求处理时的可见顺序选第一条。
          const currentSeat = await tx.chatMember.findUnique({
            where: seatKey,
            select: {
              leftAt: true,
              clearedBeforeHeight: true,
              conversation: { select: { clearedBeforeHeight: true } },
            },
          });
          if (!currentSeat || currentSeat.leftAt) {
            throw new ForbiddenException({
              message: '不是会话成员',
              errorCode: ChatErrorCode.NotMember,
            });
          }
          const visiblePin = await tx.chatPinnedMessage.findFirst({
            where: {
              conversationID: conversationId,
              height: {
                gt: Math.max(
                  currentSeat.clearedBeforeHeight,
                  currentSeat.conversation.clearedBeforeHeight,
                ),
              },
            },
            orderBy: CHAT_PINNED_MESSAGE_ORDER,
            select: { messageID: true },
          });
          if (!visiblePin) return null;
          targetId = visiblePin.messageID;
        }
        const removed = await tx.chatPinnedMessage.deleteMany({
          where: { conversationID: conversationId, messageID: targetId },
        });
        if (removed.count === 0) return null;
      }
      const kind = pin ? 'message-pinned' : 'message-unpinned';
      const notice =
        await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
          tx,
          conversationId,
          nextHeight,
          { kind, actorId },
        );
      if (isGroup) {
        await this.groupEvents.recordInTx(tx, conversationId, {
          kind,
          actorId,
        });
      }
      return notice;
    });
    if (message) await this.broadcastAfterCommit(message);
    return pinned;
  }

  /**
   * 独立群聊头像(群主/管理员);URL 必须来自本应用存储,与圈子头像同一条线。
   * 与 setNotice/setMuteAll 一样未变化时幂等 —— 上传重试拿到同一个 key 时
   * 再插一条「群头像已更新」提示与一条群日志,就是凭空复制治理记录。
   */
  async setAvatar(
    actorId: string,
    conversationId: string,
    avatarUrl: string,
  ): Promise<{ avatarUrl: string }> {
    const trimmed = avatarUrl.trim();
    if (
      trimmed.length === 0 ||
      (this.storagePublicObjectBases.length > 0 &&
        !isUrlFromStorage(trimmed, this.storagePublicObjectBases))
    ) {
      throw new BadRequestException({
        message: '群头像必须来自本应用的存储',
        errorCode: ChatErrorCode.GroupAvatarUrlInvalid,
      });
    }
    const preflight = await this.preflightStandalone(conversationId, actorId);
    this.assertManager(preflight.actorRole);

    const message = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockGroup(tx, conversationId);
      this.assertStandalone(locked);
      this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
      if ((locked.avatarUrl ?? null) === trimmed) return null;
      await tx.chatConversation.update({
        where: { id: locked.id },
        data: { avatarUrl: trimmed },
      });
      const inserted =
        await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
          tx,
          locked.id,
          locked.nextHeight,
          { kind: 'group-avatar-updated', actorId },
        );
      await this.groupEvents.recordInTx(tx, locked.id, {
        kind: 'group-avatar-updated',
        actorId,
      });
      return inserted;
    });
    if (message) await this.broadcastAfterCommit(message);
    return { avatarUrl: trimmed };
  }

  /**
   * 群策略开关(两种群;群主/管理员)。只写真正变化的键,每个变化一条日志;
   * LOG_ONLY_POLICY_KEYS 之外的键另写一条聊天提示。
   * 圈子群的 memberCanInvite 是 Circle 的字段,写到那边(邀请闸门读的就是它)。
   */
  async updatePolicies(
    actorId: string,
    conversationId: string,
    patch: Partial<ChatGroupPoliciesDto>,
  ): Promise<ChatGroupPoliciesDto> {
    const preflight = await this.preflightGroup(conversationId, actorId);
    this.assertManager(preflight.actorRole);

    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockGroup(tx, conversationId);
      this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
      // 圈子邀请/扫码加入在同一把 circle policy lock 内重读门禁。策略写也必须
      // 拿这把锁，否则“关闭”返回 200 后，早先读到旧值的加入事务仍可能提交。
      if (locked.circleID) {
        await this.circleMemberLock.lockPolicy(tx, locked.circleID);
      }
      const current = await this.policiesOf(tx, locked);
      const changes = POLICY_KEYS.filter(
        (key) => patch[key] !== undefined && patch[key] !== current[key],
      );
      const messages: ChatMessageDto[] = [];
      let nextHeight = locked.nextHeight;
      for (const key of changes) {
        const enabled = patch[key] as boolean;
        if (key === 'memberCanInvite' && locked.circleID) {
          await tx.circle.update({
            where: { id: locked.circleID },
            data: { memberCanInvite: enabled },
          });
        } else {
          await tx.chatConversation.update({
            where: { id: locked.id },
            data: { [key]: enabled },
          });
        }
        if (!LOG_ONLY_POLICY_KEYS.has(key)) {
          const message =
            await this.systemMessage.insertSystemMessageAfterLockedConversationInTx(
              tx,
              locked.id,
              nextHeight,
              { kind: 'group-policy-changed', actorId, policy: key, enabled },
            );
          nextHeight = message.height;
          messages.push(message);
        }
        await this.groupEvents.recordInTx(tx, locked.id, {
          kind: 'policy-changed',
          actorId,
          payload: { policy: key, enabled },
        });
      }
      const next: ChatGroupPoliciesDto = { ...current };
      for (const key of changes) next[key] = patch[key] as boolean;
      return {
        messages,
        policies: next,
        logOnlyChanged: changes.some((key) => LOG_ONLY_POLICY_KEYS.has(key)),
      };
    });

    for (const message of result.messages) {
      await this.broadcastAfterCommit(message);
    }
    if (result.logOnlyChanged) {
      await this.emitUpdatedToSeatedMembers(conversationId);
    }
    return result.policies;
  }

  // ── 共同的门 ────────────────────────────────────────────────────────────

  private assertManager(role: GroupRole | null): void {
    if (!isGroupManager(role)) {
      throw new ForbiddenException({
        message: '仅群主或管理员可操作',
        errorCode: ChatErrorCode.GroupManagerOnly,
      });
    }
  }

  private assertOwner(role: GroupRole | null): void {
    if (role !== 'OWNER') {
      throw new ForbiddenException({
        message: '仅群主可操作',
        errorCode: ChatErrorCode.GroupOwnerOnly,
      });
    }
  }

  private assertStandalone(row: {
    type: string;
    circleID: string | null;
  }): void {
    if (row.type !== 'GROUP') {
      throw new NotFoundException({
        message: '群聊不存在',
        errorCode: ChatErrorCode.ConversationNotFound,
      });
    }
    if (row.circleID) {
      throw new ForbiddenException({
        message: '该群由圈子管理',
        errorCode: ChatErrorCode.GroupCircleManaged,
      });
    }
  }

  /**
   * 锁外快照:本人在座 + 是 GROUP;返回本人角色(独立群/圈子群各自算)。
   * ChatGroupAutoMessageService 的配置读写也用它判群主/管理员。
   */
  async preflightGroup(
    conversationId: string,
    actorId: string,
  ): Promise<{ circleID: string | null; actorRole: GroupRole | null }> {
    const seat = await this.prisma.chatMember.findUnique({
      where: {
        conversationID_userID: {
          conversationID: conversationId,
          userID: actorId,
        },
      },
      include: { conversation: true },
    });
    if (!seat || seat.leftAt) {
      throw new ForbiddenException({
        message: '不是会话成员',
        errorCode: ChatErrorCode.NotMember,
      });
    }
    if (seat.conversation.type !== 'GROUP') {
      throw new NotFoundException({
        message: '群聊不存在',
        errorCode: ChatErrorCode.ConversationNotFound,
      });
    }
    const circleID = seat.conversation.circleID;
    if (!circleID) {
      return {
        circleID,
        actorRole: standaloneGroupRole(seat.conversation.ownerID, seat),
      };
    }
    const membership = await this.prisma.circleMember.findUnique({
      where: { userID_circleID: { userID: actorId, circleID } },
      select: { role: true, status: true },
    });
    return { circleID, actorRole: circleGroupRole(membership) };
  }

  async lockGroupForManager(
    tx: Prisma.TransactionClient,
    conversationId: string,
    actorId: string,
  ): Promise<void> {
    const locked = await this.lockGroup(tx, conversationId);
    this.assertManager(await this.actorRoleInTx(tx, locked, actorId));
  }

  private async preflightStandalone(
    conversationId: string,
    actorId: string,
  ): Promise<{ actorRole: GroupRole | null }> {
    const result = await this.preflightGroup(conversationId, actorId);
    if (result.circleID) {
      throw new ForbiddenException({
        message: '该群由圈子管理',
        errorCode: ChatErrorCode.GroupCircleManaged,
      });
    }
    return result;
  }

  private async lockGroup(
    tx: Prisma.TransactionClient,
    conversationId: string,
  ): Promise<LockedGroupRow> {
    const locked = await tx.$queryRaw<LockedGroupRow[]>`
      SELECT "id", "type", "circleID", "ownerID", "nextHeight", "muteAllAt", "notice", "noticePinned",
             "avatarUrl", "memberCanInvite", "qrJoinEnabled", "cardJoinEnabled", "joinApprovalRequired", "membersCanViewRoster",
             "membersCanViewProfiles", "membersCanAddFriends"
      FROM "ChatConversation"
      WHERE "id" = ${conversationId} FOR UPDATE`;
    if (locked.length === 0 || locked[0].type !== 'GROUP') {
      throw new NotFoundException({
        message: '群聊不存在',
        errorCode: ChatErrorCode.ConversationNotFound,
      });
    }
    return locked[0];
  }

  /** 任一方向拉黑即拒绝(群主转让、私聊置顶)。 */
  private async assertNotBlockedInTx(
    tx: Prisma.TransactionClient,
    userA: string,
    userB: string,
  ): Promise<void> {
    const block = await tx.block.findFirst({
      where: {
        OR: [
          { blockerID: userA, blockedID: userB },
          { blockerID: userB, blockedID: userA },
        ],
      },
      select: { id: true },
    });
    if (block) {
      throw new ForbiddenException({
        message: '对方不可用',
        errorCode: ChatErrorCode.Blocked,
      });
    }
  }

  /** 锁后快照里本人的角色(与 ChatGroupAdminService.resolvePair 同一口径)。 */
  private async actorRoleInTx(
    tx: Prisma.TransactionClient,
    locked: LockedGroupRow,
    actorId: string,
  ): Promise<GroupRole | null> {
    const seat: ChatMember | null = await tx.chatMember.findUnique({
      where: {
        conversationID_userID: { conversationID: locked.id, userID: actorId },
      },
    });
    if (!seat || seat.leftAt) return null;
    if (!locked.circleID) return standaloneGroupRole(locked.ownerID, seat);
    const membership = await tx.circleMember.findUnique({
      where: {
        userID_circleID: { userID: actorId, circleID: locked.circleID },
      },
      select: { role: true, status: true },
    });
    return circleGroupRole(membership);
  }

  private async policiesOf(
    tx: Prisma.TransactionClient,
    locked: LockedGroupRow,
  ): Promise<ChatGroupPoliciesDto> {
    let memberCanInvite = locked.memberCanInvite;
    if (locked.circleID) {
      const circle = await tx.circle.findUnique({
        where: { id: locked.circleID },
        select: { memberCanInvite: true },
      });
      memberCanInvite = circle?.memberCanInvite ?? true;
    }
    return {
      memberCanInvite,
      qrJoinEnabled: locked.qrJoinEnabled,
      cardJoinEnabled: locked.cardJoinEnabled,
      joinApprovalRequired: locked.joinApprovalRequired,
      membersCanViewRoster: locked.membersCanViewRoster,
      membersCanViewProfiles: locked.membersCanViewProfiles,
      membersCanAddFriends: locked.membersCanAddFriends,
    };
  }

  /**
   * 逐个在座成员发个人房 updated,客户端重拉这一个会话(前端只认发给本人的事件,
   * 所以不能发会话房)。收件人口径与系统消息广播一致:当前在座的 ChatMember。
   */
  private async emitUpdatedToSeatedMembers(
    conversationId: string,
  ): Promise<void> {
    try {
      const seats = await this.prisma.chatMember.findMany({
        where: { conversationID: conversationId, leftAt: null },
        select: { userID: true },
      });
      for (const { userID } of seats) {
        this.broadcast.emitConversationChange(userID, {
          kind: 'updated',
          conversationId,
          userId: userID,
        });
      }
    } catch (error) {
      // 开关与日志已提交;实时同步只做 best-effort,下一次拉会话列表会校准。
      this.logger.warn(
        `group policy member sync failed after commit (${
          error instanceof Error ? error.name : 'unknown error'
        })`,
      );
    }
  }

  private async broadcastAfterCommit(notice: ChatMessageDto): Promise<void> {
    try {
      await this.systemMessage.broadcastSystemMessage(notice);
    } catch (error) {
      // 变更与事件已提交;实时投递只做 best-effort,且不记录可能含用户标识的正文。
      this.logger.warn(
        `group settings realtime delivery failed after commit (${
          error instanceof Error ? error.name : 'unknown error'
        })`,
      );
    }
  }
}
