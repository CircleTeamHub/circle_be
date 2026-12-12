-- 通知保留期清理(notification-retention.cleanup.ts)自 2026-12-06 起只删已读或已删除的:
--   WHERE "createdAt" < cutoff AND ("read" = true OR "deleted" = true)
--   ORDER BY "createdAt" LIMIT 1000
-- 原来的裸 createdAt 索引装着全部通知,未读的老通知永远不删、一直留在截止时间之前,
-- 每批都要先从索引里把它们逐行读出来再丢掉,越往后越慢。这条只收「可清理」的行,
-- 清理按 createdAt 顺序直接取到要删的。谓词必须与清理 SQL 里的字面量一致,规划器才认。
--
-- CONCURRENTLY:Notification 是写热表。文件里只有这一条 CREATE INDEX CONCURRENTLY,
-- Prisma 才会放到事务外执行。部署后查 pg_index.indisvalid,中断的并发建索引会留下
-- invalid 索引,IF NOT EXISTS 会把它当成已存在 —— 遇到要先 DROP INDEX CONCURRENTLY 再重跑。
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Notification_retention_prunable_createdAt_idx"
ON "Notification" ("createdAt")
WHERE "read" = true OR "deleted" = true;
