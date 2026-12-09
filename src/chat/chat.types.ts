// 自研聊天的线上契约类型:socket 载荷 / ack / 广播 DTO。
// 与前端 src/chat-core/protocol.ts 镜像,字段名即协议,改动需两仓同步。
import type { AppErrorCode } from 'src/common/app-error-codes';
import type {
  ChatConversation,
  ChatMember,
  ChatMessage,
} from 'src/generated/prisma';
import type { TEMP_CHAT_GUEST_TOKEN_KIND } from './chat.constants';

/**
 * ChatService.requireVisibleMessage 的返回:消息行(不含编辑留痕)、所在会话与
 * 查看者的座位(clearedBeforeHeight 已取座位/会话两侧的严者)。
 */
export interface VisibleChatMessage {
  row: Omit<ChatMessage, 'contentHistory' | 'sourceNoteID'>;
  conversation: ChatConversation;
  member: ChatMember;
}

/** chat:send 客户端载荷。d = 客户端生成的幂等键(deliveryId)。 */
export interface ChatSendPayload {
  conversationId: string;
  type: string;
  content: Record<string, unknown>;
  d: string;
  replyToId?: string;
  /** 媒体转发的源消息。服务端重新校验可见性并复制对象，不信任 content 中的 key。 */
  forwardFromMessageId?: string;
}

/**
 * 聊天 socket 握手的 auth 帧(跨仓契约,与前端 src/chat-core/socket-manager.ts 里
 * connectChat 的 auth 回调逐字段对应)。字段都当不可信输入读,网关逐个校验。
 */
export interface ChatHandshakeAuth {
  /** 访问令牌:走握手帧,绝不进 URL。 */
  token: string;
  /** 连接追踪 id(网页端带不了自定义头时的副本)。 */
  traceId?: string;
  /** 发起握手时 App 在不在前台:后台建立的连接一开始就按后台登记。 */
  appState?: 'foreground' | 'background';
  /** 这台设备登记过的 Expo 推送 token:它正开着 App 时推送只跳过它。 */
  pushToken?: string;
}

/** chat:read 客户端载荷:上报某会话的已读水位。 */
export interface ChatReadPayload {
  conversationId: string;
  height: number;
}

/** chat:typing 客户端载荷。 */
export interface ChatTypingPayload {
  conversationId: string;
}

export interface ChatSendAckOk {
  ok: true;
  messageId: string;
  height: number;
  d: string;
}

export interface ChatAckError {
  ok: false;
  code: AppErrorCode;
  message?: string;
}

export type ChatSendAck = ChatSendAckOk | ChatAckError;
export type ChatReadAck = { ok: true } | ChatAckError;

/** 消息发送者的展示信息(随消息下发,前端免二次查询)。 */
export interface ChatSenderInfo {
  id: string;
  nickname: string;
  avatarUrl: string | null;
  /**
   * 发送者在**这个会话**里的群昵称(ChatMember.alias,对全群可见);null = 用账号昵称。
   * 只有在会话上下文里解析出来的发送者才会带值(气泡/群日志/系统提示);
   * 单聊对端、跨会话的引用快照一律 null。
   */
  alias: string | null;
}

/** chat:msg 广播 / 历史接口共用的消息 DTO。 */
/** 被引用消息的只读快照(G-09 真引用),getHistory/发送路径批量附带。 */
export interface ChatReplyToSnapshot {
  id: string;
  height: number;
  senderNickname: string;
  type: string;
  /** 服务端生成的短摘要;原消息已撤回时为空串。 */
  preview: string;
  revoked: boolean;
}

/** chat:revoke 客户端载荷(带 ack)。 */
export interface ChatRevokePayload {
  conversationId: string;
  messageId: string;
}

