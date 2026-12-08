# Subagent Manager 设计文档

> 本文档是 `@local/dsh-subagent-manager` 的实现级设计说明，面向维护这个 bundle 的开发者。
> 覆盖范围**仅限本 bundle 本身**；配套的 provider bundle（Codex、Claude Code、SmartWork 等）的边界与协作关系，放在单独的一份文档里，不在本文展开。
>
> **文档维护约定**：本文以「已实现」为准描述现状。新增功能时，先在对应章节补上设计与流程，再在文末「未来演进」里勾掉对应条目；不要用新设计覆盖旧描述而不留痕迹。

---

## 1. 概述

Subagent Manager 是一个 DSH bundle，在 Web 的 Plugins 视图里提供一页，集中管理当前 profile 已安装的**子智能体 provider**：列出每个 provider（Codex、Claude Code、SmartWork、spawn、fork 等）及其使用的模型与非交互权限模式，并把用户的修改写回对应的 provider 行。

除管理页之外，它还承载了子智能体「参与回答」的运行时机制：

- **单路模式（single）**：把一个本地编码 agent（Codex）注册成 LLM 缝（LLM seam）上的模型路由。会话选中该路由后，每一轮都由 Codex 回答，harness 主模型完全不参与 —— 这是结构保证，不是 prompt 指令。
- **协作模式（multi / native）**：主模型作为调度中心，通过子智能体工具派任务。

一句话概括：**管理页负责「配」，模型路由与 `/agents` 命令负责「用」，二者共享同一个 volatile 配置段作为写入通道。**

## 2. 目标与非目标

### 目标

- 在一个页面里集中查看/修改已安装子智能体 provider 的模型与权限模式。
- 把编辑写回 profile 中对应 provider 行，下一次委派即生效。
- 提供「本会话由谁回答」的模式切换（native / single / multi），并保证 single 是结构性的（走模型路由而非 prompt）。
- 通过常驻 Codex 线程降低单路模式下的 token 开销，使成本接近 harness 路由。
- 全程 fail-safe：缺少 CLI、缺 token、网关不可达等情况下退回默认行为，不拖垮其他功能。

### 非目标

- **不负责 provider 的安装/启用/禁用/删除** —— 这些留在 Plugins 列表里。
- **不新增 provider** —— 行是「发现」出来的，不是「声明」出来的。
- **不做 provider 本身的编排实现** —— 委派到 Codex/Claude Code/SmartWork 的实际执行在各自的 provider bundle 里，本 bundle 只读它们的 resolved config 并写回。
- **不追求与 harness 主 LLM 列表打通** —— provider 的候选模型只来自各 agent 自己的目录（见 §7.1）。

## 3. 术语

| 术语 | 含义 |
|---|---|
| provider / 子智能体 provider | 一个能独立执行任务的 agent 插件行，其 resolved config 里声明了 `providerName`，且 profile entry id 以 `subagent-` 开头。例如 `codex`、`claude-code`、`smartwork`、`spawn`、`fork`。 |
| profile entry / 行 | cordis 加载器里的一条插件记录，`entry.options.id` 唯一标识。 |
| LLM 缝 / LLM seam | DSH 的模型路由抽象（`ctx.llm`），`registerAdapter` 可以把一个 provider 挂进模型选择器。 |
| 模型路由 / route | 挂在 LLM 缝上的 provider，选中后该会话的模型请求由它承接。本 bundle 只注册 `codex` 一路。 |
| settings 段 / section | 本行自己的 volatile 配置段（namespace `subagent-manager`），是管理页唯一的写入通道。 |
| 会话模式（Session mode） | 每个会话的「由谁回答」状态：`native` / `single` / `multi`，存于独立的 storage domain。 |

## 4. 整体架构

一个包，两个半边：**host 半边**跑在 Node 进程里，**browser 半边**跑在 Web 里。二者通过本行的 volatile 配置段（settings service 投影成 Plugins 页表单）通信。

