# AGENTS.md

## Repository context

This repository is a production NestJS backend using TypeScript, Prisma, PostgreSQL, Redis, JWT/Passport, CASL-style authorization, throttling, Sentry, Winston logging, Prometheus metrics, MinIO/S3 upload flows, LiveKit, a self-hosted socket.io chat gateway (`src/chat`, `/chat-ws`), and background/outbox processors.

Primary verification commands:

- `npm run check` (lint + unit tests with coverage + build, same as CI)
- `npm run build`
- `npm run lint`
- `npm test`
- `npm run test:e2e`
- `npm run test:redis`
- `npm run test:minio`

Use targeted commands when a PR only touches a small area, but call out when broader verification is needed because the change affects shared guards, DTOs, Prisma models, auth, logging, metrics, realtime, uploads, or background processing.

## Review guidelines

Perform a strict production-readiness review of each pull request. Review the changed diff and the surrounding code needed to understand the behavior, but keep feedback tied to concrete, actionable issues introduced or exposed by the PR.

Prioritize real production impact over style. Flag P0/P1 issues clearly, and include P2 issues only when they are specific and likely to matter. Do not nitpick formatting, naming, or small stylistic preferences unless they create a bug, security risk, maintainability risk, or operational problem.

For every finding, include:

- The specific bug, risk, or missing safeguard.
- Why it matters in production.
- The concrete endpoint, request shape, state transition, dependency failure, or concurrency case that triggers it when applicable.
- A focused fix direction.
- A test that should cover the issue when a test is reasonable.

Do not rewrite code or propose broad architectural rewrites during review. Recommend minimal, high-value fixes that preserve the PR's intent. Only make code changes when explicitly asked with a follow-up such as `@codex fix ...`.

### NestJS architecture

- Verify controllers stay thin and delegate business logic to services.
- Check that modules, providers, imports, and exports follow NestJS dependency injection patterns without duplicate providers or avoidable circular dependencies.
- Prefer feature-module boundaries over shared god services.
- Check that guards, pipes, interceptors, filters, scheduled jobs, gateways, and processors are placed in the right layer.
- Flag service locator patterns, property injection, request-scoped providers used without a strong reason, and hidden singleton state that can break under concurrency.

### DTO validation and API contracts

- Verify every route validates body, params, query, and headers through DTOs, pipes, or explicit schema checks.
- Check required vs optional fields, nested validation, arrays, enum validation, coercion, length/range limits, and safe defaults.
- Flag trusting client-provided IDs, role/status fields, ownership fields, timestamps, prices, credits, counters, or state transitions.
- Check response DTOs and serializers avoid leaking internal fields, private profile data, tokens, provider payloads, or implementation details.
- Verify status codes, error shapes, pagination, backward compatibility, and mobile-client compatibility for changed endpoints.

### Authentication and authorization

- Check every non-public endpoint has the right JWT guard and role/permission/ownership checks.
- Verify admin-only, circle/group ownership, friend/contact, membership, wallet/coin, upload, notification, call, note, and public-share flows enforce authorization server-side.
- Flag insecure direct object reference risks, privilege escalation, confused-deputy flows, and trusting frontend route or UI checks.
- For CASL or role guard changes, check both allow and deny cases, default-deny behavior, and tests for cross-user access attempts.

### Security and abuse prevention

- Check for injection risks, mass assignment, unsafe file paths, unsafe URLs, SSRF-like behavior, unsafe serialization, weak crypto/token handling, and insecure defaults.
- Flag leaked secrets, JWTs, security codes, phone/email, device identifiers, request bodies, signed URLs, private media URLs, chat content, or user PII in logs, errors, Sentry, metrics labels, or API responses.
- Verify upload and presigned URL flows validate file type, size, ownership, expiration, bucket/key scope, and object visibility.
- Check endpoints that send codes, create invites, submit applications, mutate wallet/coin state, upload media, report users, or trigger external calls for throttling and abuse protection.
- Treat dependency, Docker, build, Prisma, env, logging, and infrastructure changes as security-sensitive when they affect runtime behavior.