/** chat:revoke 服务端广播。 */
export interface ChatRevokeBroadcast {
  conversationId: string;
  messageId: string;
  revokedBy: string;
  /**
   * 被撤回消息的位置与作者。没加载过这个会话的设备手里没有这条消息,
   * 靠它们判断这条撤回要不要从本机未读里扣掉(别人发的、在已读位之上才算过未读)。
   */
  height: number;
  senderId: string | null;
  /** 撤回后消息的 revision。 */
  revision: number;
}

/** chat:delivered:C→S 上报载荷与 S→C 广播同形。 */
export interface ChatDeliveredPayload {
  conversationId: string;
  height: number;
}

export interface ChatDeliveredBroadcast {
  conversationId: string;
  userId: string;
  height: number;
}

/** chat:reaction 客户端载荷(带 ack)。 */
export interface ChatReactionPayload {
  conversationId: string;
  messageId: string;
  emoji: string;
  op: 'add' | 'remove';
}

/** chat:reaction 服务端广播。 */
export interface ChatReactionBroadcast extends ChatReactionPayload {
  userId: string;
  /** 这次回应变动给消息分配的新 revision(客户端推进同步游标用)。 */
  revision: number;
}

/** chat:edit 客户端载荷(带 ack);content 仅允许 {text}。 */
export interface ChatEditPayload {
  conversationId: string;
  messageId: string;
  content: { text: string };
}

/** chat:edit 服务端广播。 */
export interface ChatEditBroadcast {
  conversationId: string;
  messageId: string;
  height: number;
  content: Record<string, unknown>;
  editedAt: string;
  /** 编辑后消息的 revision。 */
  revision: number;
}

/** 消息上的表情回应聚合(读路径批量附带)。 */
export interface ChatReactionSummary {
  emoji: string;
  userIds: string[];
}

export interface ChatMessageDto {
  id: string;
  conversationId: string;
  height: number;
  type: string;
  content: Record<string, unknown>;
  sender: ChatSenderInfo | null;
  replyToId: string | null;
  /** 被引用消息快照(读路径批量附带;原消息被物理删除时缺省)。 */
  replyTo?: ChatReplyToSnapshot;
  /** 撤回时间(ISO);未撤回为 null。撤回消息仍占 height,content 为空对象。 */
  revokedAt?: string | null;
  revokedBy?: string | null;
  /** 焚毁墓碑;只出现在增量同步(GET /chat/conversations/:id/sync)里,正文始终为空。 */
  deleted?: boolean;
  /**
   * 这条消息最近一次客户端可见变更占用的会话序号(创建即分配)。实时事件与增量
   * 同步都带它:客户端据此推进本会话的同步游标,也据此拒绝比本地更旧的快照。
   */
  revision: number;
  /** 编辑时间(ISO);未编辑缺省。height 不变。 */
  editedAt?: string | null;
  /** 表情回应聚合;无回应缺省。 */
  reactions?: ChatReactionSummary[];
  /** 发送者首次发送时确定的时长；媒体缓存/转发限制逐条读取，不继承查看者设置。 */
  burnDurationSec?: number | null;
  burnExpiresAt?: string | null;
  /** 发送者本人的 ack 与广播共用此字段做本地乐观消息对账。 */
  d: string | null;
  createdAt: string;
}

/** chat:read 服务端广播:某成员的已读水位推进。 */
export interface ChatReadBroadcast {
  conversationId: string;
  userId: string;
  height: number;
}

/**
 * 清空聊天记录广播。全群清空发到会话房;只清自己的发到本人个人房
 * (同步本人其它在线设备)。离线设备靠会话快照里的 clearedBeforeHeight 追平。
 */
export interface ChatHistoryClearedBroadcast {
  conversationId: string;
  clearedBeforeHeight: number;
  clearedBy: string;
}

/**
 * chat:burned_messages:阅后即焚到期消息的墓碑已提交(sweeper / 放宽焚毁前的兜底真删)。
 * 只带 id 不带正文;在座成员据此删掉本地缓存里的副本。
 */
