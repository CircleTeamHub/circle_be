import { businessMetrics } from 'src/metrics/business-metrics';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  reportHandledJobFailure,
  reportJobSkipped,
  TrackedInterval,
} from '../metrics/tracked-cron.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import type { GroupAdmission, Prisma } from 'src/generated/prisma';
import { NotificationService } from 'src/notification/notification.service';
import { ChatService } from './chat.service';
import { ChatBroadcastService } from './chat-broadcast.service';
import { ChatSystemMessageService } from './chat-system-message.service';
import { ChatGroupAutoMessageService } from './chat-group-auto-message.service';
import { lockUserRelationshipState } from 'src/utils/user-relationship-lock';
import { withDatabaseWorkBudget } from 'src/utils/database-work-budget';
import { normalizeUserIdAlias } from 'src/user/user-id-alias';
import { assertGroupJoinAllowed } from './group-join-ban';
import { GROUP_DIRECT_JOIN_MAX_MEMBERS } from './chat-group-roles';

const ACTIVE = ['INVITED', 'PENDING'];
const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_MEMBERS = 200;
const DELIVERY_FLUSH_INTERVAL_MS = 10_000;
/** 投递重试上限。outbox-depth 的积压/死信定义也引用它，两边不能分叉。 */
export const GROUP_ADMISSION_DELIVERY_MAX_ATTEMPTS = 8;
type Tx = Prisma.TransactionClient;
type Group = {
  id: string;
  type: string;
  circleID: string | null;
  ownerID: string | null;
  name: string | null;
  avatarUrl: string | null;
  memberCanInvite: boolean;
  qrJoinEnabled: boolean;
  cardJoinEnabled: boolean;
  joinApprovalRequired: boolean;
  clearedBeforeHeight: number;
};
function fail(message: string, code: string): never {
  throw new ForbiddenException({ message, errorCode: code });
}