### Reliability and failure handling

- Check downstream calls to Redis, PostgreSQL/Prisma, S3/MinIO, LiveKit, push providers, email/SMS providers, and other external services for timeouts, cancellation, retry safety, and useful error mapping.
- Do not recommend retries for non-idempotent operations unless deduplication, idempotency keys, locks, or outbox semantics make retries safe.
- Verify partial failures are handled explicitly, especially multi-step writes mixed with external calls.
- Check rollback or compensation needs for user creation, group/circle membership, invites, notifications, upload finalization, wallet/coin actions, calls, and outbox processors.
- Flag swallowed errors, generic catch blocks, unbounded retries, retry storms, missing backoff, and failure paths that leave inconsistent state.

### Data consistency and transactions

- Check multi-step writes for Prisma transaction boundaries.
- Look for race conditions, duplicate submissions, double-spend/double-credit risks, lost updates, stale reads, and inconsistent counters.
- Verify unique constraints, indexes, idempotency keys, locking, and optimistic/pessimistic concurrency controls where needed.
- For migrations or Prisma schema changes, check backward compatibility, data loss risk, rollout order, nullability, defaults, indexes, and rollback safety.
- Watch for N+1 queries, unbounded result sets, missing pagination, and expensive joins or loops in request paths.

### Observability and operations

- Important success and failure paths should emit enough structured, redacted context for production debugging.
- Check Sentry context, Winston logs, request context, security/business/performance event logs, metrics, health checks, and audit-relevant events.
- Flag high-cardinality metrics labels, noisy logs, missing correlation/request IDs, and logs that would expose secrets or PII.
- For scheduled jobs and processors, check visibility into retries, dead letters, stuck work, duplicate work, and processing latency.

### Performance and scalability

- Check database query shape, indexes, pagination, batching, caching, repeated Prisma calls, Redis usage, memory growth, large payloads, and expensive synchronous work.
- Verify hot endpoints and realtime paths avoid blocking work, unbounded fanout, event storms, and per-request initialization of heavy clients.
- For upload, notification, call, chat gateway, LiveKit, and outbox flows, check throughput, backpressure, batching, and graceful degradation under dependency latency.
- Suggest optimizations only when tied to a plausible production bottleneck.

### Testing expectations

- Require focused tests for changed business logic, DTO validation, guards/permissions, service failure paths, Prisma transaction behavior, idempotency, rate limiting, external-service wrappers, processors, and API contracts.
- For regressions, request tests that would fail before the fix.
- Prefer NestJS TestingModule unit tests for services/guards and Supertest or existing e2e patterns for route contracts.
- Mock external services in unit tests. Integration tests that need Redis, MinIO, or other services should be called out explicitly.
- Do not accept only happy-path tests for security-sensitive, money/credit, membership, invitation, upload, auth, or notification changes.

### Review output style

- Lead with findings, ordered by severity.
- Keep summaries brief and secondary.
- Be direct and specific; avoid vague feedback like "improve validation" or "handle errors" without naming the exact route, DTO, service method, and failure mode.
- Avoid speculative comments. If a concern depends on an assumption, state the assumption.
- Prefer one precise comment over many overlapping comments.

## 开发规则（写代码时遵守）

上面的 Review guidelines 用于审 PR；这一节约束写代码本身。规则只在这里写一份，其他文档引用这里，不要复制。

### 动手前按顺序问

1. 这个改动真的需要吗？需求说不清就先问，不要猜着加功能。
2. 仓库里有没有现成的模块、service、guard、helper 能直接用？
3. Node 标准库或 NestJS / Prisma 自带能力能不能解决？
4. 已安装的依赖能不能解决？新增依赖要在 PR 里说明理由。
5. 以上都不行，再写能满足需求的最少代码。