export interface ChatBurnedMessagesBroadcast {
  conversationId: string;
  messageIds: string[];
  /** 与 messageIds 一一对应:每条墓碑的 revision。 */
  revisions: number[];
}

/** chat:typing 服务端广播。 */
export interface ChatTypingBroadcast {
  conversationId: string;
  userId: string;
}

/**
 * chat:conversation 的变化种类:
 * - joined:本人入座(被拉进群/入圈获批/开圈聊播种)
 * - left:本人主动退出(通知同账号其它设备收走会话)
 * - removed:本人被移出(踢人/解散/停用/对账收敛)
 * - updated:会话元数据变化(预留,当前无生产方)
 */
export type ChatConversationChangeKind =
  | 'joined'
  | 'left'
  | 'removed'
  | 'updated';

/** chat:conversation 服务端定向下发(个人房):接收者本人的会话成员关系变化。 */
export interface ChatConversationBroadcast {
  kind: ChatConversationChangeKind;
  conversationId: string;
  /** 变化的成员即接收者本人;冗余带上便于客户端校验与多端复用。 */
  userId: string;
  /**
   * 只跟 removed 一起出现:dissolved = 群(圈子)被解散,客户端据此提示「已解散」而不是
   * 「你已被移出」。可选字段,老客户端忽略。
   */
  reason?: 'dissolved';
}

/**
 * 会话成员 DTO(GET /chat/conversations/:id/members)。
 * role 仅 GROUP 有值:圈子群来自 CircleMember;独立群聊 = ownerID / ChatMember.role。
 */
export interface ChatMemberDto {
  userId: string;
  nickname: string;
  /** 本人在该群设的群昵称(群备注),对全群可见;null = 用账号昵称。 */
  alias: string | null;
  avatarUrl: string | null;
  role: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  /** 禁言中(不能发言;与免打扰无关)。 */
  silenced: boolean;
  /** 禁言到期时刻;silenced 且为 null = 直到解除。 */
  silencedUntil: string | null;
}

/** 群主/管理员一行(GET /chat/conversations/:id/managers),聊天里给他们的发言标身份。 */
export interface ChatGroupManagerDto {
  userId: string;
  role: 'OWNER' | 'ADMIN';
}

/** 禁言/解除禁言的响应:目标成员的最新禁言状态。 */
export interface ChatMemberSilenceDto {
  userId: string;
  silenced: boolean;
  silencedUntil: string | null;
}

export type ChatAbnormalMemberReason = 'INACTIVE' | 'LOW_CREDIT';

/** 异常成员一行:只回判定结果,昵称头像由客户端用成员目录补齐。 */
export interface ChatAbnormalMemberDto {
  userId: string;
  reasons: ChatAbnormalMemberReason[];
  /** 命中「长期未登录」且有在线记录时的最近在线时刻;否则 null。 */
  lastActiveAt: string | null;
  /** 命中「信誉值低」时的分数;否则 null(不外露正常成员的分数)。 */
  creditScore: number | null;
}

export interface ChatAbnormalMembersDto {
  inactiveDays: number;
  creditThreshold: number;
  members: ChatAbnormalMemberDto[];
}

/**
 * 群事件账本的种类。与系统消息 kind 同一词表(前端 im.notification.* /
 * 群日志文案按它分支),加种类不改表结构。
 */
export type ChatGroupEventKind =
  | 'group-created'
  | 'member-joined'
  | 'member-left'
  | 'member-removed'
  | 'member-role-changed'
  | 'member-silenced'
  | 'member-unsilenced'
  | 'owner-transferred'
  | 'group-renamed'
  | 'group-notice-updated'
  | 'group-avatar-updated'
  | 'mute-all-changed'
  | 'policy-changed'
  | 'history-cleared'
  | 'admission-reviewed'
  | 'member-banned'
  | 'message-pinned'
  | 'message-unpinned';

