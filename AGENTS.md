# pi-better-todo 开发约定

## 命令

- `npm test`：`node --test tests/*.test.ts`，TypeScript 由 Node 原生类型擦除执行，不需要编译。
- `npm run typecheck`：`tsc --noEmit`。
- 类型检查依赖 Pi 宿主包。`node_modules/@earendil-works/*`、`node_modules/typebox` 是指向
  `~/.pi/agent/install/releases/<version>/node_modules/` 的软链；不要让宿主包进入 `dependencies`。
- `tests/schema.test.ts` 用 pi 自己的 `@earendil-works/pi-schema` 校验参数 schema；该包缺失时测试跳过而不是失败。

## 不变量

- **两种注入，别的都不要加。** 回合开始注入一行摘要（`before_agent_start`），收工前拦截一次
  （`agent_before_settle` + `context`）。不允许每轮轮询式注入，也不允许改系统提示词。
- **收工提醒每次用户提问最多一次。** `remindedSinceLastPrompt` 是唯一的 loop 保护，改动判定顺序必须同步改测试。
- `aborted` / `error` 的 run 永不拦截。
- 隐藏标记（`REMINDER_MARKER`）落盘，实时任务清单只在 `context` 里替换出来，不落盘。
- 同一时刻只有一个 `in_progress`：开始新任务会把上一个降回 `pending`。
- `deleted` 是终态，并且要从所有 `blockedBy` 里移除该 id。
- 依赖必须存在、不能已删除、不能自指、不能成环；这些校验在写入前完成。
- 每次状态变更都 `appendEntry` 一个完整快照；回放取活动分支上最新的**结构合法**快照，坏快照跳过而不是覆盖。
- 工具名固定为 `todo`：它是历史回放和权限配置的键，不要改。

## 测试

新增行为先写失败测试。`tests/state.test.ts` 和 `tests/reminders.test.ts` 测纯函数，
`tests/wiring.test.ts` 用最小假宿主跑真实 handler 的完整链路（注册 → 创建 → 回合注入 → 收工拦截 → 上下文替换）。
不要在测试里重抄业务逻辑。
