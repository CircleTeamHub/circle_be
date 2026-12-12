import { ChatService } from 'src/chat/chat.service';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import { Prisma } from 'src/generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CHAT_MEDIA_DELETE_CLAIM_REASON,
  CHAT_NOTE_IMPORT_RESERVATION_REASON,
} from 'src/chat/chat.constants';
import { UploadService } from 'src/upload/upload.service';
import { MembershipPolicyService } from 'src/membership/membership-policy.service';
import { MembershipProgramService } from 'src/membership/membership-program.service';
import { NoteService } from './note.service';
import { renderNoteLongImage } from './note-long-image';
jest.mock('./note-long-image', () => ({
  renderNoteLongImage: jest.fn(async (_title, parts, load) => {
    for (const part of parts)
      if (part.type === 'media' && part.key) await load(part.key);
    return Buffer.from('89504e470d0a1a0a', 'hex');
  }),
}));
import * as notePurge from './note-purge';
import { NoteErrorCode } from 'src/common/app-error-codes';

describe('NoteService', () => {
  let service: NoteService;
  let programEnabled = true;
  const membershipProgram = {
    getStatus: jest.fn(() => Promise.resolve({ enabled: programEnabled })),
  };

  const prisma = {
    $transaction: jest.fn(async (input) =>
      Array.isArray(input) ? Promise.all(input) : input(prisma),
    ),
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
    user: {
      findUnique: jest.fn(),
    },
    friend: {
      findMany: jest.fn(),
    },
    circle: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    chatConversation: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    // 绑定独立群要求本人座位仍在；收藏时按收藏者视角重算独立群名片。
    chatMember: {
      findUnique: jest.fn().mockResolvedValue({ leftAt: null, remark: null }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    note: {
      count: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    noteStatusFanoutOutbox: {
      upsert: jest.fn(),
    },
    noteGroup: {
      count: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    noteMedia: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn(),
    },
    // Rating counters (this month); no ratings unless a test seeds them.
    noteRatingMonthly: { findMany: jest.fn().mockResolvedValue([]) },
    noteGroupMembership: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      // 分组计数单独按 groupID 聚合；默认没有成员。
      groupBy: jest.fn().mockResolvedValue([]),
    },
    noteShareLink: {
      count: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    chatMediaDeletion: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
  };

  const chatService = { requireVisibleMessage: jest.fn() };

  const isPlainObject = (value: unknown): value is Record<string, any> =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value));
  /**
   * 列表摘要投影（note-summary.query.ts）在单测里的替身：从 note.findMany 桩返回过的
   * 「整行」夹具按同一口径推出投影行，夹具仍是唯一的数据来源。真实 SQL 的口径由
   * test/postgres/note-list-summary.pg-spec.ts 在真库上与原实现逐字段对照。
   */
  const summaryProjectionFromFixture = (id: string, row: any) => {
    const sections = isPlainObject(row?.sections) ? row.sections : {};
    const text = isPlainObject(sections.text) ? sections.text : {};
    const items = (name: string): unknown[] | null => {
      const section = sections[name];
      return isPlainObject(section) && Array.isArray(section.items)
        ? section.items
        : null;
    };
    const blocks = Array.isArray(text.contentJson)
      ? text.contentJson
      : Array.isArray(row?.contentJson)
        ? row.contentJson
        : null;
    const media: any[] = row?.media ?? [];
    const images = [...media]
      .filter((item) => item.type === 'IMAGE')
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const chosen =
      row?.coverMedia?.type === 'IMAGE'
        ? (media.find((item) => item.id === row.coverMedia.id) ?? {
            ...row.coverMedia,
            objectKey: null,
            noteID: null,
          })
        : null;
    const cover = chosen ?? images[0] ?? null;
    return {
      id,
      contentHead:
        typeof row?.content === 'string'
          ? Array.from(row.content as string)
              .slice(0, 1024)
              .join('')
          : null,
      sectionTextHasText:
        typeof text.content === 'string' ? text.content.trim() !== '' : null,
      hasJsonText: blocks ? blocks.some(isPlainObject) : false,
      showcaseCount:
        items('showcase')?.length ?? (items('media') ? 0 : images.length),
      contactItems: items('contacts'),
      groupItems: items('groups'),
      hasLocation:
        isPlainObject(sections.location) &&
        !(
          sections.location.latitude === 0 &&
          sections.location.longitude === 0 &&
          !String(sections.location.title ?? '').trim() &&
          !String(sections.location.address ?? '').trim()
        ),
      locationLabel: isPlainObject(sections.location)
        ? [sections.location.title, sections.location.address]
            .map((part) => (typeof part === 'string' ? part.trim() : ''))
            .filter(Boolean)
            .join(' ') || null
        : null,
      coverId: cover?.id ?? null,
      coverType: cover?.type ?? null,
      coverUrl: cover?.url ?? null,
      coverObjectKey: cover?.objectKey ?? null,
      coverPosterUrl: cover?.posterUrl ?? null,
      coverNoteID: cover ? (cover.noteID === null ? null : id) : null,
    };
  };
  const listFixture = async (id: string) => {
    for (const result of prisma.note.findMany.mock.results) {
      if (result.type !== 'return') continue;
      const rows: unknown = await Promise.resolve(result.value).catch(
        () => null,
      );
      if (!Array.isArray(rows)) continue;
      const row = rows.find(
        (candidate) => candidate?.id === id && 'title' in candidate,
      );
      if (row) return row;
    }
    return null;
  };
  const uploadService = {
    uploadBuffer: jest.fn(),
    downloadObjectBuffer: jest.fn(),
    createPresignedGetUrl: jest.fn(),
    copyObjectToKey: jest.fn(),
    // 反推 object key（真 UploadService 的行为）：从本站直链 .../circle/<key>[?...] 取 <key>。
    objectKeyFromPublicUrl: jest.fn((url: unknown) =>
      typeof url === 'string'
        ? (url.split('/circle/')[1]?.split('?')[0] ?? null)
        : null,
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    chatService.requireVisibleMessage.mockReset();
    chatService.requireVisibleMessage.mockResolvedValue({
      row: {
        id: 'msg-abc',
        conversationID: 'sg_123',
        senderID: 'user-2',
        type: 'note-card',
        content: { noteId: 'note-src' },
      },
      conversation: { id: 'sg_123', type: 'GROUP', circleID: 'g-1' },
    });
    // 收录链查来源（where.id.in）默认查到上架中的原笔记：现在「查过却查不到」
    // 等于原笔记已被永久删除（副本跟着不可分发），老用例没桩来源时不能被误判。
    // 关心来源状态的用例自己覆盖。
    prisma.note.findMany.mockReset();
    prisma.note.findMany.mockImplementation(async (args?: any) => {
      const ids: unknown = args?.where?.id?.in;
      return Array.isArray(ids)
        ? ids.map((id) => ({
            id,
            status: 'ACTIVE',
            available: true,
            workStatus: null,
            collectedFromNoteID: null,
          }))
        : [];
    });
    // 群名片即绑定：默认 user-1 是 circle-1 那个圈子群的群主，老用例里挂圈子群名片照常可绑。
    prisma.chatConversation.findFirst.mockReset();
    prisma.chatConversation.findFirst.mockResolvedValue({
      id: 'conv-circle-1',
    });
    prisma.chatConversation.findUnique.mockReset();
    prisma.chatConversation.findUnique.mockResolvedValue({
      type: 'GROUP',
      ownerID: null,
      circleID: 'circle-1',
      name: null,
      avatarUrl: null,
    });
    prisma.chatConversation.findMany.mockReset();
    prisma.chatConversation.findMany.mockResolvedValue([]);
    prisma.noteGroupMembership.groupBy.mockReset();
    prisma.noteGroupMembership.groupBy.mockResolvedValue([]);
    // 写笔记事务内复核群主（FOR SHARE 读会话）与 findUnique 桩读到同一行；
    // 其他原生查询维持默认空结果。
    prisma.$queryRaw.mockReset();
    prisma.$queryRaw.mockImplementation(
      async (query: TemplateStringsArray | Prisma.Sql) => {
        // 模板字面量调用拿到字符串数组；预先构造好的 Prisma.Sql 直接读 sql。
        const sql = Array.isArray(query)
          ? query.join('?')
          : (query as Prisma.Sql).sql;
        // 列表摘要投影：按这一页的 id 从夹具推出来。
        if (sql.includes('jsonb_to_record')) {
          const ids = (query as Prisma.Sql).values.find(
            Array.isArray,
          ) as string[];
          return Promise.all(
            ids.map(async (id) =>
              summaryProjectionFromFixture(id, await listFixture(id)),
            ),
          );
        }
        // 编辑笔记在事务内锁读笔记行（FOR UPDATE），沿用 findFirst 桩的调用顺序。
        if (sql.includes('FROM "Note"')) {
          const note = await prisma.note.findFirst();
          return note ? [note] : [];
        }
        return [];
      },
    );
    prisma.circle.findFirst.mockReset();
    prisma.circle.findFirst.mockResolvedValue(null);
    prisma.circle.findUnique.mockReset();
    prisma.circle.findUnique.mockResolvedValue({
      id: 'circle-1',
      name: 'Canonical circle',
      avatarUrl: null,
      ownerID: 'user-1',
      deleted: false,
    });
    prisma.note.findFirst.mockReset();
    programEnabled = true;
    prisma.user.findUnique.mockResolvedValue({
      vipLevel: 0,
      vipExpiresAt: null,
    });
    prisma.note.count.mockResolvedValue(0);
    prisma.noteShareLink.count.mockResolvedValue(0);
    // updateNote 会先查笔记上已有媒体的 objectKey（收藏复制场景的豁免名单）。
    prisma.noteMedia.findMany.mockResolvedValue([]);
    uploadService.createPresignedGetUrl.mockImplementation(
      (key: string, expiresInSeconds: number) =>
        Promise.resolve({
          url: `https://signed.example.com/${key}?expires=${expiresInSeconds}`,
          expiresAt: new Date('2026-06-29T12:15:00.000Z'),
        }),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NoteService,
        { provide: ChatService, useValue: chatService },
        MembershipPolicyService,
        { provide: MembershipProgramService, useValue: membershipProgram },
        { provide: PrismaService, useValue: prisma },
        { provide: UploadService, useValue: uploadService },
        // No MINIO_PUBLIC_URL configured → media-url origin check is skipped.
        // NOTE_SHARE_WEB_BASE is set: share links are gated on it, and the
        // disabled path gets its own dedicated tests below.
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'NOTE_SHARE_WEB_BASE' ? 'https://circle.im' : null,
            ),
          },
        },
      ],
    }).compile();

    service = module.get<NoteService>(NoteService);
  });

  describe('membership note storage quota', () => {
    const createdNote = {
      id: 'quota-note',
      ownerID: 'user-1',
      title: 'Quota note',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      groupID: null,
      coverMediaID: null,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      collectedFrom: null,
      collectedFromNoteID: null,
      createdAt: new Date('2026-07-22T00:00:00.000Z'),
      updatedAt: new Date('2026-07-22T00:00:00.000Z'),
      groupMemberships: [],
      media: [],
      coverMedia: null,
    };

    const createInput = { title: 'Quota note', media: [] };

    it.each([
      ['regular', 0, null, 50],
      ['silver', 1, new Date('2099-01-01T00:00:00.000Z'), 100],
      ['gold', 2, new Date('2099-01-01T00:00:00.000Z'), 500],
      ['diamond', 3, new Date('2099-01-01T00:00:00.000Z'), 1000],
      ['super', 4, null, 3000],
      ['expired paid', 3, new Date('2000-01-01T00:00:00.000Z'), 50],
    ])(
      'blocks %s users at the effective %i-note limit',
      async (_label, vipLevel, vipExpiresAt, limit) => {
        prisma.user.findUnique.mockResolvedValueOnce({
          vipLevel,
          vipExpiresAt,
        });
        prisma.note.count.mockResolvedValueOnce(limit);

        await expect(
          service.createNote('user-1', createInput),
        ).rejects.toMatchObject({
          response: {
            errorCode: 'NOTE_STORAGE_QUOTA_REACHED',
            quota: 'notes',
            limit,
            current: limit,
            details: { quota: 'notes', limit, current: limit },
          },
        });
        expect(prisma.note.create).not.toHaveBeenCalled();
      },
    );

    it('allows limit minus one and locks before counting and writing in one Serializable transaction', async () => {
      prisma.note.count.mockResolvedValueOnce(49);
      prisma.note.create.mockResolvedValueOnce({ id: createdNote.id });
      prisma.note.update.mockResolvedValueOnce(createdNote);

      await service.createNote('user-1', createInput);

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'Serializable',
      });
      expect(prisma.note.count).toHaveBeenCalledWith({
        where: { ownerID: 'user-1', status: { not: 'DELETED' } },
      });
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.note.count.mock.invocationCallOrder[0],
      );
      expect(prisma.note.count.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.note.create.mock.invocationCallOrder[0],
      );
    });

    it('gives a regular user the gold note quota while rollout is disabled', async () => {
      programEnabled = false;
      prisma.note.count.mockResolvedValueOnce(499);
      prisma.note.create.mockResolvedValueOnce({ id: createdNote.id });
      prisma.note.update.mockResolvedValueOnce(createdNote);

      await expect(
        service.createNote('user-1', createInput),
      ).resolves.toMatchObject({ id: createdNote.id });
    });

    it('excludes soft-deleted notes from usage so deletion releases capacity', async () => {
      prisma.note.count.mockResolvedValueOnce(49);
      prisma.note.create.mockResolvedValueOnce({ id: createdNote.id });
      prisma.note.update.mockResolvedValueOnce(createdNote);

      await service.createNote('user-1', createInput);

      expect(prisma.note.count).toHaveBeenCalledWith({
        where: { ownerID: 'user-1', status: { not: 'DELETED' } },
      });
      expect(prisma.note.create).toHaveBeenCalledTimes(1);
    });
  });

  it('creates a note with ordered mixed media and multiple groups', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      {
        id: 'group-1',
        ownerID: 'user-1',
        name: '上海',
        deletedAt: null,
      },
      {
        id: 'group-2',
        ownerID: 'user-1',
        name: '北京',
        deletedAt: null,
      },
    ]);
    prisma.note.create.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '测试笔记',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      groupID: null,
      coverMediaID: null,
      imageCount: 2,
      videoCount: 1,
      mediaCount: 3,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({
      count: 3,
    });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '测试笔记',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      groupID: 'group-1',
      coverMediaID: 'media-1',
      imageCount: 2,
      videoCount: 1,
      mediaCount: 3,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
      groupMemberships: [
        { group: { id: 'group-1', name: '上海' } },
        { group: { id: 'group-2', name: '北京' } },
      ],
      media: [
        {
          id: 'media-1',
          type: 'IMAGE',
          url: 'https://cdn.example.com/1.jpg',
          posterUrl: null,
          sortOrder: 0,
        },
      ],
    });

    const result = await service.createNote('user-1', {
      title: '测试笔记',
      content: '正文',
      groupIds: ['group-1', 'group-2'],
      media: [
        {
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.jpg',
          url: 'https://cdn.example.com/1.jpg',
          sortOrder: 0,
        },
        {
          type: 'VIDEO',
          objectKey: 'notes/user-1/1.mp4',
          url: 'https://cdn.example.com/1.mp4',
          posterUrl: 'https://cdn.example.com/1-cover.jpg',
          durationMs: 12000,
          sortOrder: 1,
        },
        {
          type: 'IMAGE',
          objectKey: 'notes/user-1/2.jpg',
          url: 'https://cdn.example.com/2.jpg',
          sortOrder: 2,
        },
      ],
    });

    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerID: 'user-1',
          title: '测试笔记',
          imageCount: 2,
          videoCount: 1,
          mediaCount: 3,
        }),
      }),
    );
    expect(prisma.noteMedia.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          noteID: 'note-1',
          type: 'IMAGE',
          sortOrder: 0,
        }),
        expect.objectContaining({
          noteID: 'note-1',
          type: 'VIDEO',
          sortOrder: 1,
        }),
      ]),
    });
    expect(prisma.note.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'note-1' },
        data: expect.objectContaining({
          coverMediaID: expect.any(String),
        }),
        include: expect.any(Object),
      }),
    );
    expect(prisma.noteGroupMembership.createMany).toHaveBeenCalledWith({
      data: [
        { noteID: 'note-1', groupID: 'group-1' },
        { noteID: 'note-1', groupID: 'group-2' },
      ],
    });
    expect(result).toMatchObject({
      id: 'note-1',
      imageCount: 2,
      videoCount: 1,
      mediaCount: 3,
      groups: [
        { id: 'group-1', name: '上海' },
        { id: 'group-2', name: '北京' },
      ],
    });
  });

  it('picks the first image as cover even when a video sorts first', async () => {
    prisma.note.create.mockResolvedValueOnce({
      id: 'note-c',
      ownerID: 'user-1',
      title: '封面测试',
      coverMediaID: null,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-c',
      ownerID: 'user-1',
      title: '封面测试',
      media: [],
      groupMemberships: [],
    });

    await service.createNote('user-1', {
      title: '封面测试',
      media: [
        {
          type: 'VIDEO',
          objectKey: 'notes/user-1/v.mp4',
          url: 'https://cdn.example.com/v.mp4',
          sortOrder: 0,
        },
        {
          type: 'IMAGE',
          objectKey: 'notes/user-1/i.jpg',
          url: 'https://cdn.example.com/i.jpg',
          sortOrder: 1,
        },
      ],
    });

    const persisted = prisma.noteMedia.createMany.mock.calls[0][0].data;
    const image = persisted.find((m: { type: string }) => m.type === 'IMAGE');
    const video = persisted.find((m: { type: string }) => m.type === 'VIDEO');
    const coverUpdate = prisma.note.update.mock.calls.at(-1)![0];

    expect(coverUpdate.data.coverMediaID).toBe(image.id);
    expect(coverUpdate.data.coverMediaID).not.toBe(video.id);
  });

  it('preserves the explicit title while deriving content and media from blocks', async () => {
    prisma.note.create.mockResolvedValueOnce({
      id: 'note-2',
      ownerID: 'user-1',
      title: '手填标题',
      content: '块标题\n正文第一段\n列表项一',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      groupID: null,
      coverMediaID: null,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      contentJson: [
        {
          id: 'heading-1',
          type: 'heading',
          content: [{ type: 'text', text: '块标题' }],
        },
      ],
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-2',
      ownerID: 'user-1',
      title: '手填标题',
      content: '块标题\n正文第一段\n列表项一',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      groupID: null,
      coverMediaID: 'media-1',
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      contentJson: [
        {
          id: 'heading-1',
          type: 'heading',
          content: [{ type: 'text', text: '块标题' }],
        },
        {
          id: 'paragraph-1',
          type: 'paragraph',
          content: [{ type: 'text', text: '正文第一段' }],
        },
        {
          id: 'list-1',
          type: 'bulletListItem',
          content: [{ type: 'text', text: '列表项一' }],
        },
        {
          id: 'image-1',
          type: 'image',
          props: {
            url: 'https://cdn.example.com/1.jpg',
          },
        },
        {
          id: 'video-1',
          type: 'video',
          props: {
            url: 'https://cdn.example.com/1.mp4',
            posterUrl: 'https://cdn.example.com/1-cover.jpg',
            durationMs: 12000,
          },
        },
      ],
      groupMemberships: [],
      media: [
        {
          id: 'media-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.jpg',
          url: 'https://cdn.example.com/1.jpg',
          sortOrder: 3,
        },
        {
          id: 'media-2',
          type: 'VIDEO',
          objectKey: 'notes/user-1/1.mp4',
          url: 'https://cdn.example.com/1.mp4',
          posterUrl: 'https://cdn.example.com/1-cover.jpg',
          durationMs: 12000,
          sortOrder: 4,
        },
      ],
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
    });

    const contentJson = [
      {
        id: 'heading-1',
        type: 'heading',
        content: [{ type: 'text', text: '块标题' }],
      },
      {
        id: 'paragraph-1',
        type: 'paragraph',
        content: [{ type: 'text', text: '正文第一段' }],
      },
      {
        id: 'list-1',
        type: 'bulletListItem',
        content: [{ type: 'text', text: '列表项一' }],
      },
      {
        id: 'image-1',
        type: 'image',
        props: {
          url: 'https://cdn.example.com/1.jpg',
          objectKey: 'notes/user-1/1.jpg',
        },
      },
      {
        id: 'video-1',
        type: 'video',
        props: {
          url: 'https://cdn.example.com/1.mp4',
          objectKey: 'notes/user-1/1.mp4',
          posterUrl: 'https://cdn.example.com/1-cover.jpg',
          durationMs: 12000,
        },
      },
    ];

    const result = await service.createNote('user-1', {
      title: '手填标题',
      content: '旧正文',
      contentJson,
      media: [],
    });

    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          title: '手填标题',
          content: '块标题\n正文第一段\n列表项一',
          contentJson,
          imageCount: 1,
          videoCount: 1,
          mediaCount: 2,
        }),
      }),
    );
    expect(prisma.noteMedia.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.jpg',
          url: 'https://cdn.example.com/1.jpg',
        }),
        expect.objectContaining({
          type: 'VIDEO',
          objectKey: 'notes/user-1/1.mp4',
          url: 'https://cdn.example.com/1.mp4',
          posterUrl: 'https://cdn.example.com/1-cover.jpg',
        }),
      ]),
    });
    expect(result).toMatchObject({
      title: '手填标题',
      content: '块标题\n正文第一段\n列表项一',
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
    });
    expect(result.contentJson).toEqual(expect.any(Array));
    expect(result.contentJson).toHaveLength(5);
  });

  it('persists structured note sections while keeping legacy fields', async () => {
    const sections = {
      text: {
        content: '结构化正文',
        contentJson: [{ type: 'paragraph', content: [{ text: '结构化正文' }] }],
      },
      media: {
        items: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/media.jpg',
            url: 'https://cdn.example.com/media.jpg',
            sortOrder: 0,
          },
        ],
      },
      showcase: {
        items: [
          {
            type: 'VIDEO',
            objectKey: 'notes/user-1/show.mp4',
            url: 'https://cdn.example.com/show.mp4',
            posterUrl: 'https://cdn.example.com/show.jpg',
            sortOrder: 1,
          },
        ],
      },
      location: {
        title: '深圳南山区',
        address: '南山大道',
        latitude: 22.5431,
        longitude: 113.934,
      },
    };

    prisma.note.create.mockResolvedValueOnce({
      id: 'note-sections',
      ownerID: 'user-1',
      title: '结构化笔记',
      content: '结构化正文',
      contentJson: sections.text.contentJson,
      sections,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-sections',
      ownerID: 'user-1',
      title: '结构化笔记',
      content: '结构化正文',
      contentJson: sections.text.contentJson,
      sections,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
      groupMemberships: [],
      coverMedia: {
        id: 'media-cover',
        type: 'IMAGE',
        url: 'https://cdn.example.com/media.jpg',
      },
      media: [
        {
          id: 'media-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/media.jpg',
          url: 'https://cdn.example.com/media.jpg',
          sortOrder: 0,
        },
        {
          id: 'media-2',
          type: 'VIDEO',
          objectKey: 'notes/user-1/show.mp4',
          url: 'https://cdn.example.com/show.mp4',
          posterUrl: 'https://cdn.example.com/show.jpg',
          sortOrder: 1,
        },
      ],
    });

    const result = await service.createNote('user-1', {
      title: '结构化笔记',
      content: 'legacy fallback',
      media: [],
      sections,
    } as any);

    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          title: '结构化笔记',
          content: '结构化正文',
          contentJson: sections.text.contentJson,
          sections,
          imageCount: 1,
          videoCount: 1,
          mediaCount: 2,
        }),
      }),
    );
    expect(prisma.noteMedia.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ type: 'IMAGE', sortOrder: 0 }),
        expect.objectContaining({ type: 'VIDEO', sortOrder: 1 }),
      ]),
    });
    // presign-on-read：写库存的是 base url（上面 prisma.note.create 已断言），返回给客户端的
    // sections media/showcase url 换成按 objectKey 现签的短时签名 URL；posterUrl 不在本站
    // /circle/ 前缀下、反推不出 key，保持原值。
    const toSigned = (items: any[]) =>
      (items ?? []).map((i: any) =>
        i.objectKey
          ? {
              ...i,
              url: `https://signed.example.com/${i.objectKey}?expires=7200`,
            }
          : i,
      );
    expect((result as any).sections).toEqual({
      ...sections,
      media: { ...sections.media, items: toSigned(sections.media.items) },
      showcase: {
        ...sections.showcase,
        items: toSigned(sections.showcase.items),
      },
    });
    expect(result).toMatchObject({
      hasText: true,
      imageCount: 1,
      videoCount: 1,
      showcaseCount: 1,
      hasLocation: true,
    });
  });

  it('canonicalizes audio and accessible contact/group cards before persisting', async () => {
    prisma.friend.findMany.mockResolvedValueOnce([
      {
        userID: 'user-1',
        friendID: 'friend-1',
        user: {
          id: 'user-1',
          nickname: 'Owner',
          accountId: 'owner',
          avatarUrl: null,
        },
        friend: {
          id: 'friend-1',
          nickname: 'Canonical friend',
          accountId: 'friend',
          avatarUrl: 'https://cdn.example.com/friend.png',
        },
      },
    ]);
    prisma.circle.findMany.mockResolvedValueOnce([
      { id: 'circle-1', name: 'Canonical circle', avatarUrl: null },
    ]);
    prisma.note.create.mockResolvedValueOnce({ id: 'audio-card-note' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'audio-card-note',
      ownerID: 'user-1',
      title: 'Audio cards',
      content: null,
      contentJson: null,
      sections: {
        audio: {
          items: [
            {
              type: 'AUDIO',
              objectKey: 'notes/user-1/audio.m4a',
              url: 'https://cdn.example.com/audio.m4a',
              sortOrder: 0,
            },
          ],
        },
        contacts: {
          items: [
            {
              id: 'friend-1',
              name: 'Canonical friend',
              faceURL: 'https://cdn.example.com/friend.png',
            },
          ],
        },
        groups: {
          items: [{ id: 'circle-1', name: 'Canonical circle', faceURL: null }],
        },
      },
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      audioCount: 1,
      mediaCount: 1,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'audio-1',
          type: 'AUDIO',
          objectKey: 'notes/user-1/audio.m4a',
          url: 'https://cdn.example.com/audio.m4a',
          mimeType: 'audio/mp4',
          size: 1024,
          width: null,
          height: null,
          durationMs: 4200,
          posterUrl: null,
          sortOrder: 0,
        },
      ],
    });

    await service.createNote('user-1', {
      title: 'Audio cards',
      media: [
        {
          type: 'AUDIO',
          objectKey: 'notes/user-1/audio.m4a',
          url: 'https://cdn.example.com/audio.m4a',
          mimeType: 'audio/mp4',
          durationMs: 4200,
          sortOrder: 0,
        },
      ],
      sections: {
        audio: {
          items: [
            {
              type: 'AUDIO',
              objectKey: 'notes/user-1/audio.m4a',
              url: 'https://cdn.example.com/audio.m4a',
              durationMs: 4200,
              sortOrder: 0,
            },
          ],
        },
        contacts: {
          items: [
            {
              id: 'friend-1',
              name: 'Spoofed name',
              faceURL: 'https://evil.example/avatar',
            },
          ],
        },
        groups: {
          items: [{ id: 'circle-1', name: 'Spoofed group', faceURL: null }],
        },
      },
    } as any);

    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          audioCount: 1,
          sections: expect.objectContaining({
            audio: expect.objectContaining({
              items: [expect.objectContaining({ type: 'AUDIO' })],
            }),
            contacts: {
              items: [
                {
                  id: 'friend-1',
                  name: 'Canonical friend',
                  faceURL: 'https://cdn.example.com/friend.png',
                },
              ],
            },
            groups: {
              items: [
                { id: 'circle-1', name: 'Canonical circle', faceURL: null },
              ],
            },
          }),
        }),
      }),
    );
  });

  it('rejects contact cards for users who are not accepted friends', async () => {
    prisma.friend.findMany.mockResolvedValueOnce([]);
    await expect(
      service.createNote('user-1', {
        title: 'Invalid card',
        media: [],
        sections: {
          contacts: { items: [{ id: 'stranger', name: 'Stranger' }] },
        },
      } as any),
    ).rejects.toThrow('Contact card target is not an accepted friend');
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  it('strips signed-url query before persisting note media (edit round-trip)', async () => {
    // 客户端 edit 时回传的是读到的短时签名 url；写库必须只存 base url，读取时才现签。
    const signed =
      'https://cdn.example.com/notes/user-1/a.jpg?X-Amz-Signature=old&X-Amz-Date=1';
    const base = 'https://cdn.example.com/notes/user-1/a.jpg';
    const row = {
      id: 'n1',
      ownerID: 'user-1',
      title: 't',
      content: 'c',
      contentJson: null,
      sections: {},
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T00:00:00.000Z'),
    };
    prisma.note.create.mockResolvedValueOnce(row);
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.note.update.mockResolvedValueOnce({
      ...row,
      groupMemberships: [],
      coverMedia: null,
      media: [],
    });

    await service.createNote('user-1', {
      title: 't',
      content: 'c',
      media: [
        {
          type: 'IMAGE',
          objectKey: 'notes/user-1/a.jpg',
          url: signed,
          sortOrder: 0,
        },
      ],
    } as any);

    // NoteMedia 行存 base url（签名 query 已被 strip）。
    const rows = prisma.noteMedia.createMany.mock.calls[0][0].data;
    expect(rows[0].url).toBe(base);
    // sections JSON 里也不落签名。
    const storedSections = JSON.stringify(
      prisma.note.create.mock.calls[0][0].data.sections,
    );
    expect(storedSections).not.toContain('X-Amz-Signature');
  });

  it('rejects structured section media that is not part of the validated note media set', async () => {
    await expect(
      service.createNote('user-1', {
        title: 'unsafe sections',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/legit.jpg',
            url: 'https://cdn.example.com/legit.jpg',
            sortOrder: 0,
          },
        ],
        sections: {
          text: { content: 'hello' },
          media: {
            items: [
              {
                type: 'IMAGE',
                objectKey: 'notes/user-1/untracked.jpg',
                url: 'https://cdn.example.com/untracked.jpg',
                sortOrder: 0,
              },
            ],
          },
        },
      } as any),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('normalizes section-derived media sort orders across media and showcase sections', async () => {
    prisma.note.create.mockResolvedValueOnce({
      id: 'note-sort',
      ownerID: 'user-1',
      title: 'sort',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-sort',
      ownerID: 'user-1',
      title: 'sort',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      groupMemberships: [],
      coverMedia: null,
      media: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await service.createNote('user-1', {
      title: 'sort',
      media: [],
      sections: {
        media: {
          items: [
            {
              type: 'IMAGE',
              objectKey: 'notes/user-1/one.jpg',
              url: 'https://cdn.example.com/one.jpg',
              sortOrder: 0,
            },
          ],
        },
        showcase: {
          items: [
            {
              type: 'VIDEO',
              objectKey: 'notes/user-1/two.mp4',
              url: 'https://cdn.example.com/two.mp4',
              sortOrder: 0,
            },
          ],
        },
      },
    } as any);

    const data = prisma.noteMedia.createMany.mock.calls[0][0].data;
    expect(data.map((item: any) => item.sortOrder)).toEqual([0, 1]);
  });

  it('keeps showcase-only section media out of the body media section on create', async () => {
    const showcaseImage = {
      type: 'IMAGE',
      objectKey: 'notes/user-1/showcase.jpg',
      url: 'https://cdn.example.com/showcase.jpg',
      sortOrder: 0,
    };

    prisma.note.create.mockResolvedValueOnce({
      id: 'note-showcase-only',
      ownerID: 'user-1',
      title: 'showcase only',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-showcase-only',
      ownerID: 'user-1',
      title: 'showcase only',
      content: null,
      contentJson: null,
      sections: {
        text: { content: null, contentJson: null },
        media: { items: [] },
        showcase: { items: [showcaseImage] },
        location: null,
      },
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'media-1',
          ...showcaseImage,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await service.createNote('user-1', {
      title: 'showcase only',
      media: [],
      sections: {
        showcase: {
          items: [showcaseImage],
        },
      },
    } as any);

    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sections: expect.objectContaining({
            media: { items: [] },
            showcase: { items: [showcaseImage] },
          }),
        }),
      }),
    );
  });

  it('keeps an explicitly empty stored body media section empty on read', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-stored-sections',
      ownerID: 'user-1',
      title: 'stored sections',
      content: null,
      contentJson: null,
      sections: {
        text: { content: null, contentJson: null },
        media: { items: [] },
        showcase: {
          items: [
            {
              id: 'media-1',
              type: 'IMAGE',
              objectKey: 'notes/user-1/showcase.jpg',
              url: 'https://cdn.example.com/showcase.jpg',
              sortOrder: 0,
            },
          ],
        },
        location: null,
      },
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'media-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/showcase.jpg',
          url: 'https://cdn.example.com/showcase.jpg',
          sortOrder: 0,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getNote('user-1', 'note-stored-sections');

    expect(result.sections.media.items).toEqual([]);
    expect(result.sections.showcase.items).toHaveLength(1);
  });

  describe('summary card preview', () => {
    const contact = (n: number) => ({
      id: `user-${n}`,
      name: `联系人${n}`,
      faceURL: `https://cdn.example.com/u${n}.jpg`,
    });
    const noteWithCards = (ownerID: string) => ({
      id: 'note-cards',
      ownerID,
      title: '带名片的笔记',
      content: '正文',
      contentJson: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      collectedFrom: null,
      sections: {
        contacts: { items: [contact(1), contact(2), contact(3), contact(4)] },
        groups: {
          items: [
            // 旧版圈子卡片：id 是 OpenIM groupID，规范圈子 UUID 存在 circleId。
            {
              id: 'chat-group-1',
              circleId: 'circle-uuid-1',
              name: '玫瑰刺群',
              avatarUrl: 'https://cdn.example.com/g1.jpg',
            },
            { id: '', name: '缺 id 的坏数据' },
            // 独立群名片：服务端存的 conversationID 原样进摘要。
            {
              id: 'conv-standalone',
              name: '独立群',
              faceURL: null,
              conversationID: 'conv-standalone',
            },
          ],
        },
      },
      groupMemberships: [],
      media: [],
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    it('returns at most three card peers per kind to the owner, with total counts', async () => {
      prisma.note.findMany.mockResolvedValueOnce([noteWithCards('user-1')]);

      const [item] = (await service.listNotes('user-1', {})).items;

      expect(item.cardPreview).toEqual({
        contacts: [
          {
            id: 'user-1',
            name: '联系人1',
            faceURL: 'https://cdn.example.com/u1.jpg',
          },
          {
            id: 'user-2',
            name: '联系人2',
            faceURL: 'https://cdn.example.com/u2.jpg',
          },
          {
            id: 'user-3',
            name: '联系人3',
            faceURL: 'https://cdn.example.com/u3.jpg',
          },
        ],
        groups: [
          {
            id: 'chat-group-1',
            name: '玫瑰刺群',
            faceURL: 'https://cdn.example.com/g1.jpg',
            conversationID: null,
            circleId: 'circle-uuid-1',
          },
          {
            id: 'conv-standalone',
            name: '独立群',
            faceURL: null,
            conversationID: 'conv-standalone',
            circleId: null,
          },
        ],
      });
      expect(item.contactCount).toBe(4);
    });

    it('never exposes card peers to a non-owner viewer', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteWithCards('user-1'));

      const result = await service.getNote('user-2', 'note-cards');

      expect(result.cardPreview).toEqual({ contacts: [], groups: [] });
      expect(result.contactCount).toBe(0);
      expect(result.groupCardCount).toBe(0);
    });

    // 11.16 测试清单:「我的笔记」要能按地址搜 —— 摘要带位置文字,只给主人。
    const withLocation = (ownerID: string) => {
      const note = noteWithCards(ownerID);
      return {
        ...note,
        sections: {
          ...note.sections,
          location: {
            latitude: 31.2,
            longitude: 121.4,
            title: ' 静安店 ',
            address: '上海市静安区南京西路 1 号',
          },
        },
      };
    };

    it('gives the owner the location title and address for searching', async () => {
      prisma.note.findMany.mockResolvedValueOnce([withLocation('user-1')]);

      const [item] = (await service.listNotes('user-1', {})).items;

      expect(item.locationLabel).toBe('静安店 上海市静安区南京西路 1 号');
    });

    it('never exposes the location label to a non-owner viewer', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(withLocation('user-1'));

      const result = await service.getNote('user-2', 'note-cards');

      expect(result.locationLabel).toBeNull();
    });

    // 群笔记页要能按地址搜、按城市分组:群成员本来就能点进详情看到位置,
    // 群笔记列表把位置文字一起给成员,不多暴露什么。
    it('gives group members the location label of the notes bound to their group', async () => {
      prisma.chatMember.findUnique.mockResolvedValueOnce({ leftAt: null });
      prisma.note.findMany.mockResolvedValueOnce([withLocation('user-1')]);

      const [item] = await service.listGroupBoundNotes('user-2', 'conv-1');

      expect(item.locationLabel).toBe('静安店 上海市静安区南京西路 1 号');
      // 其余主人私有字段照旧不给。
      expect(item.remark).toBeNull();
      expect(item.sourceConversationID).toBeNull();
    });
  });

  it('lists only the owner notes with summary fields', async () => {
    prisma.note.findMany.mockResolvedValueOnce([
      {
        id: 'note-1',
        ownerID: 'user-1',
        title: '测试笔记',
        content: '这是一条很长很长的正文内容',
        status: 'ACTIVE',
        available: true,
        pinned: true,
        imageCount: 3,
        videoCount: 1,
        createdAt: new Date('2026-04-09T00:00:00.000Z'),
        updatedAt: new Date('2026-04-09T10:00:00.000Z'),
        groupMemberships: [{ group: { id: 'group-1', name: '上海' } }],
        coverMedia: {
          id: 'media-1',
          type: 'IMAGE',
          url: 'https://cdn.example.com/1.jpg',
        },
      },
    ]);

    const result = (await service.listNotes('user-1', { status: 'ACTIVE' }))
      .items;

    expect(prisma.note.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerID: 'user-1',
          status: 'ACTIVE',
        }),
      }),
    );
    expect(result[0]).toMatchObject({
      id: 'note-1',
      ownerId: 'user-1',
      canEdit: true,
      title: '测试笔记',
      contentPreview: expect.any(String),
      imageCount: 3,
      videoCount: 1,
      groups: [{ id: 'group-1', name: '上海' }],
    });
  });

  // app 的 fetchNotes / fetchDeletedNotes 从不传 page/limit，而响应体必须保持数组：
  // 以前默认 take 50，第 51 条起被静默截掉。默认页放到 500，多取一行判断 hasMore，
  // 由 controller 放进 X-Has-More 响应头。
  const listRow = (index: number, status = 'ACTIVE') => ({
    id: `note-${index}`,
    ownerID: 'user-1',
    title: `笔记 ${index}`,
    content: null,
    sections: null,
    status,
    available: true,
    pinned: false,
    imageCount: 0,
    videoCount: 0,
    mediaCount: 0,
    groupMemberships: [],
    media: [],
    coverMedia: null,
    createdAt: new Date('2026-04-09T00:00:00.000Z'),
    updatedAt: new Date('2026-04-09T00:00:00.000Z'),
  });

  it('lists up to 500 notes by default and reports hasMore from one extra row', async () => {
    prisma.note.findMany.mockResolvedValueOnce(
      Array.from({ length: 501 }, (_, index) => listRow(index)),
    );

    const page = await service.listNotes('user-1', {});

    expect(prisma.note.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 501, skip: 0 }),
    );
    expect(page.items).toHaveLength(500);
    expect(page.items[499].id).toBe('note-499');
    expect(page.hasMore).toBe(true);
  });

  it('reports hasMore=false when an explicit page is not full', async () => {
    prisma.note.findMany.mockResolvedValueOnce([listRow(0), listRow(1)]);

    const page = await service.listNotes('user-1', { page: 2, limit: 20 });

    expect(prisma.note.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 21, skip: 20 }),
    );
    expect(page.items.map((note) => note.id)).toEqual(['note-0', 'note-1']);
    expect(page.hasMore).toBe(false);
  });

  it('lists up to 500 recycle-bin notes by default and reports hasMore', async () => {
    prisma.note.findMany.mockResolvedValueOnce(
      Array.from({ length: 501 }, (_, index) => listRow(index, 'DELETED')),
    );

    const page = await service.listDeletedNotes('user-1');

    expect(prisma.note.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerID: 'user-1', status: 'DELETED' },
        orderBy: { updatedAt: 'desc' },
        take: 501,
        skip: 0,
      }),
    );
    expect(page.items).toHaveLength(500);
    expect(page.items[0].status).toBe('DELETED');
    expect(page.hasMore).toBe(true);
  });

  it('fails note reads with 503 instead of exposing an unsigned media URL', async () => {
    prisma.note.findMany.mockResolvedValueOnce([
      {
        id: 'note-private',
        ownerID: 'user-1',
        title: 'private',
        content: null,
        sections: null,
        status: 'ACTIVE',
        available: false,
        pinned: false,
        imageCount: 1,
        videoCount: 0,
        mediaCount: 1,
        groupMemberships: [],
        coverMedia: null,
        media: [
          {
            id: 'media-private',
            type: 'IMAGE',
            objectKey: 'notes/user-1/private.jpg',
            url: 'https://api.example.com/circle/notes/user-1/private.jpg',
            sortOrder: 0,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    uploadService.createPresignedGetUrl.mockRejectedValueOnce(
      new Error('signing unavailable'),
    );

    await expect(service.listNotes('user-1', {})).rejects.toMatchObject({
      status: 503,
    });
  });

  // 列表摘要只取标量列，派生字段走 SQL 投影；摘要里唯一的媒体 url 是封面，只签它。
  describe('listGroupBoundNotes (members see the group bound notes read-only)', () => {
    it('lists available source notes bound to the group, 下架 ones included', async () => {
      prisma.chatMember.findUnique.mockResolvedValueOnce({ leftAt: null });
      prisma.note.findMany.mockResolvedValueOnce([
        listRow(0),
        listRow(1, 'UNLISTED'),
      ]);

      const items = await service.listGroupBoundNotes('viewer-1', 'conv-1');

      expect(prisma.chatMember.findUnique).toHaveBeenCalledWith({
        where: {
          conversationID_userID: {
            conversationID: 'conv-1',
            userID: 'viewer-1',
          },
        },
        select: { leftAt: true },
      });
      // 下架（UNLISTED）的照常列出（带真实状态），不可见的、已删除的不列。
      expect(prisma.note.findMany.mock.calls[0][0].where).toEqual({
        sourceConversationID: 'conv-1',
        collectedFromNoteID: null,
        status: { not: 'DELETED' },
        available: true,
      });
      expect(items.map((item) => [item.id, item.status])).toEqual([
        ['note-0', 'ACTIVE'],
        ['note-1', 'UNLISTED'],
      ]);
    });

    it.each([
      ['never joined', null],
      ['already left', { leftAt: new Date('2026-11-01T00:00:00.000Z') }],
    ])('refuses a viewer who %s', async (_case, seat) => {
      prisma.chatMember.findUnique.mockResolvedValueOnce(seat);

      await expect(
        service.listGroupBoundNotes('viewer-1', 'conv-1'),
      ).rejects.toMatchObject({
        response: { errorCode: 'CHAT_NOT_MEMBER' },
      });
      expect(prisma.note.findMany).not.toHaveBeenCalled();
    });
  });

  describe('list summaries without full rows', () => {
    const mediaRow = (id: string, type: string, sortOrder: number) => ({
      id,
      type,
      objectKey: `notes/user-1/${id}.jpg`,
      url: `https://api.example.com/circle/notes/user-1/${id}.jpg`,
      posterUrl:
        type === 'VIDEO'
          ? `https://api.example.com/circle/notes/user-1/${id}-poster.jpg`
          : null,
      sortOrder,
    });
    const richRow = {
      ...listRow(0),
      content: '正文',
      media: [
        mediaRow('img-0', 'IMAGE', 0),
        mediaRow('vid-1', 'VIDEO', 1),
        mediaRow('img-2', 'IMAGE', 2),
      ],
      sections: {
        showcase: {
          items: [
            {
              url: 'https://api.example.com/circle/notes/user-1/extra.jpg',
              objectKey: 'notes/user-1/extra.jpg',
            },
          ],
        },
      },
    };

    it('selects only summary columns and signs only the cover', async () => {
      prisma.note.findMany.mockResolvedValueOnce([richRow]);

      const [item] = (await service.listNotes('user-1', {})).items;

      const args = prisma.note.findMany.mock.calls[0][0];
      expect(args.include).toBeUndefined();
      for (const heavy of ['content', 'contentJson', 'sections', 'media']) {
        expect(args.select).not.toHaveProperty(heavy);
      }
      expect(uploadService.createPresignedGetUrl).toHaveBeenCalledTimes(1);
      expect(uploadService.createPresignedGetUrl.mock.calls[0][0]).toBe(
        'notes/user-1/img-0.jpg',
      );
      expect(item.cover).toEqual({
        id: 'img-0',
        type: 'IMAGE',
        url: expect.stringContaining(
          'https://signed.example.com/notes/user-1/img-0.jpg',
        ),
      });
      expect(item.showcaseCount).toBe(1);
    });

    // 列表每行只画一张 72pt 的封面，却要下载整张原图。图片媒体的 posterUrl 存的是
    // 客户端上传的小图，摘要里签好名一起给，列表就不必再碰原图。
    it('signs the cover thumbnail next to the original', async () => {
      const cover = {
        ...mediaRow('img-0', 'IMAGE', 0),
        posterUrl:
          'https://api.example.com/circle/notes/user-1/img-0-thumb.jpg',
      };
      prisma.note.findMany.mockResolvedValueOnce([
        { ...richRow, media: [cover] },
      ]);

      const [item] = (await service.listNotes('user-1', {})).items;

      expect(item.cover).toEqual({
        id: 'img-0',
        type: 'IMAGE',
        url: expect.stringContaining(
          'https://signed.example.com/notes/user-1/img-0.jpg',
        ),
        thumbUrl: expect.stringContaining(
          'https://signed.example.com/notes/user-1/img-0-thumb.jpg',
        ),
      });
    });

    it("never signs a cover thumbnail that points at another user's object", async () => {
      const cover = {
        ...mediaRow('img-0', 'IMAGE', 0),
        posterUrl: 'https://api.example.com/circle/notes/victim/secret.jpg',
      };
      prisma.note.findMany.mockResolvedValueOnce([
        { ...richRow, media: [cover] },
      ]);

      const [item] = (await service.listNotes('user-1', {})).items;

      expect(
        uploadService.createPresignedGetUrl.mock.calls.map(
          (call: unknown[]) => call[0],
        ),
      ).toEqual(['notes/user-1/img-0.jpg']);
      expect(item.cover).not.toHaveProperty('thumbUrl');
    });

    it('gives the detail response the same cover thumbnail as the list', async () => {
      const cover = {
        ...mediaRow('img-0', 'IMAGE', 0),
        noteID: richRow.id,
        posterUrl:
          'https://api.example.com/circle/notes/user-1/img-0-thumb.jpg',
      };
      prisma.note.findFirst.mockResolvedValueOnce({
        ...richRow,
        sections: null,
        media: [cover],
        coverMedia: cover,
      });

      const detail = await service.getNote('user-1', richRow.id);

      expect(detail.cover).toEqual(
        expect.objectContaining({
          thumbUrl: expect.stringContaining(
            'https://signed.example.com/notes/user-1/img-0-thumb.jpg',
          ),
        }),
      );
    });

    it.each([
      ['listDeletedNotes', () => service.listDeletedNotes('user-1')],
      [
        'listGroupBoundNotes',
        () => service.listGroupBoundNotes('user-1', 'conv-1'),
      ],
      [
        'resolveShareLink',
        () => {
          prisma.noteShareLink.findUnique.mockResolvedValueOnce({
            ownerID: 'user-1',
            token: 'tok',
            title: 't',
            status: null,
            group: null,
            groupID: null,
            search: null,
            noteIDs: [],
            expiresAt: null,
            revokedAt: null,
          });
          return service.resolveShareLink('tok');
        },
      ],
    ])('%s uses the same summary-only select', async (_name, run) => {
      prisma.note.findMany.mockResolvedValueOnce([richRow]);

      await run();

      const args = prisma.note.findMany.mock.calls[0][0];
      expect(args.include).toBeUndefined();
      expect(args.select).toEqual(
        expect.objectContaining({ id: true, title: true, updatedAt: true }),
      );
      expect(args.select).not.toHaveProperty('content');
      expect(uploadService.createPresignedGetUrl).toHaveBeenCalledTimes(1);
    });

    it('reads the full content only when the head cannot decide the preview', async () => {
      const longHead = ' '.repeat(1024);
      prisma.note.findMany.mockResolvedValueOnce([listRow(0), listRow(1)]);
      prisma.$queryRaw.mockImplementationOnce(async () => [
        {
          ...summaryProjectionFromFixture('note-0', null),
          contentHead: longHead,
        },
        {
          ...summaryProjectionFromFixture('note-1', null),
          contentHead: `${'字'.repeat(1024)}`,
        },
      ]);
      prisma.note.findMany.mockResolvedValueOnce([
        { id: 'note-0', content: `${longHead}${'\n'.repeat(10)}结尾的正文` },
      ]);

      const { items } = await service.listNotes('user-1', {});

      expect(prisma.note.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['note-0'] } },
        select: { id: true, content: true },
      });
      expect(items[0]).toMatchObject({
        contentPreview: '结尾的正文',
        hasText: true,
      });
      // 开头 1024 个字已经够定出预览：不补读，截到 120 个字加省略号。
      expect(items[1].contentPreview).toBe(`${'字'.repeat(120)}...`);
    });

    it('drops a note that was purged between the page read and its projection', async () => {
      prisma.note.findMany.mockResolvedValueOnce([listRow(0), listRow(1)]);
      prisma.$queryRaw.mockImplementationOnce(async () => [
        summaryProjectionFromFixture('note-1', null),
      ]);

      const { items, hasMore } = await service.listNotes('user-1', {});

      expect(items.map((item) => item.id)).toEqual(['note-1']);
      expect(hasMore).toBe(false);
    });
  });

  it('returns a note detail with owner edit metadata', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '测试笔记',
      content: '完整正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      groupMemberships: [],
      media: [
        {
          id: 'media-1',
          type: 'IMAGE',
          url: 'https://cdn.example.com/1.jpg',
          sortOrder: 0,
        },
        {
          id: 'media-2',
          type: 'VIDEO',
          url: 'https://cdn.example.com/1.mp4',
          posterUrl: 'https://cdn.example.com/1-cover.jpg',
          sortOrder: 1,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getNote('user-1', 'note-1');

    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-1',
          status: { not: 'DELETED' },
          OR: [
            { ownerID: 'user-1' },
            { available: true, status: { not: 'DELETED' } },
          ],
        },
      }),
    );
    expect(result.media).toHaveLength(2);
    expect(result).toMatchObject({
      ownerId: 'user-1',
      canEdit: true,
    });
  });

  it('lets non-owners read available notes without edit permission or private organisation', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '群里分享的笔记',
      content: '完整正文',
      status: 'ACTIVE',
      available: true,
      // 置顶与分组是主人整理自己笔记本的私人标记，与 remark / collectedFrom 一样
      // 不随笔记内容外发：非主人视角恒为 pinned=false、groups=[]。
      pinned: true,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      groupMemberships: [{ group: { id: 'group-1', name: '主人的私人分组' } }],
      media: [],
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getNote('user-2', 'note-1');

    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-1',
          status: { not: 'DELETED' },
          OR: [
            { ownerID: 'user-2' },
            { available: true, status: { not: 'DELETED' } },
          ],
        },
      }),
    );
    expect(result).toMatchObject({
      id: 'note-1',
      ownerId: 'user-1',
      canEdit: false,
      pinned: false,
      groups: [],
    });
  });

  // 2026-11 两种下架合并：下架（UNLISTED）的笔记他人照常可读、带真实状态；
  // 主人要藏起来用 available=false —— 非主人分支只放行 available 的。
  it('lets non-owners read a 下架 note with its real UNLISTED status', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '下架的笔记',
      content: '完整正文',
      status: 'UNLISTED',
      unlistedAt: new Date('2026-11-01T00:00:00.000Z'),
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      groupMemberships: [],
      media: [],
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getNote('user-2', 'note-1');

    expect(result).toMatchObject({
      id: 'note-1',
      canEdit: false,
      status: 'UNLISTED',
      unlistedAt: new Date('2026-11-01T00:00:00.000Z'),
    });
  });

  it('hides a note marked unavailable from non-owners', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(service.getNote('user-2', 'note-1')).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-1',
          status: { not: 'DELETED' },
          OR: [
            { ownerID: 'user-2' },
            { available: true, status: { not: 'DELETED' } },
          ],
        },
      }),
    );
  });

  it('lets the owner read an unlisted note with its real groups and pinned flag', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
      title: '隐藏的笔记',
      content: '完整正文',
      status: 'UNLISTED',
      available: true,
      pinned: true,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      groupMemberships: [{ group: { id: 'group-1', name: '主人的私人分组' } }],
      media: [],
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getNote('user-1', 'note-1');

    expect(result).toMatchObject({
      id: 'note-1',
      canEdit: true,
      status: 'UNLISTED',
      pinned: true,
      groups: [{ id: 'group-1', name: '主人的私人分组' }],
    });
  });

  it('refuses to export another user note that is marked unavailable', async () => {
    // 导出与 getNote 共用 readableByViewer：非主人只能导出 available 的（上架或下架）笔记，
    // 否则主人隐藏（available=false）的内容换个入口仍能被整份打包带走。
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.createNoteExport('user-2', 'note-1', {
        format: 'PDF',
        scope: 'ALL',
      }),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-1',
          status: { not: 'DELETED' },
          OR: [
            { ownerID: 'user-2' },
            { available: true, status: { not: 'DELETED' } },
          ],
        },
      }),
    );
    expect(uploadService.uploadBuffer).not.toHaveBeenCalled();
  });

  it('returns an available shared note to an authorized chat guest without private metadata', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-shared',
      ownerID: 'user-1',
      title: '群里分享的笔记',
      content: '完整正文',
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: true,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      collectedFrom: { conversationID: 'owner-private-location' },
      groupMemberships: [{ group: { id: 'group-1', name: '主人的私人分组' } }],
      media: [],
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.getSharedNoteForGuest('note-shared');

    // 访客没有「自己的笔记」分支：与 getNote 的非主人分支同口径，上架、下架都可读，
    // 不可见（available=false）的不行。
    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-shared',
          status: { not: 'DELETED' },
          available: true,
        },
      }),
    );
    expect(result).toMatchObject({
      id: 'note-shared',
      canEdit: false,
      collectedFrom: null,
      pinned: false,
      groups: [],
    });
  });

  it('does not expose an unavailable or deleted shared note to a guest', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(service.getSharedNoteForGuest('note-private')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects reading a deleted or unavailable note owned by someone else', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(service.getNote('user-1', 'note-2')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('exports all note images as a downloadable zip artifact', async () => {
    const expiresAt = new Date('2026-06-29T12:15:00.000Z');
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-export',
      ownerID: 'user-1',
      title: '导出测试',
      content: '正文',
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 2,
      videoCount: 1,
      mediaCount: 3,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'img-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.jpg',
          url: 'https://cdn.example.com/1.jpg',
          mimeType: 'image/jpeg',
          size: 10,
          sortOrder: 0,
        },
        {
          id: 'video-1',
          type: 'VIDEO',
          objectKey: 'notes/user-1/1.mp4',
          url: 'https://cdn.example.com/1.mp4',
          mimeType: 'video/mp4',
          size: 20,
          sortOrder: 1,
        },
        {
          id: 'img-2',
          type: 'IMAGE',
          objectKey: 'notes/user-1/2.jpg',
          url: 'https://cdn.example.com/2.jpg',
          mimeType: 'image/jpeg',
          size: 30,
          sortOrder: 2,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    uploadService.uploadBuffer.mockResolvedValueOnce({
      url: 'https://cdn.example.com/note-exports/user-1/note-export/images.zip',
      key: 'note-exports/user-1/note-export/images.zip',
      size: 1234,
      expiresAt,
    });
    uploadService.downloadObjectBuffer
      .mockResolvedValueOnce(Buffer.from('image-one'))
      .mockResolvedValueOnce(Buffer.from('image-two'));

    const result = await (service as any).createNoteExport(
      'user-1',
      'note-export',
      {
        format: 'IMAGES',
        scope: 'ALL',
      },
    );

    expect(uploadService.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringMatching(
          /^note-exports\/user-1\/note-export\/.+\.zip$/,
        ),
        contentType: 'application/zip',
        expiresInSeconds: 900,
      }),
    );
    const uploaded = uploadService.uploadBuffer.mock.calls[0][0].body as Buffer;
    expect(uploaded.subarray(0, 2).toString()).toBe('PK');
    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledWith(
      'notes/user-1/1.jpg',
      8 * 1024 * 1024,
    );
    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledWith(
      'notes/user-1/2.jpg',
      8 * 1024 * 1024,
    );
    expect(uploadService.createPresignedGetUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^note-exports\/user-1\/note-export\/.+\.zip$/),
      900,
    );
    expect(result).toMatchObject({
      url: expect.stringMatching(
        /^https:\/\/signed\.example\.com\/note-exports\/user-1\/note-export\/.+\.zip\?expires=900$/,
      ),
      filename: '导出测试-images.zip',
      mimeType: 'application/zip',
      size: 1234,
      expiresAt,
    });
  });

  // key 用内容哈希是为了让「同一篇没改过的笔记反复导出」复用同一个对象。
  // 但带媒体的笔记在导出前会现签一批预签名 URL,签名每次都不同,这些 URL 直接
  // 嵌在 SVG/PDF 里 —— 若拿 body 去算哈希,key 每次都变,每导出一次就多留一个
  // 永久对象,防磁盘耗尽的整个机制形同虚设。指纹必须取自稳定量。
  it('exports a PNG with all images, repeated text regions and an authorized video poster in saved order', async () => {
    const media = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      type: 'IMAGE',
      objectKey: `notes/user-1/${id}.png`,
      url: `https://cdn.example.com/circle/notes/user-1/${id}.png`,
      mimeType: 'image/png',
      size: 10,
      sortOrder: 0,
    }));
    const video = {
      id: 'v',
      type: 'VIDEO',
      objectKey: 'notes/user-1/v.mp4',
      url: 'https://cdn.example.com/circle/notes/user-1/v.mp4',
      posterUrl: 'https://cdn.example.com/circle/notes/user-1/poster.png',
      sortOrder: 5,
    };
    const layout = {
      type: 'noteLayout',
      props: {
        blocks: [
          { id: 'i1', kind: 'image' },
          { id: 't1', kind: 'text' },
          { id: 'i2', kind: 'image' },
          { id: 't2', kind: 'text' },
          { id: 'v', kind: 'video' },
          { id: 'loc', kind: 'location' },
        ],
        textBlocks: [
          {
            id: 't1',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: '第一段' }],
              },
            ],
          },
          {
            id: 't2',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: '第二段' }],
              },
            ],
          },
        ],
        mediaBlocks: [
          { id: 'i1', target: 'media', objectKeys: [media[0].objectKey] },
          {
            id: 'i2',
            target: 'media',
            objectKeys: media.slice(1).map((item) => item.objectKey),
          },
        ],
      },
    };
    const row = {
      id: 'ordered-export',
      ownerID: 'user-1',
      title: '整篇笔记',
      status: 'ACTIVE',
      available: true,
      content: '合并正文',
      contentJson: [layout],
      media: [...media, video],
      groupMemberships: [],
      sections: {
        text: { content: '合并正文', contentJson: [layout] },
        media: { items: [...media, video] },
        showcase: { items: [] },
        location: { title: '公园', address: '一号路' },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    prisma.note.findFirst.mockResolvedValueOnce(row);
    uploadService.uploadBuffer.mockResolvedValueOnce({ size: 8 });
    const result = await service.createNoteExport('user-1', row.id, {
      format: 'IMAGE',
    });
    expect(result).toMatchObject({
      filename: '整篇笔记.png',
      mimeType: 'image/png',
    });
    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toEqual([
      { type: 'media', label: '图片', key: media[0].objectKey, video: false },
      { type: 'text', text: '第一段' },
      ...media.slice(1).map((item) => ({
        type: 'media',
        label: '图片',
        key: item.objectKey,
        video: false,
      })),
      { type: 'text', text: '第二段' },
      {
        type: 'media',
        label: '视频',
        key: 'notes/user-1/poster.png',
        video: true,
      },
      { type: 'text', text: '公园\n一号路' },
    ]);
    await jest.mocked(renderNoteLongImage).mock.calls[0][2](media[0].objectKey);
    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledWith(
      media[0].objectKey,
      8 * 1024 * 1024,
      expect.any(AbortSignal),
    );
    expect(uploadService.downloadObjectBuffer).not.toHaveBeenCalledWith(
      video.objectKey,
      expect.anything(),
      expect.anything(),
    );
    expect(uploadService.uploadBuffer.mock.calls[0][0]).toMatchObject({
      contentType: 'image/png',
    });
  });

  it('retains coordinate-only locations in the long image', async () => {
    await (service as any).createLongImagePng({
      title: '位置笔记',
      media: [],
      sections: { location: { latitude: 31.23, longitude: 121.47 } },
    });
    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toContainEqual({
      type: 'text',
      text: '31.23, 121.47',
    });
  });

  it('exports a photo once when legacy creation stores it in both media and showcase', async () => {
    const photo = {
      type: 'IMAGE' as const,
      objectKey: 'notes/user-1/legacy.png',
      url: 'https://cdn.example.com/circle/notes/user-1/legacy.png',
      sortOrder: 0,
    };
    const row = {
      id: 'legacy-photo',
      ownerID: 'user-1',
      title: 'Legacy photo',
      status: 'ACTIVE',
      available: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      groupMemberships: [],
      media: [photo],
    };
    prisma.note.create.mockImplementationOnce(async ({ data }) => ({
      ...row,
      ...data,
    }));
    prisma.note.update.mockImplementationOnce(async () => ({
      ...row,
      ...prisma.note.create.mock.calls[0][0].data,
    }));
    await service.createNote('user-1', { title: row.title, media: [photo] });
    const saved = await prisma.note.update.mock.results[0].value;
    expect(saved.sections.media.items).toHaveLength(1);
    expect(saved.sections.showcase.items).toHaveLength(1);
    prisma.note.findFirst.mockResolvedValueOnce(saved);
    uploadService.uploadBuffer.mockResolvedValueOnce({ size: 8 });
    uploadService.downloadObjectBuffer.mockClear();

    await service.createNoteExport('user-1', row.id, { format: 'IMAGE' });

    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toEqual([
      { type: 'media', label: '图片', key: photo.objectKey, video: false },
    ]);
    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledTimes(1);
  });

  it('recovers legacy mixed-media videos immediately after the image region like the detail page', async () => {
    const media = [
      { type: 'IMAGE', objectKey: 'notes/user-1/image.png' },
      { type: 'VIDEO', objectKey: 'notes/user-1/video.mp4' },
    ];
    const layout = { type: 'noteLayout', props: { order: ['image', 'text'] } };
    await (service as any).createLongImagePng({
      title: '旧笔记',
      media,
      sections: {
        text: { content: '正文', contentJson: [layout] },
        media: { items: media },
      },
    });
    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toEqual([
      {
        type: 'media',
        label: '图片',
        key: 'notes/user-1/image.png',
        video: false,
      },
      { type: 'media', label: '视频', key: null, video: true },
      { type: 'text', text: '正文' },
    ]);
  });

  it('rejects a section image outside the note inventory without downloading it', async () => {
    await expect(
      (service as any).createLongImagePng({
        title: '笔记',
        media: [],
        sections: {
          media: {
            items: [{ type: 'IMAGE', objectKey: 'notes/other/private.png' }],
          },
          showcase: { items: [] },
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(uploadService.downloadObjectBuffer).not.toHaveBeenCalled();
  });

  it('does not download video posters belonging to a different owner', async () => {
    const video = {
      type: 'VIDEO',
      objectKey: 'notes/user-1/v.mp4',
      posterUrl: 'https://cdn.example.com/circle/notes/other/private.png',
    };
    await (service as any).createLongImagePng({
      title: '笔记',
      media: [video],
      sections: { media: { items: [video] }, showcase: { items: [] } },
    });
    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toEqual([
      { type: 'media', label: '视频', key: null, video: true },
    ]);
    expect(uploadService.downloadObjectBuffer).not.toHaveBeenCalled();
  });

  it('reuses one object key across repeated exports of an unchanged media note', async () => {
    const mediaNote = () => ({
      id: 'note-stable',
      ownerID: 'user-1',
      title: '稳定导出',
      content: '正文',
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'img-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/stable.jpg',
          url: 'https://cdn.example.com/stable.jpg',
          mimeType: 'image/jpeg',
          size: 10,
          sortOrder: 0,
        },
      ],
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      // 两次导出之间笔记没有任何改动。
      updatedAt: new Date('2026-06-02T00:00:00.000Z'),
    });
    prisma.note.findFirst
      .mockResolvedValueOnce(mediaNote())
      .mockResolvedValueOnce(mediaNote());
    // 真实签名每次都不同 —— 默认那个确定性 mock 会让这条回归测试永远是绿的。
    let signature = 0;
    uploadService.createPresignedGetUrl.mockImplementation((key: string) => {
      signature += 1;
      return Promise.resolve({
        url: `https://signed.example.com/${key}?sig=${signature}`,
        expiresAt: new Date('2026-06-29T12:15:00.000Z'),
      });
    });
    uploadService.uploadBuffer.mockResolvedValue({
      url: 'https://cdn.example.com/note-exports/user-1/note-stable/a.svg',
      key: 'note-exports/user-1/note-stable/a.svg',
      size: 1234,
      expiresAt: new Date('2026-06-29T12:15:00.000Z'),
    });

    for (let round = 0; round < 2; round += 1) {
      await (service as any).createNoteExport('user-1', 'note-stable', {
        format: 'IMAGE',
      });
    }

    const keys = uploadService.uploadBuffer.mock.calls.map(
      ([args]: [{ key: string }]) => args.key,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    // 签名确实变过,否则这条测试没有区分力。
    expect(signature).toBeGreaterThan(2);
  });

  it('exports PDF with embedded note images from storage objects', async () => {
    const expiresAt = new Date('2026-06-29T12:15:00.000Z');
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-pdf',
      ownerID: 'user-1',
      title: 'PDF测试',
      content: '正文',
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'img-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.png',
          url: 'https://cdn.example.com/1.png',
          mimeType: 'image/png',
          size: 10,
          sortOrder: 0,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    uploadService.downloadObjectBuffer.mockResolvedValueOnce(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    uploadService.uploadBuffer.mockResolvedValueOnce({
      url: 'https://cdn.example.com/note-exports/user-1/note-pdf/pdf.pdf',
      key: 'note-exports/user-1/note-pdf/pdf.pdf',
      size: 2048,
      expiresAt,
    });

    const result = await service.createNoteExport('user-1', 'note-pdf', {
      format: 'PDF',
      scope: 'ALL',
    });

    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledWith(
      'notes/user-1/1.png',
      8 * 1024 * 1024,
    );
    const body = uploadService.uploadBuffer.mock.calls[0][0].body as Buffer;
    expect(body.subarray(0, 5).toString()).toBe('%PDF-');
    // 导出件里嵌的是现签 URL，不再是原始直链（notes/* 已不匿名可读，直链对收件人 403）。
    expect(body.toString('latin1')).toContain(
      'https://signed.example.com/notes/user-1/1.png',
    );
    expect(body.toString('latin1')).not.toContain(
      'https://cdn.example.com/1.png',
    );
    expect(result).toMatchObject({
      filename: 'PDF测试.pdf',
      mimeType: 'application/pdf',
      url: expect.stringMatching(
        /^https:\/\/signed\.example\.com\/note-exports\/user-1\/note-pdf\/.+\.pdf\?expires=900$/,
      ),
      expiresAt,
    });
  });

  it('renders the long image from authorized storage keys without putting media URLs into the artifact', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-svg-presign',
      ownerID: 'user-1',
      title: '长图导出',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      media: [
        {
          id: 'img-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.png',
          url: 'https://cdn.example.com/circle/notes/user-1/1.png',
          mimeType: 'image/png',
          size: 10,
          sortOrder: 0,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    uploadService.uploadBuffer.mockResolvedValueOnce({
      url: 'https://cdn.example.com/note-exports/user-1/note-svg-presign/a.svg',
      key: 'note-exports/user-1/note-svg-presign/a.svg',
      size: 512,
      expiresAt: new Date('2026-06-29T12:15:00.000Z'),
    });
    uploadService.downloadObjectBuffer.mockResolvedValueOnce(
      Buffer.from('embedded-image'),
    );

    await service.createNoteExport('user-1', 'note-svg-presign', {
      format: 'IMAGE',
      scope: 'ALL',
    } as never);

    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toContainEqual({
      type: 'media',
      key: 'notes/user-1/1.png',
      label: '图片',
      video: false,
    });
    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledWith(
      'notes/user-1/1.png',
      8 * 1024 * 1024,
      expect.any(AbortSignal),
    );
    expect(
      uploadService.uploadBuffer.mock.calls[0][0].body
        .subarray(0, 8)
        .toString('hex'),
    ).toBe('89504e470d0a1a0a');
  });

  it.each([
    { name: 'the read deadline', expired: true, errorName: 'AbortError' },
    { name: 'an unrelated abort', expired: false, errorName: 'AbortError' },
    { name: 'a storage failure', expired: true, errorName: 'Error' },
  ])(
    'handles $name during a PNG media read',
    async ({ expired, errorName }) => {
      prisma.note.findFirst.mockResolvedValueOnce({
        id: 'note-png-timeout',
        ownerID: 'user-1',
        title: 'PNG export',
        status: 'ACTIVE',
        available: true,
        groupMemberships: [],
        media: [
          {
            id: 'img-1',
            type: 'IMAGE',
            objectKey: 'notes/user-1/1.png',
            url: 'https://cdn.example.com/circle/notes/user-1/1.png',
            mimeType: 'image/png',
            size: 10,
            sortOrder: 0,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const controller = new AbortController();
      const deadline = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValueOnce(controller.signal);
      const storageError = Object.assign(new Error('storage read failed'), {
        name: errorName,
      });
      uploadService.downloadObjectBuffer.mockImplementationOnce(async () => {
        if (expired)
          controller.abort(new DOMException('Timed out', 'TimeoutError'));
        throw storageError;
      });

      try {
        const result = service.createNoteExport('user-1', 'note-png-timeout', {
          format: 'IMAGE',
          scope: 'ALL',
        } as never);

        if (expired && errorName === 'AbortError') {
          await expect(result).rejects.toMatchObject({ status: 504 });
        } else {
          await expect(result).rejects.toBe(storageError);
        }
        expect(uploadService.uploadBuffer).not.toHaveBeenCalled();
      } finally {
        deadline.mockRestore();
      }
    },
  );

  it('includes showcase-only media in PDF and long-image exports', async () => {
    const noteRow = {
      id: 'note-showcase-export',
      ownerID: 'user-1',
      title: '展示导出',
      content: '正文',
      contentJson: null,
      sections: {
        text: { content: '正文', contentJson: null },
        media: { items: [] },
        showcase: {
          items: [
            {
              type: 'IMAGE',
              objectKey: 'notes/user-1/show.png',
              url: 'https://cdn.example.com/show.png',
              sortOrder: 0,
            },
          ],
        },
        location: null,
      },
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'img-show',
          type: 'IMAGE',
          objectKey: 'notes/user-1/show.png',
          url: 'https://cdn.example.com/show.png',
          mimeType: 'image/png',
          size: 10,
          sortOrder: 0,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    prisma.note.findFirst
      .mockResolvedValueOnce(noteRow)
      .mockResolvedValueOnce(noteRow);
    uploadService.downloadObjectBuffer.mockResolvedValueOnce(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    uploadService.downloadObjectBuffer.mockResolvedValueOnce(
      Buffer.from('embedded-showcase-image'),
    );
    uploadService.uploadBuffer
      .mockResolvedValueOnce({
        url: 'https://cdn.example.com/pdf.pdf',
        key: 'note-exports/user-1/note-showcase-export/pdf.pdf',
        size: 2048,
        expiresAt: new Date('2026-06-29T12:15:00.000Z'),
      })
      .mockResolvedValueOnce({
        url: 'https://cdn.example.com/image.svg',
        key: 'note-exports/user-1/note-showcase-export/image.svg',
        size: 1024,
        expiresAt: new Date('2026-06-29T12:15:00.000Z'),
      });

    await service.createNoteExport('user-1', 'note-showcase-export', {
      format: 'PDF',
      scope: 'ALL',
    });
    await service.createNoteExport('user-1', 'note-showcase-export', {
      format: 'IMAGE',
      scope: 'ALL',
    });

    const pdfBody = uploadService.uploadBuffer.mock.calls[0][0].body as Buffer;
    expect(pdfBody.toString('latin1')).toContain(
      'https://signed.example.com/notes/user-1/show.png',
    );
    expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toContainEqual({
      type: 'media',
      label: '图片',
      key: 'notes/user-1/show.png',
      video: false,
    });
  });

  it('rejects export requests whose selected media exceed safe limits', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-huge',
      ownerID: 'user-1',
      title: '巨大笔记',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 2,
      videoCount: 0,
      mediaCount: 2,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'img-1',
          type: 'IMAGE',
          objectKey: 'notes/user-1/1.jpg',
          url: 'https://cdn.example.com/1.jpg',
          mimeType: 'image/jpeg',
          size: 9 * 1024 * 1024,
          sortOrder: 0,
        },
        {
          id: 'img-2',
          type: 'IMAGE',
          objectKey: 'notes/user-1/2.jpg',
          url: 'https://cdn.example.com/2.jpg',
          mimeType: 'image/jpeg',
          size: 9 * 1024 * 1024,
          sortOrder: 1,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await expect(
      service.createNoteExport('user-1', 'note-huge', {
        format: 'IMAGES',
        scope: 'ALL',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(uploadService.downloadObjectBuffer).not.toHaveBeenCalled();
    expect(uploadService.uploadBuffer).not.toHaveBeenCalled();
  });

  it('rejects zip exports when actual downloaded bytes exceed the total cap', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-null-size',
      ownerID: 'user-1',
      title: '未知大小',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 3,
      videoCount: 0,
      mediaCount: 3,
      groupMemberships: [],
      coverMedia: null,
      media: [1, 2, 3].map((index) => ({
        id: `img-${index}`,
        type: 'IMAGE',
        objectKey: `notes/user-1/${index}.jpg`,
        url: `https://cdn.example.com/${index}.jpg`,
        mimeType: 'image/jpeg',
        size: null,
        sortOrder: index - 1,
      })),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    uploadService.downloadObjectBuffer
      .mockResolvedValueOnce(Buffer.alloc(8 * 1024 * 1024))
      .mockResolvedValueOnce(Buffer.alloc(8 * 1024 * 1024))
      .mockResolvedValueOnce(Buffer.alloc(1));

    await expect(
      service.createNoteExport('user-1', 'note-null-size', {
        format: 'IMAGES',
        scope: 'ALL',
      }),
    ).rejects.toThrow(BadRequestException);

    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledTimes(3);
    expect(uploadService.uploadBuffer).not.toHaveBeenCalled();
  });

  it('limits PDF image embedding work to a small bounded set', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-many-images',
      ownerID: 'user-1',
      title: '多图笔记',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 8,
      videoCount: 0,
      mediaCount: 8,
      groupMemberships: [],
      coverMedia: null,
      media: Array.from({ length: 8 }, (_, index) => ({
        id: `img-${index + 1}`,
        type: 'IMAGE',
        objectKey: `notes/user-1/${index + 1}.png`,
        url: `https://cdn.example.com/${index + 1}.png`,
        mimeType: 'image/png',
        size: 10,
        sortOrder: index,
      })),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    uploadService.downloadObjectBuffer.mockResolvedValue(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    uploadService.uploadBuffer.mockResolvedValueOnce({
      url: 'https://cdn.example.com/pdf.pdf',
      key: 'note-exports/user-1/note-many-images/pdf.pdf',
      size: 2048,
      expiresAt: new Date('2026-06-29T12:15:00.000Z'),
    });

    await service.createNoteExport('user-1', 'note-many-images', {
      format: 'PDF',
      scope: 'ALL',
    });

    expect(uploadService.downloadObjectBuffer).toHaveBeenCalledTimes(4);
    const body = uploadService.uploadBuffer.mock.calls[0][0].body as Buffer;
    const pdfText = body.toString('latin1');
    // 超出 MAX_PDF_EMBEDDED_IMAGES 的图片没有嵌入字节，URL 是唯一引用 ——
    // 正是这些最需要现签，否则导出件里它们全是死链。
    expect(pdfText).toContain('https://signed.example.com/notes/user-1/1.png');
    expect(pdfText).toContain('https://signed.example.com/notes/user-1/8.png');
  });

  it('uses NOTE_EXPORT_PDF_FONT_PATH when a custom PDF font is configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'circle-note-font-'));
    const fontPath = join(dir, 'font.ttf');
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    writeFileSync(fontPath, Buffer.from('fake-font-for-path-resolution'));
    const configured = new NoteService(
      prisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'NOTE_EXPORT_PDF_FONT_PATH' ? fontPath : null,
        ),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
      uploadService as any,
    );

    expect((configured as any).resolvePdfFontPath()).toBe(fontPath);
  });

  it('exports an individual video by returning its media download URL', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-export',
      ownerID: 'user-1',
      title: '导出测试',
      content: '正文',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 1,
      mediaCount: 1,
      groupMemberships: [],
      coverMedia: null,
      media: [
        {
          id: 'video-1',
          type: 'VIDEO',
          objectKey: 'notes/user-1/1.mp4',
          url: 'https://cdn.example.com/1.mp4',
          mimeType: 'video/mp4',
          size: 20,
          sortOrder: 0,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await (service as any).createNoteExport(
      'user-1',
      'note-export',
      {
        format: 'VIDEOS',
        scope: 'video-1',
      },
    );

    expect(uploadService.uploadBuffer).not.toHaveBeenCalled();
    expect(uploadService.createPresignedGetUrl).toHaveBeenCalledWith(
      'notes/user-1/1.mp4',
      900,
    );
    expect(result).toMatchObject({
      url: 'https://signed.example.com/notes/user-1/1.mp4?expires=900',
      filename: '导出测试-video-1.mp4',
      mimeType: 'video/mp4',
      size: 20,
      expiresAt: new Date('2026-06-29T12:15:00.000Z'),
    });
  });

  it('updates a note by replacing media and recalculating counts', async () => {
    prisma.note.count.mockResolvedValue(51);
    prisma.note.findFirst
      .mockResolvedValueOnce({ sections: null })
      .mockResolvedValueOnce({
        id: 'note-1',
        ownerID: 'user-1',
        groupID: null,
      });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      title: '更新后的笔记',
      content: '新正文',
      status: 'UNLISTED',
      available: true,
      pinned: true,
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      groupMemberships: [],
      media: [
        {
          id: 'media-2',
          type: 'VIDEO',
          url: 'https://cdn.example.com/2.mp4',
          posterUrl: 'https://cdn.example.com/2-cover.jpg',
          sortOrder: 0,
        },
        {
          id: 'media-3',
          type: 'IMAGE',
          url: 'https://cdn.example.com/3.jpg',
          sortOrder: 1,
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.updateNote('user-1', 'note-1', {
      title: '更新后的笔记',
      content: '新正文',
      status: 'UNLISTED',
      pinned: true,
      media: [
        {
          type: 'VIDEO',
          objectKey: 'notes/user-1/2.mp4',
          url: 'https://cdn.example.com/2.mp4',
          posterUrl: 'https://cdn.example.com/2-cover.jpg',
          sortOrder: 0,
        },
        {
          type: 'IMAGE',
          objectKey: 'notes/user-1/3.jpg',
          url: 'https://cdn.example.com/3.jpg',
          sortOrder: 1,
        },
      ],
    });

    expect(prisma.noteMedia.deleteMany).toHaveBeenCalledWith({
      where: { noteID: 'note-1' },
    });
    expect(prisma.noteMedia.createMany).toHaveBeenCalled();
    expect(prisma.note.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'note-1' },
        data: expect.objectContaining({
          title: '更新后的笔记',
          imageCount: 1,
          videoCount: 1,
          mediaCount: 2,
        }),
      }),
    );
    expect(result).toMatchObject({
      id: 'note-1',
      status: 'UNLISTED',
      imageCount: 1,
      videoCount: 1,
    });
    expect(prisma.note.count).not.toHaveBeenCalled();
  });

  it('replaces note group memberships in one round-trip', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', name: '上海', deletedAt: null },
      { id: 'group-2', ownerID: 'user-1', name: '北京', deletedAt: null },
    ]);
    prisma.note.findFirst.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.findUniqueOrThrow.mockResolvedValueOnce({
      id: 'note-1',
      groupMemberships: [{ groupID: 'group-1' }, { groupID: 'group-2' }],
    });

    const result = await service.updateNoteGroupIds('user-1', 'note-1', [
      'group-1',
      'group-2',
    ]);

    // Old memberships wiped, new ones inserted — no fetch-detail + replace-everything.
    expect(prisma.noteGroupMembership.deleteMany).toHaveBeenCalledWith({
      where: { noteID: 'note-1' },
    });
    expect(prisma.noteGroupMembership.createMany).toHaveBeenCalledWith({
      data: [
        { noteID: 'note-1', groupID: 'group-1' },
        { noteID: 'note-1', groupID: 'group-2' },
      ],
    });
    // updateNote (full payload) must NOT be called — that was the N+1 path.
    expect(prisma.noteMedia.deleteMany).not.toHaveBeenCalled();
    expect(prisma.noteMedia.createMany).not.toHaveBeenCalled();
    expect(prisma.note.update).not.toHaveBeenCalled();

    expect(result).toEqual({
      id: 'note-1',
      groupIds: ['group-1', 'group-2'],
    });
  });

  it('rejects updateNoteGroupIds when one of the groups is not owned', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', name: '上海', deletedAt: null },
      // group-2 missing → requireOwnedGroups throws NotFoundException
    ]);

    await expect(
      service.updateNoteGroupIds('user-1', 'note-1', ['group-1', 'group-2']),
    ).rejects.toThrow(NotFoundException);

    expect(prisma.noteGroupMembership.deleteMany).not.toHaveBeenCalled();
  });

  it('updateNoteGroupIds dedups group IDs before persisting', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', name: '上海', deletedAt: null },
    ]);
    prisma.note.findFirst.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.findUniqueOrThrow.mockResolvedValueOnce({
      id: 'note-1',
      groupMemberships: [{ groupID: 'group-1' }],
    });

    await service.updateNoteGroupIds('user-1', 'note-1', [
      'group-1',
      'group-1',
      'group-1',
    ]);

    expect(prisma.noteGroupMembership.createMany).toHaveBeenCalledWith({
      data: [{ noteID: 'note-1', groupID: 'group-1' }],
    });
  });

  it('updateNoteGroupIds clears all memberships when groupIds is empty', async () => {
    // requireOwnedGroups short-circuits for empty groupIds — don't queue findMany.
    prisma.note.findFirst.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.findUniqueOrThrow.mockResolvedValueOnce({
      id: 'note-1',
      groupMemberships: [],
    });

    const result = await service.updateNoteGroupIds('user-1', 'note-1', []);

    expect(prisma.noteGroup.findMany).not.toHaveBeenCalled();
    expect(prisma.noteGroupMembership.deleteMany).toHaveBeenCalled();
    // createMany must NOT be called for an empty list.
    expect(prisma.noteGroupMembership.createMany).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 'note-1', groupIds: [] });
  });

  it('updateNoteGroupIds throws NotFound when the note is deleted or not owned', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', name: '上海', deletedAt: null },
    ]);
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.updateNoteGroupIds('user-1', 'note-1', ['group-1']),
    ).rejects.toThrow(NotFoundException);
  });

  it('pins a note for the owner only', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
    });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      pinned: true,
    });

    await service.setPinned('user-1', 'note-1', true);

    expect(prisma.note.update).toHaveBeenCalledWith({
      where: { id: 'note-1', ownerID: 'user-1', status: { not: 'DELETED' } },
      data: { pinned: true },
      select: expect.any(Object),
    });
  });

  // 归属校验只决定「是不是你的、还在不在」,此前却 include NOTE_INCLUDE(正文、
  // contentJson、sections、全部 media、分组成员 —— 四条查询)再整个丢掉。
  describe('ownership checks read only what they decide on', () => {
    // rootSourceNoteID:状态写入按收藏链的根排广播;漏读它,收藏副本会把广播排在
    // 自己的 id 上,而不是来源笔记上。
    const OWNED_NOTE_LOOKUP = {
      where: { id: 'note-1', ownerID: 'user-1', status: { not: 'DELETED' } },
      select: { id: true, rootSourceNoteID: true },
    };

    it.each([
      ['setPinned', (s: NoteService) => s.setPinned('user-1', 'note-1', true)],
      ['setRemark', (s: NoteService) => s.setRemark('user-1', 'note-1', 'x')],
      [
        'setStatus',
        (s: NoteService) => s.setStatus('user-1', 'note-1', 'UNLISTED'),
      ],
      ['deleteNote', (s: NoteService) => s.deleteNote('user-1', 'note-1')],
    ])(
      '%s checks ownership reading only id and the chain root',
      async (_, run) => {
        prisma.note.findFirst.mockResolvedValueOnce({ id: 'note-1' });
        prisma.note.update.mockResolvedValueOnce({ id: 'note-1' });

        await run(service);

        expect(prisma.note.findFirst).toHaveBeenCalledWith(OWNED_NOTE_LOOKUP);
      },
    );

    it.each([
      [
        'setPinned',
        (s: NoteService) => s.setPinned('intruder', 'note-1', true),
      ],
      ['deleteNote', (s: NoteService) => s.deleteNote('intruder', 'note-1')],
    ])('%s still 404s for a note the caller does not own', async (_, run) => {
      prisma.note.findFirst.mockResolvedValueOnce(null);

      await expect(run(service)).rejects.toThrow(NotFoundException);
      expect(prisma.note.update).not.toHaveBeenCalled();
    });

    it('source-note checks also read collectedFromNoteID and nothing more', async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        id: 'note-1',
        collectedFromNoteID: null,
      });
      prisma.note.update.mockResolvedValueOnce({
        id: 'note-1',
        workStatus: 'WORKING',
      });

      await service.setWorkStatus('user-1', 'note-1', 'WORKING');

      expect(prisma.note.findFirst).toHaveBeenCalledWith({
        where: OWNED_NOTE_LOOKUP.where,
        select: { id: true, collectedFromNoteID: true, rootSourceNoteID: true },
      });
    });

    it('source-note checks still reject a collected copy', async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        id: 'note-1',
        collectedFromNoteID: 'source-note',
      });

      await expect(
        service.setWorkStatus('user-1', 'note-1', 'WORKING'),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        (async () => {
          prisma.note.findFirst.mockResolvedValueOnce({
            id: 'note-1',
            collectedFromNoteID: 'source-note',
          });
          return service.setSourceConversation('user-1', 'note-1', null);
        })(),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.note.update).not.toHaveBeenCalled();
    });
  });

  it('atomically enqueues source status fan-out without scanning or broadcasting in the request', async () => {
    const configured = new NoteService(
      prisma as any,
      {
        get: jest.fn(() => null),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
      uploadService as any,
    );
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'copy-note',
      ownerID: 'boss',
      status: 'ACTIVE',
      collectedFromNoteID: 'parent-note',
      rootSourceNoteID: 'source-note',
    });
    prisma.note.findUnique.mockResolvedValueOnce({
      status: 'ACTIVE',
      unlistedAt: null,
    });
    prisma.note.update.mockResolvedValueOnce({
      id: 'copy-note',
      status: 'UNLISTED',
    });

    await configured.setStatus('boss', 'copy-note', 'UNLISTED');

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(prisma.note.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'copy-note',
          ownerID: 'boss',
          status: { not: 'DELETED' },
        },
      }),
    );
    expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith({
      where: { rootNoteID: 'source-note' },
      create: expect.objectContaining({
        rootNoteID: 'source-note',
        status: 'PENDING',
        stage: 'OWNERS',
      }),
      update: expect.objectContaining({
        status: 'PENDING',
        stage: 'OWNERS',
        generation: { increment: 1 },
        noteCursor: null,
        chatConversationCursor: null,
        chatUserCursor: null,
        lockedAt: null,
        leaseToken: null,
      }),
    });
    expect(prisma.note.findMany).not.toHaveBeenCalled();
  });

  it('updates note status for the owner only', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
    });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      status: 'UNLISTED',
    });

    const result = await service.setStatus('user-1', 'note-1', 'UNLISTED');

    expect(prisma.note.update).toHaveBeenCalledWith({
      where: { id: 'note-1', ownerID: 'user-1', status: { not: 'DELETED' } },
      data: { status: 'UNLISTED', unlistedAt: expect.any(Date) },
      select: expect.any(Object),
    });
    expect(result).toMatchObject({
      id: 'note-1',
      status: 'UNLISTED',
    });
    expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { rootNoteID: 'note-1' } }),
    );
  });

  it('atomically enqueues work-status changes for a source note', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'source-note',
      ownerID: 'boss',
      collectedFromNoteID: null,
      rootSourceNoteID: null,
    });
    prisma.note.findUnique.mockResolvedValueOnce({ workStatus: 'WORKING' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'source-note',
      workStatus: 'CLOSED',
    });

    await service.setWorkStatus('boss', 'source-note', 'CLOSED');

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith({
      where: { rootNoteID: 'source-note' },
      create: expect.objectContaining({ workStatusChanged: true }),
      update: expect.objectContaining({ workStatusChanged: true }),
    });
  });

  it('does not flag a holder reminder when the work status is set to its current value', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'source-note',
      ownerID: 'boss',
      collectedFromNoteID: null,
      rootSourceNoteID: null,
    });
    prisma.note.findUnique.mockResolvedValueOnce({ workStatus: 'CLOSED' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'source-note',
      workStatus: 'CLOSED',
    });

    await service.setWorkStatus('boss', 'source-note', 'CLOSED');

    const [upsert] = prisma.noteStatusFanoutOutbox.upsert.mock.calls[0];
    expect(upsert.create).toEqual(
      expect.objectContaining({ workStatusChanged: false }),
    );
    // 合并进已排队的任务时不能把之前那次真实切换的标记清掉。
    expect(upsert.update).not.toHaveProperty('workStatusChanged');
  });

  it('reads an assistant card summary only from the holder own, undeleted note', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.ownedNoteSummary('viewer-1', 'copy-note'),
    ).resolves.toBeNull();
    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'copy-note',
          ownerID: 'viewer-1',
          status: { not: 'DELETED' },
        },
      }),
    );
  });

  // 软删进回收站：只标 DELETED（对他人立刻消失）并广播；30 天后由 NoteCleanup 删行。
  it('soft deletes a note into the recycle bin', async () => {
    prisma.note.count.mockResolvedValue(51);
    prisma.note.findFirst.mockResolvedValueOnce({
      id: 'note-1',
      ownerID: 'user-1',
    });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      status: 'DELETED',
    });

    await service.deleteNote('user-1', 'note-1');

    expect(prisma.note.update).toHaveBeenCalledWith({
      where: { id: 'note-1', ownerID: 'user-1', status: { not: 'DELETED' } },
      data: { status: 'DELETED' },
      select: expect.any(Object),
    });
    expect(prisma.note.count).not.toHaveBeenCalled();
    expect(prisma.note.deleteMany).not.toHaveBeenCalled();
    expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { rootNoteID: 'note-1' } }),
    );
  });

  it('does not bring a deleted note back through the writable status path', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.setStatus('user-1', 'deleted-note', 'ACTIVE'),
    ).rejects.toThrow(NotFoundException);

    expect(prisma.note.update).not.toHaveBeenCalled();
    expect(prisma.note.count).not.toHaveBeenCalled();
  });

  describe('下架 lifecycle (unlistedAt, 60-day auto delete)', () => {
    const OLD = new Date('2026-10-01T00:00:00.000Z');
    const owned = {
      id: 'note-1',
      ownerID: 'user-1',
      collectedFromNoteID: null,
      rootSourceNoteID: null,
    };
    const saved = (fields: Record<string, unknown>) => ({
      id: 'note-1',
      ownerID: 'user-1',
      title: 'Shop',
      content: null,
      contentJson: null,
      sections: null,
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      groupMemberships: [],
      media: [],
      coverMedia: null,
      createdAt: OLD,
      updatedAt: OLD,
      ...fields,
    });
    const written = () => prisma.note.update.mock.calls[0][0].data;

    it.each([
      ['UNLISTED', true],
      ['ACTIVE', false],
      [undefined, false],
    ] as const)(
      'createNote with status %p stamps unlistedAt: %p',
      async (status, stamped) => {
        prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
        prisma.note.update.mockResolvedValueOnce(saved({ status }));

        await service.createNote('user-1', {
          title: 'Shop',
          media: [],
          status,
        });

        const { unlistedAt } = prisma.note.create.mock.calls[0][0].data;
        if (stamped) expect(unlistedAt).toBeInstanceOf(Date);
        else expect(unlistedAt).toBeNull();
      },
    );

    it.each([
      [
        'ACTIVE → UNLISTED starts the 60 days',
        'ACTIVE',
        null,
        'UNLISTED',
        'now',
      ],
      ['UNLISTED → UNLISTED keeps them', 'UNLISTED', OLD, 'UNLISTED', 'kept'],
      [
        'an omitted status on a 下架 note keeps them',
        'UNLISTED',
        OLD,
        undefined,
        'kept',
      ],
      ['UNLISTED → ACTIVE clears them', 'UNLISTED', OLD, 'ACTIVE', 'cleared'],
    ] as const)(
      'updateNote: %s',
      async (_label, current, currentUnlistedAt, next, expected) => {
        prisma.note.findFirst
          .mockResolvedValueOnce({ sections: null })
          // 事务内 FOR UPDATE 读到的现状。
          .mockResolvedValueOnce({
            id: 'note-1',
            ownerID: 'user-1',
            status: current,
            unlistedAt: currentUnlistedAt,
          });
        prisma.note.update.mockResolvedValueOnce(saved({ status: next }));

        await service.updateNote('user-1', 'note-1', {
          title: 'Shop',
          media: [],
          status: next,
        });

        const { unlistedAt } = written();
        if (expected === 'now') {
          expect(unlistedAt).toBeInstanceOf(Date);
          expect(unlistedAt).not.toEqual(OLD);
        } else if (expected === 'kept') expect(unlistedAt).toBe(OLD);
        else expect(unlistedAt).toBeNull();
      },
    );

    it.each([
      ['ACTIVE', null, 'UNLISTED', 'now'],
      ['UNLISTED', OLD, 'UNLISTED', 'kept'],
      ['UNLISTED', OLD, 'ACTIVE', 'cleared'],
    ] as const)(
      'setStatus %s → %s',
      async (current, currentUnlistedAt, next, expected) => {
        prisma.note.findFirst.mockResolvedValueOnce(owned);
        prisma.note.findUnique.mockResolvedValueOnce({
          status: current,
          unlistedAt: currentUnlistedAt,
        });
        prisma.note.update.mockResolvedValueOnce({ id: 'note-1' });

        await service.setStatus('user-1', 'note-1', next);

        const { status, unlistedAt } = written();
        expect(status).toBe(next);
        if (expected === 'now') expect(unlistedAt).toBeInstanceOf(Date);
        else if (expected === 'kept') expect(unlistedAt).toBe(OLD);
        else expect(unlistedAt).toBeNull();
        expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ where: { rootNoteID: 'note-1' } }),
        );
      },
    );

    // 旧版 app 的「下架」按钮、群「笔记管理」的开工 / 打烊 / 下架三选一。
    it.each([
      [
        'OFF_SHELF on an ACTIVE note puts it 下架',
        { status: 'ACTIVE', unlistedAt: null, workStatus: 'WORKING' },
        'OFF_SHELF',
        { workStatus: null, status: 'UNLISTED', unlistedAt: 'now' },
        false,
      ],
      [
        'OFF_SHELF on a 下架 note keeps its 60 days',
        { status: 'UNLISTED', unlistedAt: OLD, workStatus: null },
        'OFF_SHELF',
        { workStatus: null, status: 'UNLISTED', unlistedAt: OLD },
        false,
      ],
      [
        'WORKING on a 下架 note puts it back on shelf',
        { status: 'UNLISTED', unlistedAt: OLD, workStatus: null },
        'WORKING',
        { workStatus: 'WORKING', status: 'ACTIVE', unlistedAt: null },
        true,
      ],
      [
        'CLOSED on a 下架 note puts it back on shelf',
        { status: 'UNLISTED', unlistedAt: OLD, workStatus: null },
        'CLOSED',
        { workStatus: 'CLOSED', status: 'ACTIVE', unlistedAt: null },
        true,
      ],
      [
        'null on a 下架 note only clears the label',
        { status: 'UNLISTED', unlistedAt: OLD, workStatus: 'CLOSED' },
        null,
        { workStatus: null },
        false,
      ],
      [
        'WORKING on an ACTIVE note only sets the label',
        { status: 'ACTIVE', unlistedAt: null, workStatus: 'CLOSED' },
        'WORKING',
        { workStatus: 'WORKING' },
        true,
      ],
    ] as const)(
      'setWorkStatus: %s',
      async (_label, before, requested, expected, reminded) => {
        prisma.note.findFirst.mockResolvedValueOnce(owned);
        prisma.note.findUnique.mockResolvedValueOnce(before);
        prisma.note.update.mockResolvedValueOnce({ id: 'note-1' });

        await service.setWorkStatus('user-1', 'note-1', requested);

        const data = written();
        expect(data).toEqual({
          ...expected,
          ...('unlistedAt' in expected && expected.unlistedAt === 'now'
            ? { unlistedAt: expect.any(Date) }
            : {}),
        });
        // 再也不写 OFF_SHELF。
        expect(data.workStatus).not.toBe('OFF_SHELF');
        // 与上下架同一条广播；只有真的切到开工 / 打烊才提醒收藏者。
        const [upsert] = prisma.noteStatusFanoutOutbox.upsert.mock.calls[0];
        expect(upsert.where).toEqual({ rootNoteID: 'note-1' });
        expect(upsert.create.workStatusChanged).toBe(reminded);
      },
    );

    it('exposes unlistedAt in summaries', async () => {
      prisma.note.findMany.mockResolvedValueOnce([
        saved({ id: 'note-1', status: 'UNLISTED', unlistedAt: OLD }),
        saved({ id: 'note-2', status: 'ACTIVE', unlistedAt: null }),
      ]);

      const { items } = await service.listNotes('user-1', {});

      expect(prisma.note.findMany.mock.calls[0][0].select.unlistedAt).toBe(
        true,
      );
      expect(items.map((item) => [item.status, item.unlistedAt])).toEqual([
        ['UNLISTED', OLD],
        ['ACTIVE', null],
      ]);
    });

    it('expireUnlistedNote marks a still-expired 下架 note DELETED and fans out from its root', async () => {
      prisma.note.updateMany.mockResolvedValueOnce({ count: 1 });
      const cutoff = new Date('2026-09-14T00:00:00.000Z');

      await expect(
        service.expireUnlistedNote(
          { id: 'copy-1', rootSourceNoteID: 'root-1' },
          cutoff,
        ),
      ).resolves.toBe(true);

      expect(prisma.note.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          status: 'UNLISTED',
          unlistedAt: { lte: cutoff },
        },
        data: { status: 'DELETED' },
      });
      expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { rootNoteID: 'root-1' } }),
      );
    });

    it('expireUnlistedNote leaves a note relisted since the sweep picked it', async () => {
      prisma.note.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        service.expireUnlistedNote(
          { id: 'note-1', rootSourceNoteID: null },
          new Date('2026-09-14T00:00:00.000Z'),
        ),
      ).resolves.toBe(false);
      expect(prisma.noteStatusFanoutOutbox.upsert).not.toHaveBeenCalled();
    });
  });

  it('creates and lists note groups for the owner', async () => {
    prisma.noteGroup.count.mockResolvedValueOnce(0);
    prisma.noteGroup.create.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      sortOrder: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      {
        id: 'group-1',
        ownerID: 'user-1',
        name: '上海',
        sortOrder: 0,
      },
    ]);
    prisma.noteGroupMembership.groupBy.mockResolvedValueOnce([
      { groupID: 'group-1', _count: { _all: 2 } },
    ]);

    const created = await service.createGroup('user-1', { name: '上海' });
    const groups = await service.listGroups('user-1');

    expect(created).toMatchObject({ name: '上海' });
    expect(groups[0]).toMatchObject({ name: '上海', noteCount: 2 });
  });

  it('counts group notes with one groupBy scoped to the listed groups', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', name: '上海', sortOrder: 0 },
      { id: 'group-2', ownerID: 'user-1', name: '北京', sortOrder: 1 },
      { id: 'group-3', ownerID: 'user-1', name: '深圳', sortOrder: 2 },
    ]);
    prisma.noteGroupMembership.groupBy.mockResolvedValueOnce([
      { groupID: 'group-3', _count: { _all: 4 } },
      { groupID: 'group-1', _count: { _all: 2 } },
    ]);

    const groups = await service.listGroups('user-1');

    // 计数不再挂在分组查询上：_count 关系子查询没有分组条件，会扫全站成员表。
    const listArgs = prisma.noteGroup.findMany.mock.calls[0][0];
    expect(listArgs).toEqual({
      where: { ownerID: 'user-1', deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      take: 500,
    });
    expect(prisma.noteGroupMembership.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.noteGroupMembership.groupBy).toHaveBeenCalledWith({
      by: ['groupID'],
      where: {
        groupID: { in: ['group-1', 'group-2', 'group-3'] },
        note: { status: { not: 'DELETED' } },
      },
      _count: { _all: true },
    });
    // DTO 形状与顺序不变；没有成员的分组计 0。
    expect(groups).toEqual([
      { id: 'group-1', name: '上海', sortOrder: 0, noteCount: 2 },
      { id: 'group-2', name: '北京', sortOrder: 1, noteCount: 0 },
      { id: 'group-3', name: '深圳', sortOrder: 2, noteCount: 4 },
    ]);
  });

  it('skips the count query when the owner has no groups', async () => {
    prisma.noteGroup.findMany.mockResolvedValueOnce([]);

    await expect(service.listGroups('user-1')).resolves.toEqual([]);

    expect(prisma.noteGroupMembership.groupBy).not.toHaveBeenCalled();
  });

  it('forbids renaming another user group', async () => {
    prisma.noteGroup.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.updateGroup('user-1', 'group-2', { name: '深圳' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects renaming a group to an existing group name', async () => {
    prisma.noteGroup.findFirst
      .mockResolvedValueOnce({
        id: 'group-1',
        ownerID: 'user-1',
        name: '上海',
        deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: 'group-2',
        ownerID: 'user-1',
        name: '北京',
        deletedAt: null,
      });

    await expect(
      service.updateGroup('user-1', 'group-1', { name: '北京' }),
    ).rejects.toThrow(ConflictException);

    expect(prisma.noteGroup.update).not.toHaveBeenCalled();
  });

  it('allows renaming a group to its current name without conflict', async () => {
    prisma.noteGroup.findFirst.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      deletedAt: null,
    });
    prisma.noteGroup.update.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      sortOrder: 0,
    });
    prisma.noteGroupMembership.groupBy.mockResolvedValueOnce([
      { groupID: 'group-1', _count: { _all: 1 } },
    ]);

    const result = await service.updateGroup('user-1', 'group-1', {
      name: '上海',
    });

    // No second findFirst call for conflict because name is unchanged
    expect(prisma.noteGroup.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.noteGroup.update).toHaveBeenCalledWith({
      where: { id: 'group-1' },
      data: { name: '上海' },
    });
    expect(prisma.noteGroupMembership.groupBy).toHaveBeenCalledWith({
      by: ['groupID'],
      where: {
        groupID: { in: ['group-1'] },
        note: { status: { not: 'DELETED' } },
      },
      _count: { _all: true },
    });
    expect(result).toEqual({
      id: 'group-1',
      name: '上海',
      sortOrder: 0,
      noteCount: 1,
    });
  });

  it('reports zero notes for a renamed group without members', async () => {
    prisma.noteGroup.findFirst
      .mockResolvedValueOnce({
        id: 'group-1',
        ownerID: 'user-1',
        name: '上海',
        deletedAt: null,
      })
      .mockResolvedValueOnce(null);
    prisma.noteGroup.update.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '杭州',
      sortOrder: 3,
    });

    const result = await service.updateGroup('user-1', 'group-1', {
      name: '杭州',
    });

    expect(result).toEqual({
      id: 'group-1',
      name: '杭州',
      sortOrder: 3,
      noteCount: 0,
    });
  });

  it('deletes a group by clearing note ownership group references first', async () => {
    prisma.noteGroup.findFirst.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
    });
    prisma.noteGroup.update.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      deletedAt: new Date(),
    });

    await service.deleteGroup('user-1', 'group-1');

    expect(prisma.noteGroupMembership.deleteMany).toHaveBeenCalledWith({
      where: { groupID: 'group-1' },
    });
  });

  it('creates a managed note share link for the current filtered note view', async () => {
    prisma.noteGroup.findFirst.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      deletedAt: null,
    });
    prisma.note.findMany.mockResolvedValueOnce([
      { id: 'note-1' },
      { id: 'note-2' },
    ]);
    prisma.noteShareLink.create.mockResolvedValueOnce({
      id: 'share-1',
      ownerID: 'user-1',
      token: 'token-123',
      title: '我的笔记',
      status: 'ACTIVE',
      group: null,
      groupID: 'group-1',
      search: '咖啡',
      noteIDs: ['note-1', 'note-2'],
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date('2026-06-08T10:00:00.000Z'),
      updatedAt: new Date('2026-06-08T10:00:00.000Z'),
    });

    const serviceWithBase = new NoteService(
      prisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'NOTE_SHARE_WEB_BASE' ? 'https://circle.im' : null,
        ),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
    );

    const result = await serviceWithBase.createShareLink('user-1', {
      title: '我的笔记',
      status: 'ACTIVE',
      groupId: 'group-1',
      search: ' 咖啡 ',
      noteIds: ['note-1', 'note-2'],
    });

    expect(prisma.note.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['note-1', 'note-2'] },
        ownerID: 'user-1',
        status: { not: 'DELETED' },
      },
      select: { id: true },
    });
    expect(prisma.noteShareLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ownerID: 'user-1',
        title: '我的笔记',
        status: 'ACTIVE',
        groupID: 'group-1',
        group: null,
        search: '咖啡',
        noteIDs: ['note-1', 'note-2'],
      }),
    });
    expect(result).toEqual({
      id: 'share-1',
      token: 'token-123',
      url: 'https://circle.im/s/token-123',
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date('2026-06-08T10:00:00.000Z'),
    });
  });

  it('rejects a note share link when any requested note is missing or owned by someone else', async () => {
    prisma.note.findMany.mockResolvedValueOnce([{ id: 'note-1' }]);

    await expect(
      service.createShareLink('user-1', {
        title: '我的笔记',
        noteIds: ['note-1', 'note-2'],
      }),
    ).rejects.toThrow(NotFoundException);

    expect(prisma.noteShareLink.create).not.toHaveBeenCalled();
  });

  it('rejects a note share link when group and groupId are both set', async () => {
    await expect(
      service.createShareLink('user-1', {
        title: '我的笔记',
        group: 'ungrouped',
        groupId: '11111111-1111-1111-1111-111111111111',
      }),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.noteShareLink.create).not.toHaveBeenCalled();
  });

  it('persists a bounded expiresAt when expiresInDays is supplied', async () => {
    const now = new Date('2026-06-08T10:00:00.000Z');
    jest.useFakeTimers().setSystemTime(now.getTime());

    prisma.noteShareLink.create.mockResolvedValueOnce({
      id: 'share-2',
      ownerID: 'user-1',
      token: 'token-456',
      title: '我的笔记',
      status: null,
      group: null,
      groupID: null,
      search: null,
      noteIDs: [],
      expiresAt: new Date('2026-06-15T10:00:00.000Z'),
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    try {
      const result = await service.createShareLink('user-1', {
        title: '我的笔记',
        expiresInDays: 7,
      });

      expect(prisma.noteShareLink.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          ownerID: 'user-1',
          expiresAt: new Date('2026-06-15T10:00:00.000Z'),
        }),
      });
      expect(result.expiresAt).toEqual(new Date('2026-06-15T10:00:00.000Z'));
    } finally {
      jest.useRealTimers();
    }
  });

  it('stores a DTO-valid emoji title unchanged instead of re-slicing it by UTF-16 units', async () => {
    // @MaxLength(120) 按码点计数，120 个 emoji 是合法标题（240 个 UTF-16 码元）。
    // 服务里曾经再 `.slice(0, 120)` 一次，会把它截成 60 个、或劈开代理对。
    const title = '😀'.repeat(120);
    prisma.noteShareLink.create.mockResolvedValueOnce({
      id: 'share-emoji',
      ownerID: 'user-1',
      token: 'token-emoji',
      title,
      status: null,
      group: null,
      groupID: null,
      search: null,
      noteIDs: [],
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date('2026-06-08T10:00:00.000Z'),
      updatedAt: new Date('2026-06-08T10:00:00.000Z'),
    });

    await service.createShareLink('user-1', { title });

    expect(prisma.noteShareLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title }),
    });
  });

  it('retries token generation on a unique-token collision', async () => {
    const collision = Object.assign(new Error('unique'), { code: 'P2002' });
    prisma.noteShareLink.create
      .mockRejectedValueOnce(collision)
      .mockResolvedValueOnce({
        id: 'share-3',
        ownerID: 'user-1',
        token: 'token-789',
        title: '我的笔记',
        status: null,
        group: null,
        groupID: null,
        search: null,
        noteIDs: [],
        expiresAt: null,
        revokedAt: null,
        createdAt: new Date('2026-06-08T10:00:00.000Z'),
        updatedAt: new Date('2026-06-08T10:00:00.000Z'),
      });

    const result = await service.createShareLink('user-1', {
      title: '我的笔记',
    });

    expect(prisma.noteShareLink.create).toHaveBeenCalledTimes(2);
    expect(result.token).toBe('token-789');
  });

  it('refuses to create a share link with 404 NOTE_SHARE_LINK_UNAVAILABLE when NOTE_SHARE_WEB_BASE is unset', async () => {
    // 没配分享落地页时生成的链接无处可开：temp-chat-web 只路由 /t/:token，
    // 回退到 TEMP_CHAT_WEB_BASE 只会发出死链。功能关闭就在写库之前直接 404。
    const isolatedPrisma = {
      $transaction: jest.fn(),
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn().mockResolvedValue(0),
      note: { findMany: jest.fn() },
      noteGroup: { findFirst: jest.fn() },
      noteShareLink: { count: jest.fn(), create: jest.fn() },
    };
    const serviceWithoutBase = new NoteService(
      isolatedPrisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'TEMP_CHAT_WEB_BASE' ? 'https://chat.example.com' : null,
        ),
      } as any,
      new MembershipPolicyService(isolatedPrisma as any),
      chatService as any,
    );

    const rejection = await serviceWithoutBase
      .createShareLink('user-1', { title: '我的笔记' })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(NotFoundException);
    expect((rejection as NotFoundException).getResponse()).toMatchObject({
      errorCode: 'NOTE_SHARE_LINK_UNAVAILABLE',
    });
    expect(isolatedPrisma.$transaction).not.toHaveBeenCalled();
    expect(isolatedPrisma.noteShareLink.create).not.toHaveBeenCalled();
  });

  it('reorders custom groups by rewriting sortOrder from ordered ids', async () => {
    // Exhaustive-list count check
    prisma.noteGroup.count.mockResolvedValueOnce(2);
    // requireOwnedGroups ownership check
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-1', ownerID: 'user-1', deletedAt: null },
      { id: 'group-2', ownerID: 'user-1', deletedAt: null },
    ]);
    prisma.noteGroup.update.mockResolvedValueOnce({
      id: 'group-2',
      ownerID: 'user-1',
      name: '北京',
      sortOrder: 0,
    });
    prisma.noteGroup.update.mockResolvedValueOnce({
      id: 'group-1',
      ownerID: 'user-1',
      name: '上海',
      sortOrder: 1,
    });
    // listGroups call at the end of reorderGroups
    prisma.noteGroup.findMany.mockResolvedValueOnce([
      { id: 'group-2', name: '北京', sortOrder: 0 },
      { id: 'group-1', name: '上海', sortOrder: 1 },
    ]);
    prisma.noteGroupMembership.groupBy.mockResolvedValueOnce([
      { groupID: 'group-1', _count: { _all: 3 } },
    ]);

    const groups = await service.reorderGroups('user-1', [
      'group-2',
      'group-1',
    ]);

    expect(groups).toEqual([
      { id: 'group-2', name: '北京', sortOrder: 0, noteCount: 0 },
      { id: 'group-1', name: '上海', sortOrder: 1, noteCount: 3 },
    ]);

    expect(prisma.noteGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'group-2' },
        data: expect.objectContaining({ sortOrder: 0 }),
      }),
    );
    expect(prisma.noteGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'group-1' },
        data: expect.objectContaining({ sortOrder: 1 }),
      }),
    );
  });

  it('rejects reorderGroups when the provided list is not exhaustive', async () => {
    // User has 3 groups but only 2 are supplied
    prisma.noteGroup.count.mockResolvedValueOnce(3);

    await expect(
      service.reorderGroups('user-1', ['group-1', 'group-2']),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.noteGroup.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects media whose url is not served from app storage when MinIO is configured', async () => {
    const guarded = new NoteService(
      prisma as any,
      {
        get: jest.fn(() => 'http://10.0.0.195:9000'),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
    );

    await expect(
      guarded.createNote('user-1', {
        title: 'phishing note',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/legit.jpg',
            url: 'https://evil.example.com/track.gif',
            sortOrder: 0,
          },
        ],
      } as any),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('accepts media whose url is under MINIO_PUBLIC_URL', async () => {
    const guarded = new NoteService(
      prisma as any,
      {
        get: jest.fn(() => 'http://10.0.0.195:9000'),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
    );
    prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      title: 't',
      content: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await expect(
      guarded.createNote('user-1', {
        title: 'ok note',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/legit.jpg',
            url: 'http://10.0.0.195:9000/circle/notes/user-1/legit.jpg',
            sortOrder: 0,
          },
        ],
      } as any),
    ).resolves.toBeDefined();
  });

  // presign 对私有目录(notes/)不再返回 fileUrl,客户端只拿得到 objectKey。NoteMedia.url
  // 仍是非空列,缺省时由服务端按 objectKey 拼出持久 base url —— 读取路径本来就按
  // objectKey 现签短时 GET,这个值只用于归一与去重。客户端给了 url 的照旧(仍要钉本站存储)。
  it('derives the stored media url from objectKey when the client sends none', async () => {
    const guarded = new NoteService(
      prisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'MINIO_PUBLIC_URL' ? 'http://10.0.0.195:9000' : null,
        ),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
    );
    prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      title: 't',
      content: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 2,
      videoCount: 0,
      mediaCount: 2,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await expect(
      guarded.createNote('user-1', {
        title: 'keyless note',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/keyless.jpg',
            sortOrder: 0,
          },
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/with-url.jpg',
            url: 'http://10.0.0.195:9000/circle/notes/user-1/with-url.jpg?X-Amz-Signature=abc',
            sortOrder: 1,
          },
          // App 原样透传 presign.fileUrl 时私有目录上就是显式 null,与省略同一条分支。
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/null-url.jpg',
            url: null,
            sortOrder: 2,
          },
        ],
      } as any),
    ).resolves.toBeDefined();

    const rows = prisma.noteMedia.createMany.mock.calls.at(-1)?.[0].data;
    expect(rows).toEqual([
      expect.objectContaining({
        objectKey: 'notes/user-1/keyless.jpg',
        url: 'http://10.0.0.195:9000/circle/notes/user-1/keyless.jpg',
      }),
      expect.objectContaining({
        objectKey: 'notes/user-1/with-url.jpg',
        url: 'http://10.0.0.195:9000/circle/notes/user-1/with-url.jpg',
      }),
      expect.objectContaining({
        objectKey: 'notes/user-1/null-url.jpg',
        url: 'http://10.0.0.195:9000/circle/notes/user-1/null-url.jpg',
      }),
    ]);
    // sections 里冻结的那份要跟媒体行同一条 url,否则读取时按 url 换签名 URL 会对不上。
    const sections = prisma.note.create.mock.calls.at(-1)?.[0].data.sections;
    expect(
      sections.media.items.map((item: { url: string }) => item.url),
    ).toEqual([
      'http://10.0.0.195:9000/circle/notes/user-1/keyless.jpg',
      'http://10.0.0.195:9000/circle/notes/user-1/with-url.jpg',
      'http://10.0.0.195:9000/circle/notes/user-1/null-url.jpg',
    ]);
  });

  describe('image thumbnails uploaded next to the original', () => {
    const guardedService = () =>
      new NoteService(
        prisma as any,
        {
          get: jest.fn((key: string) =>
            key === 'MINIO_PUBLIC_URL' ? 'http://10.0.0.195:9000' : null,
          ),
        } as any,
        new MembershipPolicyService(prisma as any),
        chatService as any,
      );
    const stubCreate = () => {
      prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
      prisma.note.update.mockResolvedValueOnce({
        id: 'note-1',
        title: 't',
        content: null,
        status: 'ACTIVE',
        available: true,
        pinned: false,
        imageCount: 1,
        videoCount: 0,
        mediaCount: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        coverMedia: null,
        groupMemberships: [],
        media: [],
      });
    };

    it('stores the thumbnail as the poster of its image', async () => {
      stubCreate();

      await guardedService().createNote('user-1', {
        title: 'thumb note',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/big.jpg',
            thumbObjectKey: 'notes/user-1/big-thumb.jpg',
            sortOrder: 0,
          },
        ],
      } as any);

      const [row] = prisma.noteMedia.createMany.mock.calls.at(-1)?.[0].data;
      expect(row).toEqual(
        expect.objectContaining({
          objectKey: 'notes/user-1/big.jpg',
          posterUrl: 'http://10.0.0.195:9000/circle/notes/user-1/big-thumb.jpg',
        }),
      );
      expect(row).not.toHaveProperty('thumbObjectKey');
    });

    it("rejects a thumbnail key from another user's directory", async () => {
      await expect(
        guardedService().createNote('user-1', {
          title: 'thumb note',
          media: [
            {
              type: 'IMAGE',
              objectKey: 'notes/user-1/big.jpg',
              thumbObjectKey: 'notes/victim/secret.jpg',
              sortOrder: 0,
            },
          ],
        } as any),
      ).rejects.toThrow(
        'thumbObjectKey must reference the same owner as its objectKey',
      );
      expect(prisma.noteMedia.createMany).not.toHaveBeenCalled();
    });
  });

  // 同一条口径必须覆盖正文块：App 把 presign.fileUrl 原样塞进块 props 时，私有目录上
  // 就是 null。deriveMediaFromBlocks 此前要求 url 与 objectKey 同时非空，于是这类块的
  // 媒体被整条丢掉 —— 请求照样 201，笔记里一张图都没有，客户端也收不到任何错误。
  it('derives block-derived media urls from objectKey as well', async () => {
    const guarded = new NoteService(
      prisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'MINIO_PUBLIC_URL' ? 'http://10.0.0.195:9000' : null,
        ),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
    );
    prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      title: 'block media',
      content: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await expect(
      guarded.createNote('user-1', {
        title: 'block media',
        contentJson: [
          {
            id: 'image-1',
            type: 'image',
            props: { objectKey: 'notes/user-1/block.jpg', url: null },
          },
        ],
        media: [],
      } as any),
    ).resolves.toBeDefined();

    const rows = prisma.noteMedia.createMany.mock.calls.at(-1)?.[0].data;
    expect(rows).toEqual([
      expect.objectContaining({
        type: 'IMAGE',
        objectKey: 'notes/user-1/block.jpg',
        url: 'http://10.0.0.195:9000/circle/notes/user-1/block.jpg',
      }),
    ]);
  });

  describe('manual titles and table text', () => {
    const row = {
      id: 'note-rich',
      ownerID: 'user-1',
      title: '旧标题',
      content: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      createdAt: new Date('2026-09-09T00:00:00.000Z'),
      updatedAt: new Date('2026-09-09T00:00:00.000Z'),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    };
    const table = {
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          {
            cells: [
              [{ type: 'text', text: '星期一' }],
              [
                {
                  type: 'link',
                  href: 'https://example.com',
                  content: [{ type: 'text', text: '东京' }],
                },
              ],
            ],
          },
          {
            cells: [
              {
                type: 'tableCell',
                content: [{ type: 'text', text: '星期二' }],
              },
              {
                type: 'tableCell',
                content: [
                  { type: 'text', text: '京' },
                  { type: 'text', text: '都', styles: { bold: true } },
                ],
              },
            ],
          },
        ],
      },
    };

    it.each([
      ['create', 'legacy'],
      ['create', 'sections'],
      ['update', 'legacy'],
      ['update', 'sections'],
    ])(
      '%s preserves the manual title and %s table text in storage and responses',
      async (operation, shape) => {
        const blocks = [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '正文引言' }],
            children: [table],
          },
        ];
        if (operation === 'create') {
          prisma.note.create.mockResolvedValueOnce({ id: row.id });
        } else {
          prisma.note.findFirst
            .mockResolvedValueOnce(row)
            .mockResolvedValueOnce(row);
        }
        prisma.note.update.mockImplementationOnce(async ({ data }) => ({
          ...row,
          ...(prisma.note.create.mock.calls[0]?.[0].data ?? {}),
          ...data,
        }));
        const input = {
          title: '  我的旅行计划  ',
          media: [],
          ...(shape === 'sections'
            ? { sections: { text: { contentJson: blocks } } }
            : { contentJson: blocks }),
        };

        const result =
          operation === 'create'
            ? await service.createNote('user-1', input)
            : await service.updateNote('user-1', row.id, input);
        const saved =
          operation === 'create'
            ? prisma.note.create.mock.calls[0][0].data
            : prisma.note.update.mock.calls[0][0].data;
        // 块之间用 \n 接：表格片段是多行的，用空格接会把后面的段落粘到最后一行。
        const content = '正文引言\n星期一\t东京\n星期二\t京都';

        expect(saved.title).toBe('我的旅行计划');
        expect(saved.content).toBe(content);
        expect(saved.contentJson).toEqual(blocks);
        expect(saved.sections.text).toEqual({ content, contentJson: blocks });
        expect(result).toMatchObject({
          title: '我的旅行计划',
          content,
          // 卡片预览是单行文案：段落分隔 \n 与单元格分隔 \t 一律折成空格。
          contentPreview: '正文引言 星期一 东京 星期二 京都',
          sections: { text: { content, contentJson: blocks } },
        });
        expect(result.content).not.toContain('https://');
      },
    );

    it('keeps a table-only note readable and safely skips malformed cells', async () => {
      const malformedTable = {
        ...table,
        content: {
          ...table.content,
          rows: [
            null,
            { cells: null },
            ...table.content.rows,
            { cells: [null, 123, { content: null }] },
          ],
        },
      };
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const result = await service.createNote('user-1', {
        title: '表格笔记',
        media: [],
        contentJson: [malformedTable],
      });

      expect(result.title).toBe('表格笔记');
      expect(result.content).toBe('星期一\t东京\n星期二\t京都');
    });

    it('bounds malformed deeply nested cell content while keeping the neighbouring column', async () => {
      // 行内遍历只会往 link 里下钻，所以用 30 层 link 套 text 去撞深度上限。
      let nested: unknown = { type: 'text', text: '超深内容' };
      for (let i = 0; i < 30; i += 1) {
        nested = {
          type: 'link',
          href: 'https://example.com',
          content: [nested],
        };
      }
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const result = await service.createNote('user-1', {
        title: '安全表格',
        media: [],
        contentJson: [
          {
            type: 'table',
            content: {
              type: 'tableContent',
              rows: [{ cells: [nested, [{ type: 'text', text: '正常内容' }]] }],
            },
          },
        ],
      });

      // 超深单元格按空处理，但它的列位（\t）保留，不吃掉邻格的列。
      expect(result.content).toBe('\t正常内容');
    });

    it.each([
      [
        'keeps the tab of edge-empty cells so columns stay aligned',
        [
          { cells: [[], [{ type: 'text', text: 'B' }], []] },
          {
            cells: [
              [{ type: 'text', text: 'A' }],
              [],
              [{ type: 'text', text: 'C' }],
            ],
          },
        ],
        '\tB\t\nA\t\tC',
      ],
      [
        'keeps two columns when the first column is empty on every row',
        [
          { cells: [[], [{ type: 'text', text: 'B' }]] },
          { cells: [[], [{ type: 'text', text: 'D' }]] },
        ],
        '\tB\n\tD',
      ],
      [
        'trims each cell on its own and drops rows whose every cell is empty',
        [
          { cells: [[], [{ type: 'text', text: '   ' }]] },
          {
            cells: [
              [{ type: 'text', text: ' A ' }],
              { type: 'tableCell', content: [{ type: 'text', text: '  B  ' }] },
            ],
          },
        ],
        'A\tB',
      ],
    ])('%s', async (_name, rows, expected) => {
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const result = await service.createNote('user-1', {
        title: '对齐表格',
        media: [],
        contentJson: [
          { type: 'table', content: { type: 'tableContent', rows } },
        ],
      });

      expect(result.content).toBe(expected);
    });

    it('shares one inline walker between paragraphs and table cells', async () => {
      const inline = [
        { type: 'text', text: 'Hi ' },
        // mention 一类未知行内节点：两边都当空字符串，不把 text/props 漏进正文。
        { type: 'mention', props: { user: 'u1' }, text: '@alice' },
        { type: 'text', text: '! 京' },
        // 相邻样式片段直接拼接，不插空格（以前段落会拼成「京 都」）。
        { type: 'text', text: '都', styles: { bold: true } },
      ];
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const result = await service.createNote('user-1', {
        title: '同一套行内语义',
        media: [],
        contentJson: [
          { type: 'paragraph', content: inline },
          {
            type: 'table',
            content: {
              type: 'tableContent',
              rows: [
                { cells: [inline, { type: 'tableCell', content: inline }] },
              ],
            },
          },
        ],
      });

      expect(result.content).toBe('Hi ! 京都\nHi ! 京都\tHi ! 京都');
      expect(result.content).not.toContain('@alice');
    });

    it('separates a table from the following paragraph with a newline and keeps it out of the last row in exports', async () => {
      const blocks = [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            rows: [
              {
                cells: [
                  [{ type: 'text', text: 'A' }],
                  [{ type: 'text', text: 'B' }],
                ],
              },
              {
                cells: [
                  [{ type: 'text', text: 'C' }],
                  [{ type: 'text', text: 'D' }],
                ],
              },
            ],
          },
        },
        { type: 'paragraph', content: [{ type: 'text', text: '总结' }] },
      ];
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const created = await service.createNote('user-1', {
        title: '表格加总结',
        media: [],
        contentJson: blocks,
      });
      expect(created.content).toBe('A\tB\nC\tD\n总结');

      // 导出读的是库里的行：把刚存下来的正文原样喂回去，串起「存 → 导出」两步。
      const exportRow = {
        ...row,
        title: '表格加总结',
        content: created.content,
        contentJson: blocks,
        sections: prisma.note.create.mock.calls[0][0].data.sections,
      };
      const uploaded = {
        url: 'https://cdn.example.com/note-exports/user-1/note-rich/x',
        key: 'note-exports/user-1/note-rich/x',
        size: 1,
        expiresAt: new Date('2026-09-09T00:15:00.000Z'),
      };
      prisma.note.findFirst
        .mockResolvedValueOnce(exportRow)
        .mockResolvedValueOnce(exportRow);
      uploadService.uploadBuffer
        .mockResolvedValueOnce(uploaded)
        .mockResolvedValueOnce(uploaded);

      await service.createNoteExport('user-1', row.id, {
        format: 'IMAGE',
        scope: 'ALL',
      } as never);
      expect(jest.mocked(renderNoteLongImage).mock.calls[0][1]).toContainEqual({
        type: 'text',
        text: 'A\tB\nC\tD\n总结',
      });

      const pdfText = jest.spyOn(PDFDocument.prototype, 'text');
      try {
        await service.createNoteExport('user-1', row.id, {
          format: 'PDF',
          scope: 'ALL',
        } as never);
        const pdf = uploadService.uploadBuffer.mock.calls[1][0].body as Buffer;
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
        // PDF 正文整段交给 pdfkit（它按 \n 换行）：段落独占一行，而不是被 \t 接到
        // 最后一行当成第三格。断言必须在 mockRestore 之前 —— restore 会连 mock.calls 一起清掉。
        expect(pdfText).toHaveBeenCalledWith(
          'A\tB\nC\tD\n总结',
          expect.objectContaining({ width: 500 }),
        );
      } finally {
        pdfText.mockRestore();
      }
    });

    it('collapses tabs, newlines and control characters into single spaces in contentPreview before the 120-char cut', async () => {
      const filler = 'x'.repeat(130);
      prisma.note.create.mockResolvedValueOnce({ id: row.id });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...row,
        ...prisma.note.create.mock.calls[0][0].data,
      }));

      const result = await service.createNote('user-1', {
        title: '预览折叠',
        media: [],
        contentJson: [
          {
            type: 'table',
            content: {
              type: 'tableContent',
              rows: [
                {
                  cells: [
                    [{ type: 'text', text: 'A' }],
                    [{ type: 'text', text: 'B' }],
                  ],
                },
              ],
            },
          },
          // \u0007（BEL）是控制字符却不落在 \s 里，预览同样要把它折成空格。
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'C\u0007D' }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: filler }] },
        ],
      });

      // 正文原样保留结构（\t / \n / 控制字符），只有预览折叠。
      expect(result.content).toBe(`A\tB\nC\u0007D\n${filler}`);
      expect(result.contentPreview).toBe(`A B C D ${'x'.repeat(112)}...`);
      expect(result.contentPreview).toHaveLength(123);
    });
  });

  it('ignores malformed contentJson nodes instead of throwing runtime errors', async () => {
    prisma.note.create.mockResolvedValueOnce({ id: 'note-malformed' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-malformed',
      ownerID: 'user-1',
      title: 'Malformed',
      content: null,
      contentJson: [{ type: 'paragraph', content: [{ type: 'link' }, null] }],
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await expect(
      service.createNote('user-1', {
        title: 'Malformed',
        media: [],
        contentJson: [
          null,
          { type: 'paragraph', content: [{ type: 'link' }, null] },
        ],
      } as any),
    ).resolves.toBeDefined();
  });

  it.each(['paragraph', 'table'])(
    'caps explicit titles and %s-derived text at the DTO limits',
    async (type) => {
      const hugeText = 'x'.repeat(50_000);
      prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
      prisma.note.update.mockResolvedValueOnce({
        id: 'note-1',
        title: 't',
        content: 'c',
        status: 'ACTIVE',
        available: true,
        pinned: false,
        imageCount: 0,
        videoCount: 0,
        mediaCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        coverMedia: null,
        groupMemberships: [],
        media: [],
      });

      const contentJson = [
        {
          type,
          content:
            type === 'table'
              ? {
                  type: 'tableContent',
                  rows: [
                    { cells: [[{ type: 'text', text: hugeText, styles: {} }]] },
                  ],
                }
              : [{ type: 'text', text: hugeText, styles: {} }],
        },
      ];
      await service.createNote('user-1', {
        title: '手'.repeat(150),
        contentJson,
        media: [],
      });

      const createArg = prisma.note.create.mock.calls[0][0];
      expect(createArg.data.title).toHaveLength(120);
      expect(createArg.data.content).toHaveLength(20_000);
      expect(createArg.data.contentJson).toEqual(contentJson);
    },
  );

  it('caps derived content by Unicode code points without splitting or dropping emoji', async () => {
    const emojiContent = '😀'.repeat(20_000);
    prisma.note.create.mockResolvedValueOnce({ id: 'note-emoji' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-emoji',
      title: 'emoji',
      content: emojiContent,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await service.createNote('user-1', {
      title: 'emoji',
      contentJson: [
        { type: 'paragraph', content: [{ type: 'text', text: emojiContent }] },
      ],
      media: [],
    });

    const saved = prisma.note.create.mock.calls[0][0].data.content;
    expect(Array.from(saved)).toHaveLength(20_000);
    expect(saved).toBe(emojiContent);
  });

  it('preserves the dto title when every content block is blank', async () => {
    prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
    prisma.note.update.mockResolvedValueOnce({
      id: 'note-1',
      title: 't',
      content: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      coverMedia: null,
      groupMemberships: [],
      media: [],
    });

    await service.createNote('user-1', {
      title: '我的标题',
      contentJson: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '   ', styles: {} }],
        },
      ] as any,
      media: [],
    });

    // 标题独立于正文；空白正文不应清空手填标题。
    const createArg = prisma.note.create.mock.calls[0][0];
    expect(createArg.data.title).toBe('我的标题');
  });

  // ── collectNote：聊天收藏笔记 → 复制入我的笔记 ─────────────────────────────

  const collectSource = {
    conversationType: 'group' as const,
    conversationID: 'sg_123',
    clientMsgID: 'msg-abc',
    sender: {
      id: 'user-2',
      name: '小王',
      faceURL: 'https://cdn.example.com/w.jpg',
    },
    group: {
      id: 'g-1',
      name: '产品讨论群',
      faceURL: 'https://cdn.example.com/g.jpg',
    },
  };

  const otherUsersNote = {
    id: 'note-src',
    ownerID: 'user-2',
    title: '分享的笔记',
    content: '正文',
    contentJson: [{ type: 'paragraph' }],
    sections: { text: { content: '正文', contentJson: null } },
    status: 'ACTIVE',
    available: true,
    pinned: true,
    imageCount: 1,
    videoCount: 1,
    mediaCount: 2,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    coverMedia: {
      id: 'media-img',
      type: 'IMAGE',
      url: 'https://cdn.example.com/a.jpg',
    },
    groupMemberships: [],
    media: [
      {
        id: 'media-vid',
        type: 'VIDEO',
        objectKey: 'notes/user-2/a.mp4',
        url: 'https://cdn.example.com/a.mp4',
        mimeType: 'video/mp4',
        size: 100,
        width: null,
        height: null,
        durationMs: 1000,
        posterUrl: 'https://cdn.example.com/a-poster.jpg',
        sortOrder: 0,
      },
      {
        id: 'media-img',
        type: 'IMAGE',
        objectKey: 'notes/user-2/a.jpg',
        url: 'https://cdn.example.com/a.jpg',
        mimeType: 'image/jpeg',
        size: 50,
        width: 800,
        height: 600,
        durationMs: null,
        posterUrl: null,
        sortOrder: 1,
      },
    ],
  };

  it.each([
    new NotFoundException('cleared or burned'),
    new NotFoundException('deleted or revoked'),
    new ForbiddenException('not a current member'),
  ])(
    'does not read private message snapshots or create a copy after chat denies access',
    async (error) => {
      prisma.note.findFirst.mockResolvedValueOnce(otherUsersNote);
      chatService.requireVisibleMessage.mockRejectedValueOnce(error);
      await expect(
        service.collectNote('user-1', {
          noteId: 'note-src',
          source: collectSource,
        }),
      ).rejects.toBe(error);
      expect(chatService.requireVisibleMessage).toHaveBeenCalledWith(
        'user-1',
        'msg-abc',
      );
      expect(prisma.note.create).not.toHaveBeenCalled();
    },
  );
  it.each([
    { conversationID: 'private-other' },
    { type: 'text' },
    {
      content: {
        noteId: 'other-note',
        personalCardSnapshot: { id: 'user-2', name: 'private' },
      },
    },
  ])(
    'rejects a visible message that is not the requested note source: %j',
    async (change) => {
      prisma.note.findFirst.mockResolvedValueOnce(otherUsersNote);
      chatService.requireVisibleMessage.mockResolvedValueOnce({
        row: {
          id: 'msg-abc',
          conversationID: 'sg_123',
          senderID: 'user-2',
          type: 'note-card',
          content: { noteId: 'note-src' },
          ...change,
        },
        conversation: { id: 'sg_123', type: 'GROUP', circleID: 'g-1' },
      });
      await expect(
        service.collectNote('user-1', {
          noteId: 'note-src',
          source: collectSource,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.note.create).not.toHaveBeenCalled();
    },
  );

  it('collectNote snapshots another user note into my notes with source card', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote) // 源笔记可读
      .mockResolvedValueOnce(null); // 尚未收藏过
    prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockImplementationOnce(async (args: any) => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      pinned: false,
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
      coverMediaID: args.data.coverMediaID,
    }));

    const result = await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    expect(result.alreadyCollected).toBe(false);
    expect(result.note.canEdit).toBe(true);

    const createArg = prisma.note.create.mock.calls[0][0];
    expect(createArg.data).toMatchObject({
      ownerID: 'user-1',
      title: '分享的笔记',
      collectedFromNoteID: 'note-src',
      rootSourceNoteID: 'note-src',
      imageCount: 1,
      videoCount: 1,
      mediaCount: 2,
      pinned: false,
      status: 'ACTIVE',
    });
    expect(createArg.data.collectedFrom).toMatchObject({
      kind: 'chat',
      conversationType: 'group',
      conversationID: 'sg_123',
      clientMsgID: 'msg-abc',
      sender: { id: 'user-2', name: '小王' },
      group: { id: 'g-1', name: '产品讨论群' },
      sourceNoteId: 'note-src',
      sourceOwnerId: 'user-2',
    });

    // 媒体行复用同一存储对象（objectKey/url 原样），但换新 id 归属新笔记
    const mediaArg = prisma.noteMedia.createMany.mock.calls[0][0];
    expect(mediaArg.data).toHaveLength(2);
    expect(mediaArg.data.map((m: any) => m.objectKey)).toEqual([
      'notes/user-2/a.mp4',
      'notes/user-2/a.jpg',
    ]);
    expect(mediaArg.data.every((m: any) => m.noteID === 'note-copy')).toBe(
      true,
    );
    expect(mediaArg.data.every((m: any) => m.id !== 'media-img')).toBe(true);

    // 封面对齐原笔记封面（IMAGE 那行的新 id）
    const updateArg = prisma.note.update.mock.calls[0][0];
    const copiedImage = mediaArg.data.find((m: any) => m.type === 'IMAGE');
    expect(updateArg.data.coverMediaID).toBe(copiedImage.id);
  });

  it('blocks a new collected-note copy at the storage limit', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote)
      .mockResolvedValueOnce(null);
    prisma.note.count.mockResolvedValueOnce(50);

    await expect(
      service.collectNote('user-1', {
        noteId: 'note-src',
        source: collectSource,
      }),
    ).rejects.toMatchObject({
      response: {
        errorCode: 'NOTE_STORAGE_QUOTA_REACHED',
        quota: 'notes',
        limit: 50,
        current: 50,
        details: { quota: 'notes', limit: 50, current: 50 },
      },
    });

    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.note.count.mock.invocationCallOrder[0],
    );
  });

  it('collectNote seeds the previous sender card and preserves the origin group card', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce({
        ...otherUsersNote,
        sections: {
          contacts: { items: [{ id: 'boss', name: '老板' }] },
          groups: { items: [] },
        },
      })
      .mockResolvedValueOnce(null);
    prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockImplementationOnce(async (args: any) => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      sections: args.data.sections,
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
    }));

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    const sections = prisma.note.create.mock.calls[0][0].data.sections;
    expect(sections.contacts.items).toEqual([
      {
        id: 'user-2',
        name: '小王',
        faceURL: 'https://cdn.example.com/w.jpg',
      },
    ]);
    expect(sections.groups.items).toEqual([
      {
        id: 'g-1',
        name: '产品讨论群',
        faceURL: 'https://cdn.example.com/g.jpg',
      },
    ]);
  });

  it('collectNote carries a customized personal card to the next hop', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce({
        ...otherUsersNote,
        collectedFromNoteID: 'prior-note',
        sections: {
          contacts: {
            items: [
              {
                id: 'custom-agent',
                name: '代理小王',
                faceURL: 'https://cdn.example.com/custom.jpg',
              },
            ],
          },
          groups: {
            items: [{ id: 'origin-group', name: '老板群', faceURL: null }],
          },
        },
      })
      .mockResolvedValueOnce(null);
    prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockImplementationOnce(async (args: any) => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      sections: args.data.sections,
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
    }));

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    const sections = prisma.note.create.mock.calls[0][0].data.sections;
    expect(sections.contacts.items).toEqual([
      {
        id: 'custom-agent',
        name: '代理小王',
        faceURL: 'https://cdn.example.com/custom.jpg',
      },
    ]);
    expect(sections.groups.items).toEqual([
      { id: 'origin-group', name: '老板群', faceURL: null },
    ]);
  });

  it('collectNote leaves an existing personal card on idempotent refresh for manual edits', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote)
      .mockResolvedValueOnce({ id: 'note-copy' });
    prisma.note.update.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
    });

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    const updateArg = prisma.note.update.mock.calls[0][0];
    expect(updateArg.data).not.toHaveProperty('sections');
  });

  it('collectNote rewrites structured section media IDs to the copied media rows', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce({
        ...otherUsersNote,
        sections: {
          text: { content: '正文', contentJson: null },
          media: { items: [otherUsersNote.media[0]] },
          showcase: { items: [otherUsersNote.media[1]] },
          location: null,
        },
      })
      .mockResolvedValueOnce(null);
    prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockImplementationOnce(async (args: any) => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      sections: args.data.sections,
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
    }));

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    const createArg = prisma.note.create.mock.calls[0][0];
    const mediaArg = prisma.noteMedia.createMany.mock.calls[0][0];
    const copiedVideo = mediaArg.data.find((m: any) => m.type === 'VIDEO');
    const copiedImage = mediaArg.data.find((m: any) => m.type === 'IMAGE');

    expect(createArg.data.sections.media.items[0].id).toBe(copiedVideo.id);
    expect(createArg.data.sections.showcase.items[0].id).toBe(copiedImage.id);
    expect(createArg.data.sections.media.items[0].id).not.toBe('media-vid');
    expect(createArg.data.sections.showcase.items[0].id).not.toBe('media-img');
  });

  it('collectNote treats a concurrent duplicate collect as already collected', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote) // source note is readable
      .mockResolvedValueOnce(null) // no copy at pre-check time
      .mockResolvedValueOnce({ id: 'note-copy' }); // unique race loser re-read
    prisma.note.create.mockRejectedValueOnce({ code: 'P2002' });
    prisma.note.count.mockResolvedValueOnce(49);
    prisma.note.update.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      collectedFrom: { kind: 'chat', conversationID: 'sg_123' },
      collectedFromNoteID: 'note-src',
    });

    const result = await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    expect(result.alreadyCollected).toBe(true);
    expect(result.note.id).toBe('note-copy');
    expect(prisma.note.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-copy',
          ownerID: 'user-1',
          status: { not: 'DELETED' },
        },
        include: expect.any(Object),
      }),
    );
    expect(prisma.noteMedia.createMany).not.toHaveBeenCalled();
  });

  it('collectNote returns own note untouched (already in my notes)', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-mine',
      ownerID: 'user-1',
    });

    const result = await service.collectNote('user-1', {
      noteId: 'note-mine',
      source: collectSource,
    });

    expect(result.alreadyCollected).toBe(true);
    expect(result.note.id).toBe('note-mine');
    expect(prisma.note.create).not.toHaveBeenCalled();
    expect(prisma.note.update).not.toHaveBeenCalled();
  });

  it('collectNote remains idempotent at the storage limit when already collected', async () => {
    prisma.note.count.mockResolvedValue(50);
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote)
      .mockResolvedValueOnce({ id: 'note-copy' }); // 已有收藏副本
    prisma.note.update.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      collectedFrom: { kind: 'chat', conversationID: 'sg_123' },
      collectedFromNoteID: 'note-src',
    });

    const result = await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    expect(result.alreadyCollected).toBe(true);
    expect(prisma.note.create).not.toHaveBeenCalled();
    const updateArg = prisma.note.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({
      id: 'note-copy',
      ownerID: 'user-1',
      status: { not: 'DELETED' },
    });
    expect(updateArg.data.collectedFrom).toMatchObject({
      conversationID: 'sg_123',
      clientMsgID: 'msg-abc',
    });
    expect(prisma.note.count).not.toHaveBeenCalled();
  });

  it('collectNote refresh guards against copies deleted after lookup', async () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote)
      .mockResolvedValueOnce({ id: 'note-copy' });
    prisma.note.update.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      collectedFrom: { kind: 'chat', conversationID: 'sg_123' },
      collectedFromNoteID: 'note-src',
    });

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    expect(prisma.note.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-copy',
          ownerID: 'user-1',
          status: { not: 'DELETED' },
        },
      }),
    );
  });

  it('collectNote rejects notes that are deleted or not readable', async () => {
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.collectNote('user-1', {
        noteId: 'note-hidden',
        source: collectSource,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  it('collectNote only snapshots another user note that is available', async () => {
    // 不可见（available=false）的笔记拿到 UUID 也不能被他人收藏成自己的副本：与 getNote
    // 同一条放行规则（下架的照常可收藏）。
    prisma.note.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.collectNote('user-1', {
        noteId: 'note-unlisted',
        source: collectSource,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.note.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'note-unlisted',
          status: { not: 'DELETED' },
          OR: [
            { ownerID: 'user-1' },
            { available: true, status: { not: 'DELETED' } },
          ],
        },
      }),
    );
    expect(prisma.note.create).not.toHaveBeenCalled();
  });

  describe('collected copies follow the live source lifecycle', () => {
    const rootState = (over: Record<string, unknown> = {}) => ({
      id: 'boss-note',
      status: 'ACTIVE',
      available: true,
      workStatus: null,
      collectedFromNoteID: null,
      ...over,
    });
    const relayCopy = {
      ...otherUsersNote,
      id: 'relay-copy',
      ownerID: 'relay-user',
      status: 'ACTIVE',
      available: true,
      collectedFromNoteID: 'boss-note',
    };

    it.each([
      ['DELETED', { status: 'DELETED' }],
      ['unavailable', { available: false }],
    ])(
      'collectNote rejects re-collecting a copy whose source is %s',
      async (_label, rootOver) => {
        prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
        prisma.note.findMany.mockResolvedValueOnce([rootState(rootOver)]);

        await expect(
          service.collectNote('user-1', {
            noteId: 'relay-copy',
            source: collectSource,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(prisma.note.create).not.toHaveBeenCalled();
        expect(prisma.note.update).not.toHaveBeenCalled();
      },
    );

    it('collectNote still allows a CLOSED source and copies its work status', async () => {
      chatService.requireVisibleMessage.mockResolvedValueOnce({
        row: {
          id: 'msg-abc',
          conversationID: 'sg_123',
          senderID: 'user-2',
          type: 'note-card',
          content: { noteId: 'relay-copy' },
        },
        conversation: { id: 'sg_123', type: 'GROUP', circleID: 'g-1' },
      });
      prisma.note.findFirst
        .mockResolvedValueOnce(relayCopy)
        .mockResolvedValueOnce(null);
      prisma.note.findMany.mockResolvedValue([
        rootState({ workStatus: 'CLOSED' }),
      ]);
      prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
      prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...relayCopy,
        id: 'note-copy',
        ownerID: 'user-1',
        collectedFrom: { kind: 'chat' },
        collectedFromNoteID: 'relay-copy',
      }));

      await service.collectNote('user-1', {
        noteId: 'relay-copy',
        source: collectSource,
      });

      expect(prisma.note.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ workStatus: 'CLOSED' }),
        }),
      );
      prisma.note.findMany.mockReset();
    });

    it('getNote hides a copy from non-owners once its source is made unavailable', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
      prisma.note.findMany.mockResolvedValueOnce([
        rootState({ available: false }),
      ]);

      await expect(
        service.getNote('user-1', 'relay-copy'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // 下架（UNLISTED）的来源照常可读：副本对他人带着来源的真实状态。
    it('getNote lets non-owners read a copy whose source is 下架, as UNLISTED', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
      prisma.note.findMany.mockResolvedValue([
        rootState({ status: 'UNLISTED' }),
      ]);

      const detail = await service.getNote('user-1', 'relay-copy');

      expect(detail).toMatchObject({
        id: 'relay-copy',
        canEdit: false,
        status: 'UNLISTED',
      });
      prisma.note.findMany.mockReset();
    });

    it('collectNote collects a copy whose source is 下架', async () => {
      chatService.requireVisibleMessage.mockResolvedValueOnce({
        row: {
          id: 'msg-abc',
          conversationID: 'sg_123',
          senderID: 'user-2',
          type: 'note-card',
          content: { noteId: 'relay-copy' },
        },
        conversation: { id: 'sg_123', type: 'GROUP', circleID: 'g-1' },
      });
      prisma.note.findFirst
        .mockResolvedValueOnce(relayCopy)
        .mockResolvedValueOnce(null);
      prisma.note.findMany.mockResolvedValue([
        rootState({ status: 'UNLISTED' }),
      ]);
      prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
      prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...relayCopy,
        id: 'note-copy',
        ownerID: 'user-1',
        collectedFrom: { kind: 'chat' },
        collectedFromNoteID: 'relay-copy',
        rootSourceNoteID: 'boss-note',
      }));

      const result = await service.collectNote('user-1', {
        noteId: 'relay-copy',
        source: collectSource,
      });

      expect(result.alreadyCollected).toBe(false);
      // 副本自己的行照常是上架；对外显示时叠加来源的下架状态。
      expect(prisma.note.create.mock.calls[0][0].data.status).toBe('ACTIVE');
      expect(result.note.status).toBe('UNLISTED');
      prisma.note.findMany.mockReset();
    });

    it.each([
      ['canonical root id', 'boss-note'],
      ['legacy null root id', null],
    ])(
      'blocks a copy deeper than the traversal cap with %s',
      async (_label, rootSourceNoteID) => {
        prisma.note.findFirst.mockResolvedValueOnce({
          ...relayCopy,
          id: 'deep-copy',
          collectedFromNoteID: 'relay-9',
          rootSourceNoteID,
        });
        prisma.note.findMany.mockImplementation(async (args: any) => {
          const requestedID = args.where.id.in[0];
          if (requestedID === 'boss-note') {
            return [rootState({ available: false })];
          }
          const relay = /^relay-(\d+)$/.exec(requestedID);
          if (!relay) return [];
          const level = Number(relay[1]);
          return [
            {
              id: requestedID,
              status: 'ACTIVE',
              available: true,
              workStatus: null,
              collectedFromNoteID:
                level === 1 ? 'boss-note' : `relay-${level - 1}`,
            },
          ];
        });

        await expect(
          service.getNote('user-1', 'deep-copy'),
        ).rejects.toBeInstanceOf(NotFoundException);
        if (rootSourceNoteID) {
          expect(prisma.note.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: { in: ['boss-note'] } } }),
          );
        }
      },
    );

    it('getNote keeps the copy readable for its own owner with the source state overlaid', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
      prisma.note.findMany.mockResolvedValue([
        rootState({ status: 'UNLISTED' }),
      ]);

      const detail = await service.getNote('relay-user', 'relay-copy');

      expect(detail.id).toBe('relay-copy');
      expect(detail.status).toBe('UNLISTED');
      prisma.note.findMany.mockReset();
    });

    it("getNote shows a collected copy with its root's monthly rating counters", async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        ...relayCopy,
        rootSourceNoteID: 'boss-note',
      });
      prisma.note.findMany.mockResolvedValue([rootState()]);
      prisma.noteRatingMonthly.findMany.mockResolvedValueOnce([
        { noteID: 'boss-note', goodCount: 7, badCount: 2 },
      ]);

      const detail = await service.getNote('relay-user', 'relay-copy');

      expect(detail).toMatchObject({ goodCount: 7, badCount: 2 });
      expect(prisma.noteRatingMonthly.findMany).toHaveBeenCalledWith({
        where: {
          noteID: { in: ['boss-note'] },
          month: expect.stringMatching(/^\d{4}-\d{2}$/),
        },
        select: { noteID: true, goodCount: true, badCount: true },
      });
      prisma.note.findMany.mockReset();
    });

    it('getSharedNoteForGuest hides a copy whose source was deleted', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
      prisma.note.findMany.mockResolvedValueOnce([
        rootState({ status: 'DELETED' }),
      ]);

      await expect(
        service.getSharedNoteForGuest('relay-copy'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('getSourceStates reports root state per requested id and hides unreadable ones', async () => {
      // Chat cards read the root's monthly rating counters from here too.
      prisma.noteRatingMonthly.findMany.mockResolvedValueOnce([
        { noteID: 'boss-note', goodCount: 4, badCount: 1 },
      ]);
      prisma.note.findMany
        .mockResolvedValueOnce([
          { ...relayCopy, id: 'relay-copy', rootSourceNoteID: 'boss-note' },
          {
            ...otherUsersNote,
            id: 'plain-note',
            ownerID: 'someone',
            status: 'ACTIVE',
            available: true,
            workStatus: 'WORKING',
            collectedFromNoteID: null,
          },
        ])
        .mockResolvedValueOnce([
          rootState({ status: 'UNLISTED', workStatus: 'CLOSED' }),
        ]);

      const states = await service.getSourceStates('user-1', [
        'relay-copy',
        'plain-note',
        'hidden-note',
        'plain-note',
      ]);

      expect(prisma.note.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: {
            id: { in: ['relay-copy', 'plain-note', 'hidden-note'] },
            status: { not: 'DELETED' },
            OR: [
              { ownerID: 'user-1' },
              { available: true, status: { not: 'DELETED' } },
            ],
          },
        }),
      );
      expect(states).toEqual([
        // A 下架 root stays readable: real status and work status.
        {
          noteId: 'relay-copy',
          workStatus: 'CLOSED',
          publicationStatus: 'UNLISTED',
          goodCount: 4,
          badCount: 1,
        },
        {
          noteId: 'plain-note',
          workStatus: 'WORKING',
          publicationStatus: 'ACTIVE',
          goodCount: 0,
          badCount: 0,
        },
        {
          noteId: 'hidden-note',
          workStatus: 'UNSET',
          publicationStatus: 'UNLISTED',
          goodCount: 0,
          badCount: 0,
        },
      ]);
      expect(prisma.noteRatingMonthly.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            noteID: { in: ['boss-note', 'plain-note'] },
          }),
        }),
      );
    });

    it('createNoteExport refuses to export a copy whose source was made unavailable', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(relayCopy);
      prisma.note.findMany.mockResolvedValueOnce([
        rootState({ available: false }),
      ]);

      await expect(
        service.createNoteExport('user-1', 'relay-copy', {
          format: 'TEXT',
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  /** 收藏写入成功路径的最小 mock：只关心写进 collectedFrom 的内容。 */
  const mockCollectWrites = () => {
    prisma.note.findFirst
      .mockResolvedValueOnce(otherUsersNote)
      .mockResolvedValueOnce(null);
    prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
    prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.note.update.mockImplementationOnce(async () => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      pinned: false,
      media: [],
      coverMedia: null,
      collectedFrom: { kind: 'chat' },
      collectedFromNoteID: 'note-src',
    }));
  };

  it('collectNote stores source avatars only when they are served from own storage', async () => {
    // 来源名片的头像由客户端上报，会原样展示在收藏者的笔记上。不拒绝请求（群 / 好友
    // 头像历史上可能来自任何地方），但只存本站存储的地址；外链头像是追踪 / 钓鱼载体，
    // 存成 null，客户端回落默认头像。
    const guarded = new NoteService(
      prisma as any,
      {
        get: jest.fn((key: string) =>
          key === 'MINIO_PUBLIC_URL' ? 'http://10.0.0.195:9000' : null,
        ),
      } as any,
      new MembershipPolicyService(prisma as any),
      chatService as any,
      uploadService as any,
    );
    mockCollectWrites();

    await guarded.collectNote('user-1', {
      noteId: 'note-src',
      source: {
        ...collectSource,
        sender: {
          ...collectSource.sender,
          faceURL: 'https://tracker.example.com/w.jpg',
        },
        group: {
          ...collectSource.group,
          faceURL: 'http://10.0.0.195:9000/circle/avatars/g.jpg',
        },
      },
    });

    const collectedFrom =
      prisma.note.create.mock.calls[0][0].data.collectedFrom;
    expect(collectedFrom.sender.faceURL).toBeNull();
    expect(collectedFrom.group.faceURL).toBe(
      'http://10.0.0.195:9000/circle/avatars/g.jpg',
    );
  });

  it('collectNote keeps source avatars as-is when object storage is not configured', async () => {
    mockCollectWrites();

    await service.collectNote('user-1', {
      noteId: 'note-src',
      source: collectSource,
    });

    const collectedFrom =
      prisma.note.create.mock.calls[0][0].data.collectedFrom;
    expect(collectedFrom.sender.faceURL).toBe('https://cdn.example.com/w.jpg');
    expect(collectedFrom.group.faceURL).toBe('https://cdn.example.com/g.jpg');
  });

  it('collectNote surfaces collectedFrom in list/detail mapping', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      collectedFrom: {
        kind: 'chat',
        conversationType: 'group',
        group: { id: 'g-1', name: '产品讨论群', faceURL: null },
      },
      collectedFromNoteID: 'note-src',
    });

    const detail = await service.getNote('user-1', 'note-copy');
    expect(detail.collectedFrom).toMatchObject({
      conversationType: 'group',
      group: { name: '产品讨论群' },
    });
  });

  it('hides collectedFrom from anyone who is not the note owner', async () => {
    // 收藏副本被转发后 available=true，其他人能读内容，但来源名片是
    // 收藏者的私人定位标记，不能跟着笔记一起泄漏给查看者。
    prisma.note.findFirst.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      available: true,
      collectedFrom: {
        kind: 'chat',
        conversationType: 'group',
        group: { id: 'g-1', name: '产品讨论群', faceURL: null },
      },
      collectedFromNoteID: 'note-src',
    });

    const detail = await service.getNote('user-9', 'note-copy');
    expect(detail.collectedFrom).toBeNull();
    expect(detail.canEdit).toBe(false);
  });

  describe('note city', () => {
    const savedRow = (fields: Record<string, unknown>) => ({
      id: 'note-1',
      ownerID: 'user-1',
      title: 'Shop',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      groupMemberships: [],
      media: [],
      coverMedia: null,
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      ...fields,
    });

    it.each([
      ['上海', '上海'],
      [null, null],
      [undefined, null],
    ])('createNote stores city %p as %p', async (city, stored) => {
      prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
      prisma.note.update.mockResolvedValueOnce(savedRow({ city: stored }));

      const result = await service.createNote('user-1', {
        title: 'Shop',
        media: [],
        city,
      });

      expect(prisma.note.create.mock.calls[0][0].data.city).toBe(stored);
      expect(result.city).toBe(stored);
    });

    // UpdateNoteDto 整份替换（同 sections / contentJson / pinned）：不带 city 就是清空。
    it.each([
      ['成都', '成都'],
      [null, null],
      [undefined, null],
    ])('updateNote replaces city with %p as %p', async (city, stored) => {
      prisma.note.findFirst
        .mockResolvedValueOnce({ sections: null })
        .mockResolvedValueOnce({ id: 'note-1', ownerID: 'user-1' });
      prisma.note.update.mockResolvedValueOnce(savedRow({ city: stored }));

      const result = await service.updateNote('user-1', 'note-1', {
        title: 'Shop',
        media: [],
        city,
      });

      expect(prisma.note.update.mock.calls[0][0].data.city).toBe(stored);
      expect(result.city).toBe(stored);
    });

    it('collectNote copies the source city onto the collected copy', async () => {
      const source = { ...otherUsersNote, city: '成都' };
      prisma.note.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      prisma.note.create.mockResolvedValueOnce({ id: 'note-copy' });
      prisma.noteMedia.createMany.mockResolvedValueOnce({ count: 2 });
      prisma.note.update.mockImplementationOnce(async () => ({
        ...source,
        id: 'note-copy',
        ownerID: 'user-1',
        collectedFromNoteID: 'note-src',
      }));

      const result = await service.collectNote('user-1', {
        noteId: 'note-src',
        source: collectSource,
      });

      expect(prisma.note.create.mock.calls[0][0].data.city).toBe('成都');
      expect(result.note.city).toBe('成都');
    });

    it('shows the city to other viewers, unlike the private remark', async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        ...otherUsersNote,
        remark: 'owner only',
        city: '上海',
      });

      const detail = await service.getNote('user-9', 'note-src');

      expect(detail.city).toBe('上海');
      expect(detail.remark).toBeNull();
    });

    it('selects and returns the city in list summaries', async () => {
      prisma.note.findMany.mockResolvedValueOnce([
        savedRow({ id: 'note-1', city: '杭州' }),
        savedRow({ id: 'note-2', city: null }),
      ]);

      const { items } = await service.listNotes('user-1', {});

      expect(prisma.note.findMany.mock.calls[0][0].select.city).toBe(true);
      expect(items.map((item) => item.city)).toEqual(['杭州', null]);
    });
  });

  // Codex P1：NoteCleanup 会把已删除的原笔记整行删掉，副本不能因此
  // 「找不到来源」就退回自己的 ACTIVE 状态重新可读、可分享、可再收藏。
  describe('copies of a permanently deleted source', () => {
    const copyOf = (sourceID: string) => ({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
      status: 'ACTIVE',
      available: true,
      collectedFrom: { kind: 'chat', conversationType: 'private' },
      collectedFromNoteID: sourceID,
    });

    it('blocks other viewers once the root row is gone', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(copyOf('purged-root'));
      prisma.note.findMany.mockImplementation(async () => []);

      await expect(service.getNote('user-9', 'note-copy')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('blocks other viewers when a purged note sits in the middle of the chain', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(copyOf('relay'));
      // 中转副本还在，但它指向的根已经被硬删。
      prisma.note.findMany.mockImplementation(async (args: any) =>
        args.where.id.in.includes('relay')
          ? [
              {
                id: 'relay',
                status: 'ACTIVE',
                available: true,
                workStatus: null,
                collectedFromNoteID: 'purged-root',
              },
            ]
          : [],
      );

      await expect(service.getNote('user-9', 'note-copy')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('still lets the copy owner open their own copy', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(copyOf('purged-root'));
      prisma.note.findMany.mockImplementation(async () => []);

      const detail = await service.getNote('user-1', 'note-copy');
      expect(detail.status).toBe('DELETED');
    });

    it('reports the purged source as deleted to the owner list', async () => {
      prisma.note.findMany.mockImplementation(async () => []);
      const [effective] = await (service as any).overlayCollectedSourceState([
        copyOf('purged-root'),
      ]);
      expect(effective).toMatchObject({ status: 'DELETED', available: false });
    });
  });

  // ── updateNote：收藏副本上的原作者媒体 key 豁免 ────────────────────────────

  it('updateNote keeps grandfathered foreign media keys already on the note', async () => {
    prisma.noteMedia.findMany.mockResolvedValueOnce([
      { objectKey: 'notes/user-2/a.jpg' },
    ]);
    prisma.note.findFirst
      .mockResolvedValueOnce({ sections: null })
      .mockResolvedValueOnce({
        id: 'note-copy',
        ownerID: 'user-1',
        status: 'ACTIVE',
      });
    prisma.note.update.mockResolvedValueOnce({
      ...otherUsersNote,
      id: 'note-copy',
      ownerID: 'user-1',
    });

    await expect(
      service.updateNote('user-1', 'note-copy', {
        title: '编辑收藏的笔记',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-2/a.jpg', // 收藏时带来的原作者对象，允许保留
            url: 'https://cdn.example.com/a.jpg',
            sortOrder: 0,
          },
          {
            type: 'IMAGE',
            objectKey: 'notes/user-1/new.jpg', // 新增媒体必须归属自己
            url: 'https://cdn.example.com/new.jpg',
            sortOrder: 1,
          },
        ],
      }),
    ).resolves.toBeDefined();
  });

  it('updateNote still rejects foreign media keys that are not on the note', async () => {
    prisma.note.findFirst.mockResolvedValueOnce({ sections: null });
    prisma.noteMedia.findMany.mockResolvedValueOnce([]);

    await expect(
      service.updateNote('user-1', 'note-1', {
        title: '恶意引用',
        media: [
          {
            type: 'IMAGE',
            objectKey: 'notes/user-2/steal.jpg',
            url: 'https://cdn.example.com/steal.jpg',
            sortOrder: 0,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('per-type media limits (20 photos / 5 videos / 5 verification videos)', () => {
    const photo = (index: number) => ({
      type: 'IMAGE' as const,
      objectKey: `notes/user-1/p${index}.jpg`,
      url: `https://cdn.example.com/p${index}.jpg`,
      sortOrder: index,
    });
    const clip = (index: number) => ({
      type: 'VIDEO' as const,
      objectKey: `notes/user-1/v${index}.mp4`,
      url: `https://cdn.example.com/v${index}.mp4`,
      sortOrder: index,
    });
    const range = (count: number) => Array.from({ length: count }, (_, i) => i);

    it('createNote rejects a 21st photo before writing anything', async () => {
      const rejection = await service
        .createNote('user-1', {
          title: '二十一张照片',
          media: range(21).map(photo),
        } as any)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(BadRequestException);
      expect((rejection as BadRequestException).getResponse()).toMatchObject({
        errorCode: NoteErrorCode.MediaTypeLimit,
      });
      expect(prisma.note.create).not.toHaveBeenCalled();
    });

    it('createNote counts verification videos against their own limit', async () => {
      const showcase = range(6).map(clip);
      const rejection = await service
        .createNote('user-1', {
          title: '六个验证视频',
          media: showcase,
          sections: { media: { items: [] }, showcase: { items: showcase } },
        } as any)
        .catch((error: unknown) => error);

      expect((rejection as BadRequestException).getResponse()).toMatchObject({
        errorCode: NoteErrorCode.MediaTypeLimit,
      });
      expect(prisma.note.create).not.toHaveBeenCalled();
    });

    it('updateNote lets an older note keep the 7 videos it already has', async () => {
      prisma.noteMedia.findMany.mockResolvedValueOnce([]);
      prisma.note.findFirst
        .mockResolvedValueOnce({ sections: null, imageCount: 0, videoCount: 7 })
        .mockResolvedValueOnce({
          id: 'note-old',
          ownerID: 'user-1',
          status: 'ACTIVE',
        });
      prisma.note.update.mockResolvedValueOnce({
        ...otherUsersNote,
        id: 'note-old',
        ownerID: 'user-1',
      });

      await expect(
        service.updateNote('user-1', 'note-old', {
          title: '只改了标题',
          media: range(7).map(clip),
        }),
      ).resolves.toBeDefined();
    });

    it('updateNote rejects adding an eighth video to that older note', async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        sections: null,
        imageCount: 0,
        videoCount: 7,
      });

      const rejection = await service
        .updateNote('user-1', 'note-old', {
          title: '又加了一个',
          media: range(8).map(clip),
        })
        .catch((error: unknown) => error);

      expect((rejection as BadRequestException).getResponse()).toMatchObject({
        errorCode: NoteErrorCode.MediaTypeLimit,
      });
      expect(prisma.note.update).not.toHaveBeenCalled();
    });
  });

  // ── resolveShareLink（访客侧解析）──────────────────────────────────────────
  // 规格来源：docs/note-share-links-todo.md 第 1 节（解析接口）与第 4 节
  // （解析时重新校验笔记状态）。在此之前 NoteShareLink 只写不读，
  // expiresAt / revokedAt 存了但从不校验。
  describe('resolveShareLink', () => {
    const shareLinkRow = {
      id: 'share-1',
      ownerID: 'user-1',
      token: 'tok-abc',
      title: '我的笔记',
      status: null,
      group: null,
      groupID: null,
      search: null,
      noteIDs: [] as string[],
      expiresAt: null as Date | null,
      revokedAt: null as Date | null,
      createdAt: new Date('2026-06-08T10:00:00.000Z'),
      updatedAt: new Date('2026-06-08T10:00:00.000Z'),
    };

    const sharedNoteRow = {
      id: 'note-1',
      ownerID: 'user-1',
      title: '测试笔记',
      content: '正文内容',
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      // 收藏来源是笔记主人的私人定位标记，不能跟着分享链接泄漏给访客。
      collectedFrom: { groupName: '私密来源群' },
      createdAt: new Date('2026-04-09T00:00:00.000Z'),
      updatedAt: new Date('2026-04-09T10:00:00.000Z'),
      groupMemberships: [],
      coverMedia: null,
    };

    /** 捕获解析失败时抛出的异常，供「三种失败路径响应一致」断言比对。 */
    const captureRejection = async (row: unknown): Promise<unknown> => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce(row as never);
      // 备好 findMany，这样「漏校验」的实现会成功返回而不是抛 TypeError —— 失败
      // 信息才会明确指向缺失的过期/吊销校验本身。
      prisma.note.findMany.mockResolvedValueOnce([]);
      try {
        await service.resolveShareLink('tok-abc');
        throw new Error('expected resolveShareLink to reject');
      } catch (error) {
        return error;
      }
    };

    it.each([
      ['made unavailable', { status: 'ACTIVE', available: false }, []],
      ['deleted', { status: 'DELETED', available: true }, []],
      [
        '下架 (still readable)',
        { status: 'UNLISTED', available: true },
        ['copy-1'],
      ],
    ])(
      'keeps a collected copy whose source was %s since the link was made only while readable',
      async (_label, root, keptCopies) => {
        prisma.noteShareLink.findUnique.mockResolvedValueOnce({
          ...shareLinkRow,
          noteIDs: ['note-1', 'copy-1'],
        });
        prisma.note.findMany
          .mockResolvedValueOnce([
            sharedNoteRow,
            {
              ...sharedNoteRow,
              id: 'copy-1',
              collectedFromNoteID: 'boss-note',
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 'boss-note',
              ...root,
              workStatus: null,
              collectedFromNoteID: null,
            },
          ]);

        const result = await service.resolveShareLink('tok-abc');

        expect(result.notes.map((note) => note.id)).toEqual([
          'note-1',
          ...keptCopies,
        ]);
      },
    );

    it('resolves a valid token to the notes in the link snapshot', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        noteIDs: ['note-1'],
      });
      prisma.note.findMany.mockResolvedValueOnce([
        {
          ...sharedNoteRow,
          // 置顶与分组是主人的私人整理标记，访客视角恒为 pinned=false、groups=[]。
          pinned: true,
          groupMemberships: [
            { group: { id: 'group-1', name: '主人的私人分组' } },
          ],
        },
      ]);

      const result = await service.resolveShareLink('tok-abc');

      expect(prisma.noteShareLink.findUnique).toHaveBeenCalledWith({
        where: { token: 'tok-abc' },
      });
      expect(result.title).toBe('我的笔记');
      expect(result.notes).toHaveLength(1);
      // 访客不是笔记主人：canEdit=false，collectedFrom 被抹掉，置顶与分组不外发。
      expect(result.notes[0]).toMatchObject({
        id: 'note-1',
        ownerId: 'user-1',
        canEdit: false,
        collectedFrom: null,
        pinned: false,
        groups: [],
      });
    });

    it('orders guest results by recency only so the owner pinned flag cannot be inferred', async () => {
      // 摘要里带 updatedAt：若仍按 pinned desc 排，访客看到「更旧的排在更新的前面」
      // 就能反推出哪些是置顶，pinned=false 形同虚设。
      prisma.noteShareLink.findUnique.mockResolvedValueOnce(shareLinkRow);
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      expect(prisma.note.findMany.mock.calls[0][0].orderBy).toEqual([
        { updatedAt: 'desc' },
      ]);
    });

    it('answers exactly like an unknown token when NOTE_SHARE_WEB_BASE is unset', async () => {
      // 功能未配置时，连一条真实有效的链接也必须答成「链接无效」：响应体与未知
      // token 逐字节一致，公开端点探测不出部署是否开了分享。独立的 prisma mock，
      // 漏掉开关的实现会成功读出笔记，失败信息直指缺失的校验。
      const isolatedPrisma = {
        noteShareLink: {
          findUnique: jest.fn().mockResolvedValue(shareLinkRow),
        },
        note: { findMany: jest.fn().mockResolvedValue([sharedNoteRow]) },
      };
      const serviceWithoutBase = new NoteService(
        isolatedPrisma as any,
        { get: jest.fn(() => null) } as any,
        new MembershipPolicyService(isolatedPrisma as any),
        chatService as any,
      );
      prisma.noteShareLink.findUnique.mockResolvedValueOnce(null as never);

      const unknown = await service
        .resolveShareLink('tok-nope')
        .catch((error: unknown) => error);
      const disabled = await serviceWithoutBase
        .resolveShareLink('tok-abc')
        .catch((error: unknown) => error);

      expect(unknown).toBeInstanceOf(NotFoundException);
      expect(disabled).toBeInstanceOf(NotFoundException);
      expect((disabled as NotFoundException).getResponse()).toEqual(
        (unknown as NotFoundException).getResponse(),
      );
      expect(isolatedPrisma.note.findMany).not.toHaveBeenCalled();
    });

    it('rejects an expired token', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        expiresAt: new Date(Date.now() - 1000),
      });
      // 若实现漏掉过期校验，这一条会让它「成功」返回空列表，
      // 断言随即报 "resolved instead of rejected"，直指缺失的校验。
      prisma.note.findMany.mockResolvedValueOnce([]);

      await expect(service.resolveShareLink('tok-abc')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // 过期即拒绝，不得再去查笔记。
      expect(prisma.note.findMany).not.toHaveBeenCalled();
    });

    it('rejects a revoked token', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        revokedAt: new Date('2026-06-09T00:00:00.000Z'),
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await expect(service.resolveShareLink('tok-abc')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.note.findMany).not.toHaveBeenCalled();
    });

    it('rejects an unknown token', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce(null as never);
      prisma.note.findMany.mockResolvedValueOnce([]);

      await expect(service.resolveShareLink('tok-nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.note.findMany).not.toHaveBeenCalled();
    });

    it('returns an identical opaque error for unknown, revoked and expired tokens', async () => {
      // 三条失败路径的响应必须逐字节一致，否则访客可以据此区分
      // 「链接不存在」/「链接已被吊销」/「链接已过期」，从而探测链接是否存在。
      const unknown = await captureRejection(null);
      const revoked = await captureRejection({
        ...shareLinkRow,
        revokedAt: new Date('2026-06-09T00:00:00.000Z'),
      });
      const expired = await captureRejection({
        ...shareLinkRow,
        expiresAt: new Date(Date.now() - 1000),
      });

      for (const error of [unknown, revoked, expired]) {
        expect(error).toBeInstanceOf(NotFoundException);
      }
      const body = (unknown as NotFoundException).getResponse();
      expect((revoked as NotFoundException).getResponse()).toEqual(body);
      expect((expired as NotFoundException).getResponse()).toEqual(body);
    });

    it('scopes resolution to the link owner and its stored snapshot filters', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        status: 'ACTIVE',
        groupID: 'group-1',
        search: '咖啡',
        noteIDs: ['note-1', 'note-2'],
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      const where = prisma.note.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        ownerID: 'user-1',
        id: { in: ['note-1', 'note-2'] },
        status: 'ACTIVE',
        groupMemberships: {
          some: { groupID: 'group-1', group: { deletedAt: null } },
        },
      });
      // docs 第 1 节：不能复用 getNote 的 `OR: [{ownerID}, {available:true}]`
      // 放行逻辑 —— 那会让链接范围外的任意 available 笔记也被读出来。
      expect(where.OR).not.toContainEqual({ available: true });
      expect(where.OR).not.toContainEqual({ ownerID: 'user-1' });
    });

    it('re-checks note state at resolve time instead of trusting the snapshot', async () => {
      // docs 第 4 节：链接创建后笔记可能被删除或取消 available，
      // 解析时必须按当前状态过滤，不能信任 noteIDs 快照。
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        noteIDs: ['note-1'],
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      const where = prisma.note.findMany.mock.calls[0][0].where;
      expect(where.available).toBe(true);
      // 没存状态快照的链接上架、下架都露（下架的他人照常可读，带真实状态），与 getNote
      // 的非主人分支、访客读卡片同一口径；已删除的不露。
      expect(where.status).toEqual({ not: 'DELETED' });
    });

    it('honours an explicit ACTIVE snapshot (shared from the on-shelf list)', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        status: 'ACTIVE',
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      expect(prisma.note.findMany.mock.calls[0][0].where.status).toBe('ACTIVE');
    });

    it('honours an explicit UNLISTED snapshot the owner chose to share', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        status: 'UNLISTED',
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      expect(prisma.note.findMany.mock.calls[0][0].where.status).toBe(
        'UNLISTED',
      );
    });

    it('filters to ungrouped notes when the link snapshot stores group=ungrouped', async () => {
      prisma.noteShareLink.findUnique.mockResolvedValueOnce({
        ...shareLinkRow,
        group: 'ungrouped',
      });
      prisma.note.findMany.mockResolvedValueOnce([]);

      await service.resolveShareLink('tok-abc');

      const where = prisma.note.findMany.mock.calls[0][0].where;
      expect(where.groupMemberships).toEqual({
        none: { group: { deletedAt: null } },
      });
    });
  });

  // ── revokeShareLink / listShareLinks（链接主人侧管理）────────────────────────
  // 规格来源：docs/note-share-links-todo.md 第 2 节（吊销接口）。
  // resolveShareLink 已经会拒绝 revokedAt != null 的链接，但在此之前**没有任何
  // 代码写入 revokedAt** —— enforcement 就位而 writer 缺失，吊销实际不可达。
  describe('revokeShareLink', () => {
    const revokedAt = new Date('2026-06-10T08:00:00.000Z');

    it('stamps revokedAt on a link owned by the caller', async () => {
      prisma.noteShareLink.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.revokeShareLink('user-1', 'share-1');

      expect(prisma.noteShareLink.updateMany).toHaveBeenCalledWith({
        // ownerID 在 where 里 = 越权吊销直接匹配 0 行，不需要先读后写。
        where: { id: 'share-1', ownerID: 'user-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('keeps the original revokedAt when the link is already revoked', async () => {
      // revokedAt: null 的 where 让重复吊销匹配 0 行 —— 原始吊销时间不会被覆写。
      prisma.noteShareLink.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.noteShareLink.findFirst.mockResolvedValueOnce({
        id: 'share-1',
        revokedAt,
      });

      await expect(
        service.revokeShareLink('user-1', 'share-1'),
      ).resolves.toBeUndefined();
    });

    it('rejects revoking a link owned by someone else', async () => {
      prisma.noteShareLink.updateMany.mockResolvedValueOnce({ count: 0 });
      // 越权者的兜底查询同样带 ownerID，查不到 → 与「不存在」同一个 404，
      // 不泄漏「这个 id 存在但不是你的」。
      prisma.noteShareLink.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.revokeShareLink('user-2', 'share-1'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.noteShareLink.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ ownerID: 'user-2' }),
        }),
      );
    });

    it('rejects revoking a link that does not exist', async () => {
      prisma.noteShareLink.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.noteShareLink.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.revokeShareLink('user-1', 'missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('does not re-read the row when the conditional update already revoked it', async () => {
      prisma.noteShareLink.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.revokeShareLink('user-1', 'share-1');

      // happy path 只有一次写查询：吊销是幂等条件更新，不需要先读后写。
      expect(prisma.noteShareLink.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('listShareLinks', () => {
    it('returns the callers own links newest first with resolvable urls', async () => {
      prisma.noteShareLink.findMany.mockResolvedValueOnce([
        {
          id: 'share-2',
          ownerID: 'user-1',
          token: 'tok-new',
          title: '新链接',
          status: null,
          group: null,
          groupID: null,
          search: null,
          noteIDs: [],
          expiresAt: new Date('2026-07-01T00:00:00.000Z'),
          revokedAt: null,
          createdAt: new Date('2026-06-09T10:00:00.000Z'),
          updatedAt: new Date('2026-06-09T10:00:00.000Z'),
        },
        {
          id: 'share-1',
          ownerID: 'user-1',
          token: 'tok-old',
          title: '旧链接',
          status: null,
          group: null,
          groupID: null,
          search: null,
          noteIDs: [],
          expiresAt: null,
          revokedAt: new Date('2026-06-09T09:00:00.000Z'),
          createdAt: new Date('2026-06-08T10:00:00.000Z'),
          updatedAt: new Date('2026-06-09T09:00:00.000Z'),
        },
      ]);

      const serviceWithBase = new NoteService(
        prisma as any,
        {
          get: jest.fn((key: string) =>
            key === 'NOTE_SHARE_WEB_BASE' ? 'https://circle.im' : null,
          ),
        } as any,
        new MembershipPolicyService(prisma as any),
        chatService as any,
      );

      const result = await serviceWithBase.listShareLinks('user-1', {});

      expect(prisma.noteShareLink.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ownerID: 'user-1' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      );
      // 已吊销 / 已过期的链接也要返回：revokedAt、expiresAt 都在 DTO 上，
      // 由客户端决定怎么展示；服务端过滤掉它们会让这两个字段恒为 null。
      expect(result).toEqual([
        {
          id: 'share-2',
          token: 'tok-new',
          url: 'https://circle.im/s/tok-new',
          expiresAt: new Date('2026-07-01T00:00:00.000Z'),
          revokedAt: null,
          createdAt: new Date('2026-06-09T10:00:00.000Z'),
        },
        {
          id: 'share-1',
          token: 'tok-old',
          url: 'https://circle.im/s/tok-old',
          expiresAt: null,
          revokedAt: new Date('2026-06-09T09:00:00.000Z'),
          createdAt: new Date('2026-06-08T10:00:00.000Z'),
        },
      ]);
    });

    it('defaults to a bounded first cursor page', async () => {
      prisma.noteShareLink.findMany.mockResolvedValueOnce([]);

      await service.listShareLinks('user-1', {});

      const query = prisma.noteShareLink.findMany.mock.calls[0][0];
      expect(query).toEqual(expect.objectContaining({ take: 50 }));
      expect(query).not.toHaveProperty('skip');
    });

    it('seeks after an owner-scoped cursor with stable tie ordering', async () => {
      const createdAt = new Date('2026-06-09T10:00:00.000Z');
      prisma.noteShareLink.findFirst.mockResolvedValueOnce({
        id: '11111111-1111-4111-8111-111111111111',
        createdAt,
      });
      prisma.noteShareLink.findMany.mockResolvedValueOnce([]);

      await service.listShareLinks('user-1', {
        cursor: '11111111-1111-4111-8111-111111111111',
        limit: 20,
      });

      expect(prisma.noteShareLink.findFirst).toHaveBeenCalledWith({
        where: {
          id: '11111111-1111-4111-8111-111111111111',
          ownerID: 'user-1',
        },
        select: { id: true, createdAt: true },
      });
      const query = prisma.noteShareLink.findMany.mock.calls[0][0];
      expect(query).toEqual(
        expect.objectContaining({
          where: {
            ownerID: 'user-1',
            OR: [
              { createdAt: { lt: createdAt } },
              {
                createdAt,
                id: { lt: '11111111-1111-4111-8111-111111111111' },
              },
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 20,
        }),
      );
      expect(query).not.toHaveProperty('skip');
    });

    it('rejects a cursor that is missing or owned by another user', async () => {
      prisma.noteShareLink.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.listShareLinks('user-1', {
          cursor: '22222222-2222-4222-8222-222222222222',
        }),
      ).rejects.toMatchObject({
        response: { errorCode: 'NOTE_SHARE_LINK_INVALID_CURSOR' },
      });

      expect(prisma.noteShareLink.findMany).not.toHaveBeenCalled();
    });
  });

  // ── posterUrl 的 object key 归属校验（IDOR）─────────────────────────────────
  // presign-on-read（#74）从客户端可控的 posterUrl 反推 object key 去签名，
  // 但写入侧 assertMediaOwnership 只校验 objectKey 的属主、posterUrl 只校验同源。
  // 于是攻击者可以在自己的笔记里把 posterUrl 指向受害者的对象，读取时拿到一个
  // 有效的签名 URL —— 正好绕开 #74 想堵的「私有媒体不可访问」。
  describe('posterUrl object key ownership', () => {
    const signedKeys = () =>
      uploadService.createPresignedGetUrl.mock.calls.map(
        (call: unknown[]) => call[0] as string,
      );

    const noteRow = (over: Record<string, unknown>) => ({
      id: 'note-1',
      ownerID: 'attacker',
      title: 't',
      content: 'c',
      status: 'ACTIVE',
      available: false,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...over,
    });

    it('does not presign a posterUrl whose object key belongs to another user', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          media: [
            {
              id: 'm1',
              type: 'IMAGE',
              sortOrder: 0,
              // 自己的 key —— 过得了 assertMediaOwnership
              objectKey: 'notes/attacker/mine.jpg',
              url: 'https://minio.example.com/circle/notes/attacker/mine.jpg',
              // 指向受害者的对象
              posterUrl:
                'https://minio.example.com/circle/notes/victim/secret.jpg',
            },
          ],
        }),
      );

      await service.getNote('attacker', 'note-1');

      expect(signedKeys()).toContain('notes/attacker/mine.jpg');
      expect(signedKeys()).not.toContain('notes/victim/secret.jpg');
    });

    it('does not presign a foreign posterUrl frozen into the stored sections JSON', async () => {
      // sections JSON 里的 verbatim item 走的是另一条收集路径，必须一并挡住。
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          media: [],
          sections: {
            media: {
              items: [
                {
                  id: 'm1',
                  type: 'IMAGE',
                  objectKey: 'notes/attacker/mine.jpg',
                  url: 'https://minio.example.com/circle/notes/attacker/mine.jpg',
                  posterUrl:
                    'https://minio.example.com/circle/notes/victim/secret.jpg',
                },
              ],
            },
          },
        }),
      );

      await service.getNote('attacker', 'note-1');

      expect(signedKeys()).not.toContain('notes/victim/secret.jpg');
    });

    it('still presigns a collected copy whose media belongs to the original author', async () => {
      // 收藏不复制对象：collectNote 直接沿用原作者的 objectKey/posterUrl。
      // 按「key 必须属于笔记主人」一刀切会把收藏笔记的图片全弄挂 —— 不能这么修。
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          ownerID: 'collector',
          media: [
            {
              id: 'm1',
              type: 'VIDEO',
              sortOrder: 0,
              objectKey: 'notes/author/clip.mp4',
              url: 'https://minio.example.com/circle/notes/author/clip.mp4',
              posterUrl:
                'https://minio.example.com/circle/notes/author/clip-poster.jpg',
            },
          ],
        }),
      );

      await service.getNote('collector', 'note-1');

      expect(signedKeys()).toContain('notes/author/clip.mp4');
      expect(signedKeys()).toContain('notes/author/clip-poster.jpg');
    });

    it('rejects creating a note whose posterUrl points at another user object', async () => {
      // 备好写库 mock：这样「没拦住」时是走完流程后断言失败，而不是 mock 缺失
      // 抛 TypeError —— 失败信息才明确指向缺失的校验本身。
      prisma.note.create.mockResolvedValueOnce({ id: 'note-1' });
      prisma.note.update.mockResolvedValueOnce({
        id: 'note-1',
        ownerID: 'attacker',
        title: 't',
        content: 'c',
        status: 'ACTIVE',
        available: false,
        pinned: false,
        imageCount: 1,
        videoCount: 0,
        mediaCount: 1,
        groupMemberships: [],
        media: [],
        coverMedia: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await expect(
        service.createNote('attacker', {
          title: 't',
          media: [
            {
              type: 'IMAGE',
              objectKey: 'notes/attacker/mine.jpg',
              url: 'https://minio.example.com/circle/notes/attacker/mine.jpg',
              posterUrl:
                'https://minio.example.com/circle/notes/victim/secret.jpg',
              sortOrder: 0,
            },
          ],
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.note.create).not.toHaveBeenCalled();
    });
  });

  describe('copyNoteMediaForChat', () => {
    const mediaRow = (over: Record<string, unknown> = {}) => ({
      id: 'media-1',
      type: 'IMAGE',
      objectKey: 'notes/owner-1/a.jpg',
      url: 'https://cdn.example.com/circle/notes/owner-1/a.jpg',
      mimeType: 'image/jpeg',
      size: 100,
      width: 800,
      height: 600,
      durationMs: null,
      posterUrl: null,
      sortOrder: 0,
      ...over,
    });

    const noteRow = (over: Record<string, unknown> = {}) => ({
      id: 'note-1',
      ownerID: 'owner-1',
      title: 't',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 1,
      videoCount: 0,
      mediaCount: 1,
      groupMemberships: [],
      collectedFrom: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      media: [mediaRow()],
      ...over,
    });

    beforeEach(() => {
      // 顶层是 clearAllMocks(不清 Once 队列),先把本组要用的 mock 彻底重置,
      // 免得别的测试没消费完的 mockResolvedValueOnce 漏进来。
      prisma.note.findFirst.mockReset();
      uploadService.copyObjectToKey.mockReset();
      uploadService.copyObjectToKey.mockResolvedValue(undefined);
      prisma.chatMediaDeletion.findUnique.mockReset();
      prisma.chatMediaDeletion.findUnique.mockResolvedValue(null);
      prisma.chatMediaDeletion.upsert.mockReset();
      prisma.chatMediaDeletion.upsert.mockResolvedValue({});
      prisma.chatMediaDeletion.updateMany.mockReset();
      prisma.chatMediaDeletion.updateMany.mockResolvedValue({ count: 1 });
    });

    it('copies media-section objects into the viewer chat namespace', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
      const [source, dest] = uploadService.copyObjectToKey.mock.calls[0];
      expect(source).toBe('notes/owner-1/a.jpg');
      expect(dest).toMatch(/^chat\/owner-1\/note-import\/[0-9a-f]{64}\.jpg$/);

      expect(result.items).toEqual([
        {
          id: 'media-1',
          section: 'media',
          type: 'IMAGE',
          key: dest,
          width: 800,
          height: 600,
          durationMs: null,
          size: 100,
          mimeType: 'image/jpeg',
        },
      ]);
      expect(result.failedCount).toBe(0);
    });

    it('copies only the requested media types', async () => {
      // 聊天里笔记卡片的「视频」按钮:同一分区的图片不复制,否则复制出来没人发就成孤儿。
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          imageCount: 1,
          videoCount: 1,
          mediaCount: 2,
          media: [
            mediaRow(),
            mediaRow({
              id: 'media-2',
              type: 'VIDEO',
              objectKey: 'notes/owner-1/b.mp4',
              url: 'https://cdn.example.com/circle/notes/owner-1/b.mp4',
              mimeType: 'video/mp4',
              durationMs: 3000,
              sortOrder: 1,
            }),
          ],
        }),
      );

      const result = await service.copyNoteMediaForChat(
        'owner-1',
        'note-1',
        ['media'],
        ['VIDEO'],
      );

      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
      expect(uploadService.copyObjectToKey.mock.calls[0][0]).toBe(
        'notes/owner-1/b.mp4',
      );
      expect(result.items.map((item) => item.type)).toEqual(['VIDEO']);
    });

    it('persists a cleanup reservation before copying each note import object', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());

      await service.copyNoteMediaForChat('owner-1', 'note-1', ['media']);

      const destination = uploadService.copyObjectToKey.mock.calls[0][1];
      expect(prisma.chatMediaDeletion.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { objectKey: destination },
          create: expect.objectContaining({
            objectKey: destination,
            attempts: 0,
            nextAttemptAt: expect.any(Date),
          }),
        }),
      );
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.chatMediaDeletion.upsert.mock.invocationCallOrder[0],
      );
      expect(
        prisma.chatMediaDeletion.upsert.mock.invocationCallOrder[0],
      ).toBeLessThan(uploadService.copyObjectToKey.mock.invocationCallOrder[0]);
    });

    it('renews the reservation after the copy so the message insert gets a full window', async () => {
      // 预留是一行 chatMediaDeletion,复制期间一直有效(advisory lock 才是随事务
      // 释放的)。但复制本身要花时间:不续租的话「写消息 + 建引用」就得跟复制
      // 共用同一个到期时间,复制慢一点就贴着边缘跑,清理 worker 可能在消息落库
      // 之前把目标对象删掉。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());

      await service.copyNoteMediaForChat('owner-1', 'note-1', ['media']);

      const destination = uploadService.copyObjectToKey.mock.calls[0][1];
      expect(prisma.chatMediaDeletion.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ objectKey: destination }),
          data: expect.objectContaining({ nextAttemptAt: expect.any(Date) }),
        }),
      );
      // 必须发生在复制之后 —— 复制之前续租等于没续。
      expect(
        uploadService.copyObjectToKey.mock.invocationCallOrder[0],
      ).toBeLessThan(
        prisma.chatMediaDeletion.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('does not renew a reservation that has become a real pending deletion', async () => {
      // 续租的 where 里带 lastError 判定:该行若已不是预留标记,说明它变成了
      // 一条真的待删记录,这时候把它的 nextAttemptAt 往后推会拖住真正的清理。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());

      await service.copyNoteMediaForChat('owner-1', 'note-1', ['media']);

      const [call] = prisma.chatMediaDeletion.updateMany.mock.calls;
      expect(call[0].where.lastError).toBe(CHAT_NOTE_IMPORT_RESERVATION_REASON);
    });

    it('does not copy an object when its durable cleanup reservation fails', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      prisma.chatMediaDeletion.upsert.mockRejectedValueOnce(
        new Error('database unavailable'),
      );

      await expect(
        service.copyNoteMediaForChat('owner-1', 'note-1', ['media']),
      ).rejects.toThrow('database unavailable');
      expect(uploadService.copyObjectToKey).not.toHaveBeenCalled();
    });

    it('refuses to reuse a key the deletion worker is still recycling', async () => {
      // worker 在事务里认领(标记 + 5 分钟租约)后到事务外删对象,锁已放掉。
      // 此刻把同一行改写成预留并开始复制,飞行中的删除会把刚复制好的对象删掉,
      // 所以在锁内看到活着的认领就以可重试的 409 拒绝,一个字节都不复制。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      prisma.chatMediaDeletion.findUnique.mockResolvedValueOnce({
        lastError: CHAT_MEDIA_DELETE_CLAIM_REASON,
        nextAttemptAt: new Date(Date.now() + 60_000),
      });

      await expect(
        service.copyNoteMediaForChat('owner-1', 'note-1', ['media']),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.chatMediaDeletion.upsert).not.toHaveBeenCalled();
      expect(uploadService.copyObjectToKey).not.toHaveBeenCalled();
      // 检查发生在同一把 key 锁之内。
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.chatMediaDeletion.findUnique.mock.invocationCallOrder[0],
      );
    });

    it('reuses a key whose worker claim has already expired', async () => {
      // 租约到期还挂着标记 = worker 中途挂了,没有在飞的删除;照常改写成预留。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      prisma.chatMediaDeletion.findUnique.mockResolvedValueOnce({
        lastError: CHAT_MEDIA_DELETE_CLAIM_REASON,
        nextAttemptAt: new Date(Date.now() - 1_000),
      });

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(result.items).toHaveLength(1);
      expect(prisma.chatMediaDeletion.upsert).toHaveBeenCalledTimes(1);
    });

    it('reuses a key whose earlier delete is only waiting out its backoff', async () => {
      // 退避中的失败记录 nextAttemptAt 也在未来,但删除已经返回、没有在飞的
      // 操作;把它当成活认领拒绝会让这条笔记媒体一小时内都发不进聊天。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      prisma.chatMediaDeletion.findUnique.mockResolvedValueOnce({
        lastError: 'minio down',
        nextAttemptAt: new Date(Date.now() + 30 * 60_000),
      });

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(result.items).toHaveLength(1);
      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
    });

    it('fails closed when the reservation vanished while the copy ran', async () => {
      // 复制拖过 15 分钟窗口:这行到期后被 worker 认领/回收,续租一行都没命中。
      // 返回一个没有可靠预留的 key 只会让发消息撞上「import has expired」,
      // 不如现在就以可重试的 409 失败,并留一条有界告警。
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      prisma.chatMediaDeletion.updateMany.mockResolvedValueOnce({ count: 0 });
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      try {
        await expect(
          service.copyNoteMediaForChat('owner-1', 'note-1', ['media']),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'note_import_reservation_lost',
            noteId: 'note-1',
            mediaId: 'media-1',
          }),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('reuses the same destination key when an import request is retried', async () => {
      prisma.note.findFirst.mockResolvedValue(noteRow());

      await service.copyNoteMediaForChat('viewer-2', 'note-1', ['media']);
      await service.copyNoteMediaForChat('viewer-2', 'note-1', ['media']);

      expect(uploadService.copyObjectToKey.mock.calls[0][1]).toBe(
        uploadService.copyObjectToKey.mock.calls[1][1],
      );
      expect(uploadService.copyObjectToKey.mock.calls[0][1]).toMatch(
        /^chat\/viewer-2\/note-import\/[0-9a-f]{64}\.jpg$/,
      );
    });

    it('scopes the lookup to readable notes (own, or available and not deleted)', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());

      await service.copyNoteMediaForChat('viewer-2', 'note-1', ['media']);

      // 与 getNote 同一条放行规则：非主人只能碰 available 的（上架或下架）笔记，
      // 否则主人设成不可见的笔记的媒体仍可经此路径被复制出去。
      expect(prisma.note.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'note-1',
            status: { not: 'DELETED' },
            OR: [
              { ownerID: 'viewer-2' },
              { available: true, status: { not: 'DELETED' } },
            ],
          }),
        }),
      );
      const [, dest] = uploadService.copyObjectToKey.mock.calls[0];
      expect(dest.startsWith('chat/viewer-2/note-import/')).toBe(true);
    });

    it('throws NotFound when the note is invisible to the viewer', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.copyNoteMediaForChat('viewer-2', 'note-1', ['media']),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(uploadService.copyObjectToKey).not.toHaveBeenCalled();
    });

    it('copies only the requested sections', async () => {
      const rowA = mediaRow();
      const rowB = mediaRow({
        id: 'media-2',
        objectKey: 'notes/owner-1/b.jpg',
        url: 'https://cdn.example.com/circle/notes/owner-1/b.jpg',
        sortOrder: 1,
      });
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          media: [rowA, rowB],
          sections: {
            media: { items: [{ objectKey: rowA.objectKey }] },
            showcase: { items: [{ objectKey: rowB.objectKey }] },
          },
        }),
      );

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'showcase',
      ]);

      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
      expect(uploadService.copyObjectToKey.mock.calls[0][0]).toBe(
        'notes/owner-1/b.jpg',
      );
      expect(result.items.map((item) => item.section)).toEqual(['showcase']);
      expect(result.items[0].id).toBe('media-2');
    });

    it('dedupes an object that sits in both requested sections', async () => {
      const rowA = mediaRow();
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          sections: {
            media: { items: [{ objectKey: rowA.objectKey }] },
            showcase: { items: [{ objectKey: rowA.objectKey }] },
          },
        }),
      );

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
        'showcase',
      ]);

      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].section).toBe('media');
    });

    it('skips section items whose objectKey is not a media row of this note', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          sections: {
            media: {
              items: [
                { objectKey: 'notes/someone-else/foreign.jpg' },
                { objectKey: 'notes/owner-1/a.jpg' },
              ],
            },
          },
        }),
      );

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(uploadService.copyObjectToKey).toHaveBeenCalledTimes(1);
      expect(uploadService.copyObjectToKey.mock.calls[0][0]).toBe(
        'notes/owner-1/a.jpg',
      );
      expect(result.items).toHaveLength(1);
    });

    it('legacy note without sections: showcase falls back to image rows only', async () => {
      const image = mediaRow();
      const video = mediaRow({
        id: 'media-2',
        type: 'VIDEO',
        objectKey: 'notes/owner-1/v.mp4',
        url: 'https://cdn.example.com/circle/notes/owner-1/v.mp4',
        mimeType: 'video/mp4',
        durationMs: 12000,
        sortOrder: 1,
      });
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({ media: [image, video], sections: null }),
      );

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'showcase',
      ]);

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('media-1');
    });

    it('video items carry duration/size metadata and keep their extension', async () => {
      const video = mediaRow({
        id: 'media-2',
        type: 'VIDEO',
        objectKey: 'notes/owner-1/v.mp4',
        url: 'https://cdn.example.com/circle/notes/owner-1/v.mp4',
        mimeType: 'video/mp4',
        durationMs: 12000,
        size: 5000,
      });
      prisma.note.findFirst.mockResolvedValueOnce(noteRow({ media: [video] }));

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(result.items[0]).toMatchObject({
        type: 'VIDEO',
        durationMs: 12000,
        size: 5000,
      });
      expect(result.items[0].key).toMatch(/\.mp4$/);
    });

    it('skips a failed copy but returns the successes (no all-or-nothing 500)', async () => {
      const rowA = mediaRow();
      const rowB = mediaRow({
        id: 'media-2',
        objectKey: 'notes/owner-1/b.jpg',
        url: 'https://cdn.example.com/circle/notes/owner-1/b.jpg',
        sortOrder: 1,
      });
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          media: [rowA, rowB],
          sections: {
            media: {
              items: [
                { objectKey: rowA.objectKey },
                { objectKey: rowB.objectKey },
              ],
            },
          },
        }),
      );
      uploadService.copyObjectToKey
        .mockRejectedValueOnce(new Error('transient minio error'))
        .mockResolvedValueOnce(undefined);

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('media-2');
      expect(result.failedCount).toBe(1);
    });

    it('throws the first error when every copy fails', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(noteRow());
      uploadService.copyObjectToKey.mockRejectedValue(new Error('minio down'));

      await expect(
        service.copyNoteMediaForChat('owner-1', 'note-1', ['media']),
      ).rejects.toThrow('minio down');
    });

    it('bounds copy concurrency instead of fanning out all objects at once', async () => {
      const rows = Array.from({ length: 12 }, (_, index) =>
        mediaRow({
          id: `media-${index}`,
          objectKey: `notes/owner-1/${index}.jpg`,
          url: `https://cdn.example.com/circle/notes/owner-1/${index}.jpg`,
          sortOrder: index,
        }),
      );
      prisma.note.findFirst.mockResolvedValueOnce(
        noteRow({
          media: rows,
          sections: {
            media: { items: rows.map((row) => ({ objectKey: row.objectKey })) },
          },
        }),
      );
      let inFlight = 0;
      let peak = 0;
      uploadService.copyObjectToKey.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
      });

      const result = await service.copyNoteMediaForChat('owner-1', 'note-1', [
        'media',
      ]);

      expect(result.items).toHaveLength(12);
      expect(peak).toBeLessThanOrEqual(5);
    });

    it('rejects with 503 when storage is not configured', async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          NoteService,
          { provide: ChatService, useValue: chatService },
          MembershipPolicyService,
          { provide: MembershipProgramService, useValue: membershipProgram },
          { provide: PrismaService, useValue: prisma },
          { provide: ConfigService, useValue: { get: jest.fn(() => null) } },
        ],
      }).compile();
      const bare = module.get<NoteService>(NoteService);

      await expect(
        bare.copyNoteMediaForChat('owner-1', 'note-1', ['media']),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('note remark', () => {
    const remarkNoteRow = (over: Record<string, unknown> = {}) => ({
      id: 'note-1',
      ownerID: 'owner-1',
      title: 't',
      content: null,
      contentJson: null,
      sections: null,
      status: 'ACTIVE',
      available: true,
      pinned: false,
      imageCount: 0,
      videoCount: 0,
      mediaCount: 0,
      remark: '重要客户',
      groupMemberships: [],
      collectedFrom: null,
      coverMedia: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      media: [],
      ...over,
    });

    beforeEach(() => {
      // 同 copyNoteMediaForChat:顶层 clearAllMocks 不清 Once 队列,先重置。
      prisma.note.findFirst.mockReset();
      prisma.note.update.mockReset();
    });

    it('setRemark trims and stores the value with a TOCTOU-guarded write', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(remarkNoteRow());
      prisma.note.update.mockResolvedValueOnce({
        id: 'note-1',
        remark: '重要客户',
      });

      const result = await service.setRemark('owner-1', 'note-1', ' 重要客户 ');

      expect(prisma.note.update).toHaveBeenCalledWith({
        where: { id: 'note-1', ownerID: 'owner-1', status: { not: 'DELETED' } },
        data: { remark: '重要客户' },
        select: { id: true, remark: true },
      });
      expect(result).toEqual({ id: 'note-1', remark: '重要客户' });
    });

    it('setRemark stores null for empty/whitespace/cleared input', async () => {
      prisma.note.findFirst.mockResolvedValue(remarkNoteRow());
      prisma.note.update.mockResolvedValue({ id: 'note-1', remark: null });

      await service.setRemark('owner-1', 'note-1', '   ');
      await service.setRemark('owner-1', 'note-1', null);

      for (const call of prisma.note.update.mock.calls.slice(-2)) {
        expect(call[0].data).toEqual({ remark: null });
      }
    });

    it('setRemark rejects notes the caller does not own', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.setRemark('intruder', 'note-1', 'x'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.note.update).not.toHaveBeenCalled();
    });

    it('remark is visible to the owner and blanked for other viewers', async () => {
      prisma.note.findFirst
        .mockResolvedValueOnce(remarkNoteRow())
        .mockResolvedValueOnce(remarkNoteRow());

      const own = await service.getNote('owner-1', 'note-1');
      const foreign = await service.getNote('viewer-2', 'note-1');

      expect(own.remark).toBe('重要客户');
      expect(foreign.remark).toBeNull();
    });
  });

  // 真正的删除（收录链改指向、唯一索引避让、只认回收站）在真库 e2e
  // test/note-purge-chain.e2e-spec.ts 里验证；这里只守接口口径。
  describe('purgeNote (recycle bin delete now)', () => {
    it('purges through the shared recycle-bin delete with an owner guard', async () => {
      const purge = jest
        .spyOn(notePurge, 'purgeDeletedNote')
        .mockResolvedValueOnce(true);

      await service.purgeNote('user-1', 'note-1');

      expect(purge).toHaveBeenCalledWith(prisma, 'note-1', {
        ownerID: 'user-1',
      });
    });

    it('404s for a note that is not in my recycle bin (active, foreign or missing)', async () => {
      jest.spyOn(notePurge, 'purgeDeletedNote').mockResolvedValueOnce(false);

      await expect(service.purgeNote('user-1', 'note-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('restoreNote (recycle bin)', () => {
    it('404s with NOTE_NOT_FOUND when the note is not in my recycle bin', async () => {
      prisma.note.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.restoreNote('user-1', 'note-1'),
      ).rejects.toMatchObject({
        status: 404,
        response: expect.objectContaining({
          errorCode: NoteErrorCode.NotFound,
        }),
      });
      expect(prisma.note.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'note-1', ownerID: 'user-1', status: 'DELETED' },
        }),
      );
      expect(prisma.note.updateMany).not.toHaveBeenCalled();
    });

    it('409s with NOTE_RESTORE_DUPLICATE when another live copy of the same source exists', async () => {
      prisma.note.findFirst
        .mockResolvedValueOnce({
          id: 'deleted-copy',
          collectedFromNoteID: 'source-note',
          rootSourceNoteID: 'source-note',
        })
        .mockResolvedValueOnce({ id: 'live-copy' });

      await expect(
        service.restoreNote('user-1', 'deleted-copy'),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          errorCode: NoteErrorCode.AlreadyCollected,
        }),
      });
      expect(prisma.note.updateMany).not.toHaveBeenCalled();
    });

    // 原件没了：恢复出来是一份谁都打不开、还占名额的笔记。拒绝，副本留在回收站。
    it.each([
      ['deleted into the bin', { status: 'DELETED' }],
      ['purged for good', null],
    ])(
      '404s instead of restoring a collected copy whose original was %s',
      async (_label, root) => {
        prisma.note.findFirst
          .mockResolvedValueOnce({
            id: 'deleted-copy',
            collectedFromNoteID: 'parent-copy',
            rootSourceNoteID: 'source-note',
          })
          .mockResolvedValueOnce(null);
        prisma.note.findUnique.mockResolvedValueOnce(root);

        await expect(
          service.restoreNote('user-1', 'deleted-copy'),
        ).rejects.toMatchObject({
          status: 404,
          response: expect.objectContaining({
            errorCode: NoteErrorCode.NotFound,
          }),
        });
        expect(prisma.note.findUnique).toHaveBeenCalledWith({
          where: { id: 'source-note' },
          select: { status: true },
        });
        expect(prisma.note.updateMany).not.toHaveBeenCalled();
      },
    );

    it('maps a concurrent restore unique collision to NOTE_RESTORE_DUPLICATE', async () => {
      prisma.note.findFirst
        .mockResolvedValueOnce({
          id: 'deleted-copy',
          collectedFromNoteID: 'source-note',
        })
        .mockResolvedValueOnce(null);
      prisma.note.updateMany.mockRejectedValueOnce(
        Object.assign(new Error('unique constraint'), { code: 'P2002' }),
      );

      await expect(
        service.restoreNote('user-1', 'deleted-copy'),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          errorCode: 'NOTE_RESTORE_DUPLICATE',
        }),
      });
    });

    it('restores to ACTIVE with unlistedAt cleared and enqueues the root fan-out in the same serializable transaction', async () => {
      prisma.note.findFirst
        .mockResolvedValueOnce({
          id: 'deleted-copy',
          collectedFromNoteID: 'parent-copy',
          rootSourceNoteID: 'source-note',
        })
        .mockResolvedValueOnce(null);
      prisma.note.findUnique.mockResolvedValueOnce({ status: 'ACTIVE' });
      prisma.note.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.restoreNote('user-1', 'deleted-copy');

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'Serializable',
      });
      // 删除前是下架的也一律回上架：unlistedAt 随之清空，60 天不带过来。
      expect(prisma.note.updateMany).toHaveBeenCalledWith({
        where: { id: 'deleted-copy', ownerID: 'user-1', status: 'DELETED' },
        data: { status: 'ACTIVE', unlistedAt: null },
      });
      expect(prisma.noteStatusFanoutOutbox.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { rootNoteID: 'source-note' } }),
      );
    });

    it('404s when the note left the recycle bin between the check and the write', async () => {
      prisma.note.findFirst.mockResolvedValueOnce({
        id: 'note-1',
        collectedFromNoteID: null,
        rootSourceNoteID: null,
      });
      prisma.note.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.restoreNote('user-1', 'note-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.noteStatusFanoutOutbox.upsert).not.toHaveBeenCalled();
    });
  });
});
