import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  isUrlFromStorage,
  storagePublicObjectBasesFromConfig,
} from 'src/utils/storage-url';
import {
  CirclePost,
  Prisma,
  ReportReviewStatus,
  User,
} from 'src/generated/prisma';
import { CircleErrorCode, PlazaErrorCode } from 'src/common/app-error-codes';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { NotificationService } from 'src/notification/notification.service';
import { DisplayIconDto } from 'src/icon/dto/icon.dto';
import { IconService } from 'src/icon/icon.service';
import { likedOnToday } from 'src/like/like.util';
import {
  MembershipLevel,
  resolveEffectiveMembershipLevel,
} from 'src/membership/membership.catalog';
import { toPublicMembershipAppearance } from 'src/membership/membership-appearance';
import { MembershipPolicyService } from 'src/membership/membership-policy.service';
import { resolveEffectiveFancyNumber } from 'src/fancy-number/fancy-number-status';
import {
  decodeFeedCursor,
  encodeFeedCursor,
  feedCursorWhere,
} from 'src/utils/feed-cursor';
import {
  CreatePlazaPostDto,
  MyCirclePostDto,
  PlazaFeedQueryDto,
  PlazaFeedSearchDto,
  PlazaPostDto,
  PostSignupItemDto,
  UpdatePlazaPostDto,
  MY_POST_SIGNUPS_PAGE_DEFAULT,
} from './dto/circle-plaza.dto';
import {
  AvatarFramePublicAppearance,
  AvatarFrameService,
} from 'src/avatar-frame/avatar-frame.service';
import { createLoggingConfig } from 'src/logging/logging.config';
import { logBusinessEvent } from 'src/logging/business-event.logger';
import { buildImageMedia } from 'src/media/image-media';
import { AssistantAlertDeliveryProcessor } from 'src/assistant/assistant-alert-delivery.processor';
import { AssistantSubscriptionService } from 'src/assistant/assistant-subscription.service';
import { NoteService } from 'src/note/note.service';
import { UploadIntentService } from 'src/upload/upload-intent.service';
import type { PlazaPostNoteCardDto } from 'src/note/dto/note.dto';
import {
  activeUnexpiredPostWhere,
  CIRCLE_POST_AUTO_END_MS,
  CIRCLE_POST_NEVER_EXPIRES_AT,
  memberCircleScope,
  runsUntilDeleted,
  loadCirclePlazaUpdate,
} from './circle-plaza-update.query';

// The relations every DTO mapping needs, narrowed to the columns it reads.
// `include: { author: true }` pulled the whole User row (passwordHash, email,
// phoneNumber …) for every post on a feed page; the mapper only ever needed
// these seven columns, and a select keeps a future branch from leaking the rest.
// `circleLinks` carries the full set of circles the post is shared to (M2M);
// `circle` remains the primary circle for backward compatibility.
const PLAZA_POST_INCLUDE = {
  author: {
    select: {
      id: true,
      nickname: true,
      avatarUrl: true,
      avatarFrame: true,
      accountId: true,
      vipLevel: true,
      vipExpiresAt: true,
    },
  },
  circle: { select: { id: true, name: true } },
  circleLinks: { select: { circle: { select: { id: true, name: true } } } },
} as const satisfies Prisma.CirclePostInclude;

type PlazaPostWithRelations = Prisma.CirclePostGetPayload<{
  include: typeof PLAZA_POST_INCLUDE;
}>;

// The viewer fields that gate post interaction / signup eligibility.
type ViewerEntitlements = Pick<User, 'creditScore'> & {
  fancyNumber: boolean;
  membershipLevel: MembershipLevel;
};

// The post restriction fields each eligibility check reads. Picking them keeps
// both the full-post and the narrowly-`select`ed callers type-safe — a typo'd
// field name fails to compile instead of silently disabling a gate.
type InteractRestrictionFields = Pick<
  CirclePost,
  'vipRestriction' | 'creditRestriction' | 'fancyRestriction'
>;
type SignupRestrictionFields = Pick<
  CirclePost,
  'signupVipRestriction' | 'signupCreditRestriction' | 'signupFancyRestriction'
>;

const MAX_COLLABORATION_RECOGNITIONS_PER_POST = 3;
const CIRCLE_POST_AUTO_END_BATCH_SIZE = 100;
const DEFAULT_CIRCLE_POST_EXPIRY_HOURS = 6;
// 发帖实时信号的收件人上限：超大圈/多圈发帖的安全阀，命中时记日志。
// 超出的人不会丢更新 —— 下一次连上时红点快照会补回来。
const CIRCLE_PLAZA_POKE_RECIPIENT_CAP = 5000;