@Injectable()
export class GroupAdmissionService {
  private readonly logger = new Logger(GroupAdmissionService.name);
  private delivering = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly chat: ChatService,
    private readonly broadcast: ChatBroadcastService,
    private readonly messages: ChatSystemMessageService,
    private readonly notifications: NotificationService,
    private readonly autoMessages: ChatGroupAutoMessageService,
  ) {}

  private async lock(tx: Tx, id: string): Promise<Group> {
    const rows = await tx.$queryRaw<
      Group[]
    >`SELECT "id", "type", "circleID", "ownerID", "name", "avatarUrl", "memberCanInvite", "qrJoinEnabled", "cardJoinEnabled", "joinApprovalRequired", "clearedBeforeHeight" FROM "ChatConversation" WHERE "id" = ${id} FOR UPDATE`;
    const g = rows[0];
    if (!g || g.type !== 'GROUP' || g.circleID || !g.ownerID)
      throw new NotFoundException({
        message: '群聊不存在或已解散',
        errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
      });
    const owner = await this.member(tx, id, g.ownerID);
    if (!owner || owner.leftAt)
      throw new NotFoundException({
        message: '群聊不存在或已解散',
        errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
      });
    return g;
  }
  private async member(tx: Tx, id: string, user: string) {
    return tx.chatMember.findUnique({
      where: { conversationID_userID: { conversationID: id, userID: user } },
    });
  }
  private async manager(tx: Tx, g: Group, user: string) {
    const seat = await this.member(tx, g.id, user);
    return Boolean(
      seat && !seat.leftAt && (g.ownerID === user || seat.role === 'ADMIN'),
    );
  }
  private async requiresApproval(tx: Tx, g: Group, a: GroupAdmission) {
    if (a.kind === 'APPLICATION') return true;
    if (!g.joinApprovalRequired) return false;
    // Only a direct invitation from a current manager substitutes for approval.
    // Shared QR codes continue to follow the group's QR admission policy.
    return !(
      a.kind === 'INVITE' &&
      a.inviterID &&
      (await this.manager(tx, g, a.inviterID))
    );
  }
  private async assertInviter(tx: Tx, g: Group, inviter: string) {
    const seat = await this.member(tx, g.id, inviter);
    if (!seat || seat.leftAt)
      fail('邀请人已不在群里', 'CHAT_GROUP_INVITATION_INVALID');
    if (!g.memberCanInvite && !(await this.manager(tx, g, inviter)))
      fail('该群已关闭成员邀请', 'CHAT_GROUP_INVITE_DISABLED');
  }
  private async targets(tx: Tx, actor: string, users: string[]) {
    await lockUserRelationshipState(tx, [actor, ...users]);
    const [friends, settings, active, blocked] = await Promise.all([
      tx.friend.findMany({
        where: {
          state: 'ACCEPTED',
          OR: [
            { userID: actor, friendID: { in: users } },
            { friendID: actor, userID: { in: users } },
          ],
        },
        select: { userID: true, friendID: true },
      }),
      tx.userPrivacySetting.findMany({
        where: { userID: { in: users } },
        select: { userID: true, groupInvitePermission: true },
      }),
      tx.user.count({ where: { id: { in: users }, status: 'ACTIVE' } }),
      tx.block.findFirst({
        where: {
          OR: [
            { blockerID: actor, blockedID: { in: users } },
            { blockedID: actor, blockerID: { in: users } },
          ],
        },
      }),
    ]);
    const ids = new Set(
      friends.map((f) => (f.userID === actor ? f.friendID : f.userID)),
    );
    if (blocked || users.some((id) => !ids.has(id)))
      fail('只能邀请未拉黑的好友进群', 'CHAT_GROUP_FRIENDS_ONLY');
    if (settings.some((s) => s.groupInvitePermission === 'NONE'))
      fail('对方不允许群邀请', 'GROUP_INVITE_NOT_ALLOWED');
    if (active !== users.length)
      throw new NotFoundException({
        message: '部分用户不存在或不可用',
        errorCode: 'CHAT_PEER_NOT_FOUND',
      });
  }
  private async event(
    tx: Tx,
    a: GroupAdmission,
    actor: string,
    event: string,
    recipients: string[],
    blacklisted = false,
  ) {
    if (event === 'REJECTED') {
      await tx.chatGroupEvent.create({
        data: {
          conversationID: a.conversationID,
          kind: blacklisted ? 'member-banned' : 'admission-reviewed',
          actorID: actor,
          targetIDs: [a.applicantID],
          payload: {
            status: 'REJECTED',
            source: a.kind,
            inviterId: a.inviterID,
            blacklisted,
          },
        },
      });
    }
    for (const recipient of new Set(recipients)) {
      await tx.groupAdmissionDelivery.upsert({
        where: {
          admissionID_recipientID_event: {
            admissionID: a.id,
            recipientID: recipient,
            event,
          },
        },
        create: {
          admissionID: a.id,
          recipientID: recipient,
          actorID: actor,
          event,
        },
        update: {},
      });
    }
  }
  private async reviewers(tx: Tx, g: Group): Promise<string[]> {
    const seats = await tx.chatMember.findMany({
      where: {
        conversationID: g.id,
        leftAt: null,
        OR: [{ userID: g.ownerID! }, { role: 'ADMIN' }],
      },
      select: { userID: true },
    });
    return seats.map((s) => s.userID);
  }
  private async current(tx: Tx, group: string, applicant: string) {
    await tx.groupAdmission.updateMany({
      where: {
        conversationID: group,
        applicantID: applicant,
        status: { in: ACTIVE },
        expiresAt: { lte: new Date() },
      },
      data: { status: 'EXPIRED' },
    });
    return tx.groupAdmission.findFirst({
      where: {
        conversationID: group,
        applicantID: applicant,
        status: { in: ACTIVE },
      },
    });
  }
  /**
   * 逐人邀请的批量版:在座的跳过;不在座的先把已过期的有效邀请标 EXPIRED(current 的
   * 语义),仍有有效邀请(INVITED/PENDING)的跳过;其余每人一条邀请记录和对应投递。
   *
   * Consent: while the group (owner included) stays within
   * GROUP_DIRECT_JOIN_MAX_MEMBERS, the fresh invitees, in selection order, skip
   * the acceptance step: they are seated at once (JOINED), or, when the group
   * requires approval and the inviter is not a manager, go straight to manager
   * review (PENDING). Those pending rows reserve their consent-free capacity
   * until review or expiry, so later batches cannot reuse the same slots.
   * Invitees past the limit get the INVITED flow as before.
   *
   * 原来每人 5-6 次往返(100 人约 500 条),全程持有会话行 FOR UPDATE、事务默认 5 秒
   * 超时;现在与人数无关的常数条。同一会话的邀请写入都在这把会话行锁下串行,部分
   * 唯一索引 GroupAdmission_active_applicant_key 兜底「每人至多一条有效邀请」。
   */
  private async inviteBatch(
    tx: Tx,
    g: Group,
    actor: string,
    users: string[],
  ): Promise<void> {
    const group = g.id;
    const seated = new Set(
      (
        await tx.chatMember.findMany({
          where: { conversationID: group, userID: { in: users }, leftAt: null },
          select: { userID: true },
        })
      ).map((seat) => seat.userID),
    );
    const candidates = users.filter((user) => !seated.has(user));
    if (!candidates.length) return;
    await assertGroupJoinAllowed(tx, {
      conversationID: group,
      userID: { in: candidates },
    });
    await tx.groupAdmission.updateMany({
      where: {
        conversationID: group,
        applicantID: { in: candidates },
        status: { in: ACTIVE },
        expiresAt: { lte: new Date() },
      },
      data: { status: 'EXPIRED' },
    });
    const pending = new Set(
      (
        await tx.groupAdmission.findMany({
          where: {
            conversationID: group,
            applicantID: { in: candidates },
            status: { in: ACTIVE },
          },
          select: { applicantID: true },
        })
      ).map((admission) => admission.applicantID),
    );
    const fresh = candidates.filter((user) => !pending.has(user));
    if (!fresh.length) return;
    const now = new Date();
    const [members, reserved] = await Promise.all([
      tx.chatMember.count({
        where: { conversationID: group, leftAt: null },
      }),
      tx.groupAdmission.count({
        where: {
          conversationID: group,
          status: 'PENDING',
          consentSeatReserved: true,
          expiresAt: { gt: now },
        },
      }),
    ]);
    const consentFree = fresh.slice(
      0,
      Math.max(0, GROUP_DIRECT_JOIN_MAX_MEMBERS - members - reserved),
    );
    const review =
      consentFree.length > 0 &&
      g.joinApprovalRequired &&
      !(await this.manager(tx, g, actor));
    const joining = review ? [] : consentFree;
    if (joining.length) await this.seat(tx, g, actor, joining);
    const expiresAt = new Date(now.getTime() + TTL);
    const consentFreeState = review
      ? { status: 'PENDING', acceptedAt: now, consentSeatReserved: true }
      : { status: 'JOINED', acceptedAt: now, decidedByID: actor };
    const created = await tx.groupAdmission.createManyAndReturn({
      data: fresh.map((applicantID) => ({
        conversationID: group,
        applicantID,
        inviterID: actor,
        kind: 'INVITE',
        expiresAt,
        ...(consentFree.includes(applicantID)
          ? consentFreeState
          : { status: 'INVITED' }),
      })),
      select: { id: true, applicantID: true, status: true },
    });
    const reviewers = review ? await this.reviewers(tx, g) : [];
    // 与 event() 的 upsert(update: {})同义:新建的邀请不会已有投递,冲突即跳过。
    // A consent-free request waiting for review reaches the reviewers on the
    // applicant's behalf, exactly like an accepted invitation does.
    await tx.groupAdmissionDelivery.createMany({
      data: created.flatMap((admission) =>
        admission.status === 'PENDING'
          ? reviewers.map((recipientID) => ({
              admissionID: admission.id,
              recipientID,
              actorID: admission.applicantID,
              event: 'PENDING',
            }))
          : [
              {
                admissionID: admission.id,
                recipientID: admission.applicantID,
                actorID: actor,
                event: admission.status,
              },
            ],
      ),
      skipDuplicates: true,
    });
  }
  /**
   * Batch form of join()'s seating for consent-free invitees. Seats must be
   * written before their JOINED admissions: delivery treats a seat newer than
   * its admission as a later rejoin and drops the room broadcast.
   */
  private async seat(tx: Tx, g: Group, actor: string, users: string[]) {
    // orderBy + take:沿 (conversationID, height) 倒着取一条,否则 Prisma 会把整个会话读一遍。
    const top = await tx.chatMessage.aggregate({
      where: { conversationID: g.id },
      orderBy: { height: 'desc' },
      take: 1,
      _max: { height: true },
    });
    const clearedBeforeHeight = Math.max(
      g.clearedBeforeHeight,
      top._max.height ?? 0,
    );
    // Departed members keep their seat row: reopen it with join()'s reset.
    await tx.chatMember.updateMany({
      where: {
        conversationID: g.id,
        userID: { in: users },
        leftAt: { not: null },
      },
      data: {
        leftAt: null,
        joinedAt: new Date(),
        role: 'MEMBER',
        hiddenAt: null,
        clearedBeforeHeight,
      },
    });
    await tx.chatMember.createMany({
      data: users.map((userID) => ({
        conversationID: g.id,
        userID,
        clearedBeforeHeight,
      })),
      skipDuplicates: true,
    });
    await tx.chatGroupEvent.create({
      data: {
        conversationID: g.id,
        kind: 'member-joined',
        actorID: actor,
        targetIDs: users,
        payload: {
          via: 'invite',
          status: 'JOINED',
          source: 'INVITE',
          inviterId: actor,
          operatorId: actor,
        },
      },
    });
  }
  async invite(actor: string, group: string, rawUsers: string[]) {
    const users = [...new Set(rawUsers.map(normalizeUserIdAlias))].filter(
      (u) => u !== actor,
    );
    if (!users.length || users.length > 100)
      throw new BadRequestException('请选择 1 至 100 位好友');
    await this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, group);
      await this.assertInviter(tx, g, actor);
      await this.targets(tx, actor, users);
      await this.inviteBatch(tx, g, actor, users);
    });
    void this.flush().catch(() =>
      this.logger.warn({
        event: 'group_admission_delivery_trigger_failed',
        retryScheduled: true,
      }),
    );
    return this.chat.getGroupConversationForMember(actor, group);
  }
  async preview(user: string, id: string) {
    const g =
      (await this.prisma.chatConversation.findUnique({ where: { id } })) ??
      (await this.prisma.chatConversation.findUnique({
        where: { circleID: id },
      }));
    if (g?.type === 'GROUP' && g.circleID) {
      const [circle, membership, count] = await Promise.all([
        this.prisma.circle.findUnique({
          where: { id: g.circleID },
          select: { name: true, avatarUrl: true },
        }),
        this.prisma.circleMember.findUnique({
          where: { userID_circleID: { userID: user, circleID: g.circleID } },
        }),
        this.prisma.circleMember.count({
          where: { circleID: g.circleID, status: 'ACTIVE' },
        }),
      ]);
      if (!circle) throw new NotFoundException('圈子不存在');
      return {
        id: g.id,
        circleId: g.circleID,
        name: circle.name,
        avatarUrl: circle.avatarUrl,
        memberCount: count,
        isMember: membership?.status === 'ACTIVE',
        canManage: false,
        cardJoinEnabled: false,
        joinApprovalRequired: true,
        admission: null,
      };
    }
    if (!g || g.type !== 'GROUP' || g.circleID || !g.ownerID)
      throw new NotFoundException({
        message: '群聊不存在或已解散',
        errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
      });
    const owner = await this.member(this.prisma, id, g.ownerID);
    if (!owner || owner.leftAt)
      throw new NotFoundException({
        message: '群聊不存在或已解散',
        errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
      });
    const [seat, count, admission] = await Promise.all([
      this.prisma.chatMember.findUnique({
        where: { conversationID_userID: { conversationID: id, userID: user } },
      }),
      this.prisma.chatMember.count({
        where: { conversationID: id, leftAt: null },
      }),
      this.prisma.groupAdmission.findFirst({
        where: { conversationID: id, applicantID: user },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return {
      id,
      name: g.name ?? '',
      avatarUrl: g.avatarUrl,
      memberCount: count,
      isMember: Boolean(seat && !seat.leftAt),
      canManage: Boolean(
        seat && !seat.leftAt && (g.ownerID === user || seat.role === 'ADMIN'),
      ),
      cardJoinEnabled: g.cardJoinEnabled,
      joinApprovalRequired: g.joinApprovalRequired,
      admission: admission
        ? {
            ...this.dto(admission),
            ...(admission.status === 'JOINED' && (!seat || seat.leftAt)
              ? {
                  status: 'LEFT',
                  updatedAt:
                    seat?.leftAt?.toISOString() ??
                    admission.updatedAt.toISOString(),
                }
              : {}),
            requiresApproval: await this.requiresApproval(
              this.prisma,
              g,
              admission,
            ),
          }
        : null,
    };
  }
  async apply(user: string, id: string, reason: string) {
    const a = await this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, id);
      if (!g.cardJoinEnabled)
        fail('该群暂不接受名片申请', 'CHAT_GROUP_APPLICATION_DISABLED');
      const seat = await this.member(tx, id, user);
      if (seat && !seat.leftAt) return null;
      await assertGroupJoinAllowed(tx, { conversationID: id, userID: user });
      const existing = await this.current(tx, id, user);
      if (existing) return existing;
      const a = await tx.groupAdmission.create({
        data: {
          conversationID: id,
          applicantID: user,
          kind: 'APPLICATION',
          status: 'PENDING',
          reason,
          acceptedAt: new Date(),
          expiresAt: new Date(Date.now() + TTL),
        },
      });
      await this.event(tx, a, user, 'PENDING', await this.reviewers(tx, g));
      return a;
    });
    void this.flush().catch(() =>
      this.logger.warn({
        event: 'group_admission_delivery_trigger_failed',
        retryScheduled: true,
      }),
    );
    return a
      ? this.detail(user, a.id)
      : { status: 'JOINED', conversationId: id };
  }
  private async validateSource(tx: Tx, g: Group, a: GroupAdmission) {
    await assertGroupJoinAllowed(tx, {
      conversationID: g.id,
      userID: a.applicantID,
    });
    if (a.expiresAt <= new Date())
      fail('邀请或申请已过期', 'CHAT_GROUP_INVITATION_INVALID');
    if (a.kind === 'APPLICATION') {
      if (!g.cardJoinEnabled)
        fail('该群已关闭名片申请', 'CHAT_GROUP_APPLICATION_DISABLED');
      return;
    }
    if (!a.inviterID) fail('邀请已失效', 'CHAT_GROUP_INVITATION_INVALID');
    await this.assertInviter(tx, g, a.inviterID);
    if (a.kind === 'INVITE')
      await this.targets(tx, a.inviterID, [a.applicantID]);
    if (a.kind === 'QR') {
      if (!g.qrJoinEnabled)
        fail('该群已关闭二维码入群', 'CHAT_GROUP_QR_JOIN_DISABLED');
      const token = await tx.qrToken.findUnique({
        where: { token: a.qrToken! },
      });
      if (
        !token ||
        token.type !== 'GROUP' ||
        token.targetID !== g.id ||
        token.issuerID !== a.inviterID ||
        token.revokedAt ||
        (token.expiresAt && token.expiresAt <= new Date())
      )
        fail('二维码邀请已失效', 'CHAT_GROUP_INVITATION_INVALID');
    }
  }
  private async join(tx: Tx, g: Group, a: GroupAdmission, actor: string) {
    if (!a.acceptedAt) fail('尚未接受邀请', 'CHAT_GROUP_ACCEPT_REQUIRED');
    const active = await tx.user.findUnique({
      where: { id: a.applicantID },
      select: { status: true },
    });
    if (active?.status !== 'ACTIVE') fail('用户不可用', 'CHAT_PEER_NOT_FOUND');
    const seat = await this.member(tx, g.id, a.applicantID);
    if (!seat || seat.leftAt) {
      const count = await tx.chatMember.count({
        where: { conversationID: g.id, leftAt: null },
      });
      if (count >= MAX_MEMBERS)
        throw new ConflictException({
          message: '群聊人数已达上限',
          errorCode: 'CHAT_GROUP_FULL',
        });
      // orderBy + take:沿 (conversationID, height) 倒着取一条,否则 Prisma 会把整个会话读一遍。
      const top = await tx.chatMessage.aggregate({
        where: { conversationID: g.id },
        orderBy: { height: 'desc' },
        take: 1,
        _max: { height: true },
      });
      await tx.chatMember.upsert({
        where: {
          conversationID_userID: {
            conversationID: g.id,
            userID: a.applicantID,
          },
        },
        create: {
          conversationID: g.id,
          userID: a.applicantID,
          clearedBeforeHeight: Math.max(
            g.clearedBeforeHeight,
            top._max.height ?? 0,
          ),
        },
        update: {
          leftAt: null,
          joinedAt: new Date(),
          role: 'MEMBER',
          hiddenAt: null,
          clearedBeforeHeight: Math.max(
            g.clearedBeforeHeight,
            top._max.height ?? 0,
          ),
        },
      });
      await tx.chatGroupEvent.create({
        data: {
          conversationID: g.id,
          kind: 'member-joined',
          actorID: a.kind === 'INVITE' ? a.inviterID : null,
          targetIDs: [a.applicantID],
          payload: {
            via: a.kind.toLowerCase(),
            status: 'JOINED',
            source: a.kind,
            inviterId: a.inviterID,
            operatorId: actor,
          },
        },
      });
    }
    const joined = await tx.groupAdmission.update({
      where: { id: a.id },
      data: { status: 'JOINED', decidedByID: actor },
    });
    await this.event(tx, joined, actor, 'JOINED', [a.applicantID]);
    return joined;
  }
  async acceptQr(user: string, token: string) {
    const row = await this.prisma.qrToken.findUnique({ where: { token } });
    if (!row || row.type !== 'GROUP')
      fail('二维码邀请无效', 'CHAT_GROUP_INVITATION_INVALID');
    const a = await this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, row.targetID);
      const seat = await this.member(tx, g.id, user);
      if (seat && !seat.leftAt) return null;
      await assertGroupJoinAllowed(tx, { conversationID: g.id, userID: user });
      const existing = await this.current(tx, g.id, user);
      if (existing?.status === 'PENDING') return existing;
      // A direct invitation must still be accepted on its own detail page.
      if (existing) fail('请先处理已有的群邀请', 'CHAT_GROUP_ACCEPT_REQUIRED');
      let a = await tx.groupAdmission.create({
        data: {
          conversationID: g.id,
          applicantID: user,
          inviterID: row.issuerID,
          qrToken: token,
          kind: 'QR',
          status: 'PENDING',
          acceptedAt: new Date(),
          expiresAt: row.expiresAt ?? new Date(Date.now() + TTL),
        },
      });
      await this.validateSource(tx, g, a);
      if (!g.joinApprovalRequired) a = await this.join(tx, g, a, user);
      else
        await this.event(tx, a, user, 'PENDING', await this.reviewers(tx, g));
      return a;
    });
    void this.flush().catch(() =>
      this.logger.warn({
        event: 'group_admission_delivery_trigger_failed',
        retryScheduled: true,
      }),
    );
    return {
      type: 'GROUP' as const,
      status:
        a?.status === 'PENDING' ? ('PENDING' as const) : ('JOINED' as const),
      ...(a?.status === 'PENDING'
        ? { admissionId: a.id }
        : { conversationId: row.targetID }),
    };
  }
  async act(
    user: string,
    id: string,
    action: 'accept' | 'decline' | 'approve' | 'reject' | 'blacklist',
  ) {
    const before = await this.prisma.groupAdmission.findUnique({
      where: { id },
    });
    if (!before) throw new NotFoundException('邀请或申请不存在');
    await this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, before.conversationID);
      const a = await tx.groupAdmission.findUniqueOrThrow({ where: { id } });
      const selfAction = action === 'accept' || action === 'decline';
      if (
        selfAction ? a.applicantID !== user : !(await this.manager(tx, g, user))
      )
        fail('没有操作权限', 'CHAT_NOT_MEMBER');
      if (action === 'blacklist') {
        const seat = await this.member(tx, g.id, a.applicantID);
        if (seat && !seat.leftAt)
          throw new ConflictException('该用户已入群，请刷新申请列表');
        if (a.status !== 'PENDING' && a.status !== 'REJECTED')
          throw new ConflictException('申请已处理');
        if (
          a.status === 'REJECTED' &&
          (await tx.chatGroupJoinBan.findFirst({
            where: { conversationID: g.id, userID: a.applicantID },
            select: { userID: true },
          }))
        )
          return;
        await tx.chatGroupJoinBan.upsert({
          where: {
            conversationID_userID: {
              conversationID: g.id,
              userID: a.applicantID,
            },
          },
          create: {
            conversationID: g.id,
            userID: a.applicantID,
            actorID: user,
          },
          update: {},
        });
        const rejected = await tx.groupAdmission.update({
          where: { id },
          data: { status: 'REJECTED', decidedByID: user },
        });
        await this.event(tx, rejected, user, 'REJECTED', [a.applicantID], true);
        return;
      }
      if (
        a.status === 'JOINED' ||
        (a.status === 'DECLINED' && action === 'decline') ||
        (a.status === 'REJECTED' && action === 'reject')
      )
        return;
      if (selfAction && a.kind !== 'INVITE')
        throw new ConflictException('当前记录不是待接受邀请');
      if (action === 'decline') {
        if (a.status !== 'INVITED') throw new ConflictException('邀请已处理');
        const declined = await tx.groupAdmission.update({
          where: { id },
          data: { status: 'DECLINED' },
        });
        await this.event(
          tx,
          declined,
          user,
          'DECLINED',
          a.inviterID ? [a.inviterID] : [],
        );
        return;
      }
      if (action !== 'reject') await this.validateSource(tx, g, a);
      if (action === 'accept') {
        if (a.status === 'PENDING') return;
        if (a.status !== 'INVITED') throw new ConflictException('邀请已处理');
        const accepted = await tx.groupAdmission.update({
          where: { id },
          data: { acceptedAt: new Date(), status: 'PENDING' },
        });
        if (!(await this.requiresApproval(tx, g, accepted)))
          await this.join(tx, g, accepted, a.inviterID ?? user);
        else
          await this.event(
            tx,
            accepted,
            user,
            'PENDING',
            await this.reviewers(tx, g),
          );
      } else {
        if (a.status !== 'PENDING' || !a.acceptedAt)
          fail('对方尚未接受或申请已处理', 'CHAT_GROUP_ACCEPT_REQUIRED');
        if (action === 'approve') await this.join(tx, g, a, user);
        else {
          const rejected = await tx.groupAdmission.update({
            where: { id },
            data: { status: 'REJECTED', decidedByID: user },
          });
          await this.event(tx, rejected, user, 'REJECTED', [a.applicantID]);
        }
      }
    });
    if (action === 'approve' || action === 'reject' || action === 'blacklist')
      await this.finishReviewNotices(id);
    void this.flush().catch(() =>
      this.logger.warn({
        event: 'group_admission_delivery_trigger_failed',
        retryScheduled: true,
      }),
    );
    return this.detail(user, id);
  }
  private async finishReviewNotices(id: string) {
    const notices = await this.prisma.$transaction(async (tx) => {
      const jobs = await tx.groupAdmissionDelivery.findMany({
        where: { admissionID: id, event: 'PENDING' },
        select: { id: true },
      });
      const ids = jobs.map((job) => job.id);
      await tx.groupAdmissionDelivery.updateMany({
        where: { id: { in: ids }, deliveredAt: null },
        data: { deliveredAt: new Date() },
      });
      await tx.notificationPushOutbox.updateMany({
        where: {
          notificationID: { in: ids },
          status: { in: ['PENDING', 'FAILED'] },
        },
        data: {
          status: 'TERMINAL',
          processedAt: new Date(),
          lastError: 'group-review-finished',
        },
      });
      return tx.notification.findMany({
        where: { id: { in: ids }, read: false, deleted: false },
        select: { id: true, toUserID: true },
      });
    });
    for (const notice of notices)
      if (notice.toUserID)
        await this.notifications.markNotificationRead(
          notice.toUserID,
          notice.id,
        );
  }
  private dto(a: GroupAdmission) {
    return {
      id: a.id,
      conversationId: a.conversationID,
      applicantId: a.applicantID,
      inviterId: a.inviterID,
      kind: a.kind,
      status:
        ACTIVE.includes(a.status) && a.expiresAt <= new Date()
          ? 'EXPIRED'
          : a.status,
      reason: a.reason,
      expiresAt: a.expiresAt.toISOString(),
      acceptedAt: a.acceptedAt?.toISOString() ?? null,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    };
  }
  async detail(user: string, id: string) {
    const a = await this.prisma.groupAdmission.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('邀请或申请不存在');
    const group = await this.preview(user, a.conversationID).catch(
      (error: unknown) => {
        if (!(error instanceof NotFoundException)) throw error;
        return {
          id: a.conversationID,
          name: '',
          avatarUrl: null,
          memberCount: 0,
          isMember: false,
          canManage: false,
          cardJoinEnabled: false,
          joinApprovalRequired: true,
          admission: null,
          unavailable: true,
        };
      },
    );
    if (a.applicantID !== user && a.inviterID !== user && !group.canManage)
      fail('没有查看权限', 'CHAT_NOT_MEMBER');
    const people = await this.prisma.user.findMany({
      where: {
        id: { in: [a.applicantID, ...(a.inviterID ? [a.inviterID] : [])] },
      },
      select: { id: true, nickname: true },
    });
    const currentGroup = await this.prisma.chatConversation.findUnique({
      where: { id: a.conversationID },
    });
    const applicantSeat = await this.member(
      this.prisma,
      a.conversationID,
      a.applicantID,
    );
    return {
      ...this.dto(a),
      ...(a.status === 'JOINED' && (!applicantSeat || applicantSeat.leftAt)
        ? {
            status: 'LEFT',
            updatedAt:
              applicantSeat?.leftAt?.toISOString() ?? a.updatedAt.toISOString(),
          }
        : {}),
      requiresApproval: currentGroup
        ? await this.requiresApproval(this.prisma, currentGroup, a)
        : true,
      group,
      applicantName: people.find((p) => p.id === a.applicantID)?.nickname ?? '',
      inviterName: people.find((p) => p.id === a.inviterID)?.nickname ?? '',
      isApplicant: a.applicantID === user,
    };
  }
  async unread(user: string) {
    return {
      count: await this.prisma.notification.count({
        where: {
          toUserID: user,
          // 收到圈子邀请归飞机(圈子铃铛),不再算进「新的朋友 → 群组」的红点。
          type: 'GROUP_ADMISSION',
          read: false,
          deleted: false,
        },
      }),
    };
  }
  async seen(user: string, id: string) {
    await this.detail(user, id);
    const rows = await this.prisma.notification.findMany({
      where: {
        toUserID: user,
        fromGroupAdmissionID: id,
        read: false,
        deleted: false,
      },
      select: { id: true },
    });
    for (const row of rows)
      await this.notifications.markNotificationRead(user, row.id);
    return this.unread(user);
  }
  async list(user: string, cursor?: string, groupId?: string) {
    const manageable = await this.prisma.chatConversation.findMany({
      where: {
        type: 'GROUP',
        circleID: null,
        members: { some: { userID: user, leftAt: null } },
        OR: [
          { ownerID: user },
          { members: { some: { userID: user, leftAt: null, role: 'ADMIN' } } },
        ],
      },
      select: { id: true },
    });
    const rows = await this.prisma.groupAdmission.findMany({
      where: {
        ...(groupId ? { conversationID: groupId } : {}),
        OR: [
          { applicantID: user },
          { inviterID: user },
          {
            conversationID: { in: manageable.map((g) => g.id) },
            // 群日志保留已处理记录；收件箱仍只给审核人列出待处理申请。
            ...(!groupId ? { status: 'PENDING' } : {}),
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: 51,
    });
    const page = rows.slice(0, 50);
    const groupIDs = [...new Set(page.map((a) => a.conversationID))];
    const userIDs = [
      ...new Set(
        page.flatMap((a) => [
          a.applicantID,
          ...(a.inviterID ? [a.inviterID] : []),
        ]),
      ),
    ];
    const [groups, people, viewerSeats, counts, unreadCounts] =
      await Promise.all([
        this.prisma.chatConversation.findMany({
          where: { id: { in: groupIDs } },
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            ownerID: true,
            cardJoinEnabled: true,
            joinApprovalRequired: true,
          },
        }),
        this.prisma.user.findMany({
          where: { id: { in: userIDs } },
          select: { id: true, nickname: true },
        }),
        this.prisma.chatMember.findMany({
          where: {
            conversationID: { in: groupIDs },
            userID: { in: [...userIDs, user] },
          },
          select: {
            conversationID: true,
            userID: true,
            role: true,
            leftAt: true,
          },
        }),
        this.prisma.chatMember.groupBy({
          by: ['conversationID'],
          where: { conversationID: { in: groupIDs }, leftAt: null },
          _count: { _all: true },
        }),
        this.prisma.notification.groupBy({
          by: ['fromGroupAdmissionID'],
          where: {
            toUserID: user,
            type: 'GROUP_ADMISSION',
            read: false,
            deleted: false,
            fromGroupAdmissionID: { in: page.map((a) => a.id) },
          },
          _count: { _all: true },
        }),
      ]);
    const unreadByID = new Map(
      unreadCounts.map((row) => [row.fromGroupAdmissionID, row._count._all]),
    );
    const groupsByID = new Map(groups.map((g) => [g.id, g]));
    const namesByID = new Map(people.map((p) => [p.id, p.nickname]));
    const seatsByID = new Map(
      viewerSeats
        .filter((seat) => seat.userID === user && !seat.leftAt)
        .map((seat) => [seat.conversationID, seat]),
    );
    const applicantSeatsByID = new Map(
      viewerSeats.map((seat) => [
        `${seat.conversationID}:${seat.userID}`,
        seat,
      ]),
    );
    const countsByID = new Map(
      counts.map((count) => [count.conversationID, count._count._all]),
    );
    const items = page.flatMap((a) => {
      const g = groupsByID.get(a.conversationID);
      const seat = seatsByID.get(a.conversationID);
      const canManage = Boolean(
        g?.ownerID && seat && (g.ownerID === user || seat.role === 'ADMIN'),
      );
      if (a.applicantID !== user && a.inviterID !== user && !canManage)
        return [];
      return [
        {
          ...this.dto(a),
          ...(a.status === 'JOINED' &&
          (!applicantSeatsByID.get(`${a.conversationID}:${a.applicantID}`) ||
            applicantSeatsByID.get(`${a.conversationID}:${a.applicantID}`)
              ?.leftAt)
            ? {
                status: 'LEFT',
                updatedAt:
                  applicantSeatsByID
                    .get(`${a.conversationID}:${a.applicantID}`)
                    ?.leftAt?.toISOString() ?? a.updatedAt.toISOString(),
              }
            : {}),
          unreadCount: unreadByID.get(a.id) ?? 0,
          applicantName: namesByID.get(a.applicantID) ?? '',
          inviterName: a.inviterID ? (namesByID.get(a.inviterID) ?? '') : '',
          isApplicant: a.applicantID === user,
          group: {
            id: a.conversationID,
            name: g?.name ?? '',
            avatarUrl: g?.avatarUrl ?? null,
            memberCount: countsByID.get(a.conversationID) ?? 0,
            isMember: Boolean(seat && g?.ownerID),
            canManage,
            cardJoinEnabled: g?.cardJoinEnabled ?? false,
            joinApprovalRequired: g?.joinApprovalRequired ?? true,
            admission: null,
            unavailable: !g?.ownerID,
          },
        },
      ];
    });
    return { items, nextCursor: rows.length > 50 ? page[49].id : null };
  }
  @TrackedInterval(DELIVERY_FLUSH_INTERVAL_MS, 'group_admission_delivery')
  async flush() {
    if (this.delivering) {
      // 挡回的那次不能刷新心跳：一轮卡死之后每 10 秒的跳过都会被当成成功。
      reportJobSkipped();
      return;
    }
    this.delivering = true;
    try {
      const jobs = await this.prisma.groupAdmissionDelivery.findMany({
        where: {
          deliveredAt: null,
          attempts: { lt: GROUP_ADMISSION_DELIVERY_MAX_ATTEMPTS },
          nextAttemptAt: { lte: new Date() },
        },
        orderBy: { createdAt: 'asc' },
        take: 50,
        include: { admission: true },
      });
      // 这一轮入座成功的人按群归拢,提交之后每个群发一条欢迎语(一次拉多人只 @ 一次)。
      const welcomed = new Map<string, string[]>();
      for (const job of jobs) {
        // 在事务回调里赋值;写成 as 免得 TS 把它收窄成 null。
        let seatedNewcomer = null as string | null;
        try {
          await withDatabaseWorkBudget(this.prisma, () =>
            this.prisma.$transaction(
              async (tx) => {
                let group: Group;
                try {
                  group = await this.lock(tx, job.admission.conversationID);
                } catch (error) {
                  if (!(error instanceof NotFoundException)) throw error;
                  await tx.groupAdmissionDelivery.update({
                    where: { id: job.id },
                    data: { deliveredAt: new Date() },
                  });
                  return;
                }
                // 多实例下另一个进程会在同一轮取到同一条。它持有上面那把群会话
                // 行锁直到提交,所以等到锁之后重读就能看到它写的 deliveredAt;
                // 不重读的话,通知的实时事件和邀请卡片会原样再广播一遍。
                // 前提:这个事务是默认的 READ COMMITTED(每条语句取新快照)。
                // 给它指定 REPEATABLE READ / Serializable 的话,快照在排队之前
                // 就定了,这次重读看不到对方的提交 —— 那时要改成原子认领。
                // test/postgres/group-admission-delivery-dedup.pg-spec.ts 用真库钉着。
                const current = await tx.groupAdmissionDelivery.findUnique({
                  where: { id: job.id },
                  select: { deliveredAt: true },
                });
                if (!current || current.deliveredAt) return;
                const a = await tx.groupAdmission.findUnique({
                  where: { id: job.admission.id },
                });
                if (!a) return;
                // Approval is already the manager's acknowledgement. Do not replay
                // obsolete review prompts or fan joined notifications to managers.
                if (
                  job.event !== a.status ||
                  (job.event === 'JOINED' && job.recipientID !== a.applicantID)
                ) {
                  await tx.groupAdmissionDelivery.update({
                    where: { id: job.id },
                    data: { deliveredAt: new Date() },
                  });
                  return;
                }
                if (job.event === 'JOINED') {
                  const seat = await this.member(
                    tx,
                    a.conversationID,
                    a.applicantID,
                  );
                  if (!seat || seat.leftAt || seat.joinedAt > a.updatedAt) {
                    await tx.groupAdmissionDelivery.update({
                      where: { id: job.id },
                      data: { deliveredAt: new Date() },
                    });
                    return;
                  }
                }
                if (
                  job.event === 'PENDING' &&
                  job.recipientID !== a.applicantID &&
                  !(await this.manager(tx, group, job.recipientID))
                ) {
                  await tx.groupAdmissionDelivery.update({
                    where: { id: job.id },
                    data: { deliveredAt: new Date() },
                  });
                  return;
                }
                if (job.event === 'INVITED') {
                  try {
                    await this.validateSource(tx, group, a);
                  } catch (error) {
                    if (
                      !(
                        error instanceof ForbiddenException ||
                        error instanceof NotFoundException
                      )
                    )
                      throw error;
                    await tx.groupAdmissionDelivery.update({
                      where: { id: job.id },
                      data: { deliveredAt: new Date() },
                    });
                    return;
                  }
                }
                const name = group.name ?? '群聊';
                const copy: Record<string, string> = {
                  INVITED: `邀请你加入「${name}」`,
                  PENDING: `申请加入「${name}」，等待审核`,
                  JOINED: `已加入「${name}」`,
                  REJECTED: `加入「${name}」的申请未通过`,
                  DECLINED: `已拒绝加入「${name}」的邀请`,
                };
                if (job.event === 'JOINED') {
                  const seat = await tx.chatMember.findUnique({
                    where: {
                      conversationID_userID: {
                        conversationID: a.conversationID,
                        userID: a.applicantID,
                      },
                    },
                  });
                  if (seat && !seat.leftAt) {
                    seatedNewcomer = a.applicantID;
                    await this.broadcast.joinUserToConversation(
                      a.applicantID,
                      a.conversationID,
                    );
                    this.broadcast.emitConversationChange(a.applicantID, {
                      kind: 'joined',
                      conversationId: a.conversationID,
                      userId: a.applicantID,
                    });
                  }
                }
                await this.notifications.deliverGroupAdmissionNotification({
                  id: job.id,
                  admissionId: a.id,
                  toUserID: job.recipientID,
                  fromUserID: job.actorID,
                  content: copy[job.event] ?? name,
                });

                if (job.event === 'INVITED' && a.inviterID) {
                  const direct = await this.chat.getOrCreateDirectConversation(
                    a.inviterID,
                    a.applicantID,
                  );
                  await this.messages.insertServerMessage(direct.id, {
                    senderID: a.inviterID,
                    type: 'group-invitation',
                    content: {
                      admissionId: a.id,
                      groupName: name,
                      avatarUrl: group?.avatarUrl ?? null,
                    },
                    clientMessageId: `group_invitation_${a.id}`,
                    rebroadcastOnReplay: true,
                  });
                }
                await tx.groupAdmissionDelivery.update({
                  where: { id: job.id },
                  data: { deliveredAt: new Date() },
                });
              },
              { timeout: 60_000 },
            ),
          );
          if (seatedNewcomer) {
            const conversationId = job.admission.conversationID;
            welcomed.set(conversationId, [
              ...(welcomed.get(conversationId) ?? []),
              seatedNewcomer,
            ]);
          }
        } catch {
          // 失败被改写成重试计数后这一轮照常返回：不报的话记成成功，一直
          // 投递失败时 CronJobFailing 打不中。
          reportHandledJobFailure();
          const terminal =
            job.attempts + 1 >= GROUP_ADMISSION_DELIVERY_MAX_ATTEMPTS;
          if (terminal)
            businessMetrics.recordEvent(
              'group_admission_delivery_exhausted',
              'failure',
            );
          this.logger.warn({
            event: 'group_admission_delivery_failed',
            terminal,
            deliveryId: job.id,
            attempt: job.attempts + 1,
            retryScheduled: !terminal,
          });
          await this.prisma.groupAdmissionDelivery.update({
            where: { id: job.id },
            data: {
              attempts: { increment: 1 },
              nextAttemptAt: new Date(
                Date.now() +
                  Math.min(300_000, 10_000 * 2 ** Math.min(job.attempts, 5)),
              ),
            },
          });
        }
      }
      for (const [conversationId, userIds] of welcomed) {
        // 欢迎语是礼貌消息:失败只记一笔,不进投递重试(入座通知已经送达)。
        await this.autoMessages
          .welcome(conversationId, userIds)
          .catch(() =>
            this.logger.warn({ event: 'group_welcome_failed', conversationId }),
          );
      }
    } finally {
      this.delivering = false;
    }
  }
}