```
┌─────────────────────────────── 浏览器（Web）───────────────────────────────┐
│ client.js                                                                    │
│   页面渲染 · provider 卡片 · 双 Tab · 会话模式 dock · 新会话默认模式 pill    │
│   写入：form.mutate([{op:'set', path:['providers'], …}], revision)           │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │  settings service（volatile 段 subagent-manager）
┌───────────────▼─────────────────── Host（Node）─────────────────────────────┐
│ index.js                                                                      │
│   discover() 发现 provider → reconcile() 循环把 section 与 provider 行对齐   │
│   注册 /agents 命令 · 注册 Codex LLM 路由                                     │
│                                                                               │
│ routes.js          Codex 作为模型路由：adapter + 转录渲染 + stream            │
│ codex-thread.js    每会话一个常驻 app-server 线程（JSON-RPC）                 │
│ codex-route.js     模型选择器用的 Codex 目录（一次性 app-server 查询）        │
│ codex-catalog.js   管理页用的 Codex 目录（含网关合并）                        │
│ claude-catalog.js  Claude Code 目录（Agent SDK supportedModels）             │
│ codex-gateway.js   本地 Codex 网关探测 + spawn 参数 + 模型列表/合并           │
│ session-mode.js    会话模式 storage domain（open/close）                      │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 写入通道（重要）

浏览器半边**不能**直接改 profile。它只能写本行自己的 volatile 段（`Config`，见 §5.1）。Host 半边的 reconcile 循环在约 1.2 s 内感知到变化，把 `providers` 里的值推到各 provider 行（`configEditor.edit`），该行重启，下一次委派用新值。这就是「管理页唯一的写入通道」。

## 5. 数据模型

### 5.1 本行 volatile 配置段（`index.js` 的 `Config`）

用 schemastery 定义，namespace 为 `subagent-manager`（等于本行 profile entry id）。两段都是 `volatile()`：不落盘到用户可见配置，仅作运行时通道。

```js
ProviderConfig = {
  id: string,               // provider 行在 profile 里的 entry id
  label: string = '',       // 展示名，默认取 provider 名（DISPLAY 表）
  provider: string = '',    // 委托工具选择 provider 用的名字（providerName）
  toolName: string = '',    // 挂在该 provider 上的模型侧工具名
  model: string = '',       // 该 provider 运行每个 child 用的模型；空 = 沿用默认
  candidates: string[] = [],// 页面可选模型；派生项追加，用户显式项保留
  permissionMode: string = '', // 非交互审批/沙箱模式；空 = 沿用默认
  editable: boolean = true, // 该行是否接受模型覆盖
}

RoutingConfig = {
  codexApprovalMode: string = 'never', // Codex 路由整轮的非交互审批/沙箱策略
  defaultMode: string = '',            // 新建会话的起始模式：'native' | 'single <route>' | 'multi <route,route>'
}

Config = {
  providers: ProviderConfig[] = [],      // volatile
  routing: RoutingConfig = { codexApprovalMode: 'never', defaultMode: '' }, // volatile
}
```

### 5.2 会话模式 storage domain（`session-mode.js`）

会话模式是 host 侧伴随状态：需要跨重启存活、又绝不能被模型读到，所以放在本 bundle 自己的 storage domain，而不是会话日志里。

```js
domain: subagent_session_mode, version 2, compatibleVersions: [1]
table: sessions（key = sessionId）
  mode: 'native' | 'single' | 'multi'
  routes: string[]
  model: string
  previousProvider?: string        // single 接管前快照，供 native 还原
  previousModel?: string
  previousReasoningEffort?: string