@Injectable()
export class CirclePlazaService {
  private readonly logger = new Logger(CirclePlazaService.name);
  private readonly loggingConfig = createLoggingConfig();
  private readonly storagePublicObjectBases: readonly string[];
  private readonly imageTransformTemplate: string | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly realtime: RealtimeService,
    private readonly notificationService: NotificationService,
    private readonly iconService: IconService,
    private readonly membershipPolicy: MembershipPolicyService,
    private readonly avatarFrames: AvatarFrameService,
    private readonly notes: NoteService,
    private readonly uploadIntents: UploadIntentService,
    @Optional()
    private readonly assistantSubscriptions?: AssistantSubscriptionService,
    @Optional()
    private readonly assistantAlerts?: AssistantAlertDeliveryProcessor,
  ) {
    this.storagePublicObjectBases = storagePublicObjectBasesFromConfig(
      this.config,
    );
    this.imageTransformTemplate = this.config.get<string>(
      'MEDIA_IMAGE_TRANSFORM_URL',
    );
  }

  // 逗号分隔的过滤列表最多接受这么多项，防止恶意超长入参生成超大 IN 子句。
  private static readonly MAX_FILTER_ITEMS = 50;

  private parseCommaList(
    value: string | string[] | undefined,
    maxItems = CirclePlazaService.MAX_FILTER_ITEMS,
  ): string[] {
    if (!value) return [];
    const items = Array.isArray(value) ? value : value.split(',');
    return items
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, maxItems);
  }

  private normalizeCities(values: readonly string[]): string[] {
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of values) {
      const city = raw.trim();
      if (!city || seen.has(city)) continue;
      seen.add(city);
      normalized.push(city);
    }
    return normalized;
  }

  // 建帖城市多选归一化：优先用 cities，回落到旧的单个 city；去空白 + 去重 + 限量。
  private normalizePostCities(
    cities: string[] | undefined,
    legacyCity: string | undefined,
  ): string[] {
    const source = cities?.length ? cities : legacyCity ? [legacyCity] : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of source) {
      const value = raw?.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
      if (out.length >= CirclePlazaService.MAX_FILTER_ITEMS) break;
    }
    return out;
  }

  // 建帖圈子多选归一化：优先用 circleIds，回落到旧的单个 circleId；去空白 + 去重 + 限量。
  // 保持顺序（circleIds[0] = 主圈子）。
  private normalizeCircleIds(
    circleIds: string[] | undefined,
    legacyCircleId: string | undefined,
  ): string[] {
    const source = circleIds?.length
      ? circleIds
      : legacyCircleId
        ? [legacyCircleId]
        : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of source) {
      const value = raw?.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
      if (out.length >= CirclePlazaService.MAX_FILTER_ITEMS) break;
    }
    return out;
  }

  /**
   * Rejects post images not served from this application's own storage.
   * A plaza post is shown to every feed viewer, so off-origin image URLs are
   * a cross-user tracking / phishing vector. Skipped when MinIO is unconfigured.
   */
  private assertImagesAreSafe(images: string[] | undefined): void {
    if (!this.storagePublicObjectBases.length || !images?.length) return;
    for (const image of images) {
      if (!isUrlFromStorage(image, this.storagePublicObjectBases)) {
        throw new BadRequestException(
          "post images must be served from this application's storage",
        );
      }
    }
  }

  async createPost(
    userId: string,
    dto: CreatePlazaPostDto,
  ): Promise<PlazaPostDto> {
    // 圈子多选：优先 dto.circleIds（去重），回落到旧的单个 dto.circleId。
    // 主圈子 = circleIds[0]。至少要有一个圈子。
    const circleIds = this.normalizeCircleIds(dto.circleIds, dto.circleId);
    if (circleIds.length === 0) {
      throw new BadRequestException({
        message: 'At least one circle is required',
        errorCode: PlazaErrorCode.NotActiveMember,
      });
    }
    const primaryCircleId = circleIds[0];

    // 校验每一个目标圈子：用户都必须是 ACTIVE 成员、圈子未删除、且有发帖权限。
    const memberships = await this.prisma.circleMember.findMany({
      where: { userID: userId, circleID: { in: circleIds } },
      include: { circle: true },
    });
    const membershipByCircle = new Map(memberships.map((m) => [m.circleID, m]));
    for (const circleId of circleIds) {
      const membership = membershipByCircle.get(circleId);
      if (!membership || membership.status !== 'ACTIVE') {
        throw new ForbiddenException({
          message: 'You must be an active member of the circle to post',
          errorCode: PlazaErrorCode.NotActiveMember,
        });
      }
      if (membership.circle.deleted) {
        throw new NotFoundException({
          message: 'Circle not found',
          errorCode: CircleErrorCode.NotFound,
        });
      }
      // Members may be blocked from posting (owners/admins always can).
      if (!membership.circle.memberCanPost && membership.role === 'MEMBER') {
        throw new ForbiddenException({
          message: '该圈子仅管理员可以发帖',
          errorCode: PlazaErrorCode.AdminOnlyPost,
        });
      }
    }

    this.assertImagesAreSafe(dto.images);
    const videos = dto.videos ?? [];
    if ((dto.images?.length ?? 0) + videos.length > 9) {
      throw new BadRequestException('At most nine attachments are allowed');
    }
    const videoPrefixes = this.storagePublicObjectBases.map(
      (base) => `${base.replace(/\/$/, '')}/posts/${userId}/`,
    );
    if (
      videos.some(
        (url) =>
          !videoPrefixes.some(
            (prefix) =>
              url.startsWith(prefix) &&
              /^[0-9a-f-]{36}\.(mp4|mov|m4v)$/i.test(url.slice(prefix.length)),
          ),
      )
    ) {
      throw new BadRequestException('Invalid post video');
    }

    if (dto.noteId) {
      // 只收自己上架（ACTIVE）且可见的笔记：下架、已删除（回收站）、别人的笔记都拒。
      const note = await this.prisma.note.findFirst({
        where: {
          id: dto.noteId,
          ownerID: userId,
          available: true,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (!note) {
        throw new BadRequestException({
          message:
            'Note not found, unavailable, or not owned by the current user',
          errorCode: PlazaErrorCode.NoteInvalid,
        });
      }
    }
    // 在建帖事务之前投影：投影失败时什么都没写，客户端重试不会重复发帖。
    const noteCards = await this.notes.projectPlazaNoteCards(
      dto.noteId ? [dto.noteId] : [],
    );

    const expiresInHours =
      dto.expiresInHours ?? DEFAULT_CIRCLE_POST_EXPIRY_HOURS;
    const expiresAt = dto.neverExpires
      ? CIRCLE_POST_NEVER_EXPIRES_AT
      : new Date(Date.now() + expiresInHours * 60 * 60 * 1000);

    // 城市多选：优先用 dto.cities（去空白/去重），回落到旧的单个 dto.city。
    // 主城市 city = cities[0]，兼容旧字段/旧客户端。
    const cities = this.normalizePostCities(dto.cities, dto.city);
    const primaryCity = cities[0] ?? null;

    const post = await this.prisma.$transaction(async (tx) => {
      const author = await tx.user.findUnique({
        where: { id: userId },
        select: { vipLevel: true, vipExpiresAt: true },
      });
      if (!author) {
        throw new NotFoundException({
          message: 'User not found',
          errorCode: PlazaErrorCode.NotActiveMember,
        });
      }
      const authorLevel =
        // lockForWrite: serialize the rollout-floor read against program
        // enablement so this author-level gate uses a consistent floor.
        (
          await this.membershipPolicy.resolveEntitlement(
            author,
            tx,
            new Date(),
            {
              lockForWrite: true,
            },
          )
        ).level;
      // Regular (level 0) authors are forbidden from the Plaza read paths
      // (feed + detail both reject level 0), so a level-0 write would create a
      // post its author can never see. Reject before any write or publish
      // notification — a zero VIP restriction must not slip past the check
      // below (0 > 0 is false).
      if (authorLevel === 0) {
        throw new ForbiddenException({
          message: 'Membership required to publish circle posts',
          errorCode: PlazaErrorCode.MembershipRequired,
        });
      }
      const requestedVipRestriction = Math.max(
        dto.vipRestriction ?? 0,
        dto.signupVipRestriction ?? 0,
      );
      if (requestedVipRestriction > authorLevel) {
        throw new ForbiddenException({
          message: 'Post VIP restriction exceeds author membership',
          errorCode: PlazaErrorCode.VipRestrictionExceedsAuthor,
          limit: authorLevel,
          details: { limit: authorLevel },
        });
      }

      await this.uploadIntents.claim(tx, userId, 'PLAZA_POST', [
        ...(dto.images ?? []),
        ...videos,
      ]);
      const created = await tx.circlePost.create({
        data: {
          content: dto.content,
          images: dto.images ?? [],
          videos,
          tags: dto.tags ?? [],
          city: primaryCity,
          cities,
          isHorn: dto.isHorn ?? false,
          noteID: dto.noteId ?? null,
          vipRestriction:
            dto.vipRestriction === 0 ? null : (dto.vipRestriction ?? null),
          creditRestriction: dto.creditRestriction ?? null,
          fancyRestriction: dto.fancyRestriction ?? false,
          signupVipRestriction:
            dto.signupVipRestriction === 0
              ? null
              : (dto.signupVipRestriction ?? null),
          signupCreditRestriction: dto.signupCreditRestriction ?? null,
          signupFancyRestriction: dto.signupFancyRestriction ?? false,
          authorID: userId,
          expiresAt,
          circleID: primaryCircleId,
          // 关联表：主圈子 + 其余圈子都建一条 link。
          circleLinks: {
            create: circleIds.map((circleId) => ({
              circle: { connect: { id: circleId } },
            })),
          },
        },
        include: PLAZA_POST_INCLUDE,
      });

      await this.assistantSubscriptions?.enqueueCirclePost(
        tx,
        created.id,
        userId,
        circleIds,
      );

      // 每个圈子的 postCount 都 +1。必须是事务里最后一条写:这条 UPDATE 给 Circle
      // 行加的行锁要持有到提交,而入圈占座、改设置、别人发帖都要写这一行。
      // 建帖与关联表的外键检查只拿 FOR KEY SHARE,不挡别人更新圈子的普通列。
      await tx.circle.updateMany({
        where: { id: { in: circleIds } },
        data: { postCount: { increment: 1 } },
      });

      return created;
    });

    void this.pokeCirclePlazaMembers(userId, circleIds, post.createdAt).catch(
      (error: unknown) => {
        this.logger.warn(
          `circle plaza poke failed (post=${post.id}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    );

    if (this.assistantAlerts) {
      void this.assistantAlerts
        .processPendingForSource(post.id)
        .catch((error: unknown) => {
          this.logger.warn(
            `assistant city alert delivery failed after post publication (post=${post.id}): ${
              error instanceof Error ? error.name : 'unknown'
            }`,
          );
        });
    }

    const displayIconsByAuthor = await this.getDisplayIconsByAuthorIds([
      post.author.id,
    ]);
    let avatarFrameAppearance: AvatarFramePublicAppearance | null = null;
    try {
      const appearances = await this.avatarFrames.resolvePublicAppearances([
        post.author.id,
      ]);
      avatarFrameAppearance =
        appearances.get(post.author.id)?.avatarFrame ?? null;
    } catch (error) {
      this.logger.warn(
        `Avatar-frame appearance lookup failed after post publication (post=${post.id}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    logBusinessEvent(this.logger, {
      enabled: this.loggingConfig.businessLogOn,
      businessEvent: 'plaza_post_created',
      actorId: userId,
      result: 'success',
      entityType: 'plaza_post',
      entityId: post.id,
      metadata: { circleId: primaryCircleId, circleCount: circleIds.length },
    });
    return this.toPlazaPostDto(
      post,
      true,
      false,
      true,
      displayIconsByAuthor.get(post.author.id) ?? [],
      avatarFrameAppearance,
      noteCards,
    );
  }

  /**
   * 发帖后点亮同圈成员 tab 上的飞机红点：只发实时信号，不写通知、不推送。
   *
   * 每个圈子一个窗口内只发一次，几千人发帖也不会刷屏。窗口吞掉的信号不影响结果：
   * 红点的真值由 User.circlePlazaSeenAt 算出，下一条帖子或下一次连上时的快照会补上。
   *
   * groupBy rather than findMany + distinct: Prisma applies `take` to a
   * `distinct` query in memory (the SQL has no LIMIT), so a post to 50 circles
   * of 3000 members read every row back. groupBy compiles to
   * `GROUP BY "userID" ORDER BY "userID" LIMIT n`.
   */
  private async pokeCirclePlazaMembers(
    authorId: string,
    circleIds: string[],
    createdAt: Date,
  ): Promise<void> {
    const claimedCircleIds =
      await this.realtime.claimCirclePlazaPokes(circleIds);
    if (claimedCircleIds.length === 0) return;

    const members = await this.prisma.circleMember.groupBy({
      by: ['userID'],
      where: {
        circleID: { in: claimedCircleIds },
        status: 'ACTIVE',
        userID: { not: authorId },
      },
      orderBy: { userID: 'asc' },
      take: CIRCLE_PLAZA_POKE_RECIPIENT_CAP + 1,
    });

    if (members.length > CIRCLE_PLAZA_POKE_RECIPIENT_CAP) {
      this.logger.warn(
        `circle plaza poke capped at ${CIRCLE_PLAZA_POKE_RECIPIENT_CAP} recipients (author=${authorId}, eligible>${CIRCLE_PLAZA_POKE_RECIPIENT_CAP})`,
      );
    }
    for (const { userID } of members.slice(
      0,
      CIRCLE_PLAZA_POKE_RECIPIENT_CAP,
    )) {
      this.realtime.broadcastCirclePlazaUpdated(
        userID,
        createdAt.toISOString(),
      );
    }
  }

  /** 推进到成功 feed 的水位；User.updatedAt 是资料/会员缓存版本，不应改变。 */
  async markPlazaSeen(
    userId: string,
    snapshotAt?: string,
  ): Promise<{ hasUpdate: boolean; changedAt: string }> {
    await this.prisma.$executeRaw`
      UPDATE "User"
      SET "circlePlazaSeenAt" = GREATEST("circlePlazaSeenAt", LEAST(
        COALESCE(${snapshotAt ? new Date(snapshotAt) : null}::timestamp,
          date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')),
        date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ))
      WHERE "id" = ${userId}
    `;
    const { hasUpdate, changedAt } = await loadCirclePlazaUpdate(
      this.prisma,
      userId,
    );
    await this.realtime.broadcastCirclePlazaSeen(userId, hasUpdate, changedAt);
    return { hasUpdate, changedAt };
  }

  async getFeed(
    viewerId: string,
    query: PlazaFeedQueryDto | PlazaFeedSearchDto,
  ): Promise<{
    items: PlazaPostDto[];
    total: number | null;
    page: number;
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
    snapshotAt: string;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Keyset (cursor) pagination mirrors the trace feed: O(limit) per page at
    // any depth and no per-page count(). Offset (page) kept for clients not yet
    // migrated; both paths return `nextCursor` so clients can switch mid-scroll.
    const cursor = query.cursor
      ? decodeFeedCursor(query.cursor, PlazaErrorCode.InvalidCursor)
      : null;
    const useKeyset = cursor !== null;
    const skip = useKeyset ? 0 : (page - 1) * limit;

    const circleIds = this.parseCommaList(query.circleIds);
    const legacyCities =
      'city' in query && query.city ? this.normalizeCities([query.city]) : [];
    const cities =
      legacyCities.length > 0
        ? legacyCities
        : this.normalizeCities(this.parseCommaList(query.cities, 1001));

    // UTC + millisecond precision matches Prisma's timestamp columns and ISO transport.
    const [{ snapshotAt }] = await this.prisma.$queryRaw<
      Array<{ snapshotAt: Date }>
    >`
      SELECT date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AS "snapshotAt"
    `;
    const viewer = await this.prisma.user.findUnique({
      where: { id: viewerId },
      select: {
        vipLevel: true,
        vipExpiresAt: true,
        creditScore: true,
        fancyNumber: true,
        fancyNumberExpiresAt: true,
        fancyNumberPermanent: true,
      },
    });
    const entitlementNow = new Date();
    const policy = await this.membershipPolicy.resolveEntitlement(
      viewer ?? { vipLevel: 0, vipExpiresAt: null },
      this.prisma,
      entitlementNow,
    );
    if (policy.level === 0) {
      throw new ForbiddenException({
        message: 'Membership required to view circle posts',
        errorCode: PlazaErrorCode.MembershipRequired,
      });
    }
    const cityLimit = policy.tier.quotas.cityFilters.actual;
    if (cities.length > cityLimit) {
      throw new ForbiddenException({
        message: 'City filter quota reached',
        errorCode: PlazaErrorCode.CityFilterQuotaReached,
        quota: 'city-filters',
        limit: cityLimit,
        current: cities.length,
        details: {
          quota: 'city-filters',
          limit: cityLimit,
          current: cities.length,
        },
      });
    }
    const viewerEntitlements: ViewerEntitlements | null = viewer
      ? {
          membershipLevel: policy.level,
          creditScore: viewer.creditScore,
          fancyNumber: resolveEffectiveFancyNumber(viewer, entitlementNow),
        }
      : null;

    // 可见性 + 圈子筛选合并进同一个 link 条件：一条动态只有当它 link 到
    // 「viewer 是成员的那个圈子」时，才在该圈 feed 出现——杜绝跨圈泄露
    //（帖子同时 link 到 A、B，viewer 仅是 A 成员时，按 B 筛选不会命中）。
    const linkFilter: Prisma.CirclePostCircleWhereInput = {
      circle: memberCircleScope(viewerId),
    };
    if (query.circleId) {
      linkFilter.circleID = query.circleId;
    } else if (circleIds.length > 0) {
      linkFilter.circleID = { in: circleIds };
    }

    const whereBase: Prisma.CirclePostWhereInput = {
      ...activeUnexpiredPostWhere(),
      createdAt: { lte: snapshotAt },
      circleLinks: { some: linkFilter },
    };
    // 城市筛选走 cities[] 数组谓词（旧数据已回填 cities，故仍能命中）：
    // 单城市 = 数组包含该城市；多城市 = 数组与筛选集有交集。
    if (cities.length === 1 && 'city' in query && query.city) {
      whereBase.cities = { has: cities[0] };
    } else if (cities.length > 0) {
      whereBase.cities = { hasSome: cities };
    }
    const where: Prisma.CirclePostWhereInput = cursor
      ? { AND: [whereBase, feedCursorWhere(cursor)] }
      : whereBase;

    // Keyset fetches one extra row to decide `hasMore` without a count();
    // offset still returns an accurate `total` for the legacy page-number UI.
    // 两条查询串行：并发的话每个 offset 请求同时占两条池连接，而 count 要把可见
    // 范围内的帖子数一遍，是慢的那条 —— 高峰期整池会被这一个接口吃掉一半。
    const rows = await this.prisma.circlePost.findMany({
      where,
      include: PLAZA_POST_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(useKeyset ? { take: limit + 1 } : { skip, take: limit }),
    });
    const total: number | null = useKeyset
      ? null
      : await this.prisma.circlePost.count({ where });

    const hasMore = useKeyset
      ? rows.length > limit
      : skip + rows.length < (total ?? 0);
    const posts = useKeyset ? rows.slice(0, limit) : rows;
    const lastPost = posts[posts.length - 1];
    const nextCursor =
      hasMore && lastPost
        ? encodeFeedCursor(lastPost.createdAt, lastPost.id)
        : null;

    const postIds = posts.map((p) => p.id);
    const [mySignups, displayIconsByAuthor, appearances, noteCards] =
      await Promise.all([
        postIds.length
          ? this.prisma.circlePostSignup.findMany({
              where: { userID: viewerId, postID: { in: postIds } },
              select: { postID: true },
            })
          : Promise.resolve([]),
        this.getDisplayIconsByAuthorIds(posts.map((post) => post.author.id)),
        this.avatarFrames.resolvePublicAppearances(
          posts.map((post) => post.author.id),
        ),
        // 整页一次批量投影，不按帖逐条查。
        this.notes.projectPlazaNoteCards(
          posts.flatMap((post) => (post.noteID ? [post.noteID] : [])),
        ),
      ]);
    const signedSet = new Set(mySignups.map((s) => s.postID));

    const items = posts.map((post) =>
      this.toPlazaPostDto(
        post,
        this.checkCanInteract(post, viewerEntitlements),
        signedSet.has(post.id),
        this.checkCanSignup(post, viewerEntitlements),
        displayIconsByAuthor.get(post.author.id) ?? [],
        appearances.get(post.author.id)?.avatarFrame ?? null,
        noteCards,
      ),
    );

    this.logger.debug(
      `plaza feed: viewer=${viewerId} ` +
        `circleFilter=${query.circleId ?? circleIds.length} ` +
        `cityFilter=${('city' in query && query.city) || cities.length} ` +
        `mode=${useKeyset ? 'keyset' : 'offset'} page=${page} ` +
        `returned=${posts.length} total=${total ?? '-'}`,
    );

    return {
      items,
      total,
      page,
      limit,
      hasMore,
      nextCursor,
      snapshotAt: snapshotAt.toISOString(),
    };
  }

  async getPost(viewerId: string, postId: string): Promise<PlazaPostDto> {
    const viewer = await this.prisma.user.findUnique({
      where: { id: viewerId },
      select: {
        vipLevel: true,
        vipExpiresAt: true,
        creditScore: true,
        fancyNumber: true,
        fancyNumberExpiresAt: true,
        fancyNumberPermanent: true,
      },
    });
    const entitlementNow = new Date();
    const viewerPolicy = await this.membershipPolicy.resolveEntitlement(
      viewer ?? { vipLevel: 0, vipExpiresAt: null },
      this.prisma,
      entitlementNow,
    );
    if (viewerPolicy.level === 0) {
      throw new ForbiddenException({
        message: 'Membership required to view circle posts',
        errorCode: PlazaErrorCode.MembershipRequired,
      });
    }

    const post = await this.prisma.circlePost.findFirst({
      where: {
        ...activeUnexpiredPostWhere(),
        id: postId,
        // 与 feed 同一套可见性：viewer 必须是该动态所属任一圈子的 ACTIVE 成员，
        // 否则 findFirst 不命中 → 抛 404，避免凭 id 直读到非本圈私密动态。
        circleLinks: { some: { circle: memberCircleScope(viewerId) } },
      },
      include: PLAZA_POST_INCLUDE,
    });

    if (!post) {
      // 区分「非本圈成员」与「帖子真的不存在/已删/已过期」：去掉成员可见性再查一次。
      // 若帖子仍存在(仅因 viewer 非成员而被过滤)，回传主圈子信息，让前端提示「申请加入」。
      const visible = await this.prisma.circlePost.findFirst({
        where: {
          ...activeUnexpiredPostWhere(),
          id: postId,
          circleLinks: { some: { circle: { deleted: false } } },
        },
        select: {
          circle: { select: { id: true, name: true, deleted: true } },
          circleLinks: {
            where: { circle: { deleted: false } },
            select: { circle: { select: { id: true, name: true } } },
            take: 1,
          },
        },
      });
      let joinCircle: { id: string; name: string } | null = null;
      if (visible) {
        joinCircle = visible.circle.deleted
          ? (visible.circleLinks[0]?.circle ?? null)
          : visible.circle;
      }
      if (joinCircle) {
        throw new ForbiddenException({
          message: 'You are not a member of this circle',
          errorCode: PlazaErrorCode.NotCircleMember,
          details: {
            circleId: joinCircle.id,
            circleName: joinCircle.name,
          },
        });
      }
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }

    const [signed, displayIconsByAuthor, appearances, noteCards] =
      await Promise.all([
        this.prisma.circlePostSignup.findUnique({
          where: { postID_userID: { postID: postId, userID: viewerId } },
          select: { id: true },
        }),
        this.getDisplayIconsByAuthorIds([post.author.id]),
        this.avatarFrames.resolvePublicAppearances([post.author.id]),
        this.notes.projectPlazaNoteCards(post.noteID ? [post.noteID] : []),
      ]);

    const viewerEntitlements: ViewerEntitlements | null = viewer
      ? {
          membershipLevel: viewerPolicy.level,
          creditScore: viewer.creditScore,
          fancyNumber: resolveEffectiveFancyNumber(viewer, entitlementNow),
        }
      : null;

    return this.toPlazaPostDto(
      post,
      this.checkCanInteract(post, viewerEntitlements),
      Boolean(signed),
      this.checkCanSignup(post, viewerEntitlements),
      displayIconsByAuthor.get(post.author.id) ?? [],
      appearances.get(post.author.id)?.avatarFrame ?? null,
      noteCards,
    );
  }

  async getMyPost(authorId: string, postId: string): Promise<PlazaPostDto> {
    const post = await this.prisma.circlePost.findFirst({
      where: {
        id: postId,
        authorID: authorId,
        status: { in: ['ACTIVE', 'ENDED'] },
      },
      include: PLAZA_POST_INCLUDE,
    });
    if (!post) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
    const [icons, appearances, noteCards] = await Promise.all([
      this.getDisplayIconsByAuthorIds([authorId]),
      this.avatarFrames.resolvePublicAppearances([authorId]),
      this.notes.projectPlazaNoteCards(post.noteID ? [post.noteID] : []),
    ]);
    return this.toPlazaPostDto(
      post,
      true,
      false,
      false,
      icons.get(authorId) ?? [],
      appearances.get(authorId)?.avatarFrame ?? null,
      noteCards,
    );
  }

  async updateMyPost(
    authorId: string,
    postId: string,
    dto: UpdatePlazaPostDto,
  ): Promise<void> {
    const { count } = await this.prisma.circlePost.updateMany({
      where: {
        id: postId,
        authorID: authorId,
        status: { in: ['ACTIVE', 'ENDED'] },
      },
      data: { content: dto.content.trim() },
    });
    if (count === 0) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
  }

  async deletePost(userId: string, postId: string): Promise<void> {
    const post = await this.prisma.circlePost.findFirst({
      where: { id: postId, status: { in: ['ACTIVE', 'ENDED'] } },
    });
    if (!post) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
    if (post.authorID !== userId) {
      throw new ForbiddenException({
        message: 'Only the author can delete this post',
        errorCode: PlazaErrorCode.DeleteAuthorOnly,
      });
    }

    // 该动态关联的所有圈子（含主圈子）都要 postCount -1。
    const links = await this.prisma.circlePostCircle.findMany({
      where: { postID: postId },
      select: { circleID: true },
    });
    const linkedCircleIds = links.length
      ? [...new Set(links.map((l) => l.circleID))]
      : [post.circleID];

    await this.prisma.$transaction(async (tx) => {
      // 结束活动不减 postCount。只有首次标记删除时才递减各圈子的计数。
      const claimed = await tx.circlePost.updateMany({
        where: {
          id: postId,
          authorID: userId,
          status: { in: ['ACTIVE', 'ENDED'] },
        },
        data: { status: 'DELETED' },
      });
      if (claimed.count !== 1) return;

      await tx.circle.updateMany({
        where: { id: { in: linkedCircleIds } },
        data: { postCount: { decrement: 1 } },
      });
    });
  }

  /** 举报一条圈子帖子。同一用户对同一帖只记一条，重复举报幂等更新原因。 */
  async reportPost(
    userId: string,
    postId: string,
    reason?: string,
  ): Promise<{ reported: boolean }> {
    const post = await this.prisma.circlePost.findFirst({
      where: {
        ...activeUnexpiredPostWhere(),
        id: postId,
        circleLinks: {
          some: { circle: memberCircleScope(userId) },
        },
      },
      select: { id: true, authorID: true },
    });
    if (!post) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
    if (post.authorID === userId) {
      throw new ForbiddenException({
        message: 'Cannot report your own post',
        errorCode: PlazaErrorCode.ReportSelf,
      });
    }

    const trimmed = reason?.trim();
    // review 修复：幂等只对 PENDING 行生效（补充理由）；审结行是管理员已经
    // 看过的证据，绝不改写 —— 审结后的新举报建全新 PENDING 行重新进队列。
    // 并发双报由 PENDING 局部唯一索引兜住，P2002 输家改走更新路径。
    const pending = await this.prisma.circlePostReport.findFirst({
      where: {
        postID: postId,
        reporterID: userId,
        status: ReportReviewStatus.PENDING,
      },
      select: { id: true },
    });
    if (pending) {
      await this.prisma.circlePostReport.update({
        where: { id: pending.id },
        data: { reason: trimmed || null },
      });
      return { reported: true };
    }
    try {
      await this.prisma.circlePostReport.create({
        data: { postID: postId, reporterID: userId, reason: trimmed || null },
      });
    } catch (error) {
      if (this.prismaErrorCode(error) !== 'P2002') throw error;
      const raced = await this.prisma.circlePostReport.findFirst({
        where: {
          postID: postId,
          reporterID: userId,
          status: ReportReviewStatus.PENDING,
        },
        select: { id: true },
      });
      if (raced) {
        await this.prisma.circlePostReport.update({
          where: { id: raced.id },
          data: { reason: trimmed || null },
        });
      }
    }
    return { reported: true };
  }

  async signupForPost(
    userId: string,
    postId: string,
  ): Promise<{ signed: boolean; signupCount: number }> {
    // 报名没有人数上限(CirclePost 上没有名额列),原来的 Serializable 防的不是超卖,
    // 而是让「帖子仍可报名 + 本人仍可报名」的判断与写入在同一个快照里成立。代价是
    // 热门帖上的并发报名全都写同一行 signupCount:快照早于彼此提交,后写的一律
    // 40001,重试也一起撞。
    //
    // 现在整笔走读已提交,判断只读一次(原来事务外读一遍、事务内再读一遍);计数用
    // 一条带帖子状态条件的原子自增收尾 —— 并发报名在这一行的行锁上排队,不再互相
    // 回滚。帖子在报名途中被删除/结束/过期时,PostgreSQL 在拿到行锁后按最新版本
    // 重算 WHERE,条件落空 → 整笔回滚(报名行一起撤掉),与原来「冲突 → 重试 →
    // 读到已删除 → 404」结果相同。报名门槛(signup*Restriction)建帖后不可改,
    // 不需要随行锁重判;成员身份照旧在事务内读,与退圈之间没有写-写交集,原来的
    // Serializable 对它也只给出同样的串行顺序。
    let result: {
      created: boolean;
      signupCount: number;
      authorID: string;
    };
    try {
      result = await this.prisma.$transaction(
        async (tx) => {
          const now = new Date();
          // 报名资格门槛（signup*Restriction）独立于帖子查看/互动门槛
          // （vipRestriction 等）；后者由 checkCanInteract 管，此处只看 signup* 字段。
          const post = await tx.circlePost.findFirst({
            where: {
              ...activeUnexpiredPostWhere(now),
              id: postId,
              circleLinks: { some: { circle: { deleted: false } } },
            },
            select: {
              id: true,
              authorID: true,
              circleID: true,
              signupCount: true,
              signupVipRestriction: true,
              signupCreditRestriction: true,
              signupFancyRestriction: true,
              circleLinks: {
                where: { circle: memberCircleScope(userId) },
                select: { id: true },
                take: 1,
              },
            },
          });
          if (!post) {
            throw new NotFoundException({
              message: 'Post not found',
              errorCode: PlazaErrorCode.PostNotFound,
            });
          }

          // The author manages signups for their own post and never signs up for it.
          if (post.authorID === userId) {
            throw new ForbiddenException({
              message: '不能给自己发布的帖子报名',
              errorCode: PlazaErrorCode.SignupSelf,
            });
          }

          // Fast-path pre-check; the unique constraint below is the real guard
          // against concurrent double-taps (see catch block below). 已报名在
          // 成员校验之前返回:退圈后再点一次报名仍是幂等成功。
          const existing = await tx.circlePostSignup.findUnique({
            where: { postID_userID: { postID: postId, userID: userId } },
            select: { id: true },
          });
          if (existing) {
            return {
              created: false,
              signupCount: post.signupCount,
              authorID: post.authorID,
            };
          }

          if (post.circleLinks.length === 0) {
            throw new NotFoundException({
              message: 'Post not found',
              errorCode: PlazaErrorCode.PostNotFound,
            });
          }

          // 报名资格校验（独立于帖子查看限制 vipRestriction，仅看 signup* 门槛）。
          // lockForWrite: 与会员计划开放串行,门槛判定不能落在过期的 rollout floor 上。
          const viewer = await tx.user.findUnique({
            where: { id: userId },
            select: {
              vipLevel: true,
              vipExpiresAt: true,
              creditScore: true,
              fancyNumber: true,
              fancyNumberExpiresAt: true,
              fancyNumberPermanent: true,
            },
          });
          const entitlementNow = new Date();
          const viewerEntitlements: ViewerEntitlements | null = viewer
            ? {
                membershipLevel: (
                  await this.membershipPolicy.resolveEntitlement(
                    viewer,
                    tx,
                    entitlementNow,
                    { lockForWrite: true },
                  )
                ).level,
                creditScore: viewer.creditScore,
                fancyNumber: resolveEffectiveFancyNumber(
                  viewer,
                  entitlementNow,
                ),
              }
            : null;
          this.assertSignupMembership(viewerEntitlements);
          if (!this.checkCanSignup(post, viewerEntitlements)) {
            throw new ForbiddenException({
              message: '您的等级不满足该帖子的报名要求',
              errorCode: PlazaErrorCode.SignupIneligible,
            });
          }

          await tx.circlePostSignup.create({
            data: { postID: postId, userID: userId },
          });
          // signupCount 是去规范化的软缓存；报名行的 COUNT(*) 才是真实来源。
          // 条件与上面的可见性读同一个 now:行锁等到之后按最新版本重判。
          const [counted] = await tx.circlePost.updateManyAndReturn({
            where: { ...activeUnexpiredPostWhere(now), id: postId },
            data: { signupCount: { increment: 1 } },
            select: { signupCount: true },
          });
          if (!counted) {
            throw new NotFoundException({
              message: 'Post not found',
              errorCode: PlazaErrorCode.PostNotFound,
            });
          }
          return {
            created: true,
            signupCount: counted.signupCount,
            authorID: post.authorID,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      // Two concurrent requests can both pass the pre-check; the loser hits the
      // unique constraint (P2002). Treat it as "already signed up" and stay
      // idempotent instead of surfacing a 409.
      if (this.isPrismaUniqueConstraintError(error)) {
        const current = await this.prisma.circlePost.findUnique({
          where: { id: postId },
          select: { signupCount: true },
        });
        return { signed: true, signupCount: current?.signupCount ?? 0 };
      }
      throw error;
    }

    if (!result.created) {
      return { signed: true, signupCount: result.signupCount };
    }

    // Best-effort: the signup is persisted and idempotent on retry, so a
    // realtime failure must not turn this into a 500. Only the post author has a
    // signup-management badge to refresh (self-signup is rejected above).
    try {
      await this.realtime.broadcastSignupUnread(result.authorID);
      const notification =
        await this.notificationService.createCirclePostSignupNotification({
          toUserId: result.authorID,
          fromUserId: userId,
          postId,
        });
      if (notification) {
        await this.realtime.broadcastInteractionUnread(result.authorID);
        this.realtime.broadcastNotificationCreated(
          result.authorID,
          notification,
        );
      }
    } catch {
      // swallow: write is authoritative
    }
    return { signed: true, signupCount: result.signupCount };
  }

  private prismaErrorCode(error: unknown): string | undefined {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      return (error as { code?: string }).code;
    }
    return undefined;
  }

  private isPrismaUniqueConstraintError(error: unknown): boolean {
    return this.prismaErrorCode(error) === 'P2002';
  }

  async cancelSignup(
    userId: string,
    postId: string,
  ): Promise<{ signed: boolean; signupCount: number }> {
    const result = await this.prisma.$transaction(async (tx) => {
      // 原子认领：并发取消只有一次 deleteMany 命中，才递减 signupCount。
      // 落败方 count=0 → 不递减、不广播，与 signupForPost 的 P2002 分支对称，
      // 读后删则会让第二次 delete 抛 P2025(500) 并把计数多扣一次。
      const claimed = await tx.circlePostSignup.deleteMany({
        where: { postID: postId, userID: userId },
      });
      if (claimed.count !== 1) {
        const current = await tx.circlePost.findUnique({
          where: { id: postId },
          select: { signupCount: true },
        });
        return { cancelled: false, signupCount: current?.signupCount ?? 0 };
      }

      const post = await tx.circlePost.update({
        where: { id: postId },
        data: { signupCount: { decrement: 1 } },
        select: { signupCount: true, authorID: true },
      });
      return {
        cancelled: true,
        signupCount: post.signupCount,
        authorID: post.authorID,
      };
    });

    // Cancelling can drop an unseen signup, so refresh the author's badge.
    if (result.cancelled) {
      try {
        await this.realtime.broadcastSignupUnread(result.authorID);
      } catch {
        // swallow: write is authoritative
      }
    }

    return { signed: false, signupCount: Math.max(0, result.signupCount) };
  }

  // ─── Signup management (报名管理) ───────────────────────────────────────────

  /** Posts authored by the user, newest first, with per-post unread signup counts. */
  async listMyPosts(
    authorId: string,
    page = 1,
  ): Promise<{
    items: MyCirclePostDto[];
    total: number;
    page: number;
    limit: number;
    hasMore: boolean;
  }> {
    const limit = 20;
    const skip = (Math.max(1, page) - 1) * limit;
    const where: Prisma.CirclePostWhereInput = {
      authorID: authorId,
      OR: [
        { status: 'ACTIVE' },
        { status: 'ENDED', collaborationRecognizedAt: null },
      ],
    };
    const [posts, total] = await Promise.all([
      this.prisma.circlePost.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          circleID: true,
          content: true,
          images: true,
          signupCount: true,
          status: true,
          createdAt: true,
          expiresAt: true,
        },
      }),
      this.prisma.circlePost.count({ where }),
    ]);

    const ids = posts.map((p) => p.id);
    const unreadGroups = ids.length
      ? await this.prisma.circlePostSignup.groupBy({
          by: ['postID'],
          where: { postID: { in: ids }, seenByAuthor: false },
          _count: { _all: true },
        })
      : [];
    const unreadByPost = new Map(
      unreadGroups.map((g) => [g.postID, g._count._all]),
    );

    return {
      items: posts.map((p) => ({
        id: p.id,
        circleId: p.circleID,
        excerpt: p.content.slice(0, 60),
        firstImage: p.images[0] ?? null,
        signupCount: p.signupCount,
        unreadSignupCount: unreadByPost.get(p.id) ?? 0,
        status: p.status,
        createdAt: p.createdAt.toISOString(),
        expiresAt: this.formatPostExpiresAt(p),
      })),
      total,
      page: Math.max(1, page),
      limit,
      hasMore: skip + posts.length < total,
    };
  }

  async sweepExpiredPosts(now = new Date()): Promise<{ count: number }> {
    const cutoff = new Date(now.getTime() - CIRCLE_POST_AUTO_END_MS);
    const expiredWhere: Prisma.CirclePostWhereInput = {
      status: 'ACTIVE',
      OR: [
        { expiresAt: { lte: now } },
        { expiresAt: null, createdAt: { lte: cutoff } },
      ],
    };

    // Serialize the sweep with a transaction-scoped advisory lock so concurrent
    // ticks / multiple instances never process the same batch (which would
    // double-notify). The lock is released when the transaction commits.
    const endedPosts = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('circle-post-expiry-sweep'))`;

      const batch = await tx.circlePost.findMany({
        where: expiredWhere,
        select: { id: true, authorID: true },
        orderBy: [
          { expiresAt: { sort: 'asc', nulls: 'first' } },
          { createdAt: 'asc' },
        ],
        take: CIRCLE_POST_AUTO_END_BATCH_SIZE,
      });
      if (batch.length === 0) {
        return [];
      }

      // Bulk-end the whole batch in one write. The lock guarantees no other
      // sweep touched these rows, so the count equals batch.length.
      await tx.circlePost.updateMany({
        where: { id: { in: batch.map((post) => post.id) }, status: 'ACTIVE' },
        data: { status: 'ENDED', endedAt: now },
      });

      return batch;
    });

    if (endedPosts.length === 0) {
      return { count: 0 };
    }

    for (const post of endedPosts) {
      try {
        const notification =
          await this.notificationService.createCirclePostAutoEndedNotification({
            toUserId: post.authorID,
            postId: post.id,
          });
        if (notification) {
          await this.realtime.broadcastInteractionUnread(post.authorID);
          this.realtime.broadcastNotificationCreated(
            post.authorID,
            notification,
          );
        }
      } catch (error) {
        this.logger.error(
          `circle post auto-end notification failed (post=${post.id}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    this.logger.log(`auto-ended ${endedPosts.length} expired circle posts`);

    return { count: endedPosts.length };
  }

  /** Signers of one of the author's own posts, with recognition state. */
  async getMyPostSignups(
    authorId: string,
    postId: string,
    limit: number = MY_POST_SIGNUPS_PAGE_DEFAULT,
  ): Promise<{
    items: PostSignupItemDto[];
    recognitionOpen: boolean;
    hasMore: boolean;
  }> {
    const post = await this.prisma.circlePost.findFirst({
      where: { id: postId, authorID: authorId },
      select: {
        id: true,
        status: true,
        expiresAt: true,
        collaborationRecognizedAt: true,
      },
    });
    if (!post) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
    const rows = await this.prisma.circlePostSignup.findMany({
      where: { postID: postId },
      include: {
        user: {
          select: {
            id: true,
            nickname: true,
            avatarUrl: true,
            accountId: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      // 多取一条判断截断：此前硬截 200 条，第 201 位起在「报名管理」里看不见，
      // 也进不了合作认可候选，客户端却无从得知。
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const signups = hasMore ? rows.slice(0, limit) : rows;
    const signerIds = signups.map((signup) => signup.user.id);
    const recognizedRows =
      signerIds.length > 0
        ? await this.prisma.collaborationRecognition.findMany({
            where: {
              circlePostID: postId,
              recipientID: { in: signerIds },
              revokedAt: null,
            },
            select: { recipientID: true },
          })
        : [];
    const recognizedUserIds = new Set(
      recognizedRows.map((row) => row.recipientID),
    );
    const displayIconsByUser = await this.getDisplayIconsByAuthorIds(signerIds);
    return {
      hasMore,
      // 不自动删除的动态没有「结束」这一刻，进行中就可以认可。
      recognitionOpen:
        (post.status === 'ENDED' || runsUntilDeleted(post)) &&
        post.collaborationRecognizedAt === null,
      items: signups.map((s) => ({
        userId: s.user.id,
        nickname: s.user.nickname,
        avatarUrl: s.user.avatarUrl,
        accountId: s.user.accountId,
        signedAt: s.createdAt.toISOString(),
        seen: s.seenByAuthor,
        displayIcons: displayIconsByUser.get(s.user.id) ?? [],
        recognized: recognizedUserIds.has(s.user.id),
      })),
    };
  }

  /** Mark every unseen signup on the author's post as read; refresh the badge. */
  async markPostSignupsSeen(
    authorId: string,
    postId: string,
  ): Promise<{ count: number }> {
    await this.requireOwnPost(authorId, postId);
    const result = await this.prisma.circlePostSignup.updateMany({
      where: { postID: postId, seenByAuthor: false },
      data: { seenByAuthor: true, seenAt: new Date() },
    });
    if (result.count > 0) {
      try {
        await this.realtime.broadcastSignupUnread(authorId);
      } catch {
        // swallow: write is authoritative
      }
    }
    return { count: result.count };
  }

  async recognizePostCollaborators(
    authorId: string,
    postId: string,
    recipientIds: string[],
  ): Promise<{ count: number; recognizedUserIds: string[] }> {
    const uniqueRecipientIds = Array.from(
      new Set(recipientIds.map((id) => id.trim()).filter(Boolean)),
    );

    if (uniqueRecipientIds.length === 0) {
      throw new BadRequestException({
        message: 'Select at least one collaborator',
        errorCode: PlazaErrorCode.RecognizeMinOne,
      });
    }
    if (uniqueRecipientIds.length > MAX_COLLABORATION_RECOGNITIONS_PER_POST) {
      throw new BadRequestException({
        message: 'Select at most three collaborators',
        errorCode: PlazaErrorCode.RecognizeMaxThree,
      });
    }
    if (uniqueRecipientIds.includes(authorId)) {
      throw new ForbiddenException({
        message: 'Cannot recognize yourself',
        errorCode: PlazaErrorCode.RecognizeSelf,
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('like-counter-reconciliation', 0))`;
      // 作者可以一人一人地点赞（报名列表每行一个大拇指），总额度仍是 3 人。锁住这条
      // 动态再数已有的认可：两下连点不会都看到「还剩 1 个名额」而一起写进去。
      await tx.$queryRaw`SELECT id FROM "CirclePost" WHERE id = ${postId} FOR UPDATE`;
      const post = await tx.circlePost.findFirst({
        where: {
          id: postId,
          authorID: authorId,
          status: { in: ['ACTIVE', 'ENDED'] },
        },
        select: {
          id: true,
          authorID: true,
          circleID: true,
          status: true,
          expiresAt: true,
          collaborationRecognizedAt: true,
          circleLinks: { select: { circleID: true } },
        },
      });
      if (!post) {
        throw new NotFoundException({
          message: 'Post not found',
          errorCode: PlazaErrorCode.PostNotFound,
        });
      }
      if (post.collaborationRecognizedAt) {
        throw new BadRequestException({
          message: 'Collaboration recognition has already been submitted',
          errorCode: PlazaErrorCode.RecognizeAlready,
        });
      }
      // 认定资格：报名者仍是该动态「所属任一圈子」的 ACTIVE 成员即可（M2M）。
      const postCircleIds = post.circleLinks?.length
        ? [...new Set(post.circleLinks.map((l) => l.circleID))]
        : [post.circleID];

      // A recipient is eligible only if they signed up for the post AND are
      // still an ACTIVE member of the post's circle. Someone who signed up and
      // later left (or was removed from) the circle must not earn recognition.
      const signedUsers = await tx.circlePostSignup.findMany({
        where: {
          postID: postId,
          userID: { in: uniqueRecipientIds },
        },
        select: { userID: true },
      });
      const signedUserIds = new Set(signedUsers.map((signup) => signup.userID));
      const allRecipientsSignedUp = uniqueRecipientIds.every((recipientId) =>
        signedUserIds.has(recipientId),
      );
      if (!allRecipientsSignedUp) {
        throw new BadRequestException({
          message: 'Only users who signed up for the post can be recognized',
          errorCode: PlazaErrorCode.RecognizeNotSigned,
        });
      }

      const activeMembers = await tx.circleMember.findMany({
        where: {
          circleID: { in: postCircleIds },
          status: 'ACTIVE',
          userID: { in: uniqueRecipientIds },
        },
        select: { userID: true },
      });
      const activeMemberIds = new Set(
        activeMembers.map((member) => member.userID),
      );
      const allRecipientsActiveMembers = uniqueRecipientIds.every(
        (recipientId) => activeMemberIds.has(recipientId),
      );
      if (!allRecipientsActiveMembers) {
        throw new BadRequestException({
          message: 'Only active members of the circle can be recognized',
          errorCode: PlazaErrorCode.RecognizeNotMember,
        });
      }

      // Never recognize someone in a block relationship with the author
      // (either direction).
      const block = await tx.block.findFirst({
        where: {
          OR: [
            { blockerID: authorId, blockedID: { in: uniqueRecipientIds } },
            { blockerID: { in: uniqueRecipientIds }, blockedID: authorId },
          ],
        },
        select: { id: true },
      });
      if (block) {
        throw new ForbiddenException({
          message: 'Cannot recognize a blocked user',
          errorCode: PlazaErrorCode.RecognizeBlocked,
        });
      }

      // 已撤销的记录也占着 (circlePostID, recipientID) 唯一键：同一人在这条动态上只能被点一次。
      const existing = await tx.collaborationRecognition.findMany({
        where: { circlePostID: postId },
        select: { recipientID: true, revokedAt: true },
      });
      if (
        existing.some((row) => uniqueRecipientIds.includes(row.recipientID))
      ) {
        throw new BadRequestException({
          message: 'Collaboration recognition has already been submitted',
          errorCode: PlazaErrorCode.RecognizeAlready,
        });
      }
      const recognizedTotal =
        existing.filter((row) => row.revokedAt === null).length +
        uniqueRecipientIds.length;
      if (recognizedTotal > MAX_COLLABORATION_RECOGNITIONS_PER_POST) {
        throw new BadRequestException({
          message: 'Select at most three collaborators',
          errorCode: PlazaErrorCode.RecognizeMaxThree,
        });
      }

      await tx.collaborationRecognition.createMany({
        data: uniqueRecipientIds.map((recipientID) => ({
          recipientID,
          recognizerID: authorId,
          circlePostID: postId,
        })),
      });

      // 名额用完才收口：点满 3 人，或者再没有能点的人（报名者都点过了，或剩下的已退圈 /
      // 与作者有拉黑关系，点了也会被拒）。收口后这条已结束的动态离开「报名管理」、红点不再
      // 算它、recognitionOpen 变 false；没用完之前作者还能回来接着点。
      // 不自动删除的动态之后还会有人报名，「暂时没人可点」不算用完，只看 3 人上限。
      if (
        recognizedTotal >= MAX_COLLABORATION_RECOGNITIONS_PER_POST ||
        (!runsUntilDeleted(post) &&
          !(await this.hasRecognizableSignerLeft(tx, {
            postId,
            authorId,
            postCircleIds,
            excludedIds: [
              ...existing.map((row) => row.recipientID),
              ...uniqueRecipientIds,
            ],
          })))
      ) {
        await tx.circlePost.update({
          where: { id: postId },
          data: { collaborationRecognizedAt: new Date() },
        });
      }

      const likedOn = likedOnToday();
      const existingLikes = await tx.userLike.findMany({
        where: {
          fromUserID: authorId,
          toUserID: { in: uniqueRecipientIds },
          likedOn,
        },
        select: { toUserID: true },
      });
      const alreadyLikedUserIds = new Set(
        existingLikes.map((like) => like.toUserID),
      );
      const newLikeRecipientIds = uniqueRecipientIds.filter(
        (recipientId) => !alreadyLikedUserIds.has(recipientId),
      );
      if (newLikeRecipientIds.length > 0) {
        await tx.userLike.createMany({
          data: newLikeRecipientIds.map((toUserID) => ({
            fromUserID: authorId,
            toUserID,
            likedOn,
          })),
          skipDuplicates: true,
        });
        await tx.user.updateMany({
          where: { id: { in: newLikeRecipientIds } },
          data: { receivedLikeCount: { increment: 1 } },
        });
      }

      return {
        count: uniqueRecipientIds.length,
        recognizedUserIds: uniqueRecipientIds,
      };
    });

    // After commit: a new recognition can change a recipient's TOP_COLLABORATOR
    // eligibility, which IconService caches for 30s. Drop their cache and push a
    // fresh profile summary so the badge appears immediately. Best-effort and
    // non-blocking: a slow realtime channel must not hold the HTTP response open
    // after the recognition has already been committed.
    for (const recipientId of result.recognizedUserIds) {
      try {
        this.iconService.invalidateDisplayIconCacheFor(recipientId);
        void Promise.resolve(
          this.realtime.broadcastUserProfileSummary(recipientId),
        ).catch((error) => {
          this.logger.error(
            `collaboration recognition profile refresh failed (user=${recipientId}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });

        // Tell the recognized collaborator they were recognized. Recognition is
        // already committed, so this is best-effort: a notification/push failure
        // must not fail the request. Broadcast is fire-and-forget.
        const notification =
          await this.notificationService.createCollaborationRecognitionNotification(
            { toUserId: recipientId, fromUserId: authorId, postId },
          );
        if (notification) {
          this.realtime.broadcastNotificationCreated(recipientId, notification);
        }
      } catch (error) {
        this.logger.error(
          `collaboration recognition notify failed (user=${recipientId}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return result;
  }

  /** 这条动态上还有没有能被认可的报名者：没点过、仍是圈内 ACTIVE 成员、与作者无拉黑关系。 */
  private async hasRecognizableSignerLeft(
    tx: Prisma.TransactionClient,
    params: {
      postId: string;
      authorId: string;
      postCircleIds: string[];
      excludedIds: string[];
    },
  ): Promise<boolean> {
    const { postId, authorId, postCircleIds, excludedIds } = params;
    const pending = await tx.circlePostSignup.findMany({
      where: {
        postID: postId,
        userID: { notIn: [...excludedIds, authorId] },
      },
      select: { userID: true },
    });
    if (pending.length === 0) return false;
    const pendingIds = pending.map((row) => row.userID);
    const members = await tx.circleMember.findMany({
      where: {
        circleID: { in: postCircleIds },
        status: 'ACTIVE',
        userID: { in: pendingIds },
      },
      select: { userID: true },
    });
    const blocks = await tx.block.findMany({
      where: {
        OR: [
          { blockerID: authorId, blockedID: { in: pendingIds } },
          { blockerID: { in: pendingIds }, blockedID: authorId },
        ],
      },
      select: { blockerID: true, blockedID: true },
    });
    const blocked = new Set(
      blocks.flatMap((row) => [row.blockerID, row.blockedID]),
    );
    return members.some((row) => !blocked.has(row.userID));
  }

  /**
   * Total unseen signups across the author's posts that still surface in the
   * 报名管理 list — active posts, plus ended posts still pending collaboration
   * recognition — so the red dot matches what the author can actually act on.
   */
  async getMySignupsUnreadCount(authorId: string): Promise<{ count: number }> {
    const count = await this.prisma.circlePostSignup.count({
      where: {
        seenByAuthor: false,
        post: {
          authorID: authorId,
          OR: [
            { status: 'ACTIVE' },
            { status: 'ENDED', collaborationRecognizedAt: null },
          ],
        },
      },
    });
    return { count };
  }

  private async requireOwnPost(
    authorId: string,
    postId: string,
  ): Promise<void> {
    const post = await this.prisma.circlePost.findFirst({
      where: { id: postId, authorID: authorId },
      select: { id: true },
    });
    if (!post) {
      throw new NotFoundException({
        message: 'Post not found',
        errorCode: PlazaErrorCode.PostNotFound,
      });
    }
  }

  private checkCanInteract(
    post: InteractRestrictionFields,
    viewer: ViewerEntitlements | null,
  ): boolean {
    if (!viewer) return false;

    if (
      post.vipRestriction != null &&
      viewer.membershipLevel < post.vipRestriction
    ) {
      return false;
    }
    if (
      post.creditRestriction != null &&
      viewer.creditScore < post.creditRestriction
    ) {
      return false;
    }
    if (post.fancyRestriction && !viewer.fancyNumber) {
      return false;
    }
    return true;
  }

  // Level 0 (regular/expired) is forbidden from the Plaza read paths (feed +
  // detail both reject it with MembershipRequired), so it must not be able to
  // sign up either — otherwise it writes a signup, bumps the counter, and
  // notifies the author for content it can never view. A null (missing) viewer
  // falls through to checkCanSignup's own rejection.
  private assertSignupMembership(viewer: ViewerEntitlements | null): void {
    if (viewer && viewer.membershipLevel === 0) {
      throw new ForbiddenException({
        message: 'Membership required to sign up for circle posts',
        errorCode: PlazaErrorCode.MembershipRequired,
      });
    }
  }

  private checkCanSignup(
    post: SignupRestrictionFields,
    viewer: ViewerEntitlements | null,
  ): boolean {
    if (!viewer) return false;
    if (
      post.signupVipRestriction != null &&
      viewer.membershipLevel < post.signupVipRestriction
    ) {
      return false;
    }
    if (
      post.signupCreditRestriction != null &&
      viewer.creditScore < post.signupCreditRestriction
    ) {
      return false;
    }
    if (post.signupFancyRestriction && !viewer.fancyNumber) {
      return false;
    }
    return true;
  }

  private async getDisplayIconsByAuthorIds(
    authorIds: string[],
  ): Promise<Map<string, DisplayIconDto[]>> {
    const uniqueAuthorIds = [...new Set(authorIds.filter(Boolean))];
    if (uniqueAuthorIds.length === 0) return new Map();

    try {
      // Single batched resolution avoids an N+1 (one query set for all authors
      // instead of ~5 queries per author).
      return await this.iconService.getDisplayIconsForUsers(uniqueAuthorIds);
    } catch {
      // Icons are non-critical chrome — never fail the feed over them. Callers
      // fall back to an empty list per author on a missing entry.
      this.logger.warn(
        `failed to resolve display icons for plaza authors: ${uniqueAuthorIds.join(
          ', ',
        )}`,
      );
      return new Map();
    }
  }

  private toPlazaPostDto(
    post: PlazaPostWithRelations,
    canInteract: boolean,
    signedByMe: boolean,
    canSignup: boolean,
    displayIcons: DisplayIconDto[],
    avatarFrameAppearance: AvatarFramePublicAppearance | null,
    /** 这一页动态附带笔记的卡片（NoteService.projectPlazaNoteCards），按笔记 id。 */
    noteCards: ReadonlyMap<string, PlazaPostNoteCardDto>,
  ): PlazaPostDto {
    return {
      id: post.id,
      content: post.content,
      images: post.images,
      videos: post.videos,
      media: buildImageMedia(post.images, this.imageTransformTemplate),
      tags: post.tags,
      city: post.city,
      cities: post.cities ?? (post.city ? [post.city] : []),
      isHorn: post.isHorn,
      noteId: post.noteID,
      noteCard: (post.noteID && noteCards.get(post.noteID)) || null,
      restrictions: {
        vipLevel: post.vipRestriction,
        creditScore: post.creditRestriction,
        fancyNumber: post.fancyRestriction,
      },
      signupCount: post.signupCount ?? 0,
      signedByMe,
      signupRestrictions: {
        vipLevel: post.signupVipRestriction ?? null,
        creditScore: post.signupCreditRestriction ?? null,
        fancyNumber: post.signupFancyRestriction ?? false,
      },
      canSignup,
      author: {
        id: post.author.id,
        nickname: post.author.nickname,
        avatarUrl: post.author.avatarUrl,
        avatarFrame: post.author.avatarFrame,
        avatarFrameAppearance,
        accountId: post.author.accountId,
        vipLevel: resolveEffectiveMembershipLevel({
          vipLevel: post.author.vipLevel ?? 0,
          vipExpiresAt: post.author.vipExpiresAt ?? null,
        }),
        // 除了有效档位，还下发稳定的会员外观（tier key / 名字色 / 徽章），客户端据此渲染银/金/
        // 钻/流光身份，无需在端上复刻后端档位规则（按到期算，与 vipLevel 同一有效计算）。
        membership: toPublicMembershipAppearance({
          vipLevel: post.author.vipLevel ?? 0,
          vipExpiresAt: post.author.vipExpiresAt ?? null,
        }),
        displayIcons,
      },
      circle: {
        id: post.circle.id,
        name: post.circle.name,
      },
      // 多圈：优先用关联表；缺 circleLinks（旧 include/mock）时回落到主圈子。
      circles: post.circleLinks?.length
        ? post.circleLinks.map((link) => ({
            id: link.circle.id,
            name: link.circle.name,
          }))
        : [{ id: post.circle.id, name: post.circle.name }],
      canInteract,
      createdAt: post.createdAt.toISOString(),
      expiresAt: this.formatPostExpiresAt(post),
    };
  }

  private formatPostExpiresAt(
    post: Pick<CirclePost, 'createdAt' | 'expiresAt'>,
  ): string {
    return (
      post.expiresAt ??
      new Date(post.createdAt.getTime() + CIRCLE_POST_AUTO_END_MS)
    ).toISOString();
  }
}
