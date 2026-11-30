import { withDatabaseWorkBudget } from 'src/utils/database-work-budget';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { NotificationType, Prisma, UserStatus } from 'src/generated/prisma';
import { AdminAuditService } from 'src/moderation/admin-audit.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { type JobLeaseContext, runWithJobLease } from 'src/redis/job-lease';
import { RedisService } from 'src/redis/redis.service';
import {
  DISCOVER_NOTIFICATION_TYPES,
  GROUP_NOTICE_NOTIFICATION_TYPES,
  isInAppOnlyNotification,
  notificationTypesForDomain,
  PROFILE_NOTIFICATION_TYPES,
  type NotificationDomain,
} from './notification.constants';
import {
  NOTIFICATION_REALTIME_BASE_SELECT,
  decodeNotificationCursor,
  encodeNotificationCursor,
  type NotificationRealtimeBaseRow,
  type RegisterPushTokenDto,
  type NotificationRealtimeDto,
  type PublishSystemAnnouncementDto,
  type EditSystemAnnouncementDto,
  type RevokePushTokenDto,
} from './notification.dto';
import { NotificationPushService } from './notification-push.service';
import { loadCirclePlazaUpdate } from 'src/circle-plaza/circle-plaza-update.query';
import { loadUnreadNotificationsByDomain } from './notification-unread.query';
import { notificationPageScanQuery } from './notification-list.query';
import { loadNotificationRealtimeDtos } from './notification-realtime.loader';

/** 被移出 / 解散的站内知会类型,见 {@link NotificationService.deliverMembershipNotices}。 */
export type MembershipNoticeType = Extract<
  NotificationType,
  | 'GROUP_MEMBER_REMOVED'
  | 'GROUP_DISSOLVED'
  | 'CIRCLE_MEMBER_REMOVED'
  | 'CIRCLE_DISSOLVED'
>;

const NOTIFICATION_DEDUPE_WINDOW_MS = 60 * 60 * 1000;
const SYSTEM_ANNOUNCEMENT_BATCH_SIZE = 500;
/**
 * 公告扇出的全局互斥:同一时刻全集群只跑一个扇出。持有者每 TTL/3 续租,崩溃后最多
 * 等一个 TTL 别的实例就能接手(同一个 Idempotency-Key 重试会从断点续上)。
 */
const SYSTEM_ANNOUNCEMENT_FANOUT_JOB = 'system-announcement-fanout';
const SYSTEM_ANNOUNCEMENT_FANOUT_LEASE_MS = 60_000;
/** 编辑 / 删除公告时一批改多少个收件人的行(一批一个短事务)。 */
const ANNOUNCEMENT_RECIPIENT_BATCH_SIZE = 1000;
/** 数据库互斥(Redis 不可用时的退路)没有租约可丢,永远「仍持有」。 */
const DATABASE_HELD_LEASE: JobLeaseContext = { isCurrent: () => true };
// #98 显式决定：保持 20 而不是原计划的 10。多设备（手机+平板+重装残留）在
// 20 内都装得下，超限按 lastSeen 逐出最旧的；收紧到 10 只会更快逐出仍然
// 活跃的次要设备，没有对应的安全收益（token 本身不可伪造投递身份）。
const MAX_PUSH_TOKENS_PER_USER = 20;
const NOTIFICATION_PAGE_SIZE = 20;

type NotificationListPage = {
  items: NotificationRealtimeDto[];
  nextCursor: string | null;
};

type SystemAnnouncementAuditContext = {
  ip?: string | null;
  userAgent?: string | null;
};

/** 一批收件人行的处理;返回 false 表示不必再处理后面的批次。 */
type AnnouncementRecipientBatch = (
  tx: Prisma.TransactionClient,
  notificationIDs: string[],
) => Promise<boolean>;

