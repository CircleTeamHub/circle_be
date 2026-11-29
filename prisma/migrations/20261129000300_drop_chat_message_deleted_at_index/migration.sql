-- 删掉 ChatMessage_conversationID_deletedAt_idx(同批另两条见 20261129000100 / 20261129000200)。
--
-- (conversationID, revokedAt / editedAt / deletedAt) 三条索引只服务旧的重连追平接口
-- GET /chat/messages/mutations。接口已被按 revision 的增量同步取代并从代码里删掉,
-- 当时按 expand/contract 留给蓝绿回滚目标(旧二进制)用一个版本;此后已发过几十个
-- 版本,再没有任何查询按这三列过滤或排序。留着只是让每条消息多写三份索引。
--
-- 一份迁移只放这一条:Prisma 只在文件里全是 CREATE INDEX CONCURRENTLY 时才逐条放到
-- 事务外执行,混进 DROP 或多条 DROP 就整份进事务,部署报 25001。
DROP INDEX CONCURRENTLY IF EXISTS "ChatMessage_conversationID_deletedAt_idx";