```

## 6. 包与模块职责

| 文件 | 半边 | 职责 |
|---|---|---|
| `index.js` | host | 入口：`discover()` 发现 provider、reconcile 循环对齐 section↔行、写回、注册 Codex 路由与 `/agents` 命令 |
| `routes.js` | host | 把 Codex 做成 LLM 缝模型路由：`adapter` 契约、转录→prompt 渲染、增量 delta、`stream()` 流式产出 |
| `codex-thread.js` | host | 每会话一个常驻 `codex app-server --stdio` 线程池；JSON-RPC 握手/发问；无人值守审批应答；token 用量日志 |
| `codex-route.js` | host | 模型选择器用的 Codex 账号目录（一次性 app-server 查询，10 min 缓存） |
| `codex-catalog.js` | host | 管理页用的 Codex 目录（同查询 + 网关合并） |
| `claude-catalog.js` | host | Claude Code 目录（Agent SDK `supportedModels()`，10 min 缓存） |
| `codex-gateway.js` | host | 本地 Codex 网关探测、`-c` spawn 参数、网关模型列表与合并、隐藏/内部模型过滤 |
| `session-mode.js` | host | 会话模式 storage domain 的 open/close 封装 |
| `client.js` | browser | 页面/卡片/Tab/会话模式 dock/新会话默认模式 pill/侧栏图标入口 |
| `cordis.patch.yml` | — | 插入 host 行 `subagent-manager`（行名 = 包名） |
| `locale/{zh,en}.json` | — | 部分文案的 locale 字典（`subagentManager` 命名空间） |

## 7. 关键流程

### 7.1 发现（`discover`）

遍历 `ctx.root.loader.entries()`，两条规则：

1. **agent provider 行**：entry id 以 `subagent-` 开头，且 resolved config 里有 `providerName`。读 `model`、`candidates`、`permissionMode`；`editable = 'model' in cfg || 'permissionMode' in cfg`。
   - **候选模型只来自 agent 自己的目录**（`agentModels(ctx, providerName)`，走 `llm.listModels(provider)`，缓存 120 s）。harness 主 LLM 列表（deepseek、llm-proxy…）是另一根轴，绝不能漏进来。
2. **委托工具行**：resolved config 里同时有 `provider` 与 `toolName`，记录 provider→工具名的映射，回填到对应 provider 卡片的 `toolName`。

排除：id 不以 `subagent-` 开头的 LLM 行（它们也带 `providerName`，但不是 agent）；`spawn`/`fork` 不进「可单路路由」名单。

### 7.2 对齐循环（reconcile）

每 `TICK_MS=1200` 一次，把 section 与 provider 行双向对齐：

- **新增 provider** → 追加进 section 并写入。
- **section 变了（用户意图）** → 逐行 `writeRow` 推到 provider 行；失败时 `failStreak<2` 内重试同一意图，避免瞬时拒绝静默丢弃编辑；成功后设 `settleUntil = now+3s` 让 provider 行重启后的陈旧值不回灌。
- **否则（行是真相）** → 把行的值拉回 section，保证页面永远不撒谎；用户显式加的 `candidates` 保留，派生的跟随行。

`writeRow` 只写 `model` 与 `permissionMode`：与行内生效值相同就跳过（no-op 不写），空值删 key，`editable:false` 直接跳过。这样「进页面点保存」不会往 profile 里塞冗余覆盖。

### 7.3 保存流程（browser → host）

1. `PageContent` 里草稿（`drafts`）叠加在 section 之上；点保存组装 `ops = [{op:'set', path:['providers'], value: next}]`（若改了审批模式再加 `routing`）。
2. `form.mutate(ops, state.revision)` → host 侧 `settings.update('subagent-manager', { providers })`。
3. reconcile 循环约 1.2 s 内感知，把值推到 provider 行；该行重启，下一次委派生效。

> 注意：写入路径跑在 HMR 热重载队列**之外**（`hmr.executing` 的 `als.exit`），否则队列拥有当前 async 上下文时 `configEditor` 会拒绝启动。

### 7.4 单路模式一轮（Codex 路由）

1. 会话模型设为 `codex`（显示名「Codex (agent)」），LLM 缝调 `adapter.prepareCall → stream(request)`。
2. `renderTurns` 过滤 system 消息、把内容块拍平成文本（tool-call 记名、附件省略）。
3. 解析会话工作目录（`workingDirectory`）。
4. **常驻线程**：`pool.warm(key, {cwd, model, approvalMode})` 命中 → 用转录指纹（`createTranscriptTracker`）算出「未读增量」只提交新消息；否则丢弃旧线程、用全量转录重新 seed。
5. spawn `app-server --stdio`，`initialize → initialized → thread/start → turn/start`，把 prompt 作为单条 user 文本提交。
6. `item/agentMessage/delta` 逐段转成 `text-delta` chunk 流出；`turn/completed` 收尾。
7. `thread/tokenUsage/updated` 记录本轮 input/cached/output 增量到 `/tmp/codex-usage.log`（用于度量缓存命中比例，而非拍脑袋）。

### 7.5 会话模式切换（`/agents` 命令）

命令注册在 `commands` 上，形如 `/agents [native|single <route> [model]|multi <routes>|routes|singleRoutes|default]`。

- **native**：先用 `sessionController.selectModel` 还原接管前快照（`previousProvider/Model/ReasoningEffort`），**成功后才**写 `native` 记录，避免「还原失败却谎报 native」。
- **single <route> [model]**：先校验 route 在 LLM 缝上确实可路由（`routableProviders`），再快照当前模型、`selectModel(route, model)`，**切换成功后才**写记录。单路是「先切模型、再记账」。
- **multi <routes>**：只写记录（不切模型），由主模型通过子智能体工具委派。
- **routes / singleRoutes / default**：给 browser dock 与新会话 pill 查询用；`singleRoutes` 只返回「既是子智能体又是模型路由」的名字。

读取无参 `/agents` 时，若记录是 single 但当前模型 provider 已不是该 route，判定为陈旧记录并自动纠正为 native。

### 7.6 网关探测（Codex gateway）

读 `~/.codex/config.toml` 的 `openai_base_url` 与 `~/.codex/auth.json` 的 token，探测可达性（`GET /models`，5 s 超时，缓存 60 s）。只有全部满足且用户**未**显式声明自己的 `model_provider`（仅 stock/openai/空才可接管）时，才把网关作为 `model_providers` 注入 spawn（`-c model_provider=gateway` + 内联 TOML 表 + `OPENAI_API_KEY` 环境变量）。否则回退账号默认。token 每分钟重读。

### 7.7 权限模式：一个直通、一个运行时消费

本 bundle 涉及两套权限配置，分属不同层、不同字符串集合，容易混淆：

| 轴 | 位置 | 写入目标 | 候选值来源 | 谁来解释 |
|---|---|---|---|---|
| `permissionMode` | 多 Agent Tab 的 provider 卡片 | 该 provider 行的 `permissionMode` | 各 provider 原生集合：Codex `never / approve-for-me / dangerously-bypass-approvals-and-sandbox`；Claude Code `dontAsk / acceptEdits / auto / plan / bypassPermissions`（`client.js` 的 `PERMISSIONS`） | 对应的 provider bundle —— 本 bundle 只直通字符串，不理解语义 |
| `routing.codexApprovalMode` | 单路 Tab 的「Codex 审批模式」 | 本行 `routing` 段 | 本 bundle 路由自己的集合 `never / approve-for-me / dangerously-bypass`（`client.js` 的 `ROUTE_APPROVAL`） | 本 bundle（`codex-thread.js`） |

第二个轴是**运行时消费**：`codex-thread.js` 的 `APPROVAL_MODES` 把三个值翻译成 `thread/start` 的权限字段：

| codexApprovalMode | thread/start 字段 |
|---|---|
| `never` | `{ approvalPolicy: 'never' }` |
| `approve-for-me` | `{ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' }` |
| `dangerously-bypass` | `{ approvalPolicy: 'never', sandbox: 'danger-full-access' }` |

注意：`approve-for-me` 在两个轴里都出现，但作用层不同；而 `dangerously-bypass`（路由）与 `dangerously-bypass-approvals-and-sandbox`（provider 行）是两个**不同**的字符串，不要混用。

## 8. DSH 平台交互点

### Host 服务（经 `ctx.get`）

| 服务 | 用途 |
|---|---|
| `loader` | 遍历 entries 发现 provider |
| `configEditor` | `edit(entry, () => next)` 写回 provider 行 |
| `settings` | `update('subagent-manager', …)` 写 volatile 段 |
| `llm` | `listProviders/listModels` 读目录；`registerAdapter` 挂 Codex 路由 |
| `sessionController` | `selectModel` 切换会话模型（single/native 的落地） |
| `sessions` / `workingDirectory` | 解析会话工作目录 |
| `profileContext` | profile 目录（解析 CLI 入口、网关路径） |
| `storageDomain` | 会话模式 domain |
| `commands` | 注册 `/agents` |
| `agentDefaultModel` | 读取当前模型快照 |
| `hmr` | `executing` 判断是否要跳出热重载队列再写 |
| `logger` | reconcile/写回失败告警 |

### 注入钩子（`ctx.inject`）

- `['llm']`：注册 Codex 路由（`registerAdapter([ROUTE_PROVIDER], adapter)`）。
- `['commands']`：注册 `/agents` 命令。

### 浏览器半边

- `inject: ['slots','locale','configForms','remote','remote.commands']`
- slots：`plugins.item`（Plugins 页卡片）、`main`（侧栏独立面板页）、`conversation.composer.dock`（会话模式开关）、`conversation.hero.options`（新会话默认模式 pill）、`sidebar.panellist`（侧栏图标）。
- locale 命名空间：`subagentManager`。
- 表单来源：`configForms.get('subagent-manager')`；dock 用 `remote.commands.execute(sessionId, line, [])` 执行 `/agents`。

## 9. 关键设计决策与取舍

1. **section 是「用户意图」，provider 行是「真相」**：双向对齐 + settle 窗口 + 失败重试，解决「改了但没生效」和「页面撒谎」两类问题。
2. **volatile 段作唯一写入通道**：浏览器不直接改 profile，所有编辑经 settings 段中转，由 host 半边落盘。
3. **no-op 写**：host 从不写「已经生效」的值，访问页面不产生冗余覆盖。
4. **会话模式不进会话日志**：它是 host 伴随状态，且模型绝不能读到；用独立 storage domain 承载。
5. **single 是结构保证**：走 LLM 缝模型路由，而非 prompt 让主模型「别回答」；`singleRoutes` 也因此只列「既是子智能体又是路由」的名字。
6. **常驻线程 + 转录指纹增量**：只提交新增消息以压 token；模型/工作目录/审批模式变化、turn 失败或 20 min 空闲都丢弃重建。
7. **无人值守审批一律 decline**：整轮跑在 Codex 进程内，DSH 审批够不着，`codexApprovalMode` 是唯一约束（两套权限配置的区别见 §7.7）。
8. **目录查询缓存 + 失败退避（10 min）**：避免登录损坏时每个 tick 都重生 CLI 进程。
9. **网关自动且 fail-safe**：缺 config/token、不可达、用户已声明 provider 时一律回退账号默认。

## 10. 已知限制

- 行是发现而非声明：无法从本页新增 provider。
- 手工改 `cordis.patch.yml` 要到下次启动才反映（section 在启动时从行刷新）。
- 写入跑在热重载队列外：profile 重载期间保存可能稍晚落地。
- 启用/禁用/删除 provider bundle 仍需去 Plugins 列表。
- `dshModels()` / `catalogCache` 目前是遗留死代码（早前「读 harness LLM 列表」方案被 `agentModels` 取代后的残留），尚未删除。

## 11. 未来演进

> 新增功能的设计与流程，先写进上面相应章节，再在本节登记并勾除。

- [ ] （待定）示例：支持某 provider 的模型别名持久化 / 每 provider 独立默认审批模式。

## 附：版本与构建

- 包：`@local/dsh-subagent-manager`，`package.json` 版本 `0.9.0`；纯 JS，无构建、无依赖、无原生代码。
- 目标 DSH release：`0.2.2-rc.5`（即当前桌面壳 `@deepseek-ai/dsh-desktop` 的版本，已核实，不是笔误）。
- 最新 Git tag：`v0.8.6`；`package.json` 的 `0.9.0` 尚未打 tag。**发布前请对齐三处：`package.json` 版本号、Git tag、README 里的 pin 示例（`#v<tag>`）。**
- 部署方式：目录直拷或 Git 安装，见根目录 `README.md`。
