# agent-autoloop

改动提交前运行：

- `npm run format:check`
- `npm run typecheck`
- `npm run test:quick`（改动 `kernel/`、`protocol/`、`sim/` 时运行 `npm test`）

架构边界、零运行时依赖、插件规范、工作流 SHA 固定与文档链接均由 `tests/purity.test.ts` 与 `tests/guard-repo-rules.test.ts` 自动检查。
