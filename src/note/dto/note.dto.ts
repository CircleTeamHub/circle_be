import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { Trim } from 'src/decorators/trim.decorator';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_PAGE } from 'src/common/pagination';

export const NOTE_STATUS = ['ACTIVE', 'UNLISTED', 'DELETED'] as const;
export type NoteStatus = (typeof NOTE_STATUS)[number];

/** Statuses a client is allowed to set — excludes the soft-delete sentinel */
export const NOTE_WRITABLE_STATUS = ['ACTIVE', 'UNLISTED'] as const;
export type NoteWritableStatus = (typeof NOTE_WRITABLE_STATUS)[number];

export const NOTE_WORK_STATUS = ['WORKING', 'CLOSED', 'OFF_SHELF'] as const;
export type NoteWorkStatus = (typeof NOTE_WORK_STATUS)[number];

export const NOTE_MEDIA_TYPE = ['IMAGE', 'VIDEO', 'AUDIO'] as const;
export type NoteMediaType = (typeof NOTE_MEDIA_TYPE)[number];
/** Includes all primary and poster keys from every draft representation. */
export const MAX_NOTE_DRAFT_MEDIA_KEYS = 150;

export const NOTE_EXPORT_FORMAT = ['IMAGE', 'PDF', 'IMAGES', 'VIDEOS'] as const;
export type NoteExportFormat = (typeof NOTE_EXPORT_FORMAT)[number];

/** Note.city / NoteDraft.city 是 VARCHAR(32)。 */
export const NOTE_CITY_MAX_LENGTH = 32;

/**
 * 城市名(app 城市选择器里的名字,如「上海」):两端空白去掉,空串归一成 null = 没选城市;
 * @MaxLength 量的是 trim 后的长度。非字符串原样交给 @IsString 报错。
 */
function NoteCity(description: string): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      maxLength: NOTE_CITY_MAX_LENGTH,
      description,
    }),
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? value.trim() || null : value,
    ),
    IsOptional(),
    IsString(),
    MaxLength(NOTE_CITY_MAX_LENGTH),
  );
}

// Postgres int4 上限。NoteMedia 的 size/width/height/durationMs/sortOrder 都是 Int 列，
// 只有 @Min 时 2^31 及以上的值会穿过 DTO 直达 Prisma，写入时抛未映射错误 → 500。
const INT4_MAX = 2_147_483_647;

@ValidatorConstraint({ name: 'uniqueMediaSortOrder', async: false })
class UniqueMediaSortOrderConstraint implements ValidatorConstraintInterface {
  validate(value: CreateNoteMediaDto[] | undefined) {
    if (!value) return true;
    const sortOrders = value.map((item) => item.sortOrder);
    return new Set(sortOrders).size === sortOrders.length;
  }

  defaultMessage() {
    return 'media sortOrder must be unique';
  }
}

export class CreateNoteMediaDto {
  @ApiProperty({ enum: NOTE_MEDIA_TYPE })
  @IsEnum(NOTE_MEDIA_TYPE)
  type: NoteMediaType;

  @ApiProperty()
  @IsString()
  @MaxLength(255)
  // Restrict to a safe storage-key charset and reject `..` so a crafted key
  // cannot smuggle path traversal or markup into stored data.
  @Matches(/^(?!.*\.\.)[A-Za-z0-9._/-]+$/, {
    message: 'objectKey contains invalid characters',
  })
  objectKey: string;

