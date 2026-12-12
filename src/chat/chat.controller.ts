import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { RequestWithUser } from 'src/auth/types';
import { AppAudienceGuard } from 'src/guards/app-audience.guard';
import { JwtGuard } from 'src/guards/jwt.guard';
import { UserThrottlerGuard } from 'src/guards/user-throttler.guard';
import {
  IdempotencyScope,
  IdempotencyService,
} from 'src/idempotency/idempotency.service';
import { ChatGroupAdminService } from './chat-group-admin.service';
import { ChatGroupAutoMessageService } from './chat-group-auto-message.service';
import { ChatGroupEventService } from './chat-group-event.service';
import { ChatGroupSettingsService } from './chat-group-settings.service';
import { ChatClearRequestService } from './chat-clear-request.service';
import { GroupAdmissionService } from './group-admission.service';
import { ChatService } from './chat.service';
import { ClearHistoryDto } from './dto/clear-history.dto';
import {
  SetGroupAutoRepliesDto,
  SetGroupWelcomeDto,
} from './dto/group-auto-messages.dto';
import { ABNORMAL_INACTIVE_DAYS_DEFAULT } from './chat-group-abnormal-members';
import {
  AbnormalMembersQueryDto,
  GroupEventsQueryDto,
  SetGroupMemberRoleDto,
  SilenceGroupMemberDto,
} from './dto/group-admin.dto';
import {
  SetGroupAvatarDto,
  SetGroupMuteAllDto,
  SetGroupNoticeDto,
  SetMyGroupAliasDto,
  SetPinnedMessageDto,
  RequestHistoryClearDto,
  RespondHistoryClearDto,
  SetMyGroupRemarkDto,
  TransferGroupOwnerDto,
  UpdateGroupPoliciesDto,
} from './dto/group-settings.dto';
import { ConversationPreferencesDto } from './dto/conversation-preferences.dto';
import { CreateCircleConversationDto } from './dto/create-circle-conversation.dto';
import { CreateDirectConversationDto } from './dto/create-direct-conversation.dto';
import {
  CreateGroupConversationDto,
  InviteGroupMembersDto,
  RenameGroupConversationDto,
} from './dto/group-conversation.dto';
import { GlobalSearchQueryDto } from './dto/global-search-query.dto';
import { SetBurnDurationDto } from './dto/set-burn-duration.dto';
import { HistoryQueryDto } from './dto/history-query.dto';
import { ListConversationsQueryDto } from './dto/list-conversations-query.dto';
import { MessageDaysQueryDto } from './dto/message-days-query.dto';
import { SyncQueryDto } from './dto/sync-query.dto';
import type {
  ChatAbnormalMembersDto,
  ChatConversationDto,
  ChatGroupAutoMessagesDto,
  ChatGroupEventsPageDto,
  ChatGroupManagerDto,
  ChatGroupPoliciesDto,
  ChatHistoryPageDto,
  ChatMemberDto,
  ChatMemberSilenceDto,
  ChatMessageDto,
  ChatPinnedMessageDto,
  ChatSyncPageDto,
} from './chat.types';

/**
 * GET /chat/conversations 的分页信号。响应体保持数组(已装机 App 按数组解析),
 * 「后面还有」与「下一页从哪开始」只能走响应头;网页端跨域要在 CORS
 * exposedHeaders 里放行(src/main.ts)。
 */
const HAS_MORE_HEADER = 'X-Has-More';
const NEXT_CURSOR_HEADER = 'X-Next-Cursor';

/**
 * 自研聊天 REST 面:会话列表 / 建单聊 / 历史分页。
 * 实时收发走 /chat-ws socket;这里只承担冷路径(打开 App 时的全量拉取)。
 */
