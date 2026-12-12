-- 群欢迎语 + 群关键词自动回复(飞书 11.16 清单:群主/管理员可设置)。
-- 只新建两张表,不动 ChatConversation:蓝绿窗口里老二进制完全不读它们。
CREATE TABLE "ChatGroupAutoMessage" (
    "conversationID" TEXT NOT NULL,
    "welcomeText" VARCHAR(200) NOT NULL DEFAULT '',
    "updatedByID" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatGroupAutoMessage_pkey" PRIMARY KEY ("conversationID")
);

CREATE TABLE "ChatGroupAutoReply" (
    "id" TEXT NOT NULL,
    "conversationID" TEXT NOT NULL,
    "keyword" VARCHAR(20) NOT NULL,
    "replyText" VARCHAR(200) NOT NULL,
    "position" INTEGER NOT NULL,
    "lastRepliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatGroupAutoReply_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ChatGroupAutoReply_conversationID_position_idx" ON "ChatGroupAutoReply"("conversationID", "position");

ALTER TABLE "ChatGroupAutoMessage" ADD CONSTRAINT "ChatGroupAutoMessage_conversationID_fkey" FOREIGN KEY ("conversationID") REFERENCES "ChatConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ChatGroupAutoReply" ADD CONSTRAINT "ChatGroupAutoReply_conversationID_fkey" FOREIGN KEY ("conversationID") REFERENCES "ChatConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