/** 群日志一条(GET /chat/conversations/:id/events)。 */
export interface ChatGroupEventDto {
  id: string;
  kind: ChatGroupEventKind;
  /** 操作者;null = 系统/圈子对账。已注销账号昵称为空串。 */
  actor: ChatSenderInfo | null;
  /** 受影响成员(进群可多人)。 */
  targets: ChatSenderInfo[];
  /** {name} / {role} / {durationSec} / {via}。 */
  payload: Record<string, unknown> | null;
  review?: {
    status: string;
    source: string;
    inviter: ChatSenderInfo | null;
    operator: ChatSenderInfo | null;
    blacklisted: boolean;
  };
  createdAt: string;
}

/** 群欢迎语 + 关键词自动回复配置(GET/PUT /chat/conversations/:id/auto-messages*,群主/管理员)。 */
export interface ChatGroupAutoMessagesDto {
  /** 空串 = 不发欢迎语。 */
  welcomeText: string;
  autoReplies: { id: string; keyword: string; replyText: string }[];
  replyRevision: string;
}

export interface ChatGroupEventsPageDto {
  events: ChatGroupEventDto[];
  /** 继续向更早翻页的游标;到头为 null。 */
  nextCursor: string | null;
}

/**
 * chat:presence 客户端查询载荷。ack 默认回 {[userId]: boolean};带 detail=true
 * 时回 {[userId]: ChatPresenceDetail}。旧客户端只认 boolean,所以形状由请求方声明。
 */
export interface ChatPresenceQuery {
  userIds: string[];
  detail?: boolean;
}

/**
 * detail 查询的单人结果。
 *
 * detail 查询会为**每个被请求的 userId** 都给一个条目,不可见的人显式回 null ——
 * 从结果里省略的话,客户端没法把「对方刚关掉显示在线时间」和「这次限流/出错
 * 没答上来」(两者都是 ack({}))区分开,只能把旧的在线状态一直挂在界面上。
 */
export interface ChatPresenceDetail {
  online: boolean;
  /** 最近在线时刻(ISO);在线时为 null,没记录过也为 null。 */
  lastSeenAt: string | null;
}

/** chat:presence 服务端广播:某用户上/下线。 */
export interface ChatPresenceBroadcast {
  userId: string;
  online: boolean;
  /** 下线时刻(ISO)。在线广播与旧版服务端不带这一项。 */
  lastSeenAt?: string | null;
  /** 对方刚关掉「显示在线时间」:客户端应当忘掉此人的在线/最近在线显示。 */
  hidden?: boolean;
}