  /**
   * 对象直链。presign 对私有目录(notes/)不再返回 fileUrl,客户端只拿得到 objectKey,
   * 所以这里可省：缺省时服务端按 objectKey 拼出持久 base url 落库(NoteMedia.url 是
   * 非空列),读取本来就按 objectKey 现签短时 GET。传了就仍按本站存储地址校验。
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false })
  url?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  mimeType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  size?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  width?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  height?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  durationMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false })
  posterUrl?: string;

  /**
   * 图片随原图一起上传的小图的 object key（列表封面用它，不必下载原图）。
   * 客户端在私有目录拿不到地址，所以只给 key：服务端校验它与 objectKey 同属主后，
   * 拼成 posterUrl 落库。只对 IMAGE 生效。
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Matches(/^(?!.*\.\.)[A-Za-z0-9._/-]+$/, {
    message: 'thumbObjectKey contains invalid characters',
  })
  thumbObjectKey?: string;

  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  sortOrder: number;
}

export class NoteTextSectionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  content?: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  // 全局管道开了 enableImplicitConversion：不声明元素类型时，class-transformer
  // 按反射到的 Array 把每个正文块对象「转换」成空数组，富文本结构整段丢失。
  @Type(() => Object)
  contentJson?: Record<string, unknown>[];
}

export class NoteMediaSectionDto {
  @ApiPropertyOptional({ type: [CreateNoteMediaDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateNoteMediaDto)
  @Validate(UniqueMediaSortOrderConstraint)
  items?: CreateNoteMediaDto[];
}

export class NoteLocationSectionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  // 位置选择器只会给出真实经纬度；越界值只可能是伪造或脏数据。null / 缺省仍合法
  // （只选了地址时 app 发 null，@IsOptional 跳过校验）。
  @ApiPropertyOptional({ minimum: -90, maximum: 90 })
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @ApiPropertyOptional({ minimum: -180, maximum: 180 })
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;
}

/** A contact card is an immutable snapshot embedded in the note. */
export class NoteContactCardDto {
  @ApiProperty({ description: 'OpenIM/user identifier; UUID is not required.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  id: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(500)
  faceURL?: string;
}

/** A group card is also a snapshot; it must not turn a note read into a roster read. */
/** 群名片名称上限（按码点计，与 class-validator 的 MaxLength 同一口径）。 */
export const NOTE_GROUP_CARD_NAME_MAX = 120;

export class NoteGroupCardDto {
  @ApiProperty({ description: 'OpenIM group identifier.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  id: string;

  @ApiPropertyOptional({
    description:
      'Canonical circle identifier returned on reads. Accepted for roundtrips; resolved by the server from id.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  circleId?: string;

  @ApiPropertyOptional({
    description:
      'Standalone group conversation identifier returned on reads. Accepted for roundtrips; the stored value is always resolved by the server.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  conversationID?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(NOTE_GROUP_CARD_NAME_MAX)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(500)
  faceURL?: string;
}

export class NoteContactSectionDto {
  @ApiProperty({ type: [NoteContactCardDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => NoteContactCardDto)
  items: NoteContactCardDto[];
}

export class NoteGroupCardSectionDto {
  @ApiProperty({ type: [NoteGroupCardDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => NoteGroupCardDto)
  items: NoteGroupCardDto[];
}

export class NoteSectionsDto {
  @ApiPropertyOptional({ type: NoteTextSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteTextSectionDto)
  text?: NoteTextSectionDto;

  @ApiPropertyOptional({ type: NoteMediaSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteMediaSectionDto)
  media?: NoteMediaSectionDto;

  @ApiPropertyOptional({ type: NoteMediaSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteMediaSectionDto)
  showcase?: NoteMediaSectionDto;

  @ApiPropertyOptional({
    type: NoteMediaSectionDto,
    description: 'Audio recordings.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteMediaSectionDto)
  audio?: NoteMediaSectionDto;

  @ApiPropertyOptional({ type: NoteContactSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteContactSectionDto)
  contacts?: NoteContactSectionDto;

  @ApiPropertyOptional({ type: NoteGroupCardSectionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteGroupCardSectionDto)
  groups?: NoteGroupCardSectionDto;

  @ApiPropertyOptional({ type: NoteLocationSectionDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteLocationSectionDto)
  location?: NoteLocationSectionDto | null;
}

export class CreateNoteDto {
  @ApiProperty()
  @IsString()
  // 空白标题会被 deriveNoteContent trim 成空串直接入库。@Trim 的说明见装饰器本身。
  @Trim()
  @IsNotEmpty()
  @MaxLength(120)
  title: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  content?: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  // 全局管道开了 enableImplicitConversion：不声明元素类型时，class-transformer
  // 按反射到的 Array 把每个正文块对象「转换」成空数组，富文本结构整段丢失。
  @Type(() => Object)
  contentJson?: Record<string, unknown>[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ArrayMaxSize(50)
  groupIds?: string[];

  @ApiPropertyOptional({ enum: NOTE_WRITABLE_STATUS })
  @IsOptional()
  @IsEnum(NOTE_WRITABLE_STATUS)
  status?: NoteWritableStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  pinned?: boolean;

  @ApiProperty({ type: [CreateNoteMediaDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateNoteMediaDto)
  @Validate(UniqueMediaSortOrderConstraint)
  media: CreateNoteMediaDto[];

  @ApiPropertyOptional({ type: NoteSectionsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteSectionsDto)
  sections?: NoteSectionsDto;

  @ApiPropertyOptional({
    description:
      'Stable ID for one publication attempt. Retry the same payload after an uncertain response; a consumed ID replays the original result. Use a new draft lifecycle for later edits.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(180)
  @Matches(/^[A-Za-z0-9._:-]+$/)
  clientDraftID?: string;

  @NoteCity(
    'City chosen in the app city picker. Empty or null = no city. Like the rest of the body, omitting it on update clears it.',
  )
  city?: string | null;
}

export class UpdateNoteDto extends CreateNoteDto {}

export class ListNoteDraftsQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page = 1;

  @ApiPropertyOptional({ default: 100, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 100;
}

export class SaveNoteDraftDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Trim()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  content?: string;

  @ApiPropertyOptional({ type: [Object] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  // 全局管道开了 enableImplicitConversion：不声明元素类型时，class-transformer
  // 按反射到的 Array 把每个正文块对象「转换」成空数组，富文本结构整段丢失。
  @Type(() => Object)
  contentJson?: Record<string, unknown>[];

  @ApiPropertyOptional({ type: NoteSectionsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NoteSectionsDto)
  sections?: NoteSectionsDto;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ArrayMaxSize(50)
  groupIds?: string[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID()
  sourceNoteId?: string | null;

  @ApiPropertyOptional({ type: [String], maxItems: MAX_NOTE_DRAFT_MEDIA_KEYS })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_NOTE_DRAFT_MEDIA_KEYS)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^(?!.*\.\.)[A-Za-z0-9._\/-]+$/, {
    each: true,
    message: 'mediaKeys contains invalid characters',
  })
  mediaKeys?: string[];

  @NoteCity('City chosen in the app city picker. Empty or null = no city.')
  city?: string | null;
}

// 单独更新一条 note 的 group 归属。前端"批量调分组成员"流程要避免对每个 note 做
// fetch-detail-then-replace-all 的 N+1（参考 review #59）；这个 DTO 让前端只发 groupIds 一项。
export class UpdateNoteGroupIdsDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ArrayMaxSize(50)
  groupIds: string[];
}

export class SetPinnedDto {
  @ApiProperty()
  @IsBoolean()
  pinned: boolean;
}

/** 备注长度上限 —— FE 输入框 maxLength 与此对齐 */
export const NOTE_REMARK_MAX_LENGTH = 200;

export class SetNoteRemarkDto {
  @ApiPropertyOptional({ nullable: true, maxLength: NOTE_REMARK_MAX_LENGTH })
  @IsOptional()
  @IsString()
  // @Trim 让 @MaxLength 量 trim 后的长度：两端带空白的 200 字合法备注不被误拒。
  // 服务层仍会 trim→null 归一(空白串=清除),这里只是把校验口径对齐。
  @Trim()
  @MaxLength(NOTE_REMARK_MAX_LENGTH)
  remark?: string | null;
}

export class SetNoteStatusDto {
  @ApiProperty({ enum: NOTE_WRITABLE_STATUS })
  @IsEnum(NOTE_WRITABLE_STATUS)
  status: NoteWritableStatus;
}

export class SetNoteWorkStatusDto {
  @ApiPropertyOptional({
    enum: NOTE_WORK_STATUS,
    nullable: true,
    description:
      'OFF_SHELF (sent by older app builds) puts the note 下架, same as PATCH status=UNLISTED. WORKING / CLOSED on a 下架 note puts it back on shelf. null only clears the label.',
  })
  @IsOptional()
  @IsEnum(NOTE_WORK_STATUS)
  workStatus?: NoteWorkStatus | null;
}

export class SetNoteSourceConversationDto {
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  conversationID?: string | null;
}

/**
 * GET /note 与 GET /note/recycle-bin 的默认页大小，同时是 limit 的上限。
 *
 * app 从不传 page/limit，且依赖响应体是数组：默认页必须装得下整本笔记 —— 以前默认
 * 50，第 51 条起被静默截掉。仍然装不下时由 controller 的 X-Has-More 响应头告知。
 */
export const NOTE_LIST_DEFAULT_LIMIT = 500;

export class RecycleBinQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page = 1;

  @ApiPropertyOptional({
    default: NOTE_LIST_DEFAULT_LIMIT,
    maximum: NOTE_LIST_DEFAULT_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(NOTE_LIST_DEFAULT_LIMIT)
  limit = NOTE_LIST_DEFAULT_LIMIT;
}

export class ListNotesQueryDto {
  @ApiPropertyOptional({ enum: NOTE_STATUS })
  @IsOptional()
  @IsEnum(NOTE_STATUS)
  status?: NoteStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  groupId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;

  @ApiPropertyOptional({
    default: NOTE_LIST_DEFAULT_LIMIT,
    maximum: NOTE_LIST_DEFAULT_LIMIT,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(NOTE_LIST_DEFAULT_LIMIT)
  limit?: number = NOTE_LIST_DEFAULT_LIMIT;
}

export class CreateNoteShareLinkDto {
  @ApiProperty()
  @IsString()
  // 以前空白标题会落到服务里一个硬编码中文兜底上，现在在边界直接拒（docs 第 5 节）。
  @Trim()
  @IsNotEmpty()
  @MaxLength(120)
  title: string;

  @ApiPropertyOptional({ enum: NOTE_WRITABLE_STATUS })
  @IsOptional()
  @IsEnum(NOTE_WRITABLE_STATUS)
  status?: NoteWritableStatus;

  @ApiPropertyOptional({ enum: ['ungrouped'] })
  @IsOptional()
  @IsEnum(['ungrouped'])
  group?: 'ungrouped';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  groupId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID(undefined, { each: true })
  noteIds?: string[];

  @ApiPropertyOptional({
    description: 'Link auto-expires this many days after creation (1-365).',
    minimum: 1,
    maximum: 365,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

export class NoteShareLinkDto {
  @ApiProperty() id: string;
  @ApiProperty() token: string;
  @ApiProperty() url: string;
  @ApiPropertyOptional() expiresAt: Date | null;
  @ApiPropertyOptional() revokedAt: Date | null;
  @ApiProperty() createdAt: Date;
}

/**
 * `GET /note/share-links` 的分页参数，默认值与上限对齐 ListNotesQueryDto。
 *
 * 分页是必需的而不是锦上添花：吊销只能靠本接口拿 `id`，不分页的话链接数超过一屏
 * 之后，较老但仍然有效的链接就再也看不到、也就吊销不了。
 */
export class ListNoteShareLinksQueryDto {
  @ApiPropertyOptional({
    description: 'Last share-link id from the previous page',
  })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ default: 50, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class CreateNoteGroupDto {
  @ApiProperty()
  @IsString()
  // 没有 @Trim 时 createGroup 的 `input.name.trim()` 会建出名字是空串的分组。
  @Trim()
  @IsNotEmpty()
  @MaxLength(30)
  name: string;
}

export class UpdateNoteGroupDto {
  @ApiProperty()
  @IsString()
  @Trim()
  @IsNotEmpty()
  @MaxLength(30)
  name: string;
}

export class ReorderNoteGroupsDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  groupIds: string[];
}

export class NoteGroupDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty() sortOrder: number;
  @ApiProperty() noteCount: number;
}

export class NoteMediaDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: NOTE_MEDIA_TYPE }) type: NoteMediaType;
  @ApiProperty() objectKey: string;
  @ApiProperty() url: string;
  @ApiPropertyOptional() mimeType: string | null;
  @ApiPropertyOptional() size: number | null;
  @ApiPropertyOptional() width: number | null;
  @ApiPropertyOptional() height: number | null;
  @ApiPropertyOptional() durationMs: number | null;
  @ApiPropertyOptional() posterUrl: string | null;
  @ApiProperty() sortOrder: number;
}

export class NoteSectionMediaResponseDto {
  @ApiProperty({ enum: NOTE_MEDIA_TYPE }) type: NoteMediaType;
  @ApiProperty() objectKey: string;
  @ApiPropertyOptional() url?: string;
  @ApiPropertyOptional({ type: String, nullable: true }) mimeType?:
    | string
    | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) size?: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) width?: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) height?: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) durationMs?:
    | number
    | null;
  @ApiPropertyOptional({ type: String, nullable: true }) posterUrl?:
    | string
    | null;
  @ApiProperty() sortOrder: number;
}

export class NoteMediaSectionResponseDto {
  @ApiProperty({ type: [NoteSectionMediaResponseDto] })
  items: NoteSectionMediaResponseDto[];
}

export class NoteContactCardResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiPropertyOptional({ type: String, nullable: true }) faceURL?:
    | string
    | null;
}

export class NoteGroupCardResponseDto extends NoteContactCardResponseDto {
  @ApiPropertyOptional({
    description:
      'Canonical Circle primary key, including when id is a legacy OpenIM group identifier.',
  })
  circleId?: string;

  @ApiPropertyOptional({
    description:
      'Present only on standalone group cards: the group conversation id (equal to id). Circle group cards never carry it.',
  })
  conversationID?: string;
}

export class NoteContactSectionResponseDto {
  @ApiProperty({ type: [NoteContactCardResponseDto] })
  items: NoteContactCardResponseDto[];
}

export class NoteGroupCardSectionResponseDto {
  @ApiProperty({ type: [NoteGroupCardResponseDto] })
  items: NoteGroupCardResponseDto[];
}

export class NoteSectionsResponseDto {
  @ApiProperty() text: {
    content: string | null;
    contentJson: unknown[] | null;
  };
  @ApiProperty({ type: NoteMediaSectionResponseDto })
  media: NoteMediaSectionResponseDto;
  @ApiProperty({ type: NoteMediaSectionResponseDto })
  showcase: NoteMediaSectionResponseDto;
  @ApiPropertyOptional({ type: NoteMediaSectionResponseDto })
  audio?: NoteMediaSectionResponseDto;
  @ApiPropertyOptional({ type: NoteContactSectionResponseDto })
  contacts?: NoteContactSectionResponseDto;
  @ApiPropertyOptional({ type: NoteGroupCardSectionResponseDto })
  groups?: NoteGroupCardSectionResponseDto;
  @ApiPropertyOptional({ nullable: true }) location: {
    title?: string;
    address?: string;
    latitude?: number;
    longitude?: number;
  } | null;
}

export class NoteDraftTextSectionResponseDto {
  @ApiPropertyOptional({ type: String, nullable: true }) content?:
    | string
    | null;
  @ApiPropertyOptional({ type: [Object], nullable: true }) contentJson?:
    | Record<string, unknown>[]
    | null;
}

/** Drafts preserve omitted sections and fields rather than filling published defaults. */
export class NoteDraftSectionsResponseDto {
  @ApiPropertyOptional({ type: NoteDraftTextSectionResponseDto })
  text?: NoteDraftTextSectionResponseDto;
  @ApiPropertyOptional({ type: NoteMediaSectionResponseDto })
  media?: NoteMediaSectionResponseDto;
  @ApiPropertyOptional({ type: NoteMediaSectionResponseDto })
  showcase?: NoteMediaSectionResponseDto;
  @ApiPropertyOptional({ type: NoteMediaSectionResponseDto })
  audio?: NoteMediaSectionResponseDto;
  @ApiPropertyOptional({ type: NoteContactSectionResponseDto })
  contacts?: NoteContactSectionResponseDto;
  @ApiPropertyOptional({ type: NoteGroupCardSectionResponseDto })
  groups?: NoteGroupCardSectionResponseDto;
  @ApiPropertyOptional({ nullable: true }) location?: {
    title?: string;
    address?: string;
    latitude?: number;
    longitude?: number;
  } | null;
}

/** 列表卡片上展示的名片摘要：只取展示所需的 id / 名称 / 头像。 */
export class NoteCardPeerDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiPropertyOptional({ nullable: true, type: String }) faceURL: string | null;
  /** 仅群名片：独立群的会话 id；圈子群为 null。联系人名片不输出。 */
  @ApiPropertyOptional({ nullable: true, type: String })
  conversationID?: string | null;
  /** 仅群名片：规范圈子 UUID。旧版卡片 id 是 OpenIM groupID 时靠它路由；其余为 null。 */
  @ApiPropertyOptional({ nullable: true, type: String })
  circleId?: string | null;
}

export class NoteCardPreviewDto {
  @ApiProperty({ type: [NoteCardPeerDto] }) contacts: NoteCardPeerDto[];
  @ApiProperty({ type: [NoteCardPeerDto] }) groups: NoteCardPeerDto[];
}

export class NoteSummaryDto {
  @ApiProperty() id: string;
  @ApiProperty() ownerId: string;
  @ApiProperty() canEdit: boolean;
  @ApiProperty() title: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: '主人选的城市；所有人可见（不同于 remark）',
  })
  city: string | null;
  @ApiPropertyOptional() contentPreview: string | null;
  @ApiProperty({ enum: NOTE_STATUS }) status: NoteStatus;
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      '这次下架（status=UNLISTED）的时刻，满 60 天永久删除；上架为 null。收藏副本是副本自己这一行的值',
  })
  unlistedAt: Date | null;
  @ApiProperty() available: boolean;
  @ApiPropertyOptional({ enum: NOTE_WORK_STATUS, nullable: true })
  workStatus: NoteWorkStatus | null;
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  sourceConversationID: string | null;
  @ApiProperty() pinned: boolean;
  @ApiPropertyOptional({
    nullable: true,
    description: '仅笔记主人可见的私人备注；他人视角恒为 null',
  })
  remark: string | null;
  @ApiProperty({ type: [Object] }) groups: { id: string; name: string }[];
  @ApiPropertyOptional() cover: {
    id: string;
    type: NoteMediaType;
    url: string;
    /** 封面的小图（列表用）；老笔记没有，客户端退回 url。 */
    thumbUrl?: string;
  } | null;
  @ApiProperty() imageCount: number;
  @ApiProperty() videoCount: number;
  @ApiProperty() audioCount: number;
  @ApiProperty() mediaCount: number;
  @ApiProperty() hasText: boolean;
  @ApiProperty() showcaseCount: number;
  @ApiProperty() contactCount: number;
  @ApiProperty() groupCardCount: number;
  @ApiProperty() hasLocation: boolean;
  @ApiPropertyOptional({
    nullable: true,
    description:
      '位置名称 + 地址(供主人按地址搜索);仅笔记主人可见,他人恒为 null',
  })
  locationLabel?: string | null;
  @ApiProperty({
    type: NoteCardPreviewDto,
    description:
      '笔记里添加的个人名片/群名片摘要（每类最多 3 个，总数见 contactCount/groupCardCount）；仅笔记主人可见，他人恒为空数组',
  })
  cardPreview: NoteCardPreviewDto;
  @ApiPropertyOptional({
    nullable: true,
    description: '聊天收藏来源快照；自建笔记为 null',
  })
  collectedFrom: Record<string, unknown> | null;
  @ApiProperty({
    description: '本月（上海时区）计入的好评数；收藏副本显示根笔记的计数',
  })
  goodCount: number;
  @ApiProperty({
    description: '本月（上海时区）计入的差评数；收藏副本显示根笔记的计数',
  })
  badCount: number;
  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
}

export class NoteDraftSummaryDto {
  @ApiProperty({ description: 'Stable client draft id.' }) id: string;
  @ApiPropertyOptional({ nullable: true }) sourceNoteId: string | null;
  @ApiProperty() title: string;
  @ApiPropertyOptional({ type: String, nullable: true }) city: string | null;
  @ApiPropertyOptional() contentPreview: string | null;
  @ApiProperty() mediaCount: number;
  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
}

export class NoteDraftDto extends NoteDraftSummaryDto {
  @ApiPropertyOptional() content: string | null;
  @ApiPropertyOptional({ type: [Object], nullable: true }) contentJson:
    | Record<string, unknown>[]
    | null;
  @ApiPropertyOptional({ type: NoteDraftSectionsResponseDto, nullable: true })
  sections: NoteDraftSectionsResponseDto | null;
  @ApiProperty({ type: [String] }) groupIds: string[];
  @ApiProperty({ type: [String] }) mediaKeys: string[];
}

export class NoteDetailDto extends NoteSummaryDto {
  @ApiPropertyOptional() content: string | null;
  @ApiPropertyOptional({ type: [Object] }) contentJson?:
    | Record<string, unknown>[]
    | null;
  @ApiProperty({ type: [NoteMediaDto] }) media: NoteMediaDto[];
  @ApiProperty({ type: NoteSectionsResponseDto })
  sections: NoteSectionsResponseDto;
}

/**
 * 访客侧解析 `/s/{token}` 的返回体。
 *
 * 只包含链接快照范围内、当前仍然可见的笔记摘要；`notes` 复用 NoteSummaryDto，
 * 由 mapSummary 负责把 canEdit 置 false 并抹掉 collectedFrom（笔记主人私有）。
 * 必须声明在 NoteSummaryDto 之后：装饰器在类定义时求值，提前引用会命中 TDZ。
 */
export class SharedNoteListDto {
  @ApiProperty() title: string;
  @ApiProperty({ type: [NoteSummaryDto] }) notes: NoteSummaryDto[];
  @ApiPropertyOptional() expiresAt: Date | null;
}

// ── 大众点评月榜 ─────────────────────────────────────────────────────────────

export const NOTE_RANKING_DEFAULT_LIMIT = 50;
export const NOTE_RANKING_MAX_LIMIT = 100;

/** good = 好评榜（本月好评最多），bad = 差评榜（本月差评最多）。 */
export const NOTE_RANKING_BOARDS = ['good', 'bad'] as const;
export type NoteRankingBoard = (typeof NOTE_RANKING_BOARDS)[number];

export class NoteRankingQueryDto {
  @NoteCity('Only notes in this city. Absent or empty = nationwide.')
  city?: string | null;

  @ApiPropertyOptional({
    enum: NOTE_RANKING_BOARDS,
    default: 'good',
    description:
      'good = most good ratings this month, bad = most bad ratings this month.',
  })
  @IsOptional()
  @IsIn(NOTE_RANKING_BOARDS)
  board: NoteRankingBoard = 'good';

  @ApiPropertyOptional({
    default: NOTE_RANKING_DEFAULT_LIMIT,
    minimum: 1,
    maximum: NOTE_RANKING_MAX_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(NOTE_RANKING_MAX_LIMIT)
  limit = NOTE_RANKING_DEFAULT_LIMIT;
}

/** 榜单一条：笔记摘要 + 聊天卡片同款的四宫格预览图。 */
export class NoteRankingItemDto extends NoteSummaryDto {
  @ApiProperty({
    type: [String],
    description:
      '前几张图片（最多 4 张）的短时签名地址，同聊天笔记卡片的四宫格',
  })
  previewUrls: string[];
}

/** 同 SharedNoteListDto：引用 NoteSummaryDto，必须声明在它之后。 */
export class NoteRankingDto {
  @ApiProperty({
    description: '榜单所属月份（上海时区 YYYY-MM），每月重新计数',
    example: '2026-11',
  })
  month: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: '筛选的城市；全国榜为 null',
  })
  city: string | null;
  @ApiProperty({
    type: [NoteRankingItemDto],
    description:
      '好评榜按本月好评数降序（同分按差评少、最近更新、id），差评榜按本月差评数降序（同分按好评少、最近更新、id）；只含上架且公开的原笔记；城市榜只含主人选了该城市的',
  })
  items: NoteRankingItemDto[];
}

// ── 收藏聊天中的笔记 → 复制入"我的笔记" ────────────────────────────────────────

export const NOTE_COLLECT_CONVERSATION_TYPE = ['private', 'group'] as const;
export type NoteCollectConversationType =
  (typeof NOTE_COLLECT_CONVERSATION_TYPE)[number];

/** 来源名片主体：群或用户（id 兼容 UUID 与 OpenIM 群号，不强校验 UUID） */
export class NoteCollectPeerDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  id: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(500)
  faceURL?: string;
}

export class NoteCollectSourceDto {
  @ApiProperty({ enum: NOTE_COLLECT_CONVERSATION_TYPE })
  @IsEnum(NOTE_COLLECT_CONVERSATION_TYPE)
  conversationType: NoteCollectConversationType;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  conversationID: string;

  /** 分享该笔记的那条消息的 clientMsgID，用于跳回聊天并定位 */
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  clientMsgID: string;

  @ApiProperty({ type: NoteCollectPeerDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => NoteCollectPeerDto)
  sender: NoteCollectPeerDto;

  /** 群聊必填（展示群名片）；私聊省略 */
  @ApiPropertyOptional({ type: NoteCollectPeerDto })
  @ValidateIf((source) => source.conversationType === 'group')
  @IsDefined({ message: 'group is required for group conversations' })
  @ValidateNested()
  @Type(() => NoteCollectPeerDto)
  group?: NoteCollectPeerDto;
}

export class CollectNoteDto {
  @ApiProperty()
  @IsUUID()
  noteId: string;

  @ApiProperty({ type: NoteCollectSourceDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => NoteCollectSourceDto)
  source: NoteCollectSourceDto;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  targetNoteGroupId?: string | null;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Trim()
  @IsNotEmpty()
  @MaxLength(120)
  title?: string;
}

export class NoteSourceStatesQueryDto {
  @ApiProperty({ type: [String], maxItems: 100 })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  noteIds: string[];
}

export class NoteSourceStateDto {
  @ApiProperty() noteId: string;
  @ApiProperty({ enum: ['WORKING', 'CLOSED', 'OFF_SHELF', 'UNSET'] })
  workStatus: NoteWorkStatus | 'UNSET';
  /**
   * The root's real status when the viewer can read it (下架 = UNLISTED stays readable).
   * UNLISTED also covers notes the viewer cannot read (no existence oracle).
   */
  @ApiProperty({ enum: ['ACTIVE', 'UNLISTED', 'DELETED'] })
  publicationStatus: 'ACTIVE' | 'UNLISTED' | 'DELETED';
  /** This month's rating counters of the root; 0 for notes the viewer cannot read. */
  @ApiProperty() goodCount: number;
  @ApiProperty() badCount: number;
}

/**
 * 圈子动态附带的笔记卡片（PlazaPostDto.noteCard），字段与 app 的 NoteCardData 一一对应。
 * 访客视角，同聊天笔记卡片与榜单的摘要投影。他人读不到的笔记（已删除、不可见）只给标题与
 * 状态，其余为空。
 */
export class PlazaPostNoteCardDto {
  @ApiProperty() noteId: string;
  @ApiProperty({ description: '笔记主人' }) ownerId: string;
  @ApiProperty() title: string;
  @ApiProperty({ type: String, nullable: true }) contentPreview: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: '现签的封面地址（同笔记摘要）',
  })
  coverUrl: string | null;
  @ApiProperty({
    type: [String],
    description:
      '前几张图片（最多 4 张）的短时签名地址，同聊天笔记卡片的四宫格',
  })
  previewUrls: string[];
  @ApiProperty() imageCount: number;
  @ApiProperty({ description: '同笔记摘要：含验证视频' }) videoCount: number;
  @ApiProperty() showcaseCount: number;
  @ApiProperty() hasText: boolean;
  @ApiProperty() hasLocation: boolean;
  @ApiProperty({
    enum: ['WORKING', 'CLOSED', 'UNSET'],
    nullable: true,
    description: '收录链根此刻的场地状态；他人读不到的笔记为 null',
  })
  workStatus: 'WORKING' | 'CLOSED' | 'UNSET' | null;
  @ApiProperty({
    enum: ['ACTIVE', 'UNLISTED', 'DELETED'],
    description:
      '收录链根此刻的状态：下架照常可读（UNLISTED）；不可见（available=false）的也报 UNLISTED、只给标题，同 POST /note/source-states',
  })
  publicationStatus: 'ACTIVE' | 'UNLISTED' | 'DELETED';
}

export class CollectNoteResultDto {
  @ApiProperty({ type: NoteDetailDto }) note: NoteDetailDto;
  /** true = 笔记本来就是自己的，或此前已收藏过（幂等，不产生新副本） */
  @ApiProperty() alreadyCollected: boolean;
}

export class CreateNoteExportDto {
  @ApiProperty({ enum: NOTE_EXPORT_FORMAT })
  @IsEnum(NOTE_EXPORT_FORMAT)
  format: NoteExportFormat;

  @ApiPropertyOptional({
    description: '`ALL` for all media in the requested format, or a media id.',
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  // 合法值只有 'ALL' 与媒体 id（UUID，36 字符）；给自由字符串一个上界。
  @MaxLength(64)
  scope?: 'ALL' | string;
}

export class NoteExportResultDto {
  @ApiProperty() url: string;
  @ApiProperty() filename: string;
  @ApiProperty() mimeType: string;
  @ApiPropertyOptional() size: number | null;
  @ApiPropertyOptional() expiresAt: Date | null;
}

export const NOTE_CHAT_MEDIA_SECTION = ['media', 'showcase'] as const;
export type NoteChatMediaSection = (typeof NOTE_CHAT_MEDIA_SECTION)[number];

export class CopyNoteChatMediaDto {
  @ApiProperty({
    enum: NOTE_CHAT_MEDIA_SECTION,
    isArray: true,
    description: 'Which note sections to copy media from.',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(NOTE_CHAT_MEDIA_SECTION.length)
  @IsIn(NOTE_CHAT_MEDIA_SECTION, { each: true })
  sections: NoteChatMediaSection[];

  /**
   * 只复制这些类型(缺省=全部)。聊天里笔记卡片的「视频」按钮只发视频,
   * 「图片/视频」分区里的图片不该被一起复制 —— 复制了不发就成了没有消息引用的孤儿对象。
   */
  @ApiPropertyOptional({ enum: ['IMAGE', 'VIDEO'], isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(2)
  @IsIn(['IMAGE', 'VIDEO'], { each: true })
  mediaTypes?: Array<'IMAGE' | 'VIDEO'>;
}

export class NoteChatMediaItemDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: NOTE_CHAT_MEDIA_SECTION }) section: NoteChatMediaSection;
  @ApiProperty({ enum: NOTE_MEDIA_TYPE }) type: NoteMediaType;
  /** 已复制进请求者 chat/{userId}/ 命名空间的新 object key。 */
  @ApiProperty() key: string;
  @ApiPropertyOptional() width: number | null;
  @ApiPropertyOptional() height: number | null;
  @ApiPropertyOptional() durationMs: number | null;
  @ApiPropertyOptional() size: number | null;
  @ApiPropertyOptional() mimeType: string | null;
}

export class NoteChatMediaImportDto {
  @ApiProperty({ type: [NoteChatMediaItemDto] })
  items: NoteChatMediaItemDto[];

  @ApiProperty({
    description: 'Number of requested objects that failed to copy.',
  })
  failedCount: number;
}