- **防过度防御**：对于几乎不会发生的边界或并发问题，先讲清发生概率并经用户确认后再加处理，严禁为了“理论上更稳”而自行膨胀代码。
- **入口单次校验**：外部数据只在边界（DTO / pipe）校验一次，进入内部后依靠类型系统流转，禁止在各层重复判断。
- **拒绝提前抽象**：单次使用的逻辑就近内联；只有一个实现时不建 interface / 抽象基类 / 工厂。
- **控制复杂度**：非必要不使用 `try/catch`；能由单个函数清晰完成的逻辑，不要强行拆分。
- **修根因**：bug 修在共享路径上，不要在某个调用点打补丁绕过。
- **有意的简化要写明**：故意不做的事（不分页、不加锁、只支持单实例等）在代码旁注释写清上限和什么情况下需要升级，例如 `// 简化：单次最多 200 条；单圈成员超过 1 万时改成分页游标`。
- **永不简化**：输入校验、鉴权和归属检查、数据丢失与事务一致性、安全相关逻辑，不适用以上“少写”原则。

### 一条实现路径

- 同一件事只保留一种实现，复用已有模块，不为不同场景写平行逻辑。
- 重构或迁移时不保留旧实现、兼容分支或 fallback；迁移做一半等于没做。
- 已发布 App 版本需要的 API 兼容是产品要求，不是代码 fallback：在代码旁写清支持哪个客户端版本、什么时候可以删。

### 数据与安全

- 每个读写都按当前用户 / 成员关系限定范围，不信任客户端传来的用户 ID、角色、归属字段。
- `prisma/migrations` 只追加：已合并的迁移不修改、不删除、不改名。确需重置基线按 `docs/migration-baseline.md`，PR 加 `migration-rewrite-approved` 标签（CI 检查）。
- 日志、错误、Sentry、指标标签默认脱敏，规则见 `docs/logging.md`。

### 可观测性

- 关键步骤（外部调用、状态变更、后台任务）走现有 Winston 结构化日志，带 request id；规则见 `docs/logging.md` 和 `docs/observability.md`。
- 不吞错误：catch 之后要么处理并记录，要么继续抛出；意外错误统一走 Sentry 并带严重级别。
- 不用 `console.log` 调试代码进主干。

### 测试

- 只为说得出名字的用户侧故障写测试：数据丢失 / 错乱 / 重复、串号、钱和金币、重复副作用、越权、隐私泄漏、接口契约破坏、崩溃或卡死。
- 单元测试不连真实网络、不等真实时间（用 mock 和 Jest fake timers）；需要 PostgreSQL / Redis / MinIO 的放到现有 e2e / integration 套件。
- 禁止为了让 CI 变绿而删除测试、加 `.skip`、降低覆盖率阈值或放宽断言。

### 工作流程

- 一个任务一个分支（`feat/...`、`fix/...`），PR 按 `.github/pull_request_template.md` 填写；`src/auth/`、`prisma/`、`src/config/` 等由 CODEOWNERS 审核。
- PR 标题和提交信息用 Conventional Commits：`type(scope): 描述`，type 取 `feat|fix|perf|refactor|docs|test|chore|ci|build|revert|style`，描述中英文都可以（CI 检查标题）。
- 提交前本地跑 `npm run check`，它与 CI 的 Lint、Test、Build 步骤一致；需要真实 Redis / MinIO / PostgreSQL 的步骤见上面的命令列表。
- 包管理器只用 npm，锁文件只有 `package-lock.json`，用 `npm ci` 安装。
- 不提交构建产物、日志、压缩包和超过 2 MB 的文件（CI 检查）。
- 影响后续维护的决定（为什么这么做、放弃了什么）写进相关 `docs/` 文档并注明日期，不要只留在 PR 描述里。

### 凭证

- 不读取、打印或提交 `.env*`（`*.example` 除外）、密钥、token、本机 Keychain、`git credential` 或浏览器配置。
- 需要密钥时向用户要，或用 `.env.example` 里的占位值；不要自己生成、轮换或吊销线上凭证。