/** 会话列表项 DTO(REST GET /chat/conversations)。 */
export interface ChatConversationDto {
  id: string;
  type: 'DIRECT' | 'GROUP' | 'TEMP' | 'SUPPORT';
  /** DIRECT 会话的对端用户;其余类型为 null。 */
  peer: ChatSenderInfo | null;
  circleId: string | null;
  /** GROUP 会话的圈子展示信息(名称/头像即群名/群头像);其余类型为 null。 */
  circle: { id: string; name: string; avatarUrl: string | null } | null;
  /** 独立群聊(GROUP 且无 circleId)的群名;可空=客户端按成员昵称兜底。 */
  name: string | null;
  /** 独立群聊的群主 userId;圈子群/其他类型为 null。 */
  ownerId: string | null;
  /** TEMP 会话的稳定房间信息;其余类型为 null。 */
  tempChat: { id: string; title: string } | null;
  lastMessage: ChatMessageDto | null;
  unreadCount: number;
  pinned: boolean;
  muted: boolean;
  /** 本人在该会话被禁言(仅 GROUP 会有 true)。 */
  silenced: boolean;
  /** 本人禁言到期时刻;silenced 且为 null = 直到解除。 */
  silencedUntil: string | null;
  /** 全员禁言中(仅 GROUP;群主/管理员不受限)。 */
  muteAll: boolean;
  /** 我给这个群起的备注,只有我看得见;null = 用群名(仅 GROUP)。 */
  myRemark: string | null;
  /** 我在这个群里的群昵称(全群可见);null = 用账号昵称(仅 GROUP)。 */
  myAlias: string | null;
  /** 独立群聊公告;圈子群/其他类型为 null(圈子群公告走圈子详情)。 */
  notice: string | null;
  noticePinned?: boolean;
  /** 会话里置顶的消息,最新置顶的在前;清空水位以下的不给,撤回的已经删掉。 */
  pinnedMessages: ChatPinnedMessageDto[];
  /** 兼容旧客户端。取 pinnedMessages 的第一条，无可见置顶时为 null。 */
  pinnedMessage: ChatPinnedMessageDto | null;
  /** 独立群聊头像;圈子群走 circle.avatarUrl;其他类型为 null。 */
  avatarUrl: string | null;
  /** 独立群聊的成员上限;圈子群/其他类型为 null(圈子容量走圈子详情)。 */
  memberLimit: number | null;
  /** 在座成员数(仅 GROUP;不含已退群的座位)。「我的群聊」列表按它显示 N 人。 */
  memberCount: number | null;
  /** 本人在该群的角色(仅 GROUP);圈子群来自 CircleMember,独立群 = ownerId / 座位管理员。 */
  myRole: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  /** 群策略(仅 GROUP);其他类型为 null。 */
  policies: ChatGroupPoliciesDto | null;
  /** 本人新发送消息的焚毁秒数；null=关。 */
  burnDurationSec?: number | null;
  /** 本人发送策略的设置时刻；已发送消息的到期时间不受其改变。 */
  burnStartedAt?: string | null;
  /**
   * DIRECT 会话对端座位的已读水位(ChatMember.lastReadHeight);其余类型为 null。
   * chat:read 只在水位推进时广播,对端在本机连上之前读过的话,本机永远等不到那次
   * 事件 —— 客户端冷启动靠它恢复「已读」。不多透露信息:同一个值本来就经 chat:read
   * 广播给会话房。
   */
  peerReadHeight: number | null;
  /**
   * DIRECT 会话对端座位的送达水位(ChatMember.lastDeliveredHeight);其余类型为 null。
   * chat:delivered 只在线广播,离线期间对端的送达推进只能从这里补回来。
   */
  peerDeliveredHeight: number | null;
  /**
   * 本人的已读水位(ChatMember.lastReadHeight)。另一台设备读过时,本机靠它收敛
   * 红点;客户端按它与本机已知值取大,只前进。
   */
  readHeight: number;
  /**
   * 本人视角的清空水位 = max(座位, 会话级)。另一台设备清空过、或清空时本机离线,
   * 本机本地缓存里水位之下的记录要据此删掉。
   */
  clearedBeforeHeight: number;
  /**
   * 会话当前已提交的最高 revision。客户端本地游标比它小,就说明离线期间这个会话
   * 有过变更(新消息、撤回、编辑、回应、焚毁),据此只对这些会话做增量同步。
   */
  syncRevision: number;
  lastMessageAt: string | null;
  /**
   * 本人加入该会话的时刻(ChatMember.joinedAt)。「新的群组」按它倒序 ——
   * 群聊没有入群申请模型(拉人即进),这是唯一能判断「这个群对我是新的」的依据。
   * 取或建单聊的响应里没有成员行时为 null。
   */
  joinedAt: string | null;
}

/** 群策略开关(群主/管理员可改;PATCH /chat/conversations/:id/policies)。 */
export interface ChatGroupPoliciesDto {
  /** 普通成员能否拉人进群(圈子群 = Circle.memberCanInvite)。 */
  memberCanInvite: boolean;
  /** 群二维码能否入群。 */
  qrJoinEnabled: boolean;
  cardJoinEnabled: boolean;
  joinApprovalRequired: boolean;
  /** 普通成员能否看到群成员名单本身。 */
  membersCanViewRoster: boolean;
  /** 普通成员能否从群里打开其他成员资料。 */
  membersCanViewProfiles: boolean;
  /** 普通成员能否通过群加其他成员为好友。 */
  membersCanAddFriends: boolean;
}

