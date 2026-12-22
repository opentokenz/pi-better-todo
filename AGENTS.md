# pi-better-todo 开发约定

## 命令

- `npm test`：`node --test tests/*.test.ts`，TypeScript 由 Node 原生类型擦除执行，不需要编译。
- `npm run typecheck`：`tsc --noEmit`。
- `npm run bench`：跑真实 `pi -p` 的规划基准（`bench/planning.mjs`）。需要可用 provider，不在测试门禁里。
- 类型检查依赖 Pi 宿主包。`node_modules/@earendil-works/*`、`node_modules/typebox` 是指向
  `~/.pi/agent/install/releases/<version>/node_modules/` 的软链；不要让宿主包进入 `dependencies`。
- `tests/schema.test.ts` 用 pi 自己的 `@earendil-works/pi-schema` 校验参数 schema；该包缺失时测试跳过而不是失败。

## 不变量

- **浮层只注册一次。** pi 1.5 按插入顺序渲染同一 placement 的 widget，`setWidget` 先删后插，重复注册会把浮层
  挤到别的 above-editor widget 下面。更新一律走 `tui.requestRender()`。
- 会话上下文变更（`/resume`、fork、`/reload`）时 pi 会 `clearExtensionWidgets()`，此时必须重新注册。
- 浮层为空时返回空行数组，但保持注册：代价是 pi 固定加的 1 行空白，换来位置稳定。
- **浮层显示全部可见行**，包括进行中的 `completed`：按 `in_progress → pending → completed`、同状态按 id 排序。
  超出 `maxWidgetLines` 时从尾部截断（先丢已完成的），并补一行 `… N more`。不要改回「只显示未完成」。
- 有待处理任务却无 `in_progress` 时，`tool_call` 只拦一次 `edit`/`write`，避免重复拦截形成死循环。
- 任务进行中且清单未变时，第 8 次成功的 `edit`/`write` 结果附带一次提醒，不阻断；只在清单实际变更或有新用户请求时重置。
  `read`/`grep`/`ls`/`web_search` 及 `bash` 不计入也不阻断；不猜测 shell 脚本副作用。
- 创建清单仍不强制：适用于多阶段实施、跨请求的工作或易漏的交付物；常规只读调研不按工具数要求建清单。
  没有清单且显式顶层 `edit`/`write` 成功改到第 3 个不同文件时，下一次模型请求仅提醒一次补列剩余工作。
  压缩不重置计数或吞掉待发提醒；不阻断，不让模型补记已完成工作。
- 除编辑结果和无清单的单次提醒外，只在回合开始注入一行摘要（`before_agent_start`），以及收工前检查一次
  （`agent_before_settle` + `context`）。不轮询式注入，也不改系统提示词。
- **收工提醒每次用户提问最多一次。** `remindedSinceLastPrompt` 是唯一的 loop 保护，改动判定顺序必须同步改测试。
- `aborted` / `error` 的 run 永不拦截。
- 隐藏标记（`REMINDER_MARKER`）落盘，实时任务清单只在 `context` 里替换出来，不落盘。
- 同一时刻只有一个 `in_progress`：开始新任务会把上一个降回 `pending`。
- **清单有界。** 完成的行只在「整表未完成」期间保留，这是唯一让浮层不无限堆叠的机制：
  - 新用户请求（`before_agent_start` + `messageType === "user"`）时若没有 open 任务，整表清空并落一份快照；
  - `create` 时若没有 open 任务，先清空旧行再创建（新 id 继续从 `nextId` 递增）。
  - 有 open 任务时一律不清理，已完成的 task 全部保留，直到整表完成。
- `deleted` 是终态，而且是**写入即移除**：`delete`、`update status:deleted`、`clear` 都直接从 `state.tasks` 删掉行，
  并从所有 `blockedBy` 里移除该 id。id 不复用（`nextId` 单调递增）。
- 回放时过滤旧版本快照里的 tombstone 行；全 tombstone 的快照是空清单，不是坏数据。
- 依赖必须存在、不能已删除、不能自指、不能成环；这些校验在写入前完成。
- 每次状态变更都 `appendEntry` 一个完整快照；回放取活动分支上最新的**结构合法**快照，坏快照跳过而不是覆盖。
- 工具名固定为 `todo`：它是历史回放和权限配置的键，不要改。命令 `/todos`、`/todo-clear` 同理。
- `/todo-clear` 是用户逃生口：不看状态直接清空并落快照；清单已空时不再写条目，只提示无需清理。

## 测试

新增行为先写失败测试。`tests/state.test.ts` 和 `tests/reminders.test.ts` 测纯函数，
`tests/wiring.test.ts` 用最小假宿主跑真实 handler 的完整链路（注册 → 创建 → 回合注入 → 收工拦截 → 上下文替换）。
不要在测试里重抄业务逻辑。
