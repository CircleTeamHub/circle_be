import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotificationRetentionCleanup } from 'src/notification/notification-retention.cleanup';
import {
  describePostgres,
  explainPlan,
  type IsolatedSchema,
  openIsolatedSchema,
} from './pg-test-db';

/**
 * 通知保留期清理在真 PostgreSQL 16 上的索引与语义:
 * - 20261212000000 建只收「已读或已删除」行的部分索引,0100 删掉裸 createdAt 索引;
 * - 清理 SQL(直接跑 NotificationRetentionCleanup,不手抄)按部分索引取批,不扫未读老通知;
 * - 未读通知无论多老都留下,已读/已删除的过期通知分批删光。
 */
const MIGRATIONS = [
  '20261212000000_notification_retention_prunable_index',
  '20261212000100_drop_notification_created_at_index',
];
const PRUNABLE_INDEX = 'Notification_retention_prunable_createdAt_idx';

const statements = (sql: string): string[] =>
  sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);

type Query = { text: string; values: unknown[] };
type PlanNode = {
  'Node Type': string;
  Alias?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};
const planNodes = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

/** 把 Prisma 的 $executeRaw 标签模板还原成 $1..$n 占位的 SQL。 */
const toQuery = (strings: TemplateStringsArray, values: unknown[]): Query => ({
  text: strings.reduce((sql, part, i) => `${sql}$${i}${part}`),
  values,
});

describePostgres('notification retention index (PostgreSQL)', () => {
  let s: IsolatedSchema;

  /** 只清通知:好友动态设成 0 天 = 关闭,这里不建那张表。 */
  const cleanupWith = (
    run: (query: Query) => Promise<number>,
  ): NotificationRetentionCleanup =>
    new NotificationRetentionCleanup(
      {
        $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
          run(toQuery(strings, values)),
      } as never,
      {
        get: (key: string) =>
          key === 'FRIEND_ACTIVITY_RETENTION_DAYS' ? 0 : undefined,
      } as never,
    );

  const countBy = async (where: string) => {
    const { rows } = await s.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "Notification" WHERE ${where}`,
    );
    return rows[0].n;
  };

  beforeAll(async () => {
    s = await openIsolatedSchema('notif_retention');
    // 建表与旧索引同线上(0_init + 20260721170000),再套本次两份迁移。
    // 3 万条未读老通知(100~400 天前,永不删)、2000 条已读和 500 条已删除的过期通知、
    // 5000 条 30 天内的新通知(一半已读)。时间按 UTC 存(同 Prisma),天级粒度,
    // 不受 pg 驱动传 Date 时本地时区偏移影响。
    await s.db.query(`
      CREATE TABLE "Notification" (
        id text PRIMARY KEY,
        "toUserID" text,
        deleted boolean NOT NULL DEFAULT false,
        read boolean NOT NULL DEFAULT false,
        "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX "Notification_toUserID_idx" ON "Notification" ("toUserID");
      CREATE INDEX "Notification_createdAt_idx" ON "Notification" ("createdAt");

      INSERT INTO "Notification"
      SELECT 'unread' || g, 'u' || (g % 500), false, false,
             (now() AT TIME ZONE 'UTC') - (100 + g % 300) * interval '1 day'
      FROM generate_series(1, 30000) g;
      INSERT INTO "Notification"
      SELECT 'read' || g, 'u' || (g % 500), false, true,
             (now() AT TIME ZONE 'UTC') - (100 + g % 300) * interval '1 day'
      FROM generate_series(1, 2000) g;
      INSERT INTO "Notification"
      SELECT 'deleted' || g, 'u' || (g % 500), true, false,
             (now() AT TIME ZONE 'UTC') - (100 + g % 300) * interval '1 day'
      FROM generate_series(1, 500) g;
      INSERT INTO "Notification"
      SELECT 'recent' || g, 'u' || (g % 500), false, g % 2 = 0,
             (now() AT TIME ZONE 'UTC') - (g % 30) * interval '1 day'
      FROM generate_series(1, 5000) g;
    `);
    for (const migration of MIGRATIONS) {
      const sql = readFileSync(
        join(process.cwd(), 'prisma/migrations', migration, 'migration.sql'),
        'utf8',
      );
      for (const statement of statements(sql)) await s.db.query(statement);
    }
    await s.db.query('ANALYZE "Notification"');
  });

  afterAll(async () => {
    await s?.close();
  });

  it('swaps the bare createdAt index for a valid partial index on prunable rows', async () => {
    const { rows } = await s.db.query<{
      indexname: string;
      indexdef: string;
      valid: boolean;
    }>(
      // 按 oid 连接,不要把名字拼起来转 ::regclass:规划器可能先对别的 schema 的索引名
      // 求值再过滤 schema,那个名字在本 schema 里不存在,查询就直接报错。
      `SELECT ic.relname AS indexname, pg_get_indexdef(x.indexrelid) AS indexdef,
              x.indisvalid AS valid
       FROM pg_index x
       JOIN pg_class ic ON ic.oid = x.indexrelid
       JOIN pg_class tc ON tc.oid = x.indrelid
       JOIN pg_namespace n ON n.oid = tc.relnamespace
       WHERE n.nspname = $1 AND tc.relname = 'Notification'`,
      [s.schema],
    );
    const names = rows.map((row) => row.indexname);
    expect(names).not.toContain('Notification_createdAt_idx');
    const prunable = rows.find((row) => row.indexname === PRUNABLE_INDEX);
    expect(prunable?.valid).toBe(true);
    expect(prunable?.indexdef).toMatch(
      /WHERE \(\(read = true\) OR \(deleted = true\)\)$/,
    );
  });

  it('claims each batch from the partial index instead of walking unread rows', async () => {
    const issued: Query[] = [];
    await cleanupWith((query) => {
      issued.push(query);
      return Promise.resolve(0);
    }).sweep();
    expect(issued).toHaveLength(1);

    const plan = JSON.parse(
      await explainPlan(s.db, issued[0].text, issued[0].values),
    ) as Array<{ Plan: PlanNode }>;
    // 取批的子查询(别名 "Notification")走部分索引,索引扫描或位图扫描都行,不能顺序
    // 扫描;按 id 回表删除那一侧(别名 target)小表上走哈希连接,与本次无关。
    const nodes = planNodes(plan[0].Plan);
    const claim = nodes.filter((node) => node.Alias === 'Notification');
    expect(claim.map((node) => node['Node Type'])).not.toContain('Seq Scan');
    expect(nodes.map((node) => node['Index Name'])).toContain(PRUNABLE_INDEX);
  });

  it('prunes expired read or deleted notifications in batches and keeps unread ones forever', async () => {
    const batches: number[] = [];
    await cleanupWith(async (query) => {
      const { rowCount } = await s.db.query(query.text, query.values);
      batches.push(rowCount ?? 0);
      return rowCount ?? 0;
    }).sweep();

    expect(batches).toEqual([1000, 1000, 500]);
    expect(await countBy(`id LIKE 'unread%'`)).toBe(30000);
    expect(await countBy(`id LIKE 'read%' OR id LIKE 'deleted%'`)).toBe(0);
    expect(await countBy(`id LIKE 'recent%'`)).toBe(5000);
  });
});