/** 历史查询的可选过滤(聊天记录搜索/媒体/按日期共用一个端点)。 */
export interface HistoryFilters {
  /** 消息类型白名单(如 ['image'] / ['text','quote'])。 */
  types?: string[];
  /** 文本关键词(content.text jsonb 包含匹配)。 */
  keyword?: string;
  /** 'YYYY-MM-DD',按 tzOffsetMinutes 解释成客户端当天。 */
  date?: string;
  /** 客户端时区偏移(new Date().getTimezoneOffset() 语义,分钟)。 */
  tzOffsetMinutes?: number;
  /**
   * 增量补拉游标(G-13 重连对账):取该 height **之后**的消息,升序返回。
   * 与 beforeHeight 互斥;续拉游标经 nextAfterHeight 返回。
   */
  afterHeight?: number;
  /** 次日本地零点的偏移;DST 切换日可能与 tzOffsetMinutes 不同。 */
  tzEndOffsetMinutes?: number;
}

/**
 * 临时房访客 chatToken 载荷:temp-chat 签发(LinkTokenService),chat 网关验签。
 * 定义放在 chat 侧是因为依赖方向是 TempChatModule → ChatModule,反向 import 成环。
 * kind 判别使它与分享链接 token 不可互换。
 */
export interface GuestChatTokenPayload {
  kind: typeof TEMP_CHAT_GUEST_TOKEN_KIND;
  guestId: string;
  tcId: string;
  conversationId: string;
}

/** 历史分页 DTO(REST GET /chat/conversations/:id/messages)。 */
export interface ChatHistoryPageDto {
  messages: ChatMessageDto[];
  /** 继续向前翻页的 beforeHeight;没有更早消息时为 null。 */
  nextBeforeHeight: number | null;
  /** afterHeight 增量补拉的续拉游标;已追平为 null(仅 afterHeight 查询返回)。 */
  nextAfterHeight?: number | null;
}

/**
 * GET /chat/conversations/:id/sync 的响应:会话变更序号流的一页。
 *
 * 新消息、撤回、编辑、表情回应、焚毁墓碑都在会话计数器上占一个 revision
 * (见 ChatConversation.nextRevision)。客户端带上次的 nextRevision 来要
 * (afterRevision, throughRevision] 区间里每条变过的消息的**当前状态**:同一条消息
 * 中间变过几次只回最后一版,墓碑只带 id 与 deleted=true。
 *
 * 游标只由扫描进度决定,与可见性无关:清空水位之下、焚毁窗口之外的行照样推进
 * nextRevision,只是不出现在 messages 里 —— 否则被过滤掉的行会让游标原地打转。
 */
export interface ChatSyncPageDto {
  messages: ChatMessageDto[];
  /** 下一次请求的 afterRevision。 */
  nextRevision: number;
  /** 本次请求时会话已提交的最高 revision;nextRevision 追到它就算追平。 */
  throughRevision: number;
  /** 被单页上限截断,还有没扫完的区间。 */
  hasMore: boolean;
  /**
   * 游标超出服务端当前序号(数据库被恢复/重建过)。客户端必须丢掉这个会话的
   * 本地缓存,从最新一页重新开始 —— 旧缓存里的撤回/焚毁已经对不上号了。
   */
  resetRequired: boolean;
  /** 本人已读水位(另一台设备读过时本机据此收敛红点)。 */
  readHeight: number;
  /** 本人视角的清空水位 = max(座位, 会话级);水位之下的本地缓存要删掉。 */
  clearedBeforeHeight: number;
}

/** 置顶栏里的一条:点它跳到这条消息。 */
export interface ChatPinnedMessageDto {
  messageId: string;
  height: number;
  preview: string;
  pinnedAt: string;
}
