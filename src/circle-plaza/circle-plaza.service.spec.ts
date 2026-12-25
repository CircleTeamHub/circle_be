import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import { NotificationService } from 'src/notification/notification.service';
import { IconService } from 'src/icon/icon.service';
import { MembershipPolicyService } from 'src/membership/membership-policy.service';
import { MembershipProgramService } from 'src/membership/membership-program.service';
import { PlazaErrorCode } from 'src/common/app-error-codes';
import { CirclePlazaService } from './circle-plaza.service';
import { CIRCLE_POST_NEVER_EXPIRES_AT } from './circle-plaza-update.query';
import { AvatarFrameService } from 'src/avatar-frame/avatar-frame.service';
import { NoteService } from 'src/note/note.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePlazaPostDto } from './dto/circle-plaza.dto';
import { UploadIntentService } from 'src/upload/upload-intent.service';

describe('CirclePlazaService', () => {
  let service: CirclePlazaService;
  let programEnabled = true;
  const membershipProgram = {
    getStatus: jest.fn(() => Promise.resolve({ enabled: programEnabled })),
  };

  const prisma = {
    circleMember: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    block: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    note: {
      findFirst: jest.fn(),
    },
    circlePost: {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      updateManyAndReturn: jest.fn(),
    },
    circlePostSignup: {
      findUnique: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
    },
    circle: {
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    circlePostCircle: {
      findMany: jest.fn(),
    },
    circlePostReport: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    collaborationRecognition: {
      count: jest.fn(),
      findMany: jest.fn(),
      createMany: jest.fn(),
    },
    userLike: {
      findMany: jest.fn(),
      createMany: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(async (input: any) => input(prisma)),
  };

  const realtime = {
    broadcastSignupUnread: jest.fn(),
    broadcastInteractionUnread: jest.fn(),
    broadcastNotificationCreated: jest.fn(),
    broadcastUserProfileSummary: jest.fn(),
    claimCirclePlazaPokes: jest.fn(),
    broadcastCirclePlazaUpdated: jest.fn(),
    broadcastCirclePlazaSeen: jest.fn(),
  };
  const notificationService = {
    createCirclePostSignupNotification: jest.fn(),
    createCirclePostAutoEndedNotification: jest.fn(),
    createCollaborationRecognitionNotification: jest.fn(),
  };
  const iconService = {
    invalidateDisplayIconCacheFor: jest.fn(),
    getDisplayIconsForUsers: jest.fn(),
  };
  const avatarFrames = {
    resolvePublicAppearances: jest.fn(),
  };
  const notes = {
    projectPlazaNoteCards: jest.fn(),
  };
  const uploadIntent = {
    claim: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    programEnabled = true;
    // 发帖扇出取收件人走 groupBy(去重和 LIMIT 都在 SQL 里)。各用例按
    // select.userID 给 findMany 分流的写法沿用:groupBy 默认转给同一个 mock。
    prisma.circleMember.groupBy.mockImplementation((args: { where: unknown }) =>
      prisma.circleMember.findMany({
        where: args.where,
        select: { userID: true },
      }),
    );
    realtime.broadcastNotificationCreated.mockReset();
    realtime.broadcastCirclePlazaUpdated.mockReset();
    notificationService.createCirclePostSignupNotification.mockReset();
    notificationService.createCirclePostAutoEndedNotification.mockReset();
    notificationService.createCollaborationRecognitionNotification.mockReset();
    notificationService.createCollaborationRecognitionNotification.mockResolvedValue(
      null,
    );
    realtime.claimCirclePlazaPokes.mockImplementation((ids: string[]) =>
      Promise.resolve(ids),
    );
    prisma.$queryRaw.mockResolvedValue([
      {
        snapshotAt: new Date(),
        observedAt: new Date('2026-11-09T00:00:10.000Z'),
      },
    ]);
    prisma.block.findMany.mockReset();
    prisma.block.findMany.mockResolvedValue([]);
    iconService.getDisplayIconsForUsers.mockReset();
    iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());
    avatarFrames.resolvePublicAppearances.mockReset();
    avatarFrames.resolvePublicAppearances.mockResolvedValue(new Map());
    prisma.collaborationRecognition.findMany.mockResolvedValue([]);
    prisma.userLike.findMany.mockResolvedValue([]);
    prisma.userLike.createMany.mockResolvedValue({ count: 0 });
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    prisma.circle.updateMany.mockResolvedValue({ count: 1 });
    prisma.circlePostCircle.findMany.mockResolvedValue([]);
    notes.projectPlazaNoteCards.mockReset();
    notes.projectPlazaNoteCards.mockResolvedValue(new Map());
    uploadIntent.claim.mockReset();
    uploadIntent.claim.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CirclePlazaService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn(() => null) } },
        { provide: RealtimeService, useValue: realtime },
        { provide: NotificationService, useValue: notificationService },
        { provide: IconService, useValue: iconService },
        MembershipPolicyService,
        { provide: MembershipProgramService, useValue: membershipProgram },
        { provide: AvatarFrameService, useValue: avatarFrames },
        { provide: NoteService, useValue: notes },
        { provide: UploadIntentService, useValue: uploadIntent },
      ],
    }).compile();

    service = module.get(CirclePlazaService);
  });

  describe('getFeed', () => {
    it('returns the database snapshot and bounds both offset queries by it', async () => {
      const snapshotAt = new Date('2026-11-09T00:00:00.123Z');
      prisma.$queryRaw.mockResolvedValue([{ snapshotAt }]);
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
      });

      const result = await service.getFeed('viewer-1', {});

      expect(result).toHaveProperty('snapshotAt', snapshotAt.toISOString());
      const sql = prisma.$queryRaw.mock.calls[0][0].join('');
      expect(sql).toMatch(/CURRENT_TIMESTAMP/i);
      expect(sql).toMatch(/snapshotAt/);
      for (const query of [
        prisma.circlePost.findMany,
        prisma.circlePost.count,
      ]) {
        expect(query).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ createdAt: { lte: snapshotAt } }),
          }),
        );
      }
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.circlePost.findMany.mock.invocationCallOrder[0],
      );
    });

    it('also bounds keyset pages by the database snapshot', async () => {
      const snapshotAt = new Date('2026-11-09T00:00:00.123Z');
      prisma.$queryRaw.mockResolvedValue([{ snapshotAt }]);
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
      });
      const cursor = Buffer.from('2026-11-08T00:00:00.000Z|post-1').toString(
        'base64url',
      );

      const result = await service.getFeed('viewer-1', { cursor });

      expect(result).toHaveProperty('snapshotAt', snapshotAt.toISOString());
      expect(prisma.circlePost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              expect.objectContaining({ createdAt: { lte: snapshotAt } }),
              expect.anything(),
            ],
          },
        }),
      );
      expect(prisma.circlePost.count).not.toHaveBeenCalled();
    });

    // 广场每行曾 include 整行 User（含 passwordHash/email）与整行 Circle，而
    // mapper 只用作者 7 列、圈子 2 列。include 必须是显式 select：既省 DB→应用
    // 的传输，也避免某个分支一次手滑就把敏感列送出去。
    it('narrows author and circle to the columns the DTO needs', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', {});

      const include = prisma.circlePost.findMany.mock.calls[0][0].include;
      expect(include.author).not.toBe(true);
      expect(include.author.select).toEqual(
        expect.objectContaining({ id: true, nickname: true, avatarUrl: true }),
      );
      for (const column of [
        'passwordHash',
        'loginSecurityCodeHash',
        'email',
        'phoneNumber',
        'wechat',
        'qq',
        'birthday',
        'inviteCode',
        'creditScore',
      ]) {
        expect(include.author.select).not.toHaveProperty(column);
      }
      expect(include.circle).not.toBe(true);
      expect(include.circle.select).toEqual(
        expect.objectContaining({ id: true, name: true }),
      );
      expect(include.circleLinks.select.circle.select).toEqual(
        expect.objectContaining({ id: true, name: true }),
      );
    });

    it('only returns posts from circles the viewer has actively joined', async () => {
      jest
        .useFakeTimers()
        .setSystemTime(new Date('2026-06-29T12:00:00Z').getTime());
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      try {
        const result = await service.getFeed('viewer-1', {});

        expect(result.items).toEqual([]);
        // M2M：可见性走关联表——某条 link 指向 viewer 是 ACTIVE 成员的圈子。
        const expectedMembershipScope = {
          circleLinks: {
            some: {
              circle: {
                deleted: false,
                members: {
                  some: { userID: 'viewer-1', status: 'ACTIVE' },
                },
              },
            },
          },
        };
        const expectedUnexpiredScope = [
          { expiresAt: { gt: new Date('2026-06-29T12:00:00.000Z') } },
          {
            expiresAt: null,
            createdAt: { gt: new Date('2026-06-28T12:00:00.000Z') },
          },
        ];
        expect(prisma.circlePost.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              status: 'ACTIVE',
              OR: expectedUnexpiredScope,
              ...expectedMembershipScope,
            }),
          }),
        );
        expect(prisma.circlePost.count).toHaveBeenCalledWith({
          where: expect.objectContaining({
            OR: expectedUnexpiredScope,
            ...expectedMembershipScope,
          }),
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps selected circle and city filters inside the viewer membership scope', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', {
        circleId: 'circle-1',
        city: '上海',
      });

      expect(prisma.circlePost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            // 圈子筛选与成员范围合并进同一个 link 条件（杜绝跨圈泄露）。
            circleLinks: {
              some: {
                circle: {
                  deleted: false,
                  members: {
                    some: { userID: 'viewer-1', status: 'ACTIVE' },
                  },
                },
                circleID: 'circle-1',
              },
            },
            cities: { has: '上海' },
          }),
        }),
      );
    });

    it('keeps saved multi-circle and multi-city filters inside the viewer membership scope', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', {
        circleIds: 'circle-1,circle-2',
        cities: '上海,杭州',
      } as any);

      expect(prisma.circlePost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            circleLinks: {
              some: {
                circle: {
                  deleted: false,
                  members: {
                    some: { userID: 'viewer-1', status: 'ACTIVE' },
                  },
                },
                circleID: { in: ['circle-1', 'circle-2'] },
              },
            },
            cities: { hasSome: ['上海', '杭州'] },
          }),
        }),
      );
    });

    it('caps comma-separated filters at 50 items to bound the IN clause', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        creditScore: 100,
        fancyNumber: false,
      });

      const manyIds = Array.from({ length: 60 }, (_, i) => `c${i}`).join(',');

      await service.getFeed('viewer-1', { circleIds: manyIds } as any);

      const where = prisma.circlePost.findMany.mock.calls[0][0].where;
      expect(where.circleLinks.some.circleID.in).toHaveLength(50);
    });

    it.each([
      ['silver', 1, 2],
      ['gold', 2, 10],
      ['diamond', 3, 50],
      ['super', 4, 1000],
    ] as const)(
      'allows the %s city boundary and rejects one above it',
      async (_tier, vipLevel, cityLimit) => {
        prisma.circlePost.findMany.mockResolvedValue([]);
        prisma.circlePost.count.mockResolvedValue(0);
        prisma.user.findUnique.mockResolvedValue({
          vipLevel,
          vipExpiresAt: null,
          creditScore: 100,
          fancyNumber: false,
        });
        const atLimit = Array.from(
          { length: cityLimit },
          (_, index) => `city-${index}`,
        );

        await expect(
          service.getFeed('viewer-1', { cities: atLimit } as any),
        ).resolves.toMatchObject({ items: [] });
        const atLimitWhere = prisma.circlePost.findMany.mock.calls[0][0].where;
        expect(atLimitWhere.cities.hasSome).toEqual(atLimit);

        await expect(
          service.getFeed('viewer-1', {
            cities: [...atLimit, 'one-too-many'],
          } as any),
        ).rejects.toMatchObject({
          response: {
            errorCode: 'CITY_FILTER_QUOTA_REACHED',
            quota: 'city-filters',
            limit: cityLimit,
            current: cityLimit + 1,
          },
        });
      },
    );

    it('blocks regular viewers after membership enforcement is enabled', async () => {
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 0,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(service.getFeed('viewer-1', {})).rejects.toMatchObject({
        response: { errorCode: 'PLAZA_MEMBERSHIP_REQUIRED' },
      });
      expect(prisma.circlePost.findMany).not.toHaveBeenCalled();
    });

    it('gives a regular viewer the gold city quota while rollout is disabled', async () => {
      programEnabled = false;
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 0,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });
      const cities = Array.from({ length: 10 }, (_, index) => `city-${index}`);

      await expect(
        service.getFeed('viewer-1', { cities } as any),
      ).resolves.toMatchObject({ items: [] });
    });

    it('normalizes city filters before applying the membership quota', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', {
        cities: [' Shanghai ', '', 'Shanghai', '  ', 'Hangzhou'],
      } as any);

      expect(
        prisma.circlePost.findMany.mock.calls[0][0].where.cities.hasSome,
      ).toEqual(['Shanghai', 'Hangzhou']);
    });

    it('blocks an expired paid viewer after enforcement is enabled', async () => {
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 3,
        vipExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(
        service.getFeed('viewer-1', {
          cities: ['Shanghai'],
        } as any),
      ).rejects.toMatchObject({
        response: {
          errorCode: 'PLAZA_MEMBERSHIP_REQUIRED',
        },
      });
      expect(prisma.circlePost.findMany).not.toHaveBeenCalled();
    });

    it('builds the same selected-circle and city query for GET and body inputs', async () => {
      // The where clause embeds new Date() (expiresAt.gt / createdAt.gt); freeze
      // time so both calls produce identical timestamps — otherwise a 1ms tick
      // between the two getFeed calls makes the toEqual flake (seen on CI).
      jest
        .useFakeTimers()
        .setSystemTime(new Date('2026-06-29T12:00:00Z').getTime());
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', {
        circleIds: 'circle-1,circle-2',
        cities: ' Shanghai,Hangzhou,Shanghai, ',
      });
      const getWhere = prisma.circlePost.findMany.mock.calls[0][0].where;

      await service.getFeed('viewer-1', {
        circleIds: ['circle-1', 'circle-2'],
        cities: [' Shanghai', 'Hangzhou', 'Shanghai', ' '],
      } as any);
      const bodyWhere = prisma.circlePost.findMany.mock.calls[1][0].where;

      expect(bodyWhere).toEqual(getWhere);
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
      jest.useRealTimers();
    });

    it('keeps the legacy single city compatible with the same quota path', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await service.getFeed('viewer-1', { city: 'Shanghai' });

      expect(prisma.circlePost.findMany.mock.calls[0][0].where.cities).toEqual({
        has: 'Shanghai',
      });
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    });

    it('uses membership level for feed interaction and signup eligibility', async () => {
      prisma.circlePost.findMany.mockResolvedValue([
        {
          id: 'post-1',
          content: 'restricted',
          images: [],
          tags: [],
          city: null,
          cities: [],
          isHorn: false,
          noteID: null,
          vipRestriction: 2,
          creditRestriction: null,
          fancyRestriction: false,
          viewCount: 0,
          signupCount: 0,
          signupVipRestriction: 2,
          signupCreditRestriction: null,
          signupFancyRestriction: false,
          createdAt: new Date('2026-07-21T00:00:00.000Z'),
          expiresAt: new Date('2026-07-23T00:00:00.000Z'),
          author: {
            id: 'author-1',
            nickname: 'Author',
            avatarUrl: null,
            avatarFrame: null,
            accountId: '1001',
          },
          circle: { id: 'circle-1', name: 'Circle' },
          circleLinks: [],
        },
      ]);
      prisma.circlePost.count.mockResolvedValue(1);
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });

      const result = await service.getFeed('viewer-1', {});

      expect(result.items[0]).toMatchObject({
        canInteract: false,
        canSignup: false,
      });
    });

    it('includes the post author display icons in feed DTOs', async () => {
      const displayIcons = [
        {
          id: 'vip-4',
          type: 'SYSTEM',
          title: 'VIP4',
          imageUrl: null,
          fallbackIconName: null,
          systemKey: 'VIP',
          systemVariant: 'VIP4',
          sortOrder: 0,
        },
      ];
      prisma.circlePost.findMany.mockResolvedValue([
        {
          id: 'post-1',
          content: 'hello',
          images: [],
          tags: [],
          city: null,
          isHorn: false,
          noteID: null,
          vipRestriction: null,
          creditRestriction: null,
          fancyRestriction: false,
          viewCount: 0,
          signupCount: 0,
          signupVipRestriction: null,
          signupCreditRestriction: null,
          signupFancyRestriction: false,
          createdAt: new Date('2026-06-29T00:00:00.000Z'),
          author: {
            id: 'author-1',
            nickname: 'Author',
            avatarUrl: null,
            avatarFrame: null,
            accountId: '1001',
            vipLevel: 3,
            vipExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
          },
          circle: { id: 'circle-1', name: 'Circle' },
        },
      ]);
      prisma.circlePost.count.mockResolvedValue(1);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(
        new Map([['author-1', displayIcons]]),
      );
      avatarFrames.resolvePublicAppearances.mockResolvedValue(
        new Map([
          [
            'author-1',
            {
              vipLevel: 3,
              avatarFrame: {
                id: 'frame-1',
                key: 'membership-diamond',
                name: 'Diamond frame',
                imageUrl: null,
              },
            },
          ],
        ]),
      );

      const result = await service.getFeed('viewer-1', {});

      expect(iconService.getDisplayIconsForUsers).toHaveBeenCalledWith(
        expect.arrayContaining(['author-1']),
      );
      expect(result.items[0].author.displayIcons).toEqual(displayIcons);
      expect(result.items[0].author.vipLevel).toBe(3);
      expect(result.items[0].author.avatarFrameAppearance).toEqual({
        id: 'frame-1',
        key: 'membership-diamond',
        name: 'Diamond frame',
        imageUrl: null,
      });
      expect(avatarFrames.resolvePublicAppearances).toHaveBeenCalledTimes(1);
      expect(avatarFrames.resolvePublicAppearances).toHaveBeenCalledWith([
        'author-1',
      ]);
      // 作者的稳定会员外观也随 feed 下发,客户端无需复刻档位规则即可渲染钻石身份。
      expect(result.items[0].author.membership).toMatchObject({
        effectiveLevel: 3,
        key: 'diamond',
      });
    });

    it('maps an expired author to the regular membership appearance in the feed', async () => {
      prisma.circlePost.findMany.mockResolvedValue([
        {
          id: 'post-1',
          content: 'hello',
          type: 'ACTIVITY',
          circleID: 'circle-1',
          city: null,
          cities: [],
          isHorn: false,
          noteID: null,
          vipRestriction: null,
          creditRestriction: null,
          fancyRestriction: false,
          viewCount: 0,
          signupCount: 0,
          signupVipRestriction: null,
          signupCreditRestriction: null,
          signupFancyRestriction: false,
          createdAt: new Date('2026-06-29T00:00:00.000Z'),
          author: {
            id: 'author-1',
            nickname: 'Author',
            avatarUrl: null,
            avatarFrame: null,
            accountId: '1001',
            // 存储档位是钻石(3),但已过期 → 有效档位降为 0(普通),外观应随之为 regular。
            vipLevel: 3,
            vipExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
          },
          circle: { id: 'circle-1', name: 'Circle' },
        },
      ]);
      prisma.circlePost.count.mockResolvedValue(1);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());

      const result = await service.getFeed('viewer-1', {});

      expect(result.items[0].author.vipLevel).toBe(0);
      expect(result.items[0].author.membership).toMatchObject({
        effectiveLevel: 0,
        key: 'regular',
      });
    });

    it('keyset mode (cursor): no skip, no count(), fetches limit+1 with the tuple predicate', async () => {
      const b64url = (createdAt: Date, id: string) =>
        Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString(
          'base64url',
        );
      const makeRow = (id: string, createdAt: Date) => ({
        id,
        content: `c-${id}`,
        images: [],
        tags: [],
        city: null,
        isHorn: false,
        noteID: null,
        vipRestriction: null,
        creditRestriction: null,
        fancyRestriction: false,
        viewCount: 0,
        signupCount: 0,
        signupVipRestriction: null,
        signupCreditRestriction: null,
        signupFancyRestriction: false,
        createdAt,
        author: {
          id: 'author-1',
          nickname: 'A',
          avatarUrl: null,
          avatarFrame: null,
          accountId: '1001',
        },
        circle: { id: 'circle-1', name: 'Circle' },
      });
      // limit=2 → return 3 rows so the extra row signals a next page.
      prisma.circlePost.findMany.mockResolvedValue([
        makeRow('p3', new Date('2026-06-03T00:00:00.000Z')),
        makeRow('p2', new Date('2026-06-02T00:00:00.000Z')),
        makeRow('p1', new Date('2026-06-01T00:00:00.000Z')),
      ]);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());

      const result = await service.getFeed('viewer-1', {
        limit: 2,
        cursor: b64url(new Date('2026-06-04T00:00:00.000Z'), 'p4'),
      });

      // No count() runs on the keyset path.
      expect(prisma.circlePost.count).not.toHaveBeenCalled();
      const args = prisma.circlePost.findMany.mock.calls[0][0];
      expect(args.take).toBe(3); // limit + 1
      expect(args.skip).toBeUndefined();
      // Keyset predicate is ANDed onto the membership/visibility base filter.
      expect(Array.isArray(args.where.AND)).toBe(true);

      expect(result.items).toHaveLength(2);
      expect(result.total).toBeNull();
      expect(result.hasMore).toBe(true);
      expect(result.nextCursor).toBe(
        b64url(new Date('2026-06-02T00:00:00.000Z'), 'p2'),
      );
    });

    it('rejects a malformed cursor before touching the DB', async () => {
      await expect(
        service.getFeed('viewer-1', { cursor: 'not a valid cursor' }),
      ).rejects.toThrow(/cursor/i);
      expect(prisma.circlePost.findMany).not.toHaveBeenCalled();
    });
  });

  describe('attached note cards', () => {
    const feedPost = (id: string, noteID: string | null) => ({
      id,
      content: `post ${id}`,
      images: [],
      tags: [],
      city: null,
      cities: [],
      isHorn: false,
      noteID,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      createdAt: new Date('2026-11-15T00:00:00.000Z'),
      expiresAt: new Date('2026-11-16T00:00:00.000Z'),
      author: {
        id: 'author-1',
        nickname: 'Author',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: 'circle-1', name: 'Circle' },
      circleLinks: [],
    });
    const card = (
      noteId: string,
      publicationStatus: 'ACTIVE' | 'UNLISTED' | 'DELETED',
    ) => ({
      noteId,
      ownerId: 'author-1',
      title: `title ${noteId}`,
      contentPreview: publicationStatus === 'ACTIVE' ? 'preview' : null,
      coverUrl:
        publicationStatus === 'ACTIVE' ? 'https://signed/notes/c.jpg' : null,
      previewUrls:
        publicationStatus === 'ACTIVE' ? ['https://signed/notes/p.jpg'] : [],
      imageCount: publicationStatus === 'ACTIVE' ? 1 : 0,
      videoCount: 0,
      showcaseCount: 0,
      hasText: publicationStatus === 'ACTIVE',
      hasLocation: false,
      workStatus: publicationStatus === 'ACTIVE' ? 'WORKING' : null,
      publicationStatus,
    });

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
    });

    it('puts the note card on feed posts: active, deleted, missing and none', async () => {
      prisma.circlePost.findMany.mockResolvedValue([
        feedPost('p-active', 'note-active'),
        feedPost('p-deleted', 'note-deleted'),
        feedPost('p-missing', 'note-gone'),
        feedPost('p-plain', null),
      ]);
      prisma.circlePost.count.mockResolvedValue(4);
      // 'note-gone' 已被永久删除：投影里没有它。
      notes.projectPlazaNoteCards.mockResolvedValue(
        new Map([
          ['note-active', card('note-active', 'ACTIVE')],
          ['note-deleted', card('note-deleted', 'DELETED')],
        ]),
      );

      const { items } = await service.getFeed('viewer-1', {});

      expect(items.map((item) => [item.id, item.noteId])).toEqual([
        ['p-active', 'note-active'],
        ['p-deleted', 'note-deleted'],
        ['p-missing', 'note-gone'],
        ['p-plain', null],
      ]);
      expect(items[0].noteCard).toEqual(card('note-active', 'ACTIVE'));
      expect(items[1].noteCard).toMatchObject({
        noteId: 'note-deleted',
        title: 'title note-deleted',
        publicationStatus: 'DELETED',
        coverUrl: null,
        previewUrls: [],
      });
      expect(items[2].noteCard).toBeNull();
      expect(items[3].noteCard).toBeNull();
    });

    it('loads every note card on a feed page with one batched projection', async () => {
      prisma.circlePost.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, index) =>
          feedPost(`p-${index}`, index === 2 ? null : `note-${index}`),
        ),
      );
      prisma.circlePost.count.mockResolvedValue(5);

      await service.getFeed('viewer-1', {});

      expect(notes.projectPlazaNoteCards).toHaveBeenCalledTimes(1);
      expect(notes.projectPlazaNoteCards).toHaveBeenCalledWith([
        'note-0',
        'note-1',
        'note-3',
        'note-4',
      ]);
      expect(prisma.note.findFirst).not.toHaveBeenCalled();
    });

    it('puts the note card on the post detail', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(
        feedPost('p-1', 'note-unlisted'),
      );
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      notes.projectPlazaNoteCards.mockResolvedValue(
        new Map([['note-unlisted', card('note-unlisted', 'UNLISTED')]]),
      );

      const result = await service.getPost('viewer-1', 'p-1');

      expect(notes.projectPlazaNoteCards).toHaveBeenCalledWith([
        'note-unlisted',
      ]);
      expect(result.noteCard).toMatchObject({
        noteId: 'note-unlisted',
        publicationStatus: 'UNLISTED',
      });
    });

    it("puts the note card on the author's own post detail", async () => {
      prisma.circlePost.findFirst.mockResolvedValue(
        feedPost('p-1', 'note-active'),
      );
      notes.projectPlazaNoteCards.mockResolvedValue(
        new Map([['note-active', card('note-active', 'ACTIVE')]]),
      );

      const result = await service.getMyPost('author-1', 'p-1');

      expect(result.noteCard).toEqual(card('note-active', 'ACTIVE'));
    });

    describe('createPost note validation', () => {
      // 一张假的 Note 表：按 createPost 的 where 逐字段过滤，验的是查询条件本身。
      const noteTable = [
        {
          id: 'mine-active',
          ownerID: 'user-1',
          status: 'ACTIVE',
          available: true,
        },
        {
          id: 'mine-unlisted',
          ownerID: 'user-1',
          status: 'UNLISTED',
          available: true,
        },
        {
          id: 'mine-deleted',
          ownerID: 'user-1',
          status: 'DELETED',
          available: true,
        },
        {
          id: 'mine-hidden',
          ownerID: 'user-1',
          status: 'ACTIVE',
          available: false,
        },
        {
          id: 'theirs-active',
          ownerID: 'user-2',
          status: 'ACTIVE',
          available: true,
        },
      ];

      beforeEach(() => {
        prisma.circleMember.findMany.mockResolvedValue([
          {
            circleID: 'circle-1',
            id: 'member-1',
            status: 'ACTIVE',
            role: 'MEMBER',
            circle: { id: 'circle-1', deleted: false, memberCanPost: true },
          },
        ]);
        prisma.note.findFirst.mockImplementation(
          async ({ where }: { where: Record<string, unknown> }) =>
            noteTable.find((note) =>
              Object.entries(where).every(
                ([field, value]) => note[field as keyof typeof note] === value,
              ),
            ) ?? null,
        );
      });

      it("only accepts the author's own ACTIVE, available note", async () => {
        await expect(
          service.createPost('user-1', {
            circleId: 'circle-1',
            content: 'hello plaza',
            noteId: 'mine-unlisted',
          }),
        ).rejects.toThrow(BadRequestException);

        expect(prisma.note.findFirst).toHaveBeenCalledWith({
          where: {
            id: 'mine-unlisted',
            ownerID: 'user-1',
            available: true,
            status: 'ACTIVE',
          },
          select: { id: true },
        });
      });

      it.each([
        ['an UNLISTED (下架) note', 'mine-unlisted'],
        ['a DELETED (回收站) note', 'mine-deleted'],
        ['a hidden note', 'mine-hidden'],
        ["another user's note", 'theirs-active'],
      ])(
        'rejects %s with PLAZA note-invalid before writing',
        async (_label, noteId) => {
          await expect(
            service.createPost('user-1', {
              circleId: 'circle-1',
              content: 'hello plaza',
              noteId,
            }),
          ).rejects.toMatchObject({
            status: 400,
            response: expect.objectContaining({
              errorCode: PlazaErrorCode.NoteInvalid,
            }),
          });
          expect(prisma.$transaction).not.toHaveBeenCalled();
          expect(notes.projectPlazaNoteCards).not.toHaveBeenCalled();
        },
      );

      it('returns the note card of an accepted note on the created post', async () => {
        prisma.user.findUnique.mockResolvedValue({
          vipLevel: 1,
          vipExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
        });
        prisma.circlePost.create.mockResolvedValue(
          feedPost('p-new', 'mine-active'),
        );
        notes.projectPlazaNoteCards.mockResolvedValue(
          new Map([['mine-active', card('mine-active', 'ACTIVE')]]),
        );

        const result = await service.createPost('user-1', {
          circleId: 'circle-1',
          content: 'hello plaza',
          noteId: 'mine-active',
        });

        expect(prisma.circlePost.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ noteID: 'mine-active' }),
          }),
        );
        expect(notes.projectPlazaNoteCards).toHaveBeenCalledWith([
          'mine-active',
        ]);
        expect(result.noteCard).toEqual(card('mine-active', 'ACTIVE'));
      });
    });
  });

  it('rejects creating a post with a note owned by another user', async () => {
    prisma.circleMember.findMany.mockResolvedValue([
      {
        circleID: 'circle-1',
        id: 'member-1',
        status: 'ACTIVE',
        role: 'MEMBER',
        circle: { id: 'circle-1', deleted: false, memberCanPost: true },
      },
    ]);
    prisma.note.findFirst.mockResolvedValue(null);

    await expect(
      service.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hello plaza',
        noteId: 'note-1',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects a post with off-origin images when MinIO is configured', async () => {
    const guarded = new CirclePlazaService(
      prisma as any,
      {
        get: jest.fn(() => 'http://10.0.0.195:9000'),
      } as any,
      realtime as any,
      notificationService as any,
      iconService as any,
      new MembershipPolicyService(prisma as any),
      avatarFrames as any,
      notes as any,
      uploadIntent as any,
    );
    prisma.circleMember.findMany.mockResolvedValue([
      {
        circleID: 'circle-1',
        id: 'member-1',
        status: 'ACTIVE',
        role: 'MEMBER',
        circle: { id: 'circle-1', deleted: false, memberCanPost: true },
      },
    ]);

    await expect(
      guarded.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hello plaza',
        images: ['https://evil.example.com/track.gif'],
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('persists a bounded post expiry duration and preserves video separately from images', async () => {
    jest
      .useFakeTimers()
      .setSystemTime(new Date('2026-06-29T12:00:00Z').getTime());
    prisma.circleMember.findMany.mockResolvedValue([
      {
        circleID: 'circle-1',
        id: 'member-1',
        status: 'ACTIVE',
        role: 'MEMBER',
        circle: { id: 'circle-1', deleted: false, memberCanPost: true },
      },
    ]);
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 1,
      vipExpiresAt: null,
    });
    const videoService = new CirclePlazaService(
      prisma as unknown as PrismaService,
      {
        get: (key: string) =>
          key === 'OBJECT_STORAGE_DELIVERY_URL'
            ? 'https://media.example.test'
            : undefined,
      } as ConfigService,
      realtime as unknown as RealtimeService,
      notificationService as unknown as NotificationService,
      iconService as unknown as IconService,
      {
        resolveEntitlement: jest.fn().mockResolvedValue({ level: 1 }),
      } as unknown as MembershipPolicyService,
      avatarFrames as unknown as AvatarFrameService,
      notes as unknown as NoteService,
      uploadIntent as unknown as UploadIntentService,
    );
    const videos = [
      'https://media.example.test/posts/user-1/7f64c3a6-13ea-4dc8-9fa2-a651898d49fe.mp4',
    ];
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-1',
      content: 'hello plaza',
      images: [],
      videos,
      tags: [],
      city: null,
      isHorn: false,
      noteID: null,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      author: {
        id: 'user-1',
        nickname: 'Host',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: 'circle-1', name: 'Board games' },
      createdAt: new Date('2026-06-29T12:00:00Z'),
      expiresAt: new Date('2026-07-02T12:00:00Z'),
    });
    prisma.circle.update.mockResolvedValue({});

    const input = {
      circleId: 'circle-1',
      content: 'hello plaza',
      expiresInHours: 72,
      videos,
    };
    const result = await videoService.createPost('user-1', input);

    expect(uploadIntent.claim).toHaveBeenCalledWith(
      prisma,
      'user-1',
      'PLAZA_POST',
      videos,
    );
    expect(prisma.user.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      uploadIntent.claim.mock.invocationCallOrder[0],
    );
    expect(uploadIntent.claim.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.circlePost.create.mock.invocationCallOrder[0],
    );

    expect(prisma.circlePost.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: new Date('2026-07-02T12:00:00.000Z'),
          videos,
        }),
      }),
    );
    expect(result).toMatchObject({ images: [], videos });
    expect(result.expiresAt).toBe('2026-07-02T12:00:00.000Z');

    prisma.circlePost.create.mockClear();
    uploadIntent.claim.mockRejectedValueOnce(new Error('claim failed'));
    await expect(videoService.createPost('user-1', input)).rejects.toThrow(
      'claim failed',
    );
    expect(prisma.circlePost.create).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('stores legacy zero VIP restrictions as no restriction', async () => {
    prisma.circleMember.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.select?.userID
          ? []
          : [
              {
                circleID: 'circle-1',
                id: 'member-1',
                status: 'ACTIVE',
                role: 'MEMBER',
                circle: {
                  id: 'circle-1',
                  deleted: false,
                  memberCanPost: true,
                },
              },
            ],
      ),
    );
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-1',
      content: 'hello plaza',
      images: [],
      tags: [],
      city: null,
      cities: [],
      isHorn: false,
      noteID: null,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      author: {
        id: 'user-1',
        nickname: 'Host',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: 'circle-1', name: 'Board games' },
      circleLinks: [],
      createdAt: new Date('2026-07-21T12:00:00.000Z'),
      expiresAt: new Date('2026-07-22T12:00:00.000Z'),
    });

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hello plaza',
      vipRestriction: 0,
      signupVipRestriction: 0,
    });

    expect(prisma.circlePost.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          vipRestriction: null,
          signupVipRestriction: null,
        }),
      }),
    );
  });

  it.each(['vipRestriction', 'signupVipRestriction'] as const)(
    'rejects %s above the author effective membership',
    async (restriction) => {
      prisma.circleMember.findMany.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.userID
            ? []
            : [
                {
                  circleID: 'circle-1',
                  status: 'ACTIVE',
                  role: 'MEMBER',
                  circle: { deleted: false, memberCanPost: true },
                },
              ],
        ),
      );
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 2,
        vipExpiresAt: null,
      });

      await expect(
        service.createPost('user-1', {
          circleId: 'circle-1',
          content: 'hello plaza',
          [restriction]: 3,
        }),
      ).rejects.toMatchObject({
        response: {
          errorCode: 'PLAZA_VIP_RESTRICTION_EXCEEDS_AUTHOR',
          limit: 2,
        },
      });
      expect(prisma.circlePost.create).not.toHaveBeenCalled();
    },
  );

  it('rejects an expired post author as a non-member before any write', async () => {
    prisma.circleMember.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.select?.userID
          ? []
          : [
              {
                circleID: 'circle-1',
                status: 'ACTIVE',
                role: 'MEMBER',
                circle: { deleted: false, memberCanPost: true },
              },
            ],
      ),
    );
    // Level 3 but expired → effective level 0. The Plaza read paths forbid
    // level 0, so publishing must be rejected up front (even with the VIP
    // restriction omitted) rather than creating a post the author cannot see.
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 3,
      vipExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
    });

    await expect(
      service.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hello plaza',
      }),
    ).rejects.toMatchObject({
      response: { errorCode: 'PLAZA_MEMBERSHIP_REQUIRED' },
    });
    expect(uploadIntent.claim).not.toHaveBeenCalled();
    expect(prisma.circlePost.create).not.toHaveBeenCalled();
    expect(realtime.broadcastCirclePlazaUpdated).not.toHaveBeenCalled();
  });

  it('rejects a regular (never-VIP) post author before any write', async () => {
    prisma.circleMember.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.select?.userID
          ? []
          : [
              {
                circleID: 'circle-1',
                status: 'ACTIVE',
                role: 'MEMBER',
                circle: { deleted: false, memberCanPost: true },
              },
            ],
      ),
    );
    // Regular level-0 author with the VIP restriction omitted: 0 > 0 is false,
    // so the restriction check would pass — the up-front level gate must reject.
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 0,
      vipExpiresAt: null,
    });

    await expect(
      service.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hello plaza',
      }),
    ).rejects.toMatchObject({
      response: { errorCode: 'PLAZA_MEMBERSHIP_REQUIRED' },
    });
    expect(prisma.circlePost.create).not.toHaveBeenCalled();
    expect(realtime.broadcastCirclePlazaUpdated).not.toHaveBeenCalled();
  });

  const flushPublishPoke = () =>
    new Promise((resolve) => setImmediate(resolve));

  const mockPublishableAuthor = (
    recipients: string[],
    circleIds: string[] = ['circle-1'],
  ) => {
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 1,
      vipExpiresAt: null,
    });
    // 发帖成员校验用 include，取收件人用 select.userID —— 按参数分流，不依赖调用顺序。
    prisma.circleMember.findMany.mockImplementation((args: any) =>
      Promise.resolve(
        args?.select?.userID
          ? recipients.map((userID) => ({ userID }))
          : circleIds.map((circleID) => ({
              circleID,
              id: `member-of-${circleID}`,
              status: 'ACTIVE',
              role: 'MEMBER',
              circle: { id: circleID, deleted: false, memberCanPost: true },
            })),
      ),
    );
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-1',
      authorID: 'user-1',
      content: 'hi',
      images: [],
      tags: [],
      city: null,
      cities: [],
      isHorn: false,
      noteID: null,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      author: {
        id: 'user-1',
        nickname: 'Host',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: circleIds[0], name: 'Board games' },
      circleLinks: [],
      createdAt: new Date('2026-06-29T12:00:00Z'),
      expiresAt: new Date('2026-06-30T12:00:00Z'),
    });
  };

  // 几千人发帖时不能每条都通知：发帖只点亮 tab 红点，不写通知、不进推送 outbox。
  it('publishes without writing a notification and pokes the other active members', async () => {
    mockPublishableAuthor(['member-2', 'member-3']);

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
    });
    await flushPublishPoke();

    expect(realtime.broadcastNotificationCreated).not.toHaveBeenCalled();
    expect(realtime.claimCirclePlazaPokes).toHaveBeenCalledWith(['circle-1']);
    expect(realtime.broadcastCirclePlazaUpdated.mock.calls).toEqual([
      ['member-2', '2026-06-29T12:00:00.000Z'],
      ['member-3', '2026-06-29T12:00:00.000Z'],
    ]);
  });

  it('skips the member query while every target circle is inside its poke window', async () => {
    mockPublishableAuthor(['member-2']);
    realtime.claimCirclePlazaPokes.mockResolvedValue([]);

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
    });
    await flushPublishPoke();

    expect(prisma.circleMember.groupBy).not.toHaveBeenCalled();
    expect(realtime.broadcastCirclePlazaUpdated).not.toHaveBeenCalled();
  });

  it('pokes only the circles whose window it claimed', async () => {
    mockPublishableAuthor(['member-2'], ['circle-1', 'circle-2']);
    realtime.claimCirclePlazaPokes.mockResolvedValue(['circle-2']);

    await service.createPost('user-1', {
      circleIds: ['circle-1', 'circle-2'],
      content: 'hi',
    });
    await flushPublishPoke();

    expect(prisma.circleMember.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ circleID: { in: ['circle-2'] } }),
      }),
    );
  });

  it('keeps legacy acknowledgement bounded by the database clock', async () => {
    prisma.user.findUnique.mockResolvedValue({
      circlePlazaSeenAt: new Date('2026-11-09T00:00:00.000Z'),
    });
    prisma.circlePost.findFirst.mockResolvedValue(null);
    await service.markPlazaSeen('user-1');
    const [parts, watermark] = prisma.$executeRaw.mock.calls[0];
    expect(watermark).toBeNull();
    expect(parts.join('?')).toMatch(/COALESCE[\s\S]*CURRENT_TIMESTAMP/);
    expect(realtime.broadcastCirclePlazaSeen).toHaveBeenCalledWith(
      'user-1',
      false,
      '2026-11-09T00:00:10.000Z',
    );
  });

  // User.updatedAt 是资料/会员缓存的版本号，打开一次列表不该让它前进。
  it.each([true, false])(
    'advances only to the bounded watermark and returns actual hasUpdate=%s',
    async (hasUpdate) => {
      const snapshotAt = '2026-11-09T00:00:00.123Z';
      prisma.$executeRaw.mockResolvedValue(1);
      const persistedSeenAt = hasUpdate
        ? snapshotAt
        : '2026-11-09T00:00:05.000Z';
      prisma.user.findUnique.mockResolvedValue({
        circlePlazaSeenAt: new Date(persistedSeenAt),
      });
      prisma.circlePost.findFirst.mockResolvedValue(
        hasUpdate
          ? {
              id: 'newer-post',
              createdAt: new Date('2026-11-09T00:00:02.000Z'),
            }
          : null,
      );

      await expect(
        service.markPlazaSeen('user-1', snapshotAt),
      ).resolves.toEqual({ hasUpdate, changedAt: '2026-11-09T00:00:10.000Z' });

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const [parts, watermark, userId] = prisma.$executeRaw.mock.calls[0];
      const sql = parts.join('?');
      expect(sql).toMatch(
        /GREATEST\s*\(\s*"circlePlazaSeenAt"\s*,\s*LEAST\s*\(/i,
      );
      expect(sql).toMatch(/CURRENT_TIMESTAMP/i);
      expect(sql).not.toMatch(/updatedAt/);
      expect(watermark).toEqual(new Date(snapshotAt));
      expect(userId).toBe('user-1');
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(prisma.circlePost.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: {
              gt: new Date(persistedSeenAt),
              lte: new Date('2026-11-09T00:00:10.000Z'),
            },
          }),
          select: { id: true },
        }),
      );
      expect(realtime.broadcastCirclePlazaSeen).toHaveBeenCalledWith(
        'user-1',
        hasUpdate,
        '2026-11-09T00:00:10.000Z',
      );
    },
  );

  it('does not fail a committed post when the plaza poke fails', async () => {
    mockPublishableAuthor(['member-2']);
    realtime.broadcastCirclePlazaUpdated.mockImplementation(() => {
      throw new Error('realtime unavailable');
    });
    const warn = jest
      .spyOn(
        (service as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    await expect(
      service.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hi',
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'post-1' }));
    await flushPublishPoke();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('circle plaza poke failed'),
    );
  });

  it('does not fail a committed post when optional appearance projection fails', async () => {
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 1,
      vipExpiresAt: null,
    });
    prisma.circleMember.findMany.mockImplementation((args: any) => {
      if (args?.select?.userID) return Promise.resolve([]);
      return Promise.resolve([
        {
          circleID: 'circle-1',
          id: 'member-1',
          status: 'ACTIVE',
          role: 'MEMBER',
          circle: { id: 'circle-1', deleted: false, memberCanPost: true },
        },
      ]);
    });
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-appearance-fallback',
      authorID: 'user-1',
      content: 'hi',
      images: [],
      tags: [],
      city: null,
      cities: [],
      isHorn: false,
      noteID: null,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      author: {
        id: 'user-1',
        nickname: 'Host',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: 'circle-1', name: 'Board games' },
      circleLinks: [],
      createdAt: new Date('2026-06-29T12:00:00Z'),
      expiresAt: new Date('2026-06-30T12:00:00Z'),
    });
    avatarFrames.resolvePublicAppearances.mockRejectedValue(
      new Error('appearance unavailable'),
    );

    await expect(
      service.createPost('user-1', {
        circleId: 'circle-1',
        content: 'hi',
      }),
    ).resolves.toEqual(
      expect.objectContaining({ id: 'post-appearance-fallback' }),
    );
    expect(prisma.circlePost.create).toHaveBeenCalledTimes(1);
  });

  it('finds the members to poke with a capped groupBy that leaves out the author', async () => {
    mockPublishableAuthor(['member-2']);

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
    });
    await flushPublishPoke();

    // 必须是 groupBy:Prisma 对 distinct + take 不生成 LIMIT(在内存里截断),
    // 50 个圈子 × 3000 人会整批读回来;groupBy 编译成 GROUP BY ... LIMIT。
    expect(prisma.circleMember.groupBy).toHaveBeenCalledWith({
      by: ['userID'],
      where: {
        circleID: { in: ['circle-1'] },
        status: 'ACTIVE',
        userID: { not: 'user-1' },
      },
      orderBy: { userID: 'asc' },
      take: 5001,
    });
    expect(prisma.circleMember.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ distinct: expect.anything() }),
    );
  });

  it('caps the poke fan-out deterministically and logs overflow', async () => {
    const members = Array.from(
      { length: 5001 },
      (_, index) => `member-${String(index + 1).padStart(4, '0')}`,
    );
    mockPublishableAuthor(members);
    const warn = jest
      .spyOn(
        (service as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
    });
    await flushPublishPoke();

    const poked = realtime.broadcastCirclePlazaUpdated.mock.calls;
    expect(poked).toHaveLength(5000);
    expect(poked[0]).toEqual(['member-0001', '2026-06-29T12:00:00.000Z']);
    expect(poked[4999]).toEqual(['member-5000', '2026-06-29T12:00:00.000Z']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('eligible>5000'));
  });

  it('defaults to a 6h expiry when expiresInHours is omitted', async () => {
    jest
      .useFakeTimers()
      .setSystemTime(new Date('2026-06-29T12:00:00Z').getTime());
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 1,
      vipExpiresAt: null,
    });
    prisma.circleMember.findMany.mockResolvedValue([
      {
        circleID: 'circle-1',
        id: 'member-1',
        status: 'ACTIVE',
        role: 'MEMBER',
        circle: { id: 'circle-1', deleted: false, memberCanPost: true },
      },
    ]);
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-1',
      content: 'hi',
      images: [],
      tags: [],
      city: null,
      isHorn: false,
      noteID: null,
      vipRestriction: null,
      creditRestriction: null,
      fancyRestriction: false,
      viewCount: 0,
      signupCount: 0,
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      author: {
        id: 'user-1',
        nickname: 'Host',
        avatarUrl: null,
        avatarFrame: null,
        accountId: '1001',
      },
      circle: { id: 'circle-1', name: 'Board games' },
      createdAt: new Date('2026-06-29T12:00:00Z'),
      expiresAt: new Date('2026-06-29T18:00:00Z'),
    });
    prisma.circle.update.mockResolvedValue({});

    await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
    });

    expect(prisma.circlePost.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          // 6h after the mocked "now"
          expiresAt: new Date('2026-06-29T18:00:00.000Z'),
        }),
      }),
    );
    jest.useRealTimers();
  });

  it('stores the never-expires marker when the author opts out of auto-ending', async () => {
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 1,
      vipExpiresAt: null,
    });
    prisma.circleMember.findMany.mockResolvedValue([
      {
        circleID: 'circle-1',
        id: 'member-1',
        status: 'ACTIVE',
        role: 'MEMBER',
        circle: { id: 'circle-1', deleted: false, memberCanPost: true },
      },
    ]);
    prisma.circlePost.create.mockResolvedValue({
      id: 'post-1',
      content: 'hi',
      images: [],
      tags: [],
      author: { id: 'user-1', nickname: 'Host', accountId: '1001' },
      circle: { id: 'circle-1', name: 'Board games' },
      createdAt: new Date('2026-06-29T12:00:00Z'),
      expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
    });
    prisma.circle.update.mockResolvedValue({});

    const created = await service.createPost('user-1', {
      circleId: 'circle-1',
      content: 'hi',
      neverExpires: true,
    });

    expect(prisma.circlePost.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
        }),
      }),
    );
    // 已装机的 App 按字符串日期解析，不能收到 null。
    expect(Date.parse(created.expiresAt)).toBeGreaterThan(
      new Date('9000-01-01').getTime(),
    );
  });

  it('accepts a 6h expiry and rejects values below 6h', async () => {
    const accepted = await validate(
      plainToInstance(CreatePlazaPostDto, { content: 'hi', expiresInHours: 6 }),
    );
    const rejected = await validate(
      plainToInstance(CreatePlazaPostDto, { content: 'hi', expiresInHours: 5 }),
    );

    expect(accepted).toHaveLength(0);
    expect(rejected.some((error) => error.property === 'expiresInHours')).toBe(
      true,
    );
  });

  describe('signupForPost', () => {
    const activePost = {
      id: 'post-1',
      authorID: 'author-1',
      circleID: 'circle-1',
      content: 'hi',
      signupVipRestriction: null,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      circleLinks: [{ id: 'link-1' }],
    };
    const eligibleViewer = {
      vipLevel: 9,
      creditScore: 100,
      fancyNumber: true,
    };

    it('creates signup, increments count, and refreshes only the author badge', async () => {
      const notification = {
        id: 'notification-1',
        type: 'CIRCLE_POST_SIGNUP_CREATED',
      };
      prisma.circlePost.findFirst.mockResolvedValue(activePost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue(eligibleViewer);
      prisma.circlePostSignup.create.mockResolvedValue({ id: 's-1' });
      prisma.circlePost.updateManyAndReturn.mockResolvedValue([
        { signupCount: 3 },
      ]);
      notificationService.createCirclePostSignupNotification.mockResolvedValue(
        notification,
      );

      const result = await service.signupForPost('user-2', 'post-1');

      expect(result).toEqual({ signed: true, signupCount: 3 });
      expect(realtime.broadcastSignupUnread).toHaveBeenCalledTimes(1);
      expect(realtime.broadcastSignupUnread).toHaveBeenCalledWith('author-1');
      expect(
        notificationService.createCirclePostSignupNotification,
      ).toHaveBeenCalledWith({
        toUserId: 'author-1',
        fromUserId: 'user-2',
        postId: 'post-1',
      });
      expect(realtime.broadcastNotificationCreated).toHaveBeenCalledWith(
        'author-1',
        notification,
      );
    });

    it('reads visibility once and counts with a conditional increment in one read-committed transaction', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(activePost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue(eligibleViewer);
      prisma.circlePostSignup.create.mockResolvedValue({ id: 's-1' });
      prisma.circlePost.updateManyAndReturn.mockResolvedValue([
        { signupCount: 3 },
      ]);

      const result = await service.signupForPost('user-2', 'post-1');

      expect(result).toEqual({ signed: true, signupCount: 3 });
      // 热门帖并发报名不再互相 40001:读已提交 + 行锁排队,没有重试。
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'ReadCommitted',
      });
      expect(prisma.circlePost.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.circlePostSignup.create).toHaveBeenCalledWith({
        data: { postID: 'post-1', userID: 'user-2' },
      });
      // 计数自增带着帖子状态条件:行锁等到之后按最新版本重判。
      expect(prisma.circlePost.update).not.toHaveBeenCalled();
      expect(prisma.circlePost.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          status: 'ACTIVE',
          OR: [
            { expiresAt: { gt: expect.any(Date) } },
            {
              expiresAt: null,
              createdAt: { gt: expect.any(Date) },
            },
          ],
          id: 'post-1',
        },
        data: { signupCount: { increment: 1 } },
        select: { signupCount: true },
      });
    });

    it('rejects with 404 when the post stops being active before the counter update commits', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(activePost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue(eligibleViewer);
      prisma.circlePostSignup.create.mockResolvedValue({ id: 's-1' });
      // 条件自增落空 = 帖子在报名途中被删除/结束/过期;抛错让整笔(含报名行)回滚。
      prisma.circlePost.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.signupForPost('user-2', 'post-1'),
      ).rejects.toMatchObject({
        response: { errorCode: PlazaErrorCode.PostNotFound },
      });
      expect(realtime.broadcastSignupUnread).not.toHaveBeenCalled();
      expect(
        notificationService.createCirclePostSignupNotification,
      ).not.toHaveBeenCalled();
    });

    it('rejects a new signup without an active linked-circle membership', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        ...activePost,
        circleLinks: [],
      });
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);

      await expect(
        service.signupForPost('user-2', 'post-1'),
      ).rejects.toMatchObject({
        response: { errorCode: PlazaErrorCode.PostNotFound },
      });

      expect(prisma.circlePost.findFirst).toHaveBeenCalledWith({
        where: {
          status: 'ACTIVE',
          OR: [
            { expiresAt: { gt: expect.any(Date) } },
            {
              expiresAt: null,
              createdAt: { gt: expect.any(Date) },
            },
          ],
          id: 'post-1',
          circleLinks: { some: { circle: { deleted: false } } },
        },
        select: expect.objectContaining({
          circleLinks: {
            where: {
              circle: {
                deleted: false,
                members: {
                  some: { userID: 'user-2', status: 'ACTIVE' },
                },
              },
            },
            select: { id: true },
            take: 1,
          },
        }),
      });
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
    });

    it('is idempotent when already signed up after membership loss', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        ...activePost,
        signupCount: 5,
        circleLinks: [],
      });
      prisma.circlePostSignup.findUnique.mockResolvedValue({ id: 's-1' });

      const result = await service.signupForPost('user-2', 'post-1');

      expect(result).toEqual({ signed: true, signupCount: 5 });
      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
      expect(prisma.circlePost.updateManyAndReturn).not.toHaveBeenCalled();
      expect(realtime.broadcastSignupUnread).not.toHaveBeenCalled();
    });

    it('is idempotent when concurrent signup hits the P2002 unique constraint', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(activePost);
      // Pre-check passes: the racing request has not committed yet.
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue(eligibleViewer);
      // Inside the transaction the unique constraint fires for the loser.
      prisma.circlePostSignup.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );
      // Re-read of the current count after the constraint violation.
      prisma.circlePost.findUnique.mockResolvedValue({ signupCount: 7 });

      const result = await service.signupForPost('user-2', 'post-1');

      expect(result).toEqual({ signed: true, signupCount: 7 });
      expect(prisma.circlePost.findUnique).toHaveBeenCalledWith({
        where: { id: 'post-1' },
        select: { signupCount: true },
      });
    });

    it('rejects an author signing up to their own post', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(activePost);

      await expect(service.signupForPost('author-1', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );

      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
      expect(realtime.broadcastSignupUnread).not.toHaveBeenCalled();
    });
  });

  describe('signup management', () => {
    it('lists my posts with per-post unread signup counts', async () => {
      prisma.circlePost.findMany.mockResolvedValue([
        {
          id: 'post-1',
          circleID: 'circle-1',
          content: 'Hiking this weekend, who is in?',
          images: ['img-1'],
          signupCount: 5,
          status: 'ACTIVE',
          createdAt: new Date('2026-06-06T00:00:00Z'),
        },
      ]);
      prisma.circlePost.count.mockResolvedValue(1);
      prisma.circlePostSignup.groupBy.mockResolvedValue([
        { postID: 'post-1', _count: { _all: 2 } },
      ]);

      const result = await service.listMyPosts('author-1', 1);

      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 'post-1',
          signupCount: 5,
          unreadSignupCount: 2,
          firstImage: 'img-1',
        }),
      );
      expect(result.total).toBe(1);
    });

    it('keeps ended posts that still need collaboration recognition in signup management', async () => {
      prisma.circlePost.findMany.mockResolvedValue([]);
      prisma.circlePost.count.mockResolvedValue(0);
      prisma.circlePostSignup.groupBy.mockResolvedValue([]);

      await service.listMyPosts('author-1', 1);

      const expectedWhere = {
        authorID: 'author-1',
        OR: [
          { status: 'ACTIVE' },
          { status: 'ENDED', collaborationRecognizedAt: null },
        ],
      };
      expect(prisma.circlePost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
      expect(prisma.circlePost.count).toHaveBeenCalledWith({
        where: expectedWhere,
      });
    });

    it('falls back to createdAt+24h for a legacy post with a null expiresAt', async () => {
      prisma.circlePost.findMany.mockResolvedValue([
        {
          id: 'post-legacy',
          circleID: 'circle-1',
          content: 'legacy',
          images: [],
          signupCount: 0,
          status: 'ACTIVE',
          createdAt: new Date('2026-06-01T00:00:00Z'),
          expiresAt: null,
        },
      ]);
      prisma.circlePost.count.mockResolvedValue(1);
      prisma.circlePostSignup.groupBy.mockResolvedValue([]);

      const result = await service.listMyPosts('author-1', 1);

      // null expiresAt → createdAt + 24h, surfaced as an ISO string (never null)
      expect(result.items[0].expiresAt).toBe('2026-06-02T00:00:00.000Z');
    });

    it('returns signers for my own post', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        status: 'ACTIVE',
        collaborationRecognizedAt: null,
      });
      const displayIcons = [
        {
          id: 'vip-4',
          type: 'SYSTEM',
          title: 'VIP4',
          imageUrl: null,
          fallbackIconName: null,
          systemKey: 'VIP',
          systemVariant: 'VIP4',
          sortOrder: 0,
        },
      ];
      prisma.circlePostSignup.findMany.mockResolvedValue([
        {
          createdAt: new Date('2026-06-06T00:00:00Z'),
          seenByAuthor: false,
          user: {
            id: '0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547',
            nickname: 'meiguici',
            avatarUrl: null,
            accountId: '123',
          },
        },
      ]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(
        new Map([['0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547', displayIcons]]),
      );

      const result = await service.getMyPostSignups('author-1', 'post-1');

      expect(iconService.getDisplayIconsForUsers).toHaveBeenCalledWith(
        expect.arrayContaining(['0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547']),
      );
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          userId: '0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547',
          nickname: 'meiguici',
          seen: false,
          displayIcons,
          recognized: false,
        }),
      );
      // OpenIM 时代的 imUserId 别名已无读者(客户端 normalizer 缺省归一成 '')。
      expect(result.items[0]).not.toHaveProperty('imUserId');
      expect(result.recognitionOpen).toBe(false);
    });

    // 报名列表此前硬截 200 条且不告知截断：第 201 位起在「报名管理」里看不见，也进不了
    // 合作认可候选。默认仍取 200（已装机 App 不传 limit），多取一条判断 hasMore。
    it('reports hasMore when the post has more signers than the page limit', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        status: 'ACTIVE',
        collaborationRecognizedAt: null,
      });
      const signup = (n: number) => ({
        createdAt: new Date(`2026-06-0${n}T00:00:00Z`),
        seenByAuthor: true,
        user: {
          id: `user-${n}`,
          nickname: `u${n}`,
          avatarUrl: null,
          accountId: `${n}`,
        },
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([
        signup(3),
        signup(2),
        signup(1),
      ]);
      prisma.collaborationRecognition.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());

      const result = await service.getMyPostSignups('author-1', 'post-1', 2);

      expect(prisma.circlePostSignup.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 3 }),
      );
      expect(result.hasMore).toBe(true);
      expect(result.items.map((item) => item.userId)).toEqual([
        'user-3',
        'user-2',
      ]);
    });

    it('keeps the 200-signer default page for clients that send no limit', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        status: 'ACTIVE',
        collaborationRecognizedAt: null,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      prisma.collaborationRecognition.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());

      const result = await service.getMyPostSignups('author-1', 'post-1');

      expect(prisma.circlePostSignup.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 201 }),
      );
      expect(result.hasMore).toBe(false);
    });

    // 永不到期的动态不会变成 ENDED：不放开的话，作者永远没法认可合作者。
    it('opens recognition on an active post that never expires, until the slots are used', async () => {
      prisma.circlePostSignup.findMany.mockResolvedValue([]);
      iconService.getDisplayIconsForUsers.mockResolvedValue(new Map());
      const post = {
        id: 'post-1',
        status: 'ACTIVE',
        expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
        collaborationRecognizedAt: null,
      };

      prisma.circlePost.findFirst.mockResolvedValueOnce(post);
      expect(
        (await service.getMyPostSignups('author-1', 'post-1')).recognitionOpen,
      ).toBe(true);

      prisma.circlePost.findFirst.mockResolvedValueOnce({
        ...post,
        collaborationRecognizedAt: new Date(),
      });
      expect(
        (await service.getMyPostSignups('author-1', 'post-1')).recognitionOpen,
      ).toBe(false);

      prisma.circlePost.findFirst.mockResolvedValueOnce({
        ...post,
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(
        (await service.getMyPostSignups('author-1', 'post-1')).recognitionOpen,
      ).toBe(false);
    });

    it('opens recognition selection for ended unrecognized posts and marks already recognized signers', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        status: 'ENDED',
        collaborationRecognizedAt: null,
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([
        {
          createdAt: new Date('2026-06-06T00:00:00Z'),
          seenByAuthor: true,
          user: {
            id: '0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547',
            nickname: 'meiguici',
            avatarUrl: null,
            accountId: '123',
          },
        },
      ]);
      prisma.collaborationRecognition.findMany.mockResolvedValue([
        { recipientID: '0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547' },
      ]);

      const result = await service.getMyPostSignups('author-1', 'post-1');

      expect(result.recognitionOpen).toBe(true);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          userId: '0a9ad3d6-ef1d-47bd-9cbc-cda1cee57547',
          recognized: true,
        }),
      );
    });

    it('rejects reading signers of a post the caller does not own', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(null);

      await expect(
        service.getMyPostSignups('intruder', 'post-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('marks signups seen and refreshes the author badge', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({ id: 'post-1' });
      prisma.circlePostSignup.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.markPostSignupsSeen('author-1', 'post-1');

      expect(result).toEqual({ count: 2 });
      expect(prisma.circlePostSignup.updateMany).toHaveBeenCalledWith({
        where: { postID: 'post-1', seenByAuthor: false },
        data: { seenByAuthor: true, seenAt: expect.any(Date) },
      });
      expect(realtime.broadcastSignupUnread).toHaveBeenCalledWith('author-1');
    });

    it('counts unread signups on ended posts that still need collaboration recognition', async () => {
      prisma.circlePostSignup.count.mockResolvedValue(2);

      const result = await service.getMySignupsUnreadCount('author-1');

      expect(result).toEqual({ count: 2 });
      expect(prisma.circlePostSignup.count).toHaveBeenCalledWith({
        where: {
          seenByAuthor: false,
          post: {
            authorID: 'author-1',
            OR: [
              { status: 'ACTIVE' },
              { status: 'ENDED', collaborationRecognizedAt: null },
            ],
          },
        },
      });
    });

    it('submits up to three collaboration recognitions for signed-up users', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
        circleID: 'circle-1',
        circleLinks: [{ circleID: 'circle-1' }],
      });
      prisma.circlePostSignup.findMany
        .mockResolvedValueOnce([{ userID: 'user-2' }, { userID: 'user-3' }])
        // 收口检查：除了刚点的两人，没有别的报名者了。
        .mockResolvedValueOnce([]);
      prisma.circleMember.findMany.mockResolvedValue([
        { userID: 'user-2' },
        { userID: 'user-3' },
      ]);
      prisma.block.findFirst.mockResolvedValue(null);
      prisma.collaborationRecognition.createMany.mockResolvedValue({
        count: 2,
      });
      prisma.userLike.findMany.mockResolvedValue([]);
      prisma.userLike.createMany.mockResolvedValue({ count: 2 });
      prisma.user.updateMany.mockResolvedValue({ count: 2 });
      notificationService.createCollaborationRecognitionNotification.mockImplementation(
        ({ toUserId }: { toUserId: string }) =>
          Promise.resolve({ id: `notif-${toUserId}`, type: 'x' }),
      );

      const result = await service.recognizePostCollaborators(
        'author-1',
        'post-1',
        ['user-2', 'user-3', 'user-2'],
      );

      expect(result).toEqual({
        count: 2,
        recognizedUserIds: ['user-2', 'user-3'],
      });
      expect(prisma.circlePost.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          authorID: 'author-1',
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
      // 先锁住这条动态再数名额。
      expect(prisma.$queryRaw.mock.calls[0][0].join('?')).toContain(
        'FOR UPDATE',
      );
      expect(prisma.circleMember.findMany).toHaveBeenCalledWith({
        where: {
          circleID: { in: ['circle-1'] },
          status: 'ACTIVE',
          userID: { in: ['user-2', 'user-3'] },
        },
        select: { userID: true },
      });
      // 报名的两个人都点过了：名额收口，这条动态离开报名管理。
      expect(prisma.circlePost.update).toHaveBeenCalledWith({
        where: { id: 'post-1' },
        data: { collaborationRecognizedAt: expect.any(Date) },
      });
      expect(prisma.collaborationRecognition.createMany).toHaveBeenCalledWith({
        data: [
          {
            recipientID: 'user-2',
            recognizerID: 'author-1',
            circlePostID: 'post-1',
          },
          {
            recipientID: 'user-3',
            recognizerID: 'author-1',
            circlePostID: 'post-1',
          },
        ],
      });
      expect(prisma.userLike.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            fromUserID: 'author-1',
            toUserID: 'user-2',
          }),
          expect.objectContaining({
            fromUserID: 'author-1',
            toUserID: 'user-3',
          }),
        ],
        skipDuplicates: true,
      });
      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['user-2', 'user-3'] } },
        data: { receivedLikeCount: { increment: 1 } },
      });
      // each recipient's cached icon eligibility is refreshed so a newly earned
      // TOP_COLLABORATOR badge shows up without waiting for the 30s cache TTL
      expect(iconService.invalidateDisplayIconCacheFor).toHaveBeenCalledWith(
        'user-2',
      );
      expect(iconService.invalidateDisplayIconCacheFor).toHaveBeenCalledWith(
        'user-3',
      );
      expect(realtime.broadcastUserProfileSummary).toHaveBeenCalledWith(
        'user-2',
      );
      expect(realtime.broadcastUserProfileSummary).toHaveBeenCalledWith(
        'user-3',
      );
      // each recognized collaborator is notified (fromUser = author), and the
      // resulting notification is pushed over realtime to that recipient
      expect(
        notificationService.createCollaborationRecognitionNotification,
      ).toHaveBeenCalledWith({
        toUserId: 'user-2',
        fromUserId: 'author-1',
        postId: 'post-1',
      });
      expect(
        notificationService.createCollaborationRecognitionNotification,
      ).toHaveBeenCalledWith({
        toUserId: 'user-3',
        fromUserId: 'author-1',
        postId: 'post-1',
      });
      expect(
        notificationService.createCollaborationRecognitionNotification,
      ).toHaveBeenCalledTimes(2);
      expect(realtime.broadcastNotificationCreated).toHaveBeenCalledWith(
        'user-2',
        { id: 'notif-user-2', type: 'x' },
      );
      expect(realtime.broadcastNotificationCreated).toHaveBeenCalledWith(
        'user-3',
        { id: 'notif-user-3', type: 'x' },
      );
    });

    it('does not block the recognition response on profile realtime refresh', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
        circleID: 'circle-1',
      });
      prisma.circlePostSignup.findMany.mockResolvedValue([
        { userID: 'user-2' },
      ]);
      prisma.circleMember.findMany.mockResolvedValue([{ userID: 'user-2' }]);
      prisma.block.findFirst.mockResolvedValue(null);
      prisma.circlePost.updateMany.mockResolvedValue({ count: 1 });
      prisma.collaborationRecognition.createMany.mockResolvedValue({
        count: 1,
      });
      prisma.userLike.findMany.mockResolvedValue([]);
      prisma.userLike.createMany.mockResolvedValue({ count: 1 });
      prisma.user.updateMany.mockResolvedValue({ count: 1 });
      realtime.broadcastUserProfileSummary.mockImplementationOnce(
        () => new Promise(() => undefined),
      );

      const result = await Promise.race([
        service.recognizePostCollaborators('author-1', 'post-1', ['user-2']),
        new Promise((resolve) => setTimeout(() => resolve('timed-out'), 25)),
      ]);

      expect(result).toEqual({
        count: 1,
        recognizedUserIds: ['user-2'],
      });
      expect(iconService.invalidateDisplayIconCacheFor).toHaveBeenCalledWith(
        'user-2',
      );
      expect(realtime.broadcastUserProfileSummary).toHaveBeenCalledWith(
        'user-2',
      );
    });

    it('rejects collaboration recognition when more than three users are selected', async () => {
      await expect(
        service.recognizePostCollaborators('author-1', 'post-1', [
          'user-2',
          'user-3',
          'user-4',
          'user-5',
        ]),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.circlePost.findFirst).not.toHaveBeenCalled();
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
    });

    it('rejects collaboration recognition for users who did not sign up', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      prisma.circlePostSignup.count.mockResolvedValue(3);
      prisma.circlePostSignup.findMany.mockResolvedValue([
        { userID: 'user-2' },
      ]);

      await expect(
        service.recognizePostCollaborators('author-1', 'post-1', [
          'user-2',
          'user-9',
        ]),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
    });

    describe('one like at a time from the signup list', () => {
      // 拒绝类用例走不到收口检查，排队的 Once 值不能漏给后面的用例。
      afterEach(() => {
        prisma.circlePostSignup.findMany.mockReset();
        prisma.circleMember.findMany.mockReset();
        prisma.block.findMany.mockReset();
      });

      // pending：收口检查时还没点过的报名者；pendingMembers：其中仍是 ACTIVE 成员的。
      const eligible = (
        ids: string[],
        pending: string[] = ['user-9'],
        pendingMembers: string[] = pending,
      ) => {
        prisma.circlePost.findFirst.mockResolvedValue({
          id: 'post-1',
          authorID: 'author-1',
          circleID: 'circle-1',
          collaborationRecognizedAt: null,
        });
        prisma.circlePostSignup.findMany
          .mockResolvedValueOnce(ids.map((userID) => ({ userID })))
          .mockResolvedValueOnce(pending.map((userID) => ({ userID })));
        prisma.circleMember.findMany
          .mockResolvedValueOnce(ids.map((userID) => ({ userID })))
          .mockResolvedValueOnce(pendingMembers.map((userID) => ({ userID })));
        prisma.block.findFirst.mockResolvedValue(null);
        prisma.block.findMany.mockResolvedValue([]);
        prisma.collaborationRecognition.createMany.mockResolvedValue({
          count: ids.length,
        });
      };

      it('records a single like and keeps the post open while slots remain', async () => {
        eligible(['user-3']);
        prisma.collaborationRecognition.findMany.mockResolvedValue([
          { recipientID: 'user-2', revokedAt: null },
        ]);

        await expect(
          service.recognizePostCollaborators('author-1', 'post-1', ['user-3']),
        ).resolves.toEqual({ count: 1, recognizedUserIds: ['user-3'] });
        expect(prisma.collaborationRecognition.createMany).toHaveBeenCalledWith(
          {
            data: [
              {
                recipientID: 'user-3',
                recognizerID: 'author-1',
                circlePostID: 'post-1',
              },
            ],
          },
        );
        // 2 of 3 used and more people signed up: the author can come back for the third.
        expect(prisma.circlePost.update).not.toHaveBeenCalled();
      });

      it('closes the post once the third like lands', async () => {
        eligible(['user-4']);
        prisma.collaborationRecognition.findMany.mockResolvedValue([
          { recipientID: 'user-2', revokedAt: null },
          { recipientID: 'user-3', revokedAt: null },
        ]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-4',
        ]);
        expect(prisma.circlePost.update).toHaveBeenCalledWith({
          where: { id: 'post-1' },
          data: { collaborationRecognizedAt: expect.any(Date) },
        });
      });

      it('closes the post when nobody left can still be liked', async () => {
        // 还剩一个报名者没点，但他已经退圈：点了也会被拒，不能让这条动态永远挂着。
        eligible(['user-3'], ['user-9'], []);
        prisma.collaborationRecognition.findMany.mockResolvedValue([]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-3',
        ]);
        expect(prisma.circlePostSignup.findMany).toHaveBeenLastCalledWith({
          where: {
            postID: 'post-1',
            userID: { notIn: ['user-3', 'author-1'] },
          },
          select: { userID: true },
        });
        expect(prisma.circlePost.update).toHaveBeenCalledWith({
          where: { id: 'post-1' },
          data: { collaborationRecognizedAt: expect.any(Date) },
        });
      });

      it('keeps a never-expiring post open when nobody is left, since more people can still sign up', async () => {
        eligible(['user-3'], []);
        prisma.circlePost.findFirst.mockResolvedValue({
          id: 'post-1',
          authorID: 'author-1',
          circleID: 'circle-1',
          status: 'ACTIVE',
          expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
          collaborationRecognizedAt: null,
        });
        prisma.collaborationRecognition.findMany.mockResolvedValue([]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-3',
        ]);
        expect(prisma.circlePost.update).not.toHaveBeenCalled();
      });

      // 管理端下架后恢复的动态是 ENDED，不会再有新报名，按普通动态收口。
      it('closes a restored never-expiring post when nobody is left', async () => {
        eligible(['user-3'], []);
        prisma.circlePost.findFirst.mockResolvedValue({
          id: 'post-1',
          authorID: 'author-1',
          circleID: 'circle-1',
          status: 'ENDED',
          expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
          collaborationRecognizedAt: null,
        });
        prisma.collaborationRecognition.findMany.mockResolvedValue([]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-3',
        ]);
        expect(prisma.circlePost.update).toHaveBeenCalledWith({
          where: { id: 'post-1' },
          data: { collaborationRecognizedAt: expect.any(Date) },
        });
      });

      it('closes a never-expiring post once the third like lands', async () => {
        eligible(['user-4']);
        prisma.circlePost.findFirst.mockResolvedValue({
          id: 'post-1',
          authorID: 'author-1',
          circleID: 'circle-1',
          status: 'ACTIVE',
          expiresAt: CIRCLE_POST_NEVER_EXPIRES_AT,
          collaborationRecognizedAt: null,
        });
        prisma.collaborationRecognition.findMany.mockResolvedValue([
          { recipientID: 'user-2', revokedAt: null },
          { recipientID: 'user-3', revokedAt: null },
        ]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-4',
        ]);
        expect(prisma.circlePost.update).toHaveBeenCalledWith({
          where: { id: 'post-1' },
          data: { collaborationRecognizedAt: expect.any(Date) },
        });
      });

      it('closes the post when the only one left is blocked with the author', async () => {
        eligible(['user-3'], ['user-9']);
        prisma.block.findMany.mockResolvedValue([
          { blockerID: 'user-9', blockedID: 'author-1' },
        ]);
        prisma.collaborationRecognition.findMany.mockResolvedValue([]);

        await service.recognizePostCollaborators('author-1', 'post-1', [
          'user-3',
        ]);
        expect(prisma.circlePost.update).toHaveBeenCalled();
      });

      it('rejects liking the same person twice', async () => {
        eligible(['user-2']);
        prisma.collaborationRecognition.findMany.mockResolvedValue([
          { recipientID: 'user-2', revokedAt: null },
        ]);

        await expect(
          service.recognizePostCollaborators('author-1', 'post-1', ['user-2']),
        ).rejects.toMatchObject({
          response: { errorCode: 'PLAZA_RECOGNIZE_ALREADY' },
        });
        expect(
          prisma.collaborationRecognition.createMany,
        ).not.toHaveBeenCalled();
      });

      it('rejects a like that would go past three across submissions', async () => {
        eligible(['user-5', 'user-6']);
        prisma.collaborationRecognition.findMany.mockResolvedValue([
          { recipientID: 'user-2', revokedAt: null },
          { recipientID: 'user-3', revokedAt: null },
        ]);

        await expect(
          service.recognizePostCollaborators('author-1', 'post-1', [
            'user-5',
            'user-6',
          ]),
        ).rejects.toMatchObject({
          response: { errorCode: 'PLAZA_RECOGNIZE_MAX_THREE' },
        });
        expect(
          prisma.collaborationRecognition.createMany,
        ).not.toHaveBeenCalled();
      });

      it('rejects once the post has been closed', async () => {
        eligible(['user-2']);
        prisma.circlePost.findFirst.mockResolvedValue({
          id: 'post-1',
          authorID: 'author-1',
          circleID: 'circle-1',
          collaborationRecognizedAt: new Date(),
        });

        await expect(
          service.recognizePostCollaborators('author-1', 'post-1', ['user-2']),
        ).rejects.toThrow(BadRequestException);
        expect(
          prisma.collaborationRecognition.createMany,
        ).not.toHaveBeenCalled();
      });
    });

    it('rejects recognition for a signed-up user who is no longer an active circle member', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
        circleID: 'circle-1',
      });
      prisma.circlePostSignup.count.mockResolvedValue(3);
      prisma.circlePostSignup.findMany.mockResolvedValue([
        { userID: 'user-2' },
        { userID: 'user-3' },
      ]);
      // user-3 signed up but has since left the circle
      prisma.circleMember.findMany.mockResolvedValue([{ userID: 'user-2' }]);
      prisma.block.findFirst.mockResolvedValue(null);

      await expect(
        service.recognizePostCollaborators('author-1', 'post-1', [
          'user-2',
          'user-3',
        ]),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
    });

    it('rejects recognition for a user in a block relationship with the author', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
        circleID: 'circle-1',
      });
      prisma.circlePostSignup.count.mockResolvedValue(3);
      prisma.circlePostSignup.findMany.mockResolvedValue([
        { userID: 'user-2' },
        { userID: 'user-3' },
      ]);
      prisma.circleMember.findMany.mockResolvedValue([
        { userID: 'user-2' },
        { userID: 'user-3' },
      ]);
      prisma.block.findFirst.mockResolvedValue({ id: 'block-1' });

      await expect(
        service.recognizePostCollaborators('author-1', 'post-1', [
          'user-2',
          'user-3',
        ]),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
    });

    it('bulk-ends an expired batch under an advisory lock and notifies each author', async () => {
      const now = new Date('2026-06-29T12:00:00Z');
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.circlePost.findMany.mockResolvedValue([
        { id: 'post-1', authorID: 'author-1' },
        { id: 'post-2', authorID: 'author-2' },
      ]);
      prisma.circlePost.updateMany.mockResolvedValue({ count: 2 });
      notificationService.createCirclePostAutoEndedNotification.mockResolvedValue(
        null,
      );

      const result = await service.sweepExpiredPosts(now);

      expect(result).toEqual({ count: 2 });
      // sweep is serialized by a transaction-scoped advisory lock
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.circlePost.findMany).toHaveBeenCalledWith({
        where: {
          status: 'ACTIVE',
          OR: [
            { expiresAt: { lte: now } },
            {
              expiresAt: null,
              createdAt: { lte: new Date('2026-06-28T12:00:00.000Z') },
            },
          ],
        },
        select: { id: true, authorID: true },
        orderBy: [
          { expiresAt: { sort: 'asc', nulls: 'first' } },
          { createdAt: 'asc' },
        ],
        take: 100,
      });
      // one bulk write for the whole batch, not one per post
      expect(prisma.circlePost.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.circlePost.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['post-1', 'post-2'] }, status: 'ACTIVE' },
        data: { status: 'ENDED', endedAt: now },
      });
      expect(
        notificationService.createCirclePostAutoEndedNotification,
      ).toHaveBeenCalledWith({ toUserId: 'author-1', postId: 'post-1' });
      expect(
        notificationService.createCirclePostAutoEndedNotification,
      ).toHaveBeenCalledWith({ toUserId: 'author-2', postId: 'post-2' });
    });

    it('returns zero and skips the bulk write when nothing is expired', async () => {
      const now = new Date('2026-06-29T12:00:00Z');
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.circlePost.findMany.mockResolvedValue([]);

      const result = await service.sweepExpiredPosts(now);

      expect(result).toEqual({ count: 0 });
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
      expect(
        notificationService.createCirclePostAutoEndedNotification,
      ).not.toHaveBeenCalled();
    });

    it('continues notifying the rest of the batch when one notification throws', async () => {
      const now = new Date('2026-06-29T12:00:00Z');
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.circlePost.findMany.mockResolvedValue([
        { id: 'post-1', authorID: 'author-1' },
        { id: 'post-2', authorID: 'author-2' },
      ]);
      prisma.circlePost.updateMany.mockResolvedValue({ count: 2 });
      notificationService.createCirclePostAutoEndedNotification
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(null);

      const result = await service.sweepExpiredPosts(now);

      // the rows were still ended; a failed notification does not roll them back
      expect(result).toEqual({ count: 2 });
      expect(
        notificationService.createCirclePostAutoEndedNotification,
      ).toHaveBeenCalledTimes(2);
    });
  });

  describe('signup eligibility', () => {
    const restrictedPost = {
      id: 'post-1',
      authorID: 'author-1',
      circleID: 'circle-1',
      signupVipRestriction: 3,
      signupCreditRestriction: null,
      signupFancyRestriction: false,
      circleLinks: [{ id: 'link-1' }],
    };

    it('rejects signup when viewer VIP below signup restriction', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(restrictedPost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(service.signupForPost('user-2', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
    });

    it('rejects signup when paid membership is expired', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(restrictedPost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 3,
        vipExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(service.signupForPost('user-2', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
    });

    it('resolves effective membership once, inside the transaction under the program lock', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(restrictedPost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 3,
        vipExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(service.signupForPost('user-2', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
      expect(membershipProgram.getStatus).toHaveBeenCalledTimes(1);
      expect(membershipProgram.getStatus).toHaveBeenCalledWith(prisma, {
        lockForWrite: true,
      });
      expect(prisma.circlePostSignup.create).not.toHaveBeenCalled();
    });

    it('allows signup when viewer meets restriction', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(restrictedPost);
      prisma.circlePostSignup.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 4,
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.create.mockResolvedValue({ id: 's-1' });
      prisma.circlePost.updateManyAndReturn.mockResolvedValue([
        { signupCount: 1 },
      ]);

      const result = await service.signupForPost('user-2', 'post-1');
      expect(result).toEqual({ signed: true, signupCount: 1 });
    });
  });

  describe('cancelSignup', () => {
    it('removes signup and decrements count', async () => {
      prisma.circlePostSignup.deleteMany.mockResolvedValue({ count: 1 });
      prisma.circlePost.update.mockResolvedValue({
        signupCount: 2,
        authorID: 'author-1',
      });

      const result = await service.cancelSignup('user-2', 'post-1');

      expect(result).toEqual({ signed: false, signupCount: 2 });
      expect(prisma.circlePost.update).toHaveBeenCalledWith({
        where: { id: 'post-1' },
        data: { signupCount: { decrement: 1 } },
        select: { signupCount: true, authorID: true },
      });
      expect(realtime.broadcastSignupUnread).toHaveBeenCalledWith('author-1');
    });

    it('is a no-op when not signed up', async () => {
      prisma.circlePostSignup.deleteMany.mockResolvedValue({ count: 0 });
      prisma.circlePost.findUnique.mockResolvedValue({ signupCount: 4 });

      const result = await service.cancelSignup('user-2', 'post-1');

      expect(result).toEqual({ signed: false, signupCount: 4 });
      expect(prisma.circlePost.update).not.toHaveBeenCalled();
    });

    // Regression: read-then-delete let both racers reach the delete, so the
    // loser 500'd on P2025 and signupCount was decremented twice.
    it('stays idempotent when a concurrent cancel wins the claim', async () => {
      prisma.circlePostSignup.deleteMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      prisma.circlePost.update.mockResolvedValue({
        signupCount: 2,
        authorID: 'author-1',
      });
      prisma.circlePost.findUnique.mockResolvedValue({ signupCount: 2 });

      const [winner, loser] = await Promise.all([
        service.cancelSignup('user-2', 'post-1'),
        service.cancelSignup('user-2', 'post-1'),
      ]);

      expect(winner).toEqual({ signed: false, signupCount: 2 });
      expect(loser).toEqual({ signed: false, signupCount: 2 });
      // Only the winning claim decrements; the loser must not double-count.
      expect(prisma.circlePost.update).toHaveBeenCalledTimes(1);
      expect(realtime.broadcastSignupUnread).toHaveBeenCalledTimes(1);
    });
  });

  describe('signedByMe in DTO', () => {
    it('getPost returns signedByMe=true when viewer has signed up', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        content: 'x',
        images: [],
        tags: [],
        city: null,
        isHorn: false,
        noteID: null,
        vipRestriction: null,
        creditRestriction: null,
        fancyRestriction: false,
        signupVipRestriction: null,
        signupCreditRestriction: null,
        signupFancyRestriction: false,
        viewCount: 0,
        signupCount: 2,
        createdAt: new Date('2026-06-05T00:00:00Z'),
        author: {
          id: 'a',
          nickname: 'A',
          avatarUrl: null,
          avatarFrame: null,
          accountId: '1',
        },
        circle: { id: 'c', name: 'C' },
      });
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        creditScore: 100,
        fancyNumber: false,
      });
      prisma.circlePostSignup.findUnique.mockResolvedValue({ id: 's-1' });

      const dto = await service.getPost('viewer-1', 'post-1');

      expect(dto.signupCount).toBe(2);
      expect(dto.signedByMe).toBe(true);
      // viewCount 没有任何写入方(恒为 0),客户端也不读 —— 不再下发。
      expect(dto).not.toHaveProperty('viewCount');
    });

    it('getPost blocks regular viewers before reading the post', async () => {
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 0,
        vipExpiresAt: null,
        creditScore: 100,
        fancyNumber: false,
      });

      await expect(service.getPost('viewer-1', 'post-1')).rejects.toMatchObject(
        { response: { errorCode: 'PLAZA_MEMBERSHIP_REQUIRED' } },
      );
      expect(prisma.circlePost.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('deletePost', () => {
    const ownPost = {
      id: 'post-1',
      authorID: 'author-1',
      circleID: 'circle-1',
      status: 'ACTIVE',
    };

    it('decrements postCount for every linked circle exactly once when deleting an ended post', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        ...ownPost,
        status: 'ENDED',
      });
      prisma.circlePostCircle.findMany.mockResolvedValue([
        { circleID: 'circle-1' },
        { circleID: 'circle-2' },
      ]);
      prisma.circlePost.updateMany.mockResolvedValue({ count: 1 });

      await service.deletePost('author-1', 'post-1');

      expect(prisma.circlePost.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          authorID: 'author-1',
          status: { in: ['ACTIVE', 'ENDED'] },
        },
        data: { status: 'DELETED' },
      });
      expect(prisma.circle.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['circle-1', 'circle-2'] } },
        data: { postCount: { decrement: 1 } },
      });
    });

    it('does not decrement postCount when the delete lost the race (already deleted)', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(ownPost);
      prisma.circlePostCircle.findMany.mockResolvedValue([
        { circleID: 'circle-1' },
      ]);
      // A concurrent delete already flipped the row → this claim matches 0 rows.
      prisma.circlePost.updateMany.mockResolvedValue({ count: 0 });

      await service.deletePost('author-1', 'post-1');

      expect(prisma.circle.updateMany).not.toHaveBeenCalled();
    });

    it('rejects deleting a post the caller does not own', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        ...ownPost,
        authorID: 'someone-else',
      });

      await expect(service.deletePost('author-1', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.collaborationRecognition.createMany).not.toHaveBeenCalled();
    });
  });

  describe('managing my post', () => {
    it('looks up authored activity details without the public expiration filter', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(null);
      await expect(service.getMyPost('author-1', 'post-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.circlePost.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'post-1',
            authorID: 'author-1',
            status: { in: ['ACTIVE', 'ENDED'] },
          },
        }),
      );
    });

    it('restricts the content write to the author and leaves activity metadata intact', async () => {
      prisma.circlePost.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.updateMyPost('other-user', 'post-1', { content: ' Changed ' }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.circlePost.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          authorID: 'other-user',
          status: { in: ['ACTIVE', 'ENDED'] },
        },
        data: { content: 'Changed' },
      });
    });
  });

  describe('reportPost', () => {
    it('records a report for another user post (idempotent upsert, trims reason)', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      prisma.circlePostReport.findFirst.mockResolvedValue(null);

      const result = await service.reportPost(
        'reporter-2',
        'post-1',
        '  spam  ',
      );

      expect(result).toEqual({ reported: true });
      expect(prisma.circlePost.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: 'post-1',
          status: 'ACTIVE',
          OR: expect.any(Array),
          circleLinks: {
            some: {
              circle: {
                deleted: false,
                members: {
                  some: { userID: 'reporter-2', status: 'ACTIVE' },
                },
              },
            },
          },
        }),
        select: { id: true, authorID: true },
      });
      // 无 PENDING 行 → 新建（审结历史不阻挡、也绝不被改写）
      expect(prisma.circlePostReport.findFirst).toHaveBeenCalledWith({
        where: {
          postID: 'post-1',
          reporterID: 'reporter-2',
          status: 'PENDING',
        },
        select: { id: true },
      });
      expect(prisma.circlePostReport.create).toHaveBeenCalledWith({
        data: {
          postID: 'post-1',
          reporterID: 'reporter-2',
          reason: 'spam',
        },
      });
    });

    it('updates the reason on an existing PENDING report instead of duplicating', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      prisma.circlePostReport.findFirst.mockResolvedValue({ id: 'report-1' });

      const result = await service.reportPost('reporter-2', 'post-1', 'worse');

      expect(result).toEqual({ reported: true });
      expect(prisma.circlePostReport.update).toHaveBeenCalledWith({
        where: { id: 'report-1' },
        data: { reason: 'worse' },
      });
      expect(prisma.circlePostReport.create).not.toHaveBeenCalled();
    });

    it('creates a fresh PENDING report after the previous one was reviewed', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      // 上一条已 REJECTED → PENDING 查询不命中 → 新行入队
      prisma.circlePostReport.findFirst.mockResolvedValue(null);

      await service.reportPost('reporter-2', 'post-1', 'again');

      expect(prisma.circlePostReport.create).toHaveBeenCalledWith({
        data: {
          postID: 'post-1',
          reporterID: 'reporter-2',
          reason: 'again',
        },
      });
      expect(prisma.circlePostReport.update).not.toHaveBeenCalled();
    });

    it('stores null when no reason is given', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      prisma.circlePostReport.findFirst.mockResolvedValue(null);

      await service.reportPost('reporter-2', 'post-1');

      expect(prisma.circlePostReport.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            postID: 'post-1',
            reporterID: 'reporter-2',
            reason: null,
          },
        }),
      );
    });

    it('rejects reporting your own post', async () => {
      prisma.circlePost.findFirst.mockResolvedValue({
        id: 'post-1',
        authorID: 'author-1',
      });
      await expect(service.reportPost('author-1', 'post-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.circlePostReport.create).not.toHaveBeenCalled();
    });

    it('hides missing, inactive, and non-member posts from reporting', async () => {
      prisma.circlePost.findFirst.mockResolvedValue(null);
      await expect(
        service.reportPost('reporter-2', 'private-post'),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.circlePostReport.create).not.toHaveBeenCalled();
    });
  });

  describe('getPost visibility', () => {
    it('throws NotCircleMember with circle details when the viewer is not a member but the post exists', async () => {
      // 1st findFirst = 成员可见性(miss)；2nd findFirst = 去成员范围的存在性检查(命中)。
      prisma.circlePost.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          circle: { id: 'circle-1', name: 'Board games', deleted: false },
          circleLinks: [],
        });
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: null,
        fancyNumber: false,
      });

      expect.assertions(4);
      try {
        await service.getPost('outsider', 'post-1');
      } catch (err) {
        expect(err).toBeInstanceOf(ForbiddenException);
        const res = (err as ForbiddenException).getResponse() as {
          errorCode?: string;
          details?: unknown;
        };
        expect(res.errorCode).toBe('PLAZA_NOT_CIRCLE_MEMBER');
        expect(res.details).toEqual({
          circleId: 'circle-1',
          circleName: 'Board games',
        });
        expect(prisma.circlePost.findFirst).toHaveBeenLastCalledWith({
          where: expect.objectContaining({
            id: 'post-1',
            status: 'ACTIVE',
            circleLinks: { some: { circle: { deleted: false } } },
          }),
          select: {
            circle: { select: { id: true, name: true, deleted: true } },
            circleLinks: {
              where: { circle: { deleted: false } },
              select: { circle: { select: { id: true, name: true } } },
              take: 1,
            },
          },
        });
      }
    });

    it('falls back to a non-deleted linked circle when the primary circle is deleted', async () => {
      prisma.circlePost.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          circle: { id: 'circle-1', name: 'Old circle', deleted: true },
          circleLinks: [{ circle: { id: 'circle-2', name: 'Active circle' } }],
        });
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: null,
        fancyNumber: false,
      });

      try {
        await service.getPost('outsider', 'post-1');
        throw new Error('expected getPost to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(ForbiddenException);
        const response = (err as ForbiddenException).getResponse() as {
          details?: unknown;
        };
        expect(response.details).toEqual({
          circleId: 'circle-2',
          circleName: 'Active circle',
        });
      }
    });

    it('returns PostNotFound when no non-deleted linked circle can be joined', async () => {
      prisma.circlePost.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          circle: { id: 'circle-1', name: 'Old circle', deleted: true },
          circleLinks: [],
        });
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: null,
        fancyNumber: false,
      });

      await expect(service.getPost('outsider', 'post-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws PostNotFound when the post does not exist at all', async () => {
      prisma.circlePost.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      prisma.user.findUnique.mockResolvedValue({
        vipLevel: 1,
        vipExpiresAt: null,
        creditScore: null,
        fancyNumber: false,
      });

      await expect(service.getPost('u1', 'missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
