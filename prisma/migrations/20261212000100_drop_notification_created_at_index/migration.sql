-- 删掉 Notification_createdAt_idx(20260721170000 建的裸 createdAt 索引)。
--
-- 它只为保留期清理而建,别的通知查询都带 toUserID 或 id,用不到它;清理已改走上一份
-- 迁移的 Notification_retention_prunable_createdAt_idx。留着它每条通知都要多写一份,
-- 体积随未读老通知只增不减。
--
-- 「先建后删」:跑这一份之前,上一份建的部分索引必须 indisvalid = true。
-- 一份迁移只放这一条:Prisma 只在文件里全是 CREATE INDEX CONCURRENTLY 时才逐条放到
-- 事务外执行,混进 DROP 就整份进事务,部署报 25001。
DROP INDEX CONCURRENTLY IF EXISTS "Notification_createdAt_idx";
