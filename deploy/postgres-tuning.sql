-- PostgreSQL 参数:开通期跑一次(DEPLOY.md §4「数据库参数与慢查询观测」),可重复执行。
--
--   docker compose -f docker-compose.prod.yml exec -T postgres \
--     psql -U circle -d circle -v ON_ERROR_STOP=1 < deploy/postgres-tuning.sql
--
-- 为什么是 ALTER SYSTEM 而不是 compose 里的 `command: postgres -c ...`:
--   - postgres 是开通期资产,发版不碰它。改 compose 里的服务定义,下一次发版的
--     `compose run migrate` 会把它当成「配置变了」而重建 —— 等于在一次本该零停机的
--     发版里重启数据库;
--   - 备份叠加文件(docker-compose.backup.yml)自己带 `command`,会整段盖掉基础文件的。
--   ALTER SYSTEM 写进数据卷里的 postgresql.auto.conf,容器怎么重建都还在,两种栈通用。
--
-- 数值按 docker-compose.prod.yml 里 postgres 的 mem_limit: 1g 取。调大内存上限或把库
-- 迁到独立机器时按同样比例改(shared_buffers ≈ 25%,effective_cache_size ≈ 75%)。
--
-- 标了「重启」的两项要等 postgres 下一次重启才生效,其余 reload 后立即生效。脚本最后
-- 会列出还在等重启的参数。

-- ── 内存与规划器 ──────────────────────────────────────────────────────────────
-- 默认 128MB 是给 1990 年代的机器定的。(重启)
ALTER SYSTEM SET shared_buffers = '256MB';
-- 规划器对「操作系统缓存 + shared_buffers 一共能缓存多少」的估计;默认 4GB 比容器
-- 上限还大。只影响计划选择,不占内存。
ALTER SYSTEM SET effective_cache_size = '768MB';
-- 默认 4 是机械盘的随机读代价,云盘 / SSD 上会让规划器该走索引时偏向顺序扫描。
ALTER SYSTEM SET random_page_cost = 1.1;
ALTER SYSTEM SET effective_io_concurrency = 200;
-- 这里全是毫秒级的短查询。JIT 只在估算代价很高时触发,而那时编译本身就要几十到
-- 上百毫秒,对 OLTP 是净亏。
ALTER SYSTEM SET jit = off;

-- ── WAL ───────────────────────────────────────────────────────────────────────
-- 整页镜像占 WAL 体积的大头(发消息实测每事务 3 个);压缩后归档到对象存储的流量
-- 和回放时间都跟着降,CPU 代价可以忽略。
ALTER SYSTEM SET wal_compression = 'lz4';

-- ── 慢查询观测 ────────────────────────────────────────────────────────────────
-- 在这之前库里没有任何慢查询记录:日志阈值是 -1(关),也没装 pg_stat_statements。
-- 超过 500ms 的语句连同耗时进容器日志(经 Alloy 到 Loki);应用侧 statement_timeout
-- 是 15 秒,中间这一段原来完全看不见。
ALTER SYSTEM SET log_min_duration_statement = '500ms';
-- 慢查询日志只记语句,不记绑定参数:Prisma 走扩展协议,默认(-1)会把参数原文
-- 一起写进日志,也就是消息正文、搜索关键词、用户 id。
ALTER SYSTEM SET log_parameter_max_length = 0;
-- 等锁超过 deadlock_timeout(1 秒)记一条,带上是谁挡着。
ALTER SYSTEM SET log_lock_waits = on;
-- 排序 / 哈希溢出到磁盘超过 10MB 的语句:work_mem 不够或缺索引的信号。
ALTER SYSTEM SET log_temp_files = '10MB';
-- EXPLAIN (ANALYZE, BUFFERS) 和 pg_stat_statements 里才有读写耗时。
ALTER SYSTEM SET track_io_timing = on;
-- 按语句形态累计调用次数 / 总耗时 / 行数 / 缓冲区命中。(重启)
ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements';

-- ── 应用与库不在同一台机器时的兜底 ────────────────────────────────────────────
-- 应用机器掉电或网络断开时,它那些连接在库这边仍然「活着」,事务里拿到的行锁 /
-- 咨询锁也就一直不放。Linux 默认要 2 小时才探测一次死连接;改成空闲 60 秒开始探测,
-- 约 2 分钟内回收。同机部署时容器一死内核立刻发 RST,用不上它,但也没有代价。
ALTER SYSTEM SET tcp_keepalives_idle = 60;
ALTER SYSTEM SET tcp_keepalives_interval = 10;
ALTER SYSTEM SET tcp_keepalives_count = 6;
-- 连接还在、但事务开着不动(应用进程卡死、事件循环被饿住)时同样会一直占着锁。
-- 正常事务里两条语句之间只隔几毫秒;对账那类长事务是一条语句在跑(active),不算空闲。
-- 不能低于 10 分钟:Redis 不可用时,系统公告扇出退回用一个只占咨询锁、别的什么都
-- 不做的事务当互斥(notification.service.ts 的 withAnnouncementFanoutAdvisoryLock,
-- timeout 600_000),它本来就会空闲在事务里最长 10 分钟。
ALTER SYSTEM SET idle_in_transaction_session_timeout = '15min';

SELECT pg_reload_conf();

-- 扩展建在 postgres 库里:视图本身是全实例的,业务库的 schema 和备份不用带上它。
-- 查法:psql -U circle -d postgres -c 'SELECT ... FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20'
\connect postgres
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

SELECT name, setting, unit, pending_restart
FROM pg_settings
WHERE name IN (
  'shared_buffers', 'effective_cache_size', 'random_page_cost', 'effective_io_concurrency',
  'jit', 'wal_compression', 'log_min_duration_statement', 'log_parameter_max_length',
  'log_lock_waits', 'log_temp_files',
  'track_io_timing', 'shared_preload_libraries', 'tcp_keepalives_idle',
  'tcp_keepalives_interval', 'tcp_keepalives_count', 'idle_in_transaction_session_timeout'
)
ORDER BY pending_restart DESC, name;
