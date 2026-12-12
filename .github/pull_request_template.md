## Summary

-

## Changes

-

## Risk

<!-- 涉及鉴权、金币/钱、成员关系、上传、迁移、隐私数据时必须写清风险和回滚方式。 -->

-

## Test Plan

- [ ] `npm run check`
- [ ] Integration (if touched): `npm run test:e2e` / `npm run test:redis` / `npm run test:minio`
- [ ] Manual verification:

## Checklist

- [ ] Title follows Conventional Commits (`type(scope): 描述`).
- [ ] Followed AGENTS.md「开发规则」: reused existing code, no compat branches or dead paths left behind.
- [ ] Existing migrations untouched; new schema changes are new migrations.
- [ ] New logs are structured and redacted; no swallowed errors.
- [ ] No tests deleted or skipped, no thresholds lowered.
- [ ] Maintenance decisions recorded in the relevant `docs/` page.