function announcementFanoutBusy(): HttpException {
  return new HttpException(
    'A system announcement publish is already in progress',
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** Prisma 唯一约束冲突（P2002）。 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);
  private announcementFanoutInFlight = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    // Kept optional for compatibility with direct service consumers; delivery
    // itself is handled by the durable push outbox processor.
    @Optional()
    private readonly pushService?: NotificationPushService,
    @Optional()
    private readonly auditService?: AdminAuditService,
    // 公告扇出的互斥租约;没注入(或 Redis 答不上来)时退回数据库锁。
    @Optional()
    private readonly redis?: RedisService,
  ) {}

  private isDiscoverNotification(type: NotificationType): boolean {
    return (
      DISCOVER_NOTIFICATION_TYPES as readonly NotificationType[]
    ).includes(type);
  }

  private isProfileNotification(type: NotificationType): boolean {
    return (PROFILE_NOTIFICATION_TYPES as readonly NotificationType[]).includes(
      type,
    );
  }

  private async broadcastUnreadForType(userId: string, type: NotificationType) {
    if (
      this.isDiscoverNotification(type) ||
      (GROUP_NOTICE_NOTIFICATION_TYPES as readonly NotificationType[]).includes(
        type,
      )
    ) {
      await this.realtimeService.broadcastInteractionUnread(userId);
      return;
    }
    if (this.isProfileNotification(type)) {
      await this.realtimeService.broadcastSystemNotificationUnread(userId);
    }
  }

  /**
   * 事务里只写通知行和推送 outbox（create 带 select 本表列 = 一条 INSERT RETURNING），
   * 关系在提交之后再按外键补 —— 不在持有事务的连接上串行跑关系查询。
   */
  private async createNotificationWithPush(
    operation: (tx: any) => Promise<NotificationRealtimeBaseRow>,
  ): Promise<NotificationRealtimeDto> {
    const notification = await this.prisma.$transaction(async (tx) => {
      const created = await operation(tx);
      await tx.notificationPushOutbox.create({
        data: { notificationID: created.id },
      });
      return created;
    });
    return this.toRealtimeDto(notification);
  }

  /** 一行通知 → 实时 DTO（关系按外键只查用得到的、逐条顺序查）。 */
  private async toRealtimeDto(
    row: NotificationRealtimeBaseRow,
  ): Promise<NotificationRealtimeDto> {
    const [dto] = await loadNotificationRealtimeDtos(this.prisma, [row]);
    return dto;
  }

  /** 读圈子推送偏好。只有「离线提醒」需要服务端执行，其余全是客户端展示。 */
  async getCirclePushPreference(
    userId: string,
  ): Promise<{ circleOfflinePushEnabled: boolean }> {
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { circleOfflinePushEnabled: true },
    });
    return { circleOfflinePushEnabled: row?.circleOfflinePushEnabled ?? true };
  }

  async setCirclePushPreference(
    userId: string,
    circleOfflinePushEnabled: boolean,
  ): Promise<{ circleOfflinePushEnabled: boolean }> {
    const row = await this.prisma.user.update({
      where: { id: userId },
      data: { circleOfflinePushEnabled },
      select: { circleOfflinePushEnabled: true },
    });
    return row;
  }

  async getGroupPushPreference(
    userId: string,
  ): Promise<{ groupOfflinePushEnabled: boolean }> {
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { groupOfflinePushEnabled: true },
    });
    return { groupOfflinePushEnabled: row?.groupOfflinePushEnabled ?? true };
  }

  async setGroupPushPreference(
    userId: string,
    groupOfflinePushEnabled: boolean,
  ) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { groupOfflinePushEnabled },
      select: { groupOfflinePushEnabled: true },
    });
  }

  async registerPushToken(
    userId: string,
    dto: RegisterPushTokenDto,
    sessionId?: string,
  ): Promise<{ deviceBound: boolean }> {
    // 事务里的每条语句都走持有 auth_session 锁的那个连接(tx):一次登记只占一个池连接。
    // 仍然占 auth 的数据库名额 —— 不是为了它自己的嵌套查询(已经没有了),而是它在持有
    // 连接的状态下排队等 auth_session 锁,而锁的持有者(登录 / 刷新 / 设备信任)在锁内
    // 还要借嵌套连接。不限并发的话,同一账号的一串登记请求就能占满连接池,让持锁者
    // 借不到连接、一直卡到取连接超时 —— 正是名额要防的池死锁。
    return withDatabaseWorkBudget(this.prisma, () =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`auth_session:${userId}`}, 0))`;
          let deviceKey: string | null = null;
          if (sessionId) {
            const session = await tx.refreshToken.findUnique({
              where: { id: sessionId },
            });
            if (
              !session ||
              session.userId !== userId ||
              session.audience !== 'APP' ||
              session.expiredAt <= new Date() ||
              (session.revokedAt && session.revocationReason !== 'ROTATED')
            ) {
              throw new ForbiddenException({
                message: '登录会话已失效',
                errorCode: 'AUTH_DEVICE_NOT_TRUSTED',
              });
            }
            if (session.revokedAt && session.revocationReason === 'ROTATED') {
              const live = await tx.refreshToken.findFirst({
                where: {
                  userId,
                  familyId: session.familyId,
                  deviceKey: session.deviceKey,
                  audience: 'APP',
                  revokedAt: null,
                  expiredAt: { gt: new Date() },
                },
              });
              if (!live)
                throw new ForbiddenException({
                  message: '登录会话已失效',
                  errorCode: 'AUTH_DEVICE_NOT_TRUSTED',
                });
            }
            deviceKey = session.deviceKey;
            if (deviceKey) {
              const trusted = await tx.trustedDevice.findUnique({
                where: { userId_deviceKey: { userId, deviceKey } },
              });
              if (!trusted || trusted.revokedAt)
                throw new ForbiddenException({
                  message: '设备已移除',
                  errorCode: 'AUTH_DEVICE_NOT_TRUSTED',
                });
            }
          }
          await this.registerPushTokenForDevice(tx, userId, dto, deviceKey);
          return { deviceBound: Boolean(deviceKey) };
        },
        { maxWait: 10000, timeout: 30000 },
      ),
    );
  }

  getWebPushPublicKey(): { publicKey: string | null } {
    return { publicKey: this.pushService?.getWebPushPublicKey() ?? null };
  }

  private async registerPushTokenForDevice(
    tx: Prisma.TransactionClient,
    userId: string,
    dto: RegisterPushTokenDto,
    deviceKey: string | null,
  ): Promise<void> {
    if (dto.provider === 'web_push') {
      if (dto.platform !== 'web' || !dto.revocationSecret) {
        throw new BadRequestException(
          'Web Push requires a browser subscription and revocation secret',
        );
      }
      if (!this.getWebPushPublicKey().publicKey) {
        throw new ServiceUnavailableException('Web Push is not configured');
      }
      if (!deviceKey) {
        throw new ForbiddenException(
          'Web Push requires a signed-in browser device',
        );
      }
    }
    if (
      dto.provider === 'jpush' &&
      this.pushService?.isJPushConfigured?.() === false
    ) {
      throw new ServiceUnavailableException('JPush is not configured');
    }
    // VoIP token 只可能来自 iOS 的 PushKit;平台对不上的登记要么是脏数据,要么是伪造,
    // 收下了就会对着 APNs 发一串必然失败的请求。APNs 凭据没配时照样收:凭据配好的
    // 那一刻,已经登记过的设备就能直接响铃,不用等它们重新登记。
    if (dto.provider === 'apns_voip' && dto.platform !== 'ios') {
      throw new BadRequestException(
        'apns_voip tokens must be registered from iOS',
      );
    }
    const callPushVersion = dto.callPushVersion ?? null;
    const apnsEnvironment =
      dto.provider === 'apns_voip'
        ? (dto.apnsEnvironment ?? 'production')
        : null;
    const revocationSecretHash = dto.revocationSecret
      ? this.hashRevocationSecret(dto.revocationSecret)
      : undefined;

    // 换绑保护：upsert 的键是 token 本身。没有这道校验的话，任何拿到别人设备令牌的人
    // 都能把它改挂到自己账号下 —— 受害者从此收不到自己的推送，反而会在锁屏上收到
    // 攻击者的通知；而且这次 update 还会把原有的 revocationSecretHash 直接置空，
    // 把设备侧的撤销能力一并抹掉。
    // 规则：令牌已属于别人时，必须出示与登记时一致的 revocationSecret 才允许换绑
    // （同一台设备换账号登录是正常场景，客户端本来就持有这个 secret）。
    //
    // 归属判定必须与写入是同一条语句。先 findUnique 再 upsert 的话中间有窗口：
    // 两个账号同时登记一个此前没见过的令牌，都会读到「无主」，后写的那个直接
    // 把令牌抢走且完全没出示过 secret；同样的读-改-写竞态也会覆盖掉这期间
    // 别人刚改的归属或 secret。
    // 做法：带归属谓词的条件更新 → 命中即完成；未命中就尝试 create，
    // 撞唯一约束(P2002)说明行确实存在但谓词不满足 = 属于别人且没证明 → 拒绝。
    const update = {
      userID: userId,
      deviceKey,
      platform: dto.platform,
      provider: dto.provider,
      projectId: dto.projectId ?? null,
      appVersion: dto.appVersion ?? null,
      // 每次登记都覆盖:降级回旧版本的 App 重新登记时会把它清回 null,不再收来电推送。
      callPushVersion,
      apnsEnvironment,
      disabledAt: null,
      // 只在本次确实带了 secret 时才写。用 `?? null` 的话，老客户端(或任何一次
      // 不带 secret 的重新登记)会把已有的撤销密钥抹成 null —— 这台设备的令牌
      // 就从「受保护」降级回「谁知道令牌谁就能抢」，等于自己把下面那道闸拆了。
      ...(revocationSecretHash ? { revocationSecretHash } : {}),
    };
    const claimed = await tx.devicePushToken.updateMany({
      where: {
        token: dto.token,
        OR: [
          {
            userID: userId,
            OR: [{ deviceKey: null }, ...(deviceKey ? [{ deviceKey }] : [])],
          },
          ...(revocationSecretHash ? [{ revocationSecretHash }] : []),
          // 迁移通道：secret 是可选字段，存量行(以及任何没带 secret 登记过的
          // 客户端)的 revocationSecretHash 是 null。不放行的话，同一台设备换个
          // 账号登录就永远命中不了谓词 → create 撞唯一约束 → 403，而且是**永久**
          // 的:直到推送服务商轮换令牌为止，新账号一条推送都收不到。
          //
          // 放行 null 行不是新开口子 —— 修复前所有行都能这么抢，这里只是没能
          // 追溯保护「本来就没有 secret」的那部分。带了 secret 的行依然抢不走，
          // 而认领方一旦带上 secret，上面的 update 会顺手把这行升级成受保护，
          // 存量因此会随客户端升级自然收敛。
          { revocationSecretHash: null },
        ],
      },
      data: update,
    });
    if (claimed.count === 0) {
      try {
        // 撞唯一约束会让整个事务进入 aborted 状态;下面无论如何都会抛出、回滚,
        // 不会再在这个事务上发任何语句。
        await tx.devicePushToken.create({
          data: {
            token: dto.token,
            userID: userId,
            deviceKey,
            platform: dto.platform,
            provider: dto.provider,
            projectId: dto.projectId ?? null,
            appVersion: dto.appVersion ?? null,
            callPushVersion,
            apnsEnvironment,
            ...(revocationSecretHash ? { revocationSecretHash } : {}),
          },
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // 行存在但归属谓词没命中 —— 属于别人且没出示正确的 secret。
        this.logger.warn(
          `Rejected push-token rebind: token is owned by another account (requester=${userId})`,
        );
        throw new ForbiddenException('Push token belongs to another account');
      }
    }

    const tokens = tx.devicePushToken;
    if (!tokens.findMany) return;
    const excess = await tokens.findMany({
      where: { userID: userId, provider: dto.provider, disabledAt: null },
      orderBy: { updatedAt: 'desc' },
      skip: MAX_PUSH_TOKENS_PER_USER,
      select: { id: true },
    });
    if (excess.length > 0) {
      await tx.devicePushToken.deleteMany({
        where: { id: { in: excess.map((row) => row.id) } },
      });
    }
  }

  async deletePushToken(userId: string, token: string): Promise<void> {
    await this.prisma.devicePushToken.deleteMany({
      where: {
        userID: userId,
        token,
      },
    });
  }

  async revokePushToken(dto: RevokePushTokenDto): Promise<boolean> {
    const result = await this.prisma.devicePushToken.deleteMany({
      where: {
        token: dto.token,
        revocationSecretHash: this.hashRevocationSecret(dto.revocationSecret),
      },
    });
    return result.count > 0;
  }

  private hashRevocationSecret(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
  }

  async getUnreadSummary(userId: string) {
    // momentsUnread / circleUnread 各自喂一个铃铛（朋友圈 / 圈子广场）；
    // discoverUnread 仍是整个互动域的总数，老客户端和 tab 徽标继续读它。
    // 四个数来自同一条 GROUP BY type（一个池连接），域的求和在 JS 里做。
    const {
      discoverUnread,
      momentsUnread,
      circleUnread,
      profileUnread,
      groupNoticeUnread,
    } = await loadUnreadNotificationsByDomain(this.prisma, userId);
    const circlePlaza = await loadCirclePlazaUpdate(this.prisma, userId);

    return {
      discoverUnread,
      momentsUnread,
      circleUnread,
      profileUnread,
      groupNoticeUnread,
      totalUnread: discoverUnread + profileUnread,
      circlePlazaHasUpdate: circlePlaza.hasUpdate,
      circlePlazaChangedAt: circlePlaza.changedAt,
    };
  }

  async markProfileNotificationsRead(userId: string) {
    const result = await this.prisma.notification.updateMany({
      where: {
        toUserID: userId,
        deleted: false,
        read: false,
        type: { in: [...PROFILE_NOTIFICATION_TYPES] },
      },
      data: { read: true },
    });

    // Skip the broadcast when no rows changed — saves a redundant unread-count
    // query and avoids waking idle WS clients on no-op calls.
    if (result.count > 0) {
      await this.realtimeService.broadcastSystemNotificationUnread(userId);
    }

    return result;
  }

  async deliverCircleConsentNotification(
    input: {
      id: string;
      circleId: string;
      toUserID: string;
      fromUserID: string;
      content: string;
    },
    options: {
      /**
       * 写入前在同一事务里执行的复核(调用方的锁 + 重读);抛错则通知与 outbox 都不写、
       * 也不广播。同意制邀请用它在 call-user:* 关系锁下复核拉黑/隐私/邀请状态。
       */
      guard?: (tx: Prisma.TransactionClient) => Promise<void>;
    } = {},
  ) {
    const row = await this.prisma.$transaction(async (tx) => {
      await options.guard?.(tx);
      const row = await tx.notification.upsert({
        where: { id: input.id },
        create: {
          id: input.id,
          type: 'CIRCLE_INVITATION_RECEIVED',
          toUserID: input.toUserID,
          fromUserID: input.fromUserID,
          content: input.content,
          fromInvitationID: input.id,
          fromCircleID: input.circleId,
        },
        update: {},
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      });
      await tx.notificationPushOutbox.upsert({
        where: { notificationID: row.id },
        create: { notificationID: row.id },
        update: {},
      });
      return row;
    });
    this.realtimeService.broadcastNotificationCreated(
      input.toUserID,
      await this.toRealtimeDto(row),
    );
    await this.broadcastUnreadForType(
      input.toUserID,
      'CIRCLE_INVITATION_RECEIVED',
    );
  }

  async deliverGroupAdmissionNotification(input: {
    id: string;
    admissionId: string;
    toUserID: string;
    fromUserID: string;
    content: string;
  }) {
    const row = await this.prisma.$transaction(async (tx) => {
      const data = {
        id: input.id,
        toUserID: input.toUserID,
        fromUserID: input.fromUserID,
        content: input.content,
        type: NotificationType.GROUP_ADMISSION,
        fromGroupAdmissionID: input.admissionId,
      };
      const row = await tx.notification.upsert({
        where: { id: input.id },
        create: data,
        update: {},
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      });
      await tx.notificationPushOutbox.upsert({
        where: { notificationID: row.id },
        create: { notificationID: row.id },
        update: {},
      });
      return row;
    });
    this.realtimeService.broadcastNotificationCreated(
      input.toUserID,
      await this.toRealtimeDto(row),
    );
    await this.broadcastUnreadForType(
      input.toUserID,
      NotificationType.GROUP_ADMISSION,
    );
  }

  /**
   * 被移出 / 解散的站内知会(GROUP_/CIRCLE_ MEMBER_REMOVED、DISSOLVED),在成员关系提交之后调用。
   * - 不写推送 outbox:只在站内出现,理由见 GROUP_NOTICE_NOTIFICATION_TYPES。
   * - fromUserID 记收件人本人(同 createSystemNotification):不把操作者暴露给被移出的人
   *   —— 管理台移人时操作者是平台管理员。
   * - content = 当时的群名/圈子名快照:之后群改名、圈子被删,通知仍说得清是哪个群。
   * 尽力而为:成员关系已经落库,这里失败只记日志、不抛给调用方。
   */
  async deliverMembershipNotices(input: {
    type: MembershipNoticeType;
    toUserIds: readonly string[];
    content: string;
    circleId?: string;
  }): Promise<void> {
    if (input.toUserIds.length === 0) return;
    try {
      const rows = await this.prisma.notification.createManyAndReturn({
        data: input.toUserIds.map((toUserID) => ({
          type: input.type,
          toUserID,
          fromUserID: toUserID,
          content: input.content,
          fromCircleID: input.circleId ?? null,
        })),
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      });
      // 加载器按入参顺序返回,第 i 个 DTO 就是第 i 行(DTO 本身不带收件人)。
      const dtos = await loadNotificationRealtimeDtos(this.prisma, rows);
      for (const [index, dto] of dtos.entries()) {
        const toUserID = rows[index].toUserID;
        if (!toUserID) continue;
        this.realtimeService.broadcastNotificationCreated(toUserID, dto);
        await this.broadcastUnreadForType(toUserID, input.type);
      }
    } catch (error) {
      this.logger.warn(
        `membership notice delivery failed type=${input.type} recipients=${input.toUserIds.length} (${
          error instanceof Error ? error.name : 'unknown error'
        })`,
      );
    }
  }

  async createSystemNotification(
    toUserId: string,
    fromUserId: string,
    content: string,
  ): Promise<NotificationRealtimeDto | null> {
    if (!toUserId || !fromUserId || toUserId !== fromUserId) {
      return null;
    }

    return this.createNotificationWithPush((tx) =>
      tx.notification.create({
        data: {
          toUserID: toUserId,
          fromUserID: fromUserId,
          type: NotificationType.SYSTEM,
          content,
        },
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      }),
    );
  }

  async profileNotificationDetail(userId: string, id: string) {
    const row = await this.prisma.notification.findFirst({
      where: {
        id,
        toUserID: userId,
        deleted: false,
        type: { in: [...PROFILE_NOTIFICATION_TYPES] },
      },
      select: NOTIFICATION_REALTIME_BASE_SELECT,
    });
    if (!row) throw new NotFoundException('Notification not found');
    return this.toRealtimeDto(row);
  }

  async scrollingAnnouncements(userId: string) {
    const items = await this.prisma.systemAnnouncement.findMany({
      where: {
        scrolling: true,
        deletedAt: null,
        fanoutCompletedAt: { not: null },
        notifications: { some: { toUserID: userId, deleted: false } },
      },
      select: {
        id: true,
        title: true,
        content: true,
        createdAt: true,
        notifications: {
          where: { toUserID: userId, deleted: false },
          select: { id: true },
          take: 1,
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 1,
    });
    return {
      items: items.flatMap(({ notifications, ...item }) =>
        notifications[0]
          ? [{ ...item, notificationID: notifications[0].id }]
          : [],
      ),
    };
  }

  async adminAnnouncements() {
    return {
      items: await this.prisma.systemAnnouncement.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          title: true,
          content: true,
          scrolling: true,
          createdAt: true,
          fanoutCompletedAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      }),
    };
  }

  private async editableAnnouncement(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.systemAnnouncement.findFirst({
      where: { id, deletedAt: null },
    });
    if (!row) throw new NotFoundException('公告不存在或已删除');
    if (!row.fanoutCompletedAt)
      throw new ConflictException('公告发布处理中，请稍后重试');
    return row;
  }

  /**
   * 公告变了(编辑 / 删除 / 滚动选择),给每个收件人一个无内容的 poke,客户端自己拉。
   *
   * 按公告逐条、沿唯一索引 (systemAnnouncementID, toUserID) 键集翻页:原来按 id 翻页,
   * 这张热表上没有 (systemAnnouncementID, id) 的索引,每一页都要把这条公告的全部行
   * 取出来再排序,一条公告 N 个收件人就是 O(N²/500)。toUserID 为空的行本来就不 poke,
   * 键集条件天然把它们排除在外。
   */
  private async notifyAnnouncementChanged(id: string | string[]) {
    try {
      for (const announcementID of Array.isArray(id) ? id : [id]) {
        let after: string | null = null;
        while (true) {
          const rows: Array<{ toUserID: string | null }> =
            await this.prisma.notification.findMany({
              where: {
                systemAnnouncementID: announcementID,
                toUserID: after === null ? { not: null } : { gt: after },
              },
              select: { toUserID: true },
              orderBy: { toUserID: 'asc' },
              take: 500,
            });
          const recipients = rows
            .map((row) => row.toUserID)
            .filter((userId): userId is string => Boolean(userId));
          await Promise.allSettled(
            recipients.map((userId) =>
              this.realtimeService.broadcastAnnouncementChanged(userId),
            ),
          );
          if (rows.length < 500 || recipients.length === 0) break;
          after = recipients[recipients.length - 1];
        }
      }
    } catch {
      // The mutation already committed; reconnect/focus refresh repairs a missed poke.
      this.logger.warn('Announcement realtime refresh notification failed');
    }
  }

  /** 公告的编辑 / 删除 / 滚动选择共用的事务级锁:彼此串行,与发布扇出无关。 */
  private async lockAnnouncementMutations(
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('system-announcement-scrolling'))::text`;
  }

  /**
   * 把一条公告的全部收件人行按批交给 apply,每批 ANNOUNCEMENT_RECIPIENT_BATCH_SIZE 行、
   * 一批一个短事务(事务里先拿公告锁,和其它编辑 / 删除 / 滚动选择串行)。
   *
   * 改动前是一条 updateMany WHERE systemAnnouncementID = $1 改全员:几十万行一条语句、
   * 一个事务,所有收件人的通知行一直锁到提交(期间他们标已读都会被挡住),还会撞
   * 5 秒事务超时 / 15 秒语句超时,大公告根本改不动。
   *
   * 翻页沿唯一索引 (systemAnnouncementID, toUserID) 走键集;toUserID 为 NULL 的行
   * (收件人账号被物理删除,外键 SET NULL —— 新扇出的行 fromUserID = toUserID 且外键
   * RESTRICT,只可能是老数据)最后按 id 补一段,通常为空。
   *
   * 公告扇出完成后不会再有新的收件人行,所以翻页期间行集合是稳定的。
   */
  private async forEachAnnouncementRecipientBatch(
    announcementID: string,
    apply: AnnouncementRecipientBatch,
  ): Promise<void> {
    let after: string | null = null;
    while (true) {
      const page = await this.applyAnnouncementRecipientBatch(
        {
          systemAnnouncementID: announcementID,
          toUserID: after === null ? { not: null } : { gt: after },
        },
        { toUserID: 'asc' },
        apply,
      );
      if (!page.proceed) return;
      const last = page.rows[page.rows.length - 1]?.toUserID;
      if (page.rows.length < ANNOUNCEMENT_RECIPIENT_BATCH_SIZE || !last) break;
      after = last;
    }
    let afterId: string | null = null;
    while (true) {
      const page = await this.applyAnnouncementRecipientBatch(
        {
          systemAnnouncementID: announcementID,
          toUserID: null,
          ...(afterId === null ? {} : { id: { gt: afterId } }),
        },
        { id: 'asc' },
        apply,
      );
      if (!page.proceed || page.rows.length < ANNOUNCEMENT_RECIPIENT_BATCH_SIZE)
        return;
      afterId = page.rows[page.rows.length - 1].id;
    }
  }

  private applyAnnouncementRecipientBatch(
    where: Prisma.NotificationWhereInput,
    orderBy: Prisma.NotificationOrderByWithRelationInput,
    apply: AnnouncementRecipientBatch,
  ): Promise<{
    rows: Array<{ id: string; toUserID: string | null }>;
    proceed: boolean;
  }> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockAnnouncementMutations(tx);
      const rows = await tx.notification.findMany({
        where,
        select: { id: true, toUserID: true },
        orderBy,
        take: ANNOUNCEMENT_RECIPIENT_BATCH_SIZE,
      });
      const proceed =
        rows.length === 0 ||
        (await apply(
          tx,
          rows.map((row) => row.id),
        ));
      return { rows, proceed };
    });
  }

  async editAnnouncement(
    actorID: string,
    id: string,
    dto: EditSystemAnnouncementDto,
  ) {
    // 1. 公告本身(收件人行的内容来源)和审计在一个短事务里提交。
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockAnnouncementMutations(tx);
      await this.editableAnnouncement(tx, id);
      const updated = await tx.systemAnnouncement.update({
        where: { id },
        data: { title: dto.title, content: dto.content },
        select: { id: true, title: true, content: true },
      });
      await this.auditService.recordStrict(tx, {
        actorID,
        action: 'system_announcement_edit',
        entityType: 'SystemAnnouncement',
        entityID: id,
        after: { title: dto.title },
      });
      return updated;
    });
    // 2. 收件人行分批同步。每批在锁内读公告当前的正文再写:两次编辑交错时,后提交的
    //    那次的正文会覆盖到每一行,不会出现一半新一半旧。中途失败时公告仍可编辑,
    //    用同样的内容重试即可补齐。
    await this.forEachAnnouncementRecipientBatch(
      id,
      async (tx, notificationIDs) => {
        const current = await tx.systemAnnouncement.findUnique({
          where: { id },
          select: { content: true, deletedAt: true },
        });
        // 公告在同步途中被删了:删除会处理所有行,这里不必再写。
        if (!current || current.deletedAt) return false;
        await tx.notification.updateMany({
          where: { id: { in: notificationIDs }, deleted: false },
          data: { content: current.content },
        });
        await tx.notificationPushOutbox.updateMany({
          where: {
            notificationID: { in: notificationIDs },
            status: { in: ['PENDING', 'FAILED'] },
          },
          data: { payload: Prisma.DbNull },
        });
        return true;
      },
    );
    await this.notifyAnnouncementChanged(id);
    return result;
  }

  async deleteAnnouncement(actorID: string, id: string) {
    // 不存在 / 已删 / 发布中:在动任何收件人数据之前拒绝。
    await this.editableAnnouncement(this.prisma, id);
    // 1. 先分批隐藏收件人行、终止未发的推送。公告此时仍然在线:中途失败时可以原样
    //    重试删除,把剩下的批次做完,不会卡在「公告已删、通知还在」的半截状态。
    await this.forEachAnnouncementRecipientBatch(
      id,
      async (tx, notificationIDs) => {
        await tx.notification.updateMany({
          where: { id: { in: notificationIDs } },
          data: { deleted: true },
        });
        await tx.notificationPushOutbox.updateMany({
          where: {
            notificationID: { in: notificationIDs },
            status: { in: ['PENDING', 'FAILED', 'PROCESSING'] },
          },
          data: {
            status: 'TERMINAL',
            completionReason: 'ANNOUNCEMENT_DELETED',
            leaseToken: null,
            lockedAt: null,
          },
        });
        await tx.notificationPushDelivery.updateMany({
          where: {
            outbox: { notificationID: { in: notificationIDs } },
            status: { in: ['PENDING', 'FAILED'] },
          },
          data: { status: 'TERMINAL', lastError: 'ANNOUNCEMENT_DELETED' },
        });
        return true;
      },
    );
    // 2. 收件人数据处理完,再在一个短事务里复核、下线公告并写审计。
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockAnnouncementMutations(tx);
      await this.editableAnnouncement(tx, id);
      await tx.systemAnnouncement.update({
        where: { id },
        data: { deletedAt: new Date(), scrolling: false },
      });
      await this.auditService.recordStrict(tx, {
        actorID,
        action: 'system_announcement_delete',
        entityType: 'SystemAnnouncement',
        entityID: id,
      });
      return { deleted: true };
    });
    await this.notifyAnnouncementChanged(id);
    return result;
  }

  private async selectScrollingAnnouncement(
    tx: Prisma.TransactionClient,
    id: string,
    scrolling: boolean,
  ) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('system-announcement-scrolling'))::text`;
    await this.editableAnnouncement(tx, id);
    const previous = scrolling
      ? await tx.systemAnnouncement.findMany({
          where: { scrolling: true, deletedAt: null },
          select: { id: true },
          take: 1,
        })
      : [];
    if (scrolling)
      await tx.systemAnnouncement.updateMany({
        where: { scrolling: true, id: { not: id } },
        data: { scrolling: false },
      });
    const updated = await tx.systemAnnouncement.update({
      where: { id },
      data: { scrolling },
      select: { id: true, scrolling: true },
    });
    return {
      ...updated,
      affectedIDs: [...new Set([id, ...previous.map((row) => row.id)])],
    };
  }

  async setAnnouncementScrolling(
    actorID: string,
    id: string,
    scrolling: boolean,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const announcement = await this.selectScrollingAnnouncement(
        tx,
        id,
        scrolling,
      );
      await this.auditService.recordStrict(tx, {
        actorID,
        action: 'system_announcement_scrolling_update',
        entityType: 'SystemAnnouncement',
        entityID: id,
        after: { scrolling },
      });
      return announcement;
    });
    await this.notifyAnnouncementChanged(result.affectedIDs);
    return { id: result.id, scrolling: result.scrolling };
  }

  async publishSystemAnnouncement(
    operatorId: string,
    dto: PublishSystemAnnouncementDto,
    idempotencyKey: string,
    auditContext?: SystemAnnouncementAuditContext,
  ): Promise<{ createdCount: number }> {
    if (this.announcementFanoutInFlight) {
      throw announcementFanoutBusy();
    }
    this.announcementFanoutInFlight = true;
    try {
      return await this.withAnnouncementFanoutMutex((lease) =>
        this.publishSystemAnnouncementOnce(
          operatorId,
          dto,
          idempotencyKey,
          lease,
          auditContext,
        ),
      );
    } finally {
      this.announcementFanoutInFlight = false;
    }
  }

  /**
   * 全集群同一时刻只跑一个公告扇出;别的实例持有时直接 429(和改动前一样)。
   *
   * 改动前用外层 $transaction(timeout 600_000)持有 pg_try_advisory_xact_lock,而扇出
   * 本身全走 this.prisma —— 那个事务除了占锁什么都不做,扇出期间(最长 10 分钟)一直
   * 占着一个 idle in transaction 的池连接;超过 10 分钟事务被回滚,已经提交的扇出反而
   * 被报成失败。现在用 Redis 租约(runWithJobLease,与各定时任务同一套),不占连接。
   *
   * Redis 没注入 / 没配置 / 这一刻答不上来时,退回原来的数据库锁,互斥不弱于改动前。
   * 残留的窗口只在「一个实例拿着 Redis 租约、另一个实例此刻连不上 Redis」时出现:两条
   * 不同公告可能同时扇出。正确性不受影响 —— 扇出按 (公告, 收件人) 唯一键幂等,完成标记
   * 和审计都是条件更新 —— 只是写入量叠加。
   */
  private async withAnnouncementFanoutMutex<T>(
    run: (lease: JobLeaseContext) => Promise<T>,
  ): Promise<T> {
    if (!this.redis) return this.withAnnouncementFanoutAdvisoryLock(run);
    let outcome: { value: T } | undefined;
    const ran = await runWithJobLease(
      this.redis,
      SYSTEM_ANNOUNCEMENT_FANOUT_JOB,
      SYSTEM_ANNOUNCEMENT_FANOUT_LEASE_MS,
      async (leaseToken, lease) => {
        outcome = {
          value:
            leaseToken === undefined
              ? await this.withAnnouncementFanoutAdvisoryLock(run)
              : await run(lease),
        };
      },
    );
    if (!ran || !outcome) throw announcementFanoutBusy();
    return outcome.value;
  }

  /** Redis 不可用时的退路:改动前的事务级 advisory 锁,原样保留。 */
  private withAnnouncementFanoutAdvisoryLock<T>(
    run: (lease: JobLeaseContext) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(
            hashtext('circle-system-announcement-fanout')
          ) AS acquired
        `;
        if (!rows[0]?.acquired) throw announcementFanoutBusy();
        return run(DATABASE_HELD_LEASE);
      },
      { maxWait: 5_000, timeout: 600_000 },
    );
  }

  private async publishSystemAnnouncementOnce(
    operatorId: string,
    dto: PublishSystemAnnouncementDto,
    idempotencyKey: string,
    lease: JobLeaseContext,
    auditContext?: SystemAnnouncementAuditContext,
  ): Promise<{ createdCount: number }> {
    const requestFingerprint = dto.scrolling
      ? JSON.stringify([operatorId, dto.title ?? null, dto.content, true])
      : dto.title
        ? JSON.stringify([operatorId, dto.title, dto.content])
        : `${operatorId}:${dto.content}`;
    const announcement = await this.prisma.systemAnnouncement.upsert({
      where: { idempotencyKey },
      create: {
        idempotencyKey,
        requestFingerprint,
        title: dto.title ?? null,
        scrolling: false,
        operatorID: operatorId,
        content: dto.content,
      },
      update: {},
      select: {
        id: true,
        requestFingerprint: true,
        createdAt: true,
        auditRecordedAt: true,
        fanoutCompletedAt: true,
        recipientCount: true,
      },
    });
    if (announcement.requestFingerprint !== requestFingerprint) {
      throw new ConflictException(
        'Idempotency-Key has already been used for another announcement',
      );
    }

    let createdCount = announcement.recipientCount ?? 0;
    if (!announcement.fanoutCompletedAt) {
      let cursor: string | undefined;
      while (true) {
        // 租约续不上了(Redis 故障或进程长时间卡顿):别的实例可能已经接手,不再开新批。
        // 已提交的批次保留,用同一个 Idempotency-Key 重试会从断点续上。
        if (!lease.isCurrent()) {
          throw new ServiceUnavailableException(
            'System announcement publish lost its lease; retry with the same Idempotency-Key',
          );
        }
        const recipients = await this.prisma.user.findMany({
          where: {
            status: UserStatus.ACTIVE,
            createdAt: { lte: announcement.createdAt },
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: SYSTEM_ANNOUNCEMENT_BATCH_SIZE,
        });
        if (recipients.length === 0) break;
        const recipientIds = recipients.map(({ id }) => id);
        const inserted = await this.prisma.$transaction(async (tx) => {
          const rows = await tx.notification.createManyAndReturn({
            data: recipientIds.map((toUserID) => ({
              toUserID,
              // 自发自收（同 createSystemNotification）：fromUser 会随
              // GET /notification/profile/list 原样回给每个收件人，挂操作者就等于
              // 把发布公告的管理员身份泄露给全站。操作者只记在 SystemAnnouncement 上。
              fromUserID: toUserID,
              type: NotificationType.SYSTEM,
              content: dto.content,
              systemAnnouncementID: announcement.id,
            })),
            skipDuplicates: true,
            select: { id: true, toUserID: true },
          });

          if (rows.length > 0) {
            await tx.notificationPushOutbox.createMany({
              data: rows.map(({ id }) => ({ notificationID: id })),
            });
          }

          return rows;
        });
        const createdUserIds = inserted
          .map(({ toUserID }) => toUserID)
          .filter((userId): userId is string => typeof userId === 'string');
        // 这一批新收件人的未读广播:事件与 payload 和逐人广播完全一样
        // (system.notification.unread.changed + 精确 count),但计数是整批一条 GROUP BY,
        // 而不是每人一条 count、50 路并发抢池连接。广播失败不影响已提交的扇出
        // (改动前逐人 allSettled 同样吞掉),客户端重连 / 回前台时会重新拉徽标。
        try {
          await this.realtimeService.broadcastSystemNotificationUnreadToRecipients(
            createdUserIds,
          );
        } catch (error) {
          this.logger.warn(
            `System announcement unread broadcast failed for a batch of ${createdUserIds.length}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }

        cursor = recipientIds[recipientIds.length - 1];
        if (recipients.length < SYSTEM_ANNOUNCEMENT_BATCH_SIZE) break;
      }

      createdCount = await this.prisma.notification.count({
        where: { systemAnnouncementID: announcement.id },
      });
      const completedAt = new Date();
      const affectedIDs = new Set<string>();
      const completed = await this.prisma.$transaction(async (tx) => {
        const result = await tx.systemAnnouncement.updateMany({
          where: { id: announcement.id, fanoutCompletedAt: null },
          data: {
            fanoutCompletedAt: completedAt,
            recipientCount: createdCount,
          },
        });
        // Completion and first activation commit together. Retries never
        // replace an announcement selected after the original publish.
        if (result.count > 0 && dto.scrolling) {
          const selected = await this.selectScrollingAnnouncement(
            tx,
            announcement.id,
            true,
          );
          selected.affectedIDs.forEach((id) => affectedIDs.add(id));
        }
        return result;
      });
      if (affectedIDs.size)
        await this.notifyAnnouncementChanged([...affectedIDs]);
      if (completed.count === 0) {
        const persisted =
          await this.prisma.systemAnnouncement.findUniqueOrThrow({
            where: { id: announcement.id },
            select: { recipientCount: true },
          });
        createdCount = persisted.recipientCount ?? 0;
      }
    }
    if (this.auditService) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.systemAnnouncement.updateMany({
            where: { id: announcement.id, auditRecordedAt: null },
            data: { auditRecordedAt: new Date() },
          });
          if (claimed.count === 0) return;
          await this.auditService!.recordStrict(tx, {
            actorID: operatorId,
            action: 'system_announcement_publish',
            entityType: 'SystemAnnouncement',
            entityID: announcement.id,
            after: {
              content: dto.content,
              createdCount,
            },
            ip: auditContext?.ip ?? null,
            userAgent: auditContext?.userAgent ?? null,
          });
        });
      } catch (error) {
        this.logger.warn(
          `Secondary audit logging failed for persisted system announcement ${announcement.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return { createdCount };
  }

  private async createNotification(data: {
    toUserID: string;
    fromUserID: string;
    type: NotificationType;
    content?: string;
    fromTraceID?: string;
    fromCirclePostID?: string;
    fromCircleID?: string;
    fromInvitationID?: string;
    fromFriendRequestID?: string;
    dedupeWindowMs?: number;
  }): Promise<NotificationRealtimeDto | null> {
    if (
      !data.toUserID ||
      !data.fromUserID ||
      data.toUserID === data.fromUserID
    ) {
      return null;
    }

    const { dedupeWindowMs, ...notificationData } = data;
    const notification = await this.prisma.$transaction(async (tx) => {
      if (dedupeWindowMs) {
        const duplicate = await tx.notification.findFirst({
          where: {
            toUserID: notificationData.toUserID,
            fromUserID: notificationData.fromUserID,
            type: notificationData.type,
            deleted: false,
            ...(notificationData.fromTraceID
              ? { fromTraceID: notificationData.fromTraceID }
              : {}),
            ...(notificationData.fromCirclePostID
              ? { fromCirclePostID: notificationData.fromCirclePostID }
              : {}),
            createdAt: { gte: new Date(Date.now() - dedupeWindowMs) },
          },
          select: { id: true },
        });
        if (duplicate) return null;
      }

      // 事务里只做 去重判断 + create + outbox；create 用 select 拿本表列，
      // 一条 INSERT RETURNING，不在事务连接上串行跑 9 条关系查询。
      const created = await tx.notification.create({
        data: {
          ...notificationData,
          content: notificationData.content ?? '',
        },
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      });
      if (!isInAppOnlyNotification(notificationData.type)) {
        await tx.notificationPushOutbox.create({
          data: { notificationID: created.id },
        });
      }
      return created;
    });
    if (!notification) return null;
    // 关系在提交之后补：通知与推送已经落库，这里只决定实时广播的内容。
    return this.toRealtimeDto(notification);
  }

  async createFriendRequestNotification(params: {
    type:
      | typeof NotificationType.FRIEND_REQUEST_RECEIVED
      | typeof NotificationType.FRIEND_REQUEST_ACCEPTED
      | typeof NotificationType.FRIEND_REQUEST_REJECTED
      | typeof NotificationType.FRIEND_REQUEST_MESSAGE;
    toUserId: string;
    fromUserId: string;
    content?: string | null;
    requestId?: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: params.toUserId,
      fromUserID: params.fromUserId,
      type: params.type,
      content: params.content ?? '',
      fromFriendRequestID: params.requestId,
    });
  }

  async createTraceLikeNotification(params: {
    actorId: string;
    traceId: string;
    traceOwnerId: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: params.traceOwnerId,
      fromUserID: params.actorId,
      type: NotificationType.TRACE_LIKE,
      fromTraceID: params.traceId,
      dedupeWindowMs: NOTIFICATION_DEDUPE_WINDOW_MS,
    });
  }

  /**
   * "XX 赞了你的资料" —— 用户资料点赞（receivedLikeCount）产生的互动通知。
   * 归入互动类（DISCOVER），驱动铃铛列表 + 动态 tab 红点 + 横幅。点赞层已保证
   * 每人每天最多赞一次同一目标，dedupe window 只是并发兜底。
   */
  async createProfileLikeNotification(params: {
    actorId: string;
    toUserId: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: params.toUserId,
      fromUserID: params.actorId,
      type: NotificationType.PROFILE_LIKE,
      dedupeWindowMs: NOTIFICATION_DEDUPE_WINDOW_MS,
    });
  }

  async createCirclePostSignupNotification(params: {
    toUserId: string;
    fromUserId: string;
    postId: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: params.toUserId,
      fromUserID: params.fromUserId,
      type: NotificationType.CIRCLE_POST_SIGNUP_CREATED,
      fromCirclePostID: params.postId,
      dedupeWindowMs: NOTIFICATION_DEDUPE_WINDOW_MS,
    });
  }

  async createCirclePostAutoEndedNotification(params: {
    toUserId: string;
    postId: string;
  }): Promise<NotificationRealtimeDto | null> {
    if (!params.toUserId || !params.postId) {
      return null;
    }

    return this.createNotificationWithPush((tx) =>
      tx.notification.create({
        data: {
          toUserID: params.toUserId,
          fromUserID: params.toUserId,
          type: NotificationType.CIRCLE_POST_AUTO_ENDED,
          fromCirclePostID: params.postId,
          content: '',
        },
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      }),
    );
  }

  /**
   * "XX 认可了你的活动协作" —— 活动结束后作者提交合作认可时，通知每位被认可者。
   * fromUser 为作者、fromCirclePost 为对应动态；点击直达作者主页。同一条动态上每人
   * 只会被认可一次（CollaborationRecognition 的 (circlePostID, recipientID) 唯一键），
   * 故无需去重窗口。
   */
  async createCollaborationRecognitionNotification(params: {
    toUserId: string;
    fromUserId: string;
    postId: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: params.toUserId,
      fromUserID: params.fromUserId,
      type: NotificationType.CIRCLE_POST_COLLABORATION_RECOGNIZED,
      fromCirclePostID: params.postId,
    });
  }

  async createCircleInvitationNotification(data: {
    toUserID: string;
    fromUserID: string;
    type:
      | typeof NotificationType.CIRCLE_VERIFICATION_REQUESTED
      | typeof NotificationType.CIRCLE_INVITATION_APPROVED
      | typeof NotificationType.CIRCLE_INVITATION_REJECTED
      | typeof NotificationType.CIRCLE_ADMIN_OVERRIDE_APPROVED;
    fromCircleID: string;
    fromInvitationID: string;
    content?: string;
  }): Promise<NotificationRealtimeDto | null> {
    return this.createNotification({
      toUserID: data.toUserID,
      fromUserID: data.fromUserID,
      type: data.type,
      content: data.content ?? '',
      fromCircleID: data.fromCircleID,
      fromInvitationID: data.fromInvitationID,
    });
  }

  async getNotifications(
    userId: string,
    page = 1,
    domain?: NotificationDomain,
  ) {
    const take = NOTIFICATION_PAGE_SIZE;
    const skip = (Math.max(1, page) - 1) * take;
    return (
      await this.listNotificationPage({
        userId,
        typeFilter: notificationTypesForDomain(domain),
        skip,
        take,
      })
    ).items;
  }

  async getProfileNotifications(userId: string, page = 1) {
    const take = NOTIFICATION_PAGE_SIZE;
    const skip = (Math.max(1, page) - 1) * take;
    return (
      await this.listNotificationPage({
        userId,
        typeFilter: PROFILE_NOTIFICATION_TYPES,
        skip,
        take,
      })
    ).items;
  }

  /**
   * Cursor mode for clients that need to keep paging through a large inbox.
   * The legacy page methods above remain array-shaped and continue to use the
   * old contract; cursor callers receive an envelope with the next opaque
   * cursor so they never pay a growing OFFSET cost.
   */
  async getNotificationsByCursor(
    userId: string,
    cursor?: string,
    domain?: NotificationDomain,
  ): Promise<NotificationListPage> {
    return this.listNotificationPage({
      userId,
      typeFilter: notificationTypesForDomain(domain),
      keyset: true,
      cursor: cursor ? this.parseNotificationCursor(cursor) : undefined,
    });
  }

  async getProfileNotificationsByCursor(
    userId: string,
    cursor?: string,
  ): Promise<NotificationListPage> {
    return this.listNotificationPage({
      userId,
      typeFilter: PROFILE_NOTIFICATION_TYPES,
      keyset: true,
      cursor: cursor ? this.parseNotificationCursor(cursor) : undefined,
    });
  }

  private parseNotificationCursor(cursor: string) {
    const parsed = decodeNotificationCursor(cursor);
    if (!parsed) {
      throw new BadRequestException('Invalid notification cursor');
    }
    return parsed;
  }

  private async listNotificationPage(input: {
    userId: string;
    typeFilter: readonly NotificationType[];
    skip?: number;
    take?: number;
    keyset?: boolean;
    cursor?: { createdAt: string; id: string };
  }): Promise<NotificationListPage> {
    const pageSize = input.take ?? NOTIFICATION_PAGE_SIZE;
    const useCursor = input.keyset === true || Boolean(input.cursor);

    // 三种分页（老分页 / 游标首页 / 游标续页）共用一条 id 扫描：只取 id 与
    // createdAt，(toUserID, createdAt DESC, id DESC, type) 部分索引自己就能回答，
    // type 在索引元组上过滤，不为不匹配的行回表（见 notificationPageScanQuery）。
    const scanned = await this.prisma.$queryRaw<
      Array<{ id: string; createdAt: Date }>
    >(
      notificationPageScanQuery({
        userId: input.userId,
        types: input.typeFilter,
        limit: useCursor ? pageSize + 1 : pageSize,
        before: input.cursor
          ? {
              createdAt: new Date(input.cursor.createdAt),
              id: input.cursor.id,
            }
          : undefined,
        offset: useCursor ? undefined : (input.skip ?? 0),
      }),
    );

    const items = await this.hydrateNotificationPage(
      input.userId,
      input.typeFilter,
      scanned.slice(0, pageSize).map(({ id }) => id),
    );
    // A concurrent delete can make hydration return fewer rows than the ID
    // scan. Advance from the last scanned key, rather than only the last
    // hydrated row, so an empty hydrated page cannot strand later rows.
    const hasMore = useCursor && scanned.length > pageSize;
    const last = hasMore ? (scanned[pageSize - 1] ?? null) : null;

    return {
      items,
      nextCursor: last
        ? encodeNotificationCursor({
            createdAt: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
    };
  }

  /**
   * 按扫描出来的 id 回填本表列和关系，并恢复扫描顺序（IN 不保证顺序）。回填时重复
   * 收件人 / 未删除 / 类型三个条件：扫描和回填之间被删掉的行直接不出现。
   */
  private async hydrateNotificationPage(
    userId: string,
    typeFilter: readonly NotificationType[],
    ids: readonly string[],
  ): Promise<NotificationRealtimeDto[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.notification.findMany({
      where: {
        id: { in: [...ids] },
        toUserID: userId,
        deleted: false,
        type: { in: [...typeFilter] },
      },
      select: NOTIFICATION_REALTIME_BASE_SELECT,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = ids
      .map((id) => byId.get(id))
      .filter((row): row is NotificationRealtimeBaseRow => row !== undefined);
    return loadNotificationRealtimeDtos(this.prisma, ordered);
  }

  async getNotificationOpenOwnership(
    userId: string,
    id: string,
  ): Promise<{ owned: boolean }> {
    const notification = await this.prisma.notification.findFirst({
      where: { id, toUserID: userId, deleted: false },
      select: { id: true },
    });
    return { owned: notification !== null };
  }

  async markNotificationRead(userId: string, id: string): Promise<void> {
    const notification = await this.prisma.notification.findFirst({
      where: { id, toUserID: userId, deleted: false },
      select: { type: true, read: true },
    });
    if (!notification) return;

    const result = await this.prisma.notification.updateMany({
      where: { id, toUserID: userId, read: false, deleted: false },
      data: { read: true },
    });
    if (result.count > 0) {
      await this.broadcastUnreadForType(userId, notification.type);
    }
  }

  /** 某条动态收到的点赞通知一起标已读（列表里它们合并成一行）。 */
  async markTraceLikesRead(
    userId: string,
    traceId: string,
  ): Promise<{ count: number }> {
    const result = await this.prisma.notification.updateMany({
      where: {
        toUserID: userId,
        type: NotificationType.TRACE_LIKE,
        fromTraceID: traceId,
        read: false,
        deleted: false,
      },
      data: { read: true },
    });
    if (result.count > 0) {
      await this.realtimeService.broadcastInteractionUnread(userId);
    }
    return { count: result.count };
  }

  // domain 收窄「全部已读」的作用范围：朋友圈铃铛的「全部已读」不该顺手把
  // 圈子通知也清了，反之亦然。不传 domain 时行为与老客户端一致（清全域）。
  async markAllNotificationsRead(
    userId: string,
    domain?: NotificationDomain,
  ): Promise<{ count: number }> {
    const result = await this.prisma.notification.updateMany({
      where: {
        toUserID: userId,
        deleted: false,
        read: false,
        type: { in: [...notificationTypesForDomain(domain)] },
      },
      data: { read: true },
    });
    if (result.count > 0) {
      await this.realtimeService.broadcastInteractionUnread(userId);
      // 消息页「通知」的全部已读会连系统公告一起清:「我」页的公告红点也要跟着刷新。
      if (domain === 'notice' || domain === 'system') {
        await this.realtimeService.broadcastSystemNotificationUnread(userId);
      }
    }
    return { count: result.count };
  }

  async deleteNotification(userId: string, id: string): Promise<void> {
    const notification = await this.prisma.notification.findFirst({
      where: { id, toUserID: userId, deleted: false },
      select: { type: true, read: true },
    });
    if (!notification) return;

    const result = await this.prisma.notification.updateMany({
      where: { id, toUserID: userId, deleted: false },
      data: { deleted: true },
    });
    if (result.count > 0 && !notification.read) {
      await this.broadcastUnreadForType(userId, notification.type);
    }
  }

  async createTraceCommentNotifications(params: {
    actorId: string;
    traceId: string;
    commentId: string;
    traceOwnerId: string;
    replyToCommentId?: string | null;
    replyToUserId?: string | null;
    mentionedUserIds?: string[];
    recheckMentionEligibility?: (mentionedUserIds: string[]) => Promise<{
      traceAvailable: boolean;
      eligibleUserIds: string[];
    }>;
    content: string;
  }): Promise<
    Array<{ targetUserId: string; notification: NotificationRealtimeDto }>
  > {
    const notifiedUserIds = new Set<string>();
    let mentionedUserIds = [...new Set(params.mentionedUserIds ?? [])].filter(
      (mentionedUserId) =>
        mentionedUserId && mentionedUserId !== params.actorId,
    );
    if (mentionedUserIds.length > 0 && params.recheckMentionEligibility) {
      const refreshed =
        await params.recheckMentionEligibility(mentionedUserIds);
      if (!refreshed.traceAvailable) return [];
      const requestedMentionIds = new Set(mentionedUserIds);
      mentionedUserIds = [...new Set(refreshed.eligibleUserIds)].filter((id) =>
        requestedMentionIds.has(id),
      );
    } else if (mentionedUserIds.length > 0) {
      // Mention recipients must be re-checked immediately before the write.
      // Callers that cannot provide that authorization snapshot fail closed.
      mentionedUserIds = [];
    }
    // Rows are assembled first so the whole fan-out is three statements rather
    // than two per recipient. Order encodes precedence: a user who is both the
    // trace owner and a mentionee gets only the highest-ranked notification.
    const rows: Prisma.NotificationCreateManyInput[] = [];
    if (
      params.traceOwnerId &&
      params.traceOwnerId !== params.actorId &&
      !notifiedUserIds.has(params.traceOwnerId)
    ) {
      notifiedUserIds.add(params.traceOwnerId);
      rows.push({
        toUserID: params.traceOwnerId,
        fromUserID: params.actorId,
        type: NotificationType.TRACE_COMMENT,
        content: params.content,
        fromTraceID: params.traceId,
        fromReplyID: params.commentId,
      });
    }
    if (
      params.replyToUserId &&
      params.replyToUserId !== params.actorId &&
      !notifiedUserIds.has(params.replyToUserId)
    ) {
      notifiedUserIds.add(params.replyToUserId);
      rows.push({
        toUserID: params.replyToUserId,
        fromUserID: params.actorId,
        type: NotificationType.COMMENT_REPLY,
        content: params.content,
        fromTraceID: params.traceId,
        fromReplyID: params.commentId,
        toReplyID: params.replyToCommentId ?? null,
      });
    }
    for (const mentionedUserId of mentionedUserIds) {
      if (notifiedUserIds.has(mentionedUserId)) continue;
      notifiedUserIds.add(mentionedUserId);
      rows.push({
        toUserID: mentionedUserId,
        fromUserID: params.actorId,
        type: NotificationType.TRACE_MENTION,
        content: params.content,
        fromTraceID: params.traceId,
        fromReplyID: params.commentId,
      });
    }
    if (rows.length === 0) return [];

    // 事务里只写通知行 + outbox；INSERT ... RETURNING 直接带回本表列（按插入顺序，
    // 即上面的优先级顺序），关系在提交之后再补，不再整批回读 + 9 路 include。
    const created = await this.prisma.$transaction(async (tx) => {
      const inserted = await tx.notification.createManyAndReturn({
        data: rows,
        select: NOTIFICATION_REALTIME_BASE_SELECT,
      });

      await tx.notificationPushOutbox.createMany({
        data: inserted.map(({ id }) => ({ notificationID: id })),
      });
      return inserted;
    });

    const recipientRows = created.filter(
      (row): row is typeof row & { toUserID: string } =>
        typeof row.toUserID === 'string',
    );
    const dtos = await loadNotificationRealtimeDtos(this.prisma, recipientRows);
    return recipientRows.map((row, index) => ({
      targetUserId: row.toUserID,
      notification: dtos[index],
    }));
  }
}