@Controller('chat')
// AppAudienceGuard:聊天是普通用户能力,管理台的 ADMIN token 不该能收发消息。
// 限流按用户计数(UserThrottlerGuard):按 IP 的话同一运营商 NAT / 公司出口后面的
// 人共享一份额度,发版后一波重连就互相挤出 429。放在 JwtGuard 之后才拿得到用户。
@UseGuards(JwtGuard, AppAudienceGuard, UserThrottlerGuard)
@ApiTags('Chat')
@ApiBearerAuth()
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly admissions: GroupAdmissionService,
    private readonly groupAdmin: ChatGroupAdminService,
    private readonly groupEvents: ChatGroupEventService,
    private readonly groupSettings: ChatGroupSettingsService,
    private readonly clearRequests: ChatClearRequestService,
    private readonly idempotency: IdempotencyService,
    private readonly groupAutoMessages: ChatGroupAutoMessageService,
  ) {}

  @Get('conversations')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: '会话列表(带末条消息与未读数)',
    description:
      '响应体为数组。默认每页 100 条,可用 limit 调到 500。\n\n' +
      '- 不带 cursor(旧模式,已装机 App):置顶优先、再按末条消息时间倒序;被截断时响应头 X-Has-More: true,没有办法取后面的会话。\n' +
      '- 带 cursor(键集模式):按会话 id 升序;cursor 为空串表示从头开始,否则只返回 id 严格大于它的会话。' +
      '还有下一页时响应头 X-Has-More: true 且 X-Next-Cursor 为本页最后一个会话 id,原样作为下一次的 cursor;' +
      '最后一页不带 X-Next-Cursor。翻页期间来新消息不会造成漏行或重复,顺序由客户端自行重排。',
  })
  @ApiOkResponse({
    headers: {
      [HAS_MORE_HEADER]: {
        description: '本页之后是否还有会话',
        schema: { type: 'string', enum: ['true', 'false'] },
      },
      [NEXT_CURSOR_HEADER]: {
        description:
          '仅键集模式且还有下一页时出现:本页最后一个会话 id,作为下一次请求的 cursor',
        schema: { type: 'string', format: 'uuid' },
      },
    },
  })
  async listConversations(
    @Req() req: RequestWithUser,
    @Query() query: ListConversationsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatConversationDto[]> {
    if (query.cursor === undefined) {
      const page = await this.chatService.listConversationsPage(
        req.user.userId,
        query.limit,
      );
      res.setHeader(HAS_MORE_HEADER, String(page.hasMore));
      return page.conversations;
    }
    const page = await this.chatService.listConversationsKeysetPage(
      req.user.userId,
      query.cursor,
      query.limit,
    );
    res.setHeader(HAS_MORE_HEADER, String(page.hasMore));
    if (page.nextCursor !== null) {
      res.setHeader(NEXT_CURSOR_HEADER, page.nextCursor);
    }
    return page.conversations;
  }

  @Post('conversations/direct')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '取或建与某用户的单聊会话' })
  createDirectConversation(
    @Req() req: RequestWithUser,
    @Body() body: CreateDirectConversationDto,
  ): Promise<ChatConversationDto> {
    return this.chatService.getOrCreateDirectConversation(
      req.user.userId,
      body.peerUserId,
    );
  }

  @Post('conversations/circle')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '取或建圈子群会话(仅 ACTIVE 圈成员)' })
  createCircleConversation(
    @Req() req: RequestWithUser,
    @Body() body: CreateCircleConversationDto,
  ): Promise<ChatConversationDto> {
    return this.chatService.getOrCreateCircleConversation(
      req.user.userId,
      body.circleId,
    );
  }

  @Post('conversations/group')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '创建独立群聊(不挂圈子;初始成员必须是好友)' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  createGroupConversation(
    @Req() req: RequestWithUser,
    @Body() body: CreateGroupConversationDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<ChatConversationDto> {
    return this.idempotency.run(
      {
        scope: IdempotencyScope.ChatGroupCreate,
        userId: req.user.userId,
        key: idempotencyKey,
        request: body,
      },
      () =>
        this.chatService.createGroupConversation(req.user.userId, {
          name: body.name,
          memberIds: body.memberIds,
        }),
    );
  }

  @Post('conversations/:id/members')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '独立群聊:成员拉自己的好友进群' })
  inviteGroupMembers(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: InviteGroupMembersDto,
  ): Promise<ChatConversationDto> {
    return this.admissions.invite(
      req.user.userId,
      conversationId,
      body.memberIds,
    );
  }

  @Post('conversations/:id/leave')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '独立群聊:退出群聊(群主退群自动转移)' })
  leaveGroupConversation(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<void> {
    return this.chatService.leaveGroupConversation(
      req.user.userId,
      conversationId,
    );
  }

  @Post('conversations/:id/dissolve')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: '独立群聊:群主解散(全员离座 + 全员聊天记录一并清空,不可逆)',
  })
  dissolveGroupConversation(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<void> {
    return this.chatService.dissolveGroupConversation(
      req.user.userId,
      conversationId,
    );
  }

  @Patch('conversations/:id/name')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '独立群聊:改群名(任一在座成员)' })
  renameGroupConversation(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: RenameGroupConversationDto,
  ): Promise<ChatConversationDto> {
    return this.chatService.renameGroupConversation(
      req.user.userId,
      conversationId,
      body.name,
    );
  }

  @Patch('conversations/:id/preferences')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '会话偏好:置顶/免打扰' })
  setPreferences(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: ConversationPreferencesDto,
  ): Promise<ChatConversationDto> {
    return this.chatService.setConversationPreferences(
      req.user.userId,
      conversationId,
      body,
    );
  }

  @Get('messages/search')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '全局搜索:跨本人全部会话搜文本消息(最新在前)' })
  searchAllMessages(
    @Req() req: RequestWithUser,
    @Query() query: GlobalSearchQueryDto,
  ): Promise<ChatMessageDto[]> {
    return this.chatService.searchAllMessages(
      req.user.userId,
      query.keyword,
      query.limit,
    );
  }

  @Get('conversations/:id')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({
    summary: '单个会话(与会话列表每一行同形)',
    description:
      '客户端收到会话元信息变更事件后只刷新这一个会话,不必重拉整张列表。已退出或从未加入返回 403 CHAT_NOT_MEMBER;已从列表隐藏返回 404 CHAT_CONVERSATION_NOT_FOUND。',
  })
  getConversation(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<ChatConversationDto> {
    return this.chatService.getConversation(req.user.userId, conversationId);
  }

  @Get('conversations/:id/members')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '会话成员目录(GROUP 附角色与禁言状态)' })
  listMembers(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<ChatMemberDto[]> {
    return this.chatService.listMembers(req.user.userId, conversationId);
  }

  @Get('conversations/:id/managers')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({
    summary: '群主与管理员名单(在座成员可读,不受「显示群成员」限制)',
    description:
      '只回 userId 与角色,客户端据此给聊天里他们的发言标身份;只含仍在群里的人。非群聊返回 404 CHAT_CONVERSATION_NOT_FOUND。',
  })
  listManagers(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<ChatGroupManagerDto[]> {
    return this.groupAdmin.listManagers(req.user.userId, conversationId);
  }

  @Get('conversations/:id/abnormal-members')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '异常成员(长期未登录/信誉值低),仅群主/管理员;只列本人可移出的成员,不含昵称头像',
  })
  listAbnormalMembers(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Query() query: AbnormalMembersQueryDto,
  ): Promise<ChatAbnormalMembersDto> {
    return this.groupAdmin.listAbnormalMembers(
      req.user.userId,
      conversationId,
      query.inactiveDays ?? ABNORMAL_INACTIVE_DAYS_DEFAULT,
    );
  }

  @Get('conversations/:id/events')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '群日志(进退群/移出/角色/禁言/改名/公告/清空/转让),倒序游标分页;圈子群仅圈主/管理员',
  })
  listGroupEvents(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Query() query: GroupEventsQueryDto,
  ): Promise<ChatGroupEventsPageDto> {
    return this.groupEvents.listEvents(req.user.userId, conversationId, query);
  }

  @Patch('conversations/:id/members/:userId/role')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '独立群聊:群主设/撤管理员(圈子群走 PATCH /group/:id/members/:userId/role)',
  })
  setGroupMemberRole(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('userId', ParseUUIDPipe) targetUserId: string,
    @Body() body: SetGroupMemberRoleDto,
  ): Promise<{ userId: string; role: 'ADMIN' | 'MEMBER' }> {
    return this.groupAdmin.setStandaloneMemberRole(
      req.user.userId,
      conversationId,
      targetUserId,
      body.role,
    );
  }

  @Delete('conversations/:id/members/:userId')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '独立群聊:群主/管理员移出成员(管理员只能移普通成员;圈子群走 DELETE /group/:id/members/:userId)',
  })
  removeGroupMember(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('userId', ParseUUIDPipe) targetUserId: string,
  ): Promise<void> {
    return this.groupAdmin.removeStandaloneMember(
      req.user.userId,
      conversationId,
      targetUserId,
    );
  }

  @Put('conversations/:id/members/:userId/silence')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '禁言成员(两种群;群主/管理员;durationSec=null 直到解除;重复调用覆盖时长)',
  })
  silenceGroupMember(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('userId', ParseUUIDPipe) targetUserId: string,
    @Body() body: SilenceGroupMemberDto,
  ): Promise<ChatMemberSilenceDto> {
    return this.groupAdmin.silenceMember(
      req.user.userId,
      conversationId,
      targetUserId,
      body.durationSec,
    );
  }

  @Delete('conversations/:id/members/:userId/silence')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '解除禁言(两种群;群主/管理员;未禁言时幂等)' })
  unsilenceGroupMember(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('userId', ParseUUIDPipe) targetUserId: string,
  ): Promise<ChatMemberSilenceDto> {
    return this.groupAdmin.unsilenceMember(
      req.user.userId,
      conversationId,
      targetUserId,
    );
  }

  @Patch('conversations/:id/my-remark')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '群备注:我给这个群起的名字,只有我看得见(任一在座成员;空串清除,回落群名)',
  })
  setMyGroupRemark(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetMyGroupRemarkDto,
  ): Promise<{ remark: string | null }> {
    return this.chatService.setMyGroupRemark(
      req.user.userId,
      conversationId,
      body.remark,
    );
  }

  @Patch('conversations/:id/my-alias')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary: '群昵称:改自己在本群的显示名(任一在座成员;空串清除,回落账号昵称)',
  })
  setMyGroupAlias(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetMyGroupAliasDto,
  ): Promise<{ alias: string | null }> {
    return this.chatService.setMyGroupAlias(
      req.user.userId,
      conversationId,
      body.alias,
    );
  }

  @Patch('conversations/:id/mute-all')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary: '全员禁言开关(两种群;群主/管理员;管理员与群主豁免)',
  })
  setGroupMuteAll(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetGroupMuteAllDto,
  ): Promise<{ muteAll: boolean }> {
    return this.groupSettings.setMuteAll(
      req.user.userId,
      conversationId,
      body.enabled,
    );
  }

  @Post('conversations/:id/owner')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: '独立群聊:群主转让(新群主座位的管理员标记与禁言清零)',
  })
  transferGroupOwner(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: TransferGroupOwnerDto,
  ): Promise<void> {
    return this.groupSettings.transferOwnership(
      req.user.userId,
      conversationId,
      body.userId,
    );
  }

  @Patch('conversations/:id/notice')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '群公告及置顶播报(群主/管理员;空串清空)' })
  setGroupNotice(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetGroupNoticeDto,
  ): Promise<{ notice: string | null; noticePinned: boolean }> {
    return this.groupSettings.setNotice(
      req.user.userId,
      conversationId,
      body.notice,
      body.noticePinned,
    );
  }

  @Get('conversations/:id/auto-messages')
  @ApiOperation({ summary: '群欢迎语与关键词自动回复配置(群主/管理员)' })
  getGroupAutoMessages(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<ChatGroupAutoMessagesDto> {
    return this.groupAutoMessages.getConfig(req.user.userId, conversationId);
  }

  @Put('conversations/:id/auto-messages/welcome')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '设置入群欢迎语(群主/管理员;空串关闭)' })
  setGroupWelcome(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetGroupWelcomeDto,
  ): Promise<ChatGroupAutoMessagesDto> {
    return this.groupAutoMessages.setWelcome(
      req.user.userId,
      conversationId,
      body.text,
    );
  }

  @Put('conversations/:id/auto-messages/replies')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '整表替换群关键词自动回复(群主/管理员)' })
  setGroupAutoReplies(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetGroupAutoRepliesDto,
  ): Promise<ChatGroupAutoMessagesDto> {
    return this.groupAutoMessages.setReplies(
      req.user.userId,
      conversationId,
      body.rules,
      body.replyRevision,
    );
  }

  @Post('conversations/:id/clear-requests')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '私聊:申请双向清空(对方同意后清对方的记录)' })
  requestHistoryClear(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: RequestHistoryClearDto,
  ): Promise<{ requestId: string }> {
    return this.clearRequests.requestClear(
      req.user.userId,
      conversationId,
      body.targetHeight,
    );
  }

  @Post('clear-requests/:requestId/respond')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '私聊:同意或拒绝对方的双向清空申请' })
  respondHistoryClear(
    @Req() req: RequestWithUser,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() body: RespondHistoryClearDto,
  ): Promise<{ accepted: boolean }> {
    return this.clearRequests.respond(req.user.userId, requestId, body.accept);
  }

  @Put('conversations/:id/pinned-message')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '置顶一条消息(群主/管理员;私聊双方)' })
  pinMessage(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetPinnedMessageDto,
  ): Promise<ChatPinnedMessageDto | null> {
    return this.groupSettings.setPinnedMessage(
      req.user.userId,
      conversationId,
      body.messageId,
      true,
    );
  }

  @Delete('conversations/:id/pinned-message')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: '旧版取消置顶(群主/管理员;私聊双方)',
    description: '按请求处理时的会话置顶顺序，取消当前用户可见的第一条置顶。',
  })
  async unpinLegacyMessage(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<{ ok: true }> {
    await this.groupSettings.setPinnedMessage(
      req.user.userId,
      conversationId,
      null,
      false,
    );
    return { ok: true };
  }

  @Delete('conversations/:id/pinned-message/:messageId')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '取消置顶一条消息(群主/管理员;私聊双方)' })
  async unpinMessage(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ): Promise<{ ok: true }> {
    await this.groupSettings.setPinnedMessage(
      req.user.userId,
      conversationId,
      messageId,
      false,
    );
    return { ok: true };
  }

  @Patch('conversations/:id/avatar')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary: '独立群聊:群头像(群主/管理员;URL 必须来自本应用存储)',
  })
  setGroupAvatar(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetGroupAvatarDto,
  ): Promise<{ avatarUrl: string }> {
    return this.groupSettings.setAvatar(
      req.user.userId,
      conversationId,
      body.avatarUrl,
    );
  }

  @Patch('conversations/:id/policies')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '群策略开关(两种群;群主/管理员):成员邀请 / 二维码入群 / 成员可查看资料 / 成员可加好友',
  })
  updateGroupPolicies(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: UpdateGroupPoliciesDto,
  ): Promise<ChatGroupPoliciesDto> {
    return this.groupSettings.updatePolicies(
      req.user.userId,
      conversationId,
      body,
    );
  }

  @Get('conversations/:id/message-days')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: '某月内有聊天记录的日期集合(按日期日历上色)' })
  listMessageDays(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Query() query: MessageDaysQueryDto,
  ): Promise<string[]> {
    return this.chatService.listMessageDays(
      req.user.userId,
      conversationId,
      query.year,
      query.month,
      query.tzOffsetMinutes,
      query.timeZone,
    );
  }

  @Get('conversations/:id/burn')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '读取本人在该会话的发送焚毁档位(与 POST 回执同形;私聊页进入时拉取)',
  })
  getBurnPolicy(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
  ): Promise<{
    burnDurationSec: number | null;
    burnStartedAt: string | null;
  }> {
    return this.chatService.getBurnPolicy(req.user.userId, conversationId);
  }

  @Post('conversations/:id/burn')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '设置本人在该会话的发送焚毁档位(只作用于自己之后发出的消息,变更留系统痕迹)',
  })
  setBurnDuration(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body: SetBurnDurationDto,
  ): Promise<{
    burnDurationSec: number | null;
    burnStartedAt: string | null;
  }> {
    return this.chatService.setBurnDuration(
      req.user.userId,
      conversationId,
      body.seconds ?? null,
    );
  }

  @Post('conversations/:id/clear')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '清空聊天记录(默认仅本人;群主/管理员可显式全群生效,私聊双清走申请)',
  })
  clearHistory(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() body?: ClearHistoryDto,
  ): Promise<{ clearedBeforeHeight: number }> {
    return this.chatService.clearHistory(
      req.user.userId,
      conversationId,
      body?.forEveryone ?? false,
      body?.targetHeight,
    );
  }

  @Get('conversations/:id/messages/:messageId/readers')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: '逐条已读回执:读者 = 已读水位 ≥ 该消息 height 的成员',
  })
  listMessageReaders(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ): Promise<{ readers: unknown[]; total: number }> {
    return this.chatService.listMessageReaders(
      req.user.userId,
      conversationId,
      messageId,
    );
  }

  /**
   * 会话变更序号流的增量同步。重连/回前台时客户端对「本地游标落后于会话列表里
   * syncRevision」的每个会话各拉一次(同会话串行、全局并发有限),所以配额比
   * 翻历史宽:长时间离线后几十个会话同时追平是正常形态。
   */
  @Get('conversations/:id/sync')
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @ApiOperation({
    summary:
      '增量同步:afterRevision 之后变过的消息的当前状态(新消息/撤回/编辑/回应/焚毁墓碑)',
  })
  syncConversation(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Query() query: SyncQueryDto,
  ): Promise<ChatSyncPageDto> {
    return this.chatService.syncConversation(
      req.user.userId,
      conversationId,
      query.afterRevision,
      query.limit,
    );
  }

  @Get('conversations/:id/messages')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: '会话历史(height 键集分页,页内升序)' })
  getHistory(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Query() query: HistoryQueryDto,
  ): Promise<ChatHistoryPageDto> {
    return this.chatService.getHistory(
      req.user.userId,
      conversationId,
      query.beforeHeight,
      query.limit,
      {
        types: query.types,
        keyword: query.keyword,
        date: query.date,
        tzOffsetMinutes: query.tzOffsetMinutes,
        afterHeight: query.afterHeight,
        tzEndOffsetMinutes: query.tzEndOffsetMinutes,
      },
    );
  }
}
