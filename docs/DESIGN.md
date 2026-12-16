# Subagent Manager 设计文档

> 本文档是 `@local/dsh-subagent-manager` 的实现级设计说明，面向维护这个 bundle 的开发者。
> 覆盖范围**仅限本 bundle 本身**；配套的 provider bundle（Codex、Claude Code、SmartWork 等）的边界与协作关系，放在单独的一份文档里，不在本文展开。
>
> **文档维护约定**：本文以「已实现」为准描述现状。新增功能时，先在对应章节补上设计与流程，再在文末「未来演进」里勾掉对应条目；不要用新设计覆盖旧描述而不留痕迹。

---

## 1. 概述

Subagent Manager 是一个 DSH bundle，在 Web 的 Plugins 视图里提供一页，集中管理当前 profile 已安装的**子智能体 provider**：列出每个 provider（Codex、Claude Code、SmartWork、spawn、fork 等）及其使用的模型与非交互权限模式，并把用户的修改写回对应的 provider 行。

除管理页之外，它还承载了子智能体「参与回答」的运行时机制，对应三种会话模式（语义定义见 §2）：

- **原生模式（native）**：原本的 DSH 调用方式，主模型直接回答，全部工具可用。
- **单路模式（single）**：DSH 只做转发，选定的子智能体全权回答，主模型不参与。
- **协作模式（collaboration）**：决策者 / 工作者 / 检查者共同完成一个任务（当前是 `multi` 扁平委派的过渡形态）。

一句话概括：**管理页负责「配」，模型路由与 `/agents` 命令负责「用」，二者共享同一个 volatile 配置段作为写入通道。**

## 2. 模式语义定义（功能边界）

三种模式回答同一个问题：「这个会话由谁回答、怎么回答」。其中单路与协作是**目标形态**，与现状的差距在 §8 与 §12 标出。

### 2.1 原生模式（native）

- 原本的 DSH 调用方式：harness 主模型直接回答，全部工具可用，不做任何强制。
- 是另两种模式的「地面态」：退出 single / collaboration 时必须能回到它（已由 `previousProvider/Model/ReasoningEffort` 快照 + 会话级 `agent.model.select` 还原）。
- 现状已实现，无差距。

### 2.2 单路模式（single）

DSH 只做转发，选定 agent 全权回答，harness 主模型不参与（结构保证，非 prompt）。

已达成一致的四条要求：

1. **只做转发**：只做「DSH 消息 → agent 原生格式」的最小必要结构映射，零额外 framing —— 不注入 preamble、不重命名角色、不拍平丢失结构。
2. **字节级缓存一致（尽量）**：转发序列与直接使用该 agent 时字节一致，前缀缓存命中率对齐；由「每会话常驻线程 + 转录指纹增量」支撑（见 §8.4）。
3. **模型 + 思考强度，会话粒度**：会话可选目标 agent 的模型与思考强度。思考强度走**目录**模式 —— DSH 查询各 agent 自己暴露的可选 effort 档位（同查询模型目录），在 UI 列出，选中后透传；不硬编码统一档位，也不让用户瞎填字符串。
4. **范围扩展**：不限于 Codex，扩展到所有「既是子智能体、又注册了模型路由」的 agent（Claude Code、SmartWork…）。

现状：Codex 与 Claude Code 两路已通；思考强度已接到两条路由（#3 的会话粒度部分达成，目录模式待办）。转发仍是「拍平 + 英文角色标签 + 一句 preamble」——比目标多一层 framing，但已去掉中文（原为 `用户：`/`助手：`，是 locale 泄漏进 prompt）；标签是必要信息而非装饰，因为 agent 收到的是无历史的单条 prompt。

### 2.3 协作模式（collaboration）

多个角色协作完成一个任务：**决策者**（拆解、指派、汇总）→ **工作者**（执行子任务）→ **检查者**（评审、反馈）。

已达成一致的四条决策：

1. **角色可选配置**：决策者 / 工作者 / 检查者分别由哪个 agent/模型扮演，可配置。
2. **迭代闭环**：`plan → work → check →（不通过则反馈 → 重做 → 再 check）→ 收敛`，带最大迭代上限。
3. **host 侧编排**：循环由 host 侧编排服务驱动，角色是结构保证而非 prompt 约定（与单路的「结构保证」同一哲学）。
4. **会话级配置**：先按会话配好角色；后续增加「工作流模板」，会话从中选择。

现状：仅 `multi` 的扁平委派（主模型调度、无显式角色、无检查闭环），是目标形态的过渡版本。

## 3. 目标与非目标

### 目标

- 在一个页面里集中查看/修改已安装子智能体 provider 的模型与权限模式。
- 把编辑写回 profile 中对应 provider 行，下一次委派即生效。
- 提供「本会话由谁回答」的模式切换（native / single / collaboration），并保证 single 是结构性的（走模型路由而非 prompt）。
- 通过常驻 Codex 线程降低单路模式下的 token 开销，使成本接近 harness 路由。
- 全程 fail-safe：缺少 CLI、缺 token、网关不可达等情况下退回默认行为，不拖垮其他功能。

### 非目标

- **不负责 provider 的安装/启用/禁用/删除** —— 这些留在 Plugins 列表里。
- **不新增 provider** —— 行是「发现」出来的，不是「声明」出来的。
- **不做 provider 本身的编排实现** —— 委派到 Codex/Claude Code/SmartWork 的实际执行在各自的 provider bundle 里，本 bundle 只读它们的 resolved config 并写回。
- **不追求与 harness 主 LLM 列表打通** —— provider 的候选模型只来自各 agent 自己的目录（见 §8.1）。

## 4. 术语

| 术语 | 含义 |
|---|---|
| provider / 子智能体 provider | 一个能独立执行任务的 agent 插件行，其 resolved config 里声明了 `providerName`，且 profile entry id 以 `subagent-` 开头。例如 `codex`、`claude-code`、`smartwork`、`spawn`、`fork`。 |
| profile entry / 行 | cordis 加载器里的一条插件记录，`entry.options.id` 唯一标识。 |
| LLM 缝 / LLM seam | DSH 的模型路由抽象（`ctx.llm`），`registerAdapter` 可以把一个 provider 挂进模型选择器。 |
| 模型路由 / route | 挂在 LLM 缝上的 provider，选中后该会话的模型请求由它承接。当前注册 `codex` 与 `claude-code` 两路（目标扩展到所有可路由 agent，见 §2.2）。 |
| settings 段 / section | 本行自己的 volatile 配置段（namespace `subagent-manager`），是管理页唯一的写入通道。 |
| 会话模式（Session mode） | 每个会话的「由谁回答」状态：`native` / `single` / `multi`（协作模式的目标形态），存于独立的 storage domain。 |

## 5. 整体架构

一个包，两个半边：**host 半边**跑在 Node 进程里，**browser 半边**跑在 Web 里。二者通过本行的 volatile 配置段（settings service 投影成 Plugins 页表单）通信。

```
┌─────────────────────────────── 浏览器（Web）───────────────────────────────┐
│ client.js                                                                    │
│   页面渲染 · provider 卡片 · 双 Tab · 会话模式 dock（输入框 + 新会话 hero）  │
│   写入：form.mutate([{op:'set', path:['providers'], …}], revision)           │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │  settings service（volatile 段 subagent-manager）
┌───────────────▼─────────────────── Host（Node）─────────────────────────────┐
│ index.js                                                                      │
│   discover() 发现 provider → reconcile() 循环把 section 与 provider 行对齐   │
│   注册 /agents 命令 · 注册 Codex / Claude Code 路由                           │
│                                                                               │
│ routes.js          Codex 作为模型路由：adapter + stream（渲染在 render.js）   │
│ claude-route.js    Claude Code 作为模型路由：Agent SDK + 会话续传 + stream   │
│ render.js          各路由共享的转录渲染 + 转录指纹追踪                        │
│ codex-thread.js    每会话一个常驻 app-server 线程（JSON-RPC）                 │
│ codex-catalog.js   Codex 目录（网关优先；否则一次性 app-server 查询），      │
│                   模型选择器与管理页共用                                      │
│ claude-catalog.js  Claude Code 目录（Agent SDK supportedModels）             │
│ codex-gateway.js   本地 Codex 网关探测 + spawn 参数 + 模型列表/合并           │
│ session-mode.js    会话模式 storage domain（open/close）                      │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 写入通道（重要）

浏览器半边**不能**直接改 profile。它只能写本行自己的 volatile 段（`Config`，见 §6.1）。Host 半边的 reconcile 循环在约 1.2 s 内感知到变化，把 `providers` 里的值推到各 provider 行（`configEditor.edit`），该行重启，下一次委派用新值。这就是「管理页唯一的写入通道」。

## 6. 数据模型

### 6.1 本行 volatile 配置段（`index.js` 的 `Config`）

用 schemastery 定义，namespace 为 `subagent-manager`（等于本行 profile entry id）。两段都是 `volatile()`：不落盘到用户可见配置，仅作运行时通道。

```js
ProviderConfig = {
  id: string,               // provider 行在 profile 里的 entry id
  label: string = '',       // 展示名，默认取 provider 名（DISPLAY 表）
  provider: string = '',    // 委托工具选择 provider 用的名字（providerName）
  toolName: string = '',    // 挂在该 provider 上的模型侧工具名
  model: string = '',       // 该 provider 运行每个 child 用的模型；空 = 沿用默认
  singleModel: string = '', // 单路模式默认模型；空 = 回退到 model（再回退到 candidates[0]）
  routeApprovalMode: string = '', // 单路模式的审批/沙箱策略；空 = 用 route 默认
  reasoningEffort: string = '',   // 单路模式的思考强度；空 = 用 route 默认
  candidates: string[] = [],// 页面可选模型；派生项追加，用户显式项保留
  permissionMode: string = '', // 非交互审批/沙箱模式；空 = 沿用默认
  editable: boolean = true, // 该行是否接受模型覆盖
}

Config = {
  providers: ProviderConfig[] = [],      // volatile
}
```

> 曾有一个 `routing.defaultMode` 字段（新会话起始模式），其浏览器写入端在 `b97ba6c` 被一并移除后已无任何调用者，随本次整理删除；`/agents default` 子命令同时移除。若将来恢复「新会话默认模式」，需同时补回 schema、写入端与命令处理器。

### 6.2 会话模式 storage domain（`session-mode.js`）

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

> 该 schema 会随 §2 的目标形态增长：single 增加 `reasoningEffort`，collaboration 增加角色配置（见 §12）。

## 7. 包与模块职责

| 文件 | 半边 | 职责 |
|---|---|---|
| `index.js` | host | 入口：`discover()` 发现 provider、reconcile 循环对齐 section↔行、写回、注册 Codex / Claude Code 路由与 `/agents` 命令 |
| `routes.js` | host | 把 Codex 做成 LLM 缝模型路由：`adapter` 契约、增量 delta、`stream()` 流式产出（转录渲染已抽到 `render.js`） |
| `claude-route.js` | host | 把 Claude Code 做成 LLM 缝模型路由：Agent SDK `query()` + 会话续传（`persistSession`/`resume`）+ 转录指纹增量 + `stream()` |
| `efforts.js` | host | 两条路由的 reasoning-effort 目录（`EFFORTS` / `effortsOf`）；`client.js` 的 `ROUTE_EFFORTS` 是它的浏览器侧副本，由测试钉死 |
| `render.js` | host | 各路由共享的转录渲染（`renderTurns`/`renderPrompt`）与转录指纹追踪（`createTranscriptTracker`） |
| `codex-thread.js` | host | 每会话一个常驻 `codex app-server --stdio` 线程池；JSON-RPC 握手/发问；无人值守审批应答；token 用量日志 |
| `codex-catalog.js` | host | Codex 目录，模型选择器与管理页共用（网关优先，否则一次性 app-server `model/list`，10 min 缓存；两处读同一缓存，不会出现列表不一致） |
| `claude-catalog.js` | host | Claude Code 目录（Agent SDK `supportedModels()`，10 min 缓存） |
| `codex-gateway.js` | host | 本地 Codex 网关探测、`-c` spawn 参数、网关模型列表与合并、隐藏/内部模型过滤 |
| `session-mode-logic.js` | host | `/agents` 的纯决策逻辑（`planModeChange` / `modeStateOf` / `recordFacts` / `storedSelectionOf` / `sameSelection`），无 ctx、无 IO，由 `test/session-mode-logic.test.js` 覆盖 |
| `session-mode.js` | host | 会话模式 storage domain 的 open/close 封装；`installRoots()` / `importFromInstall()` 也在这里，供 `index.js` 共用 |
| `client.js` | browser | 页面/卡片/Tab/会话模式 dock（输入框下方 + 新会话 hero）/侧栏图标入口 |
| `cordis.patch.yml` | — | 插入 host 行 `subagent-manager`（行名 = 包名） |
| `locale/{zh,en}.json` | — | 部分文案的 locale 字典（`subagentManager` 命名空间） |

## 8. 关键流程

### 8.1 发现（`discover`）

遍历 `ctx.get('configEditor').entries()`，两条规则：

1. **agent provider 行**：entry id 以 `subagent-` 开头，且 resolved config 里有 `providerName`。读 `model`、`candidates`、`permissionMode`；`editable = 'model' in cfg || 'permissionMode' in cfg`。
   - **候选模型只来自 agent 自己的目录**（`agentModels(ctx, providerName)`，走 `llm.listModels(provider)`，缓存 120 s）。harness 主 LLM 列表（deepseek、llm-proxy…）是另一根轴，绝不能漏进来。
2. **委托工具行**：resolved config 里同时有 `provider` 与 `toolName`，记录 provider→工具名的映射，回填到对应 provider 卡片的 `toolName`。

排除：id 不以 `subagent-` 开头的 LLM 行（它们也带 `providerName`，但不是 agent）；`spawn`/`fork` 不进「可单路路由」名单。

### 8.2 对齐循环（reconcile）

每 `TICK_MS=1200` 一次，把 section 与 provider 行双向对齐：

- **新增 provider** → 追加进 section 并写入。
- **section 变了（用户意图）** → 逐行 `writeRow` 推到 provider 行；失败时 `failStreak<2` 内重试同一意图，避免瞬时拒绝静默丢弃编辑；成功后设 `settleUntil = now+3s` 让 provider 行重启后的陈旧值不回灌。
- **否则（行是真相）** → 把行的值拉回 section，保证页面永远不撒谎；用户显式加的 `candidates` 保留，派生的跟随行。

`writeRow` 只写 `model` 与 `permissionMode`：与行内生效值相同就跳过（no-op 不写），空值删 key，`editable:false` 直接跳过。这样「进页面点保存」不会往 profile 里塞冗余覆盖。

### 8.3 保存流程（browser → host）

1. `PageContent` 里草稿（`drafts`）叠加在 section 之上；点保存组装 `ops = [{op:'set', path:['providers'], value: next}]`（若改了审批模式再加 `routing`）。
2. `form.mutate(ops, state.revision)` → host 侧 `settings.update('subagent-manager', { providers })`。
3. reconcile 循环约 1.2 s 内感知，把值推到 provider 行；该行重启，下一次委派生效。

> 注意：写入路径跑在 HMR 热重载队列**之外**（`hmr.executing` 的 `als.exit`），否则队列拥有当前 async 上下文时 `configEditor` 会拒绝启动。

### 8.4 单路模式一轮（通用骨架，Codex / Claude Code）

1. 会话模型设为 `codex`（显示名「Codex (agent)」），LLM 缝调 `adapter.prepareCall → stream(request)`。
2. `renderTurns` 过滤 system 消息、把内容块拍平成文本（tool-call 记名、附件省略）。
3. 解析会话工作目录（`workingDirectory`）。
4. **常驻线程**：`pool.warm(key, {cwd, model, approvalMode})` 命中 → 用转录指纹（`createTranscriptTracker`）算出「未读增量」只提交新消息；否则丢弃旧线程、用全量转录重新 seed。
5. spawn `app-server --stdio`，`initialize → initialized → thread/start → turn/start`，把 prompt 作为单条 user 文本提交。
6. `item/agentMessage/delta` 逐段转成 `text-delta` chunk 流出；`turn/completed` 收尾。
7. `thread/tokenUsage/updated` 记录本轮 input/cached/output 增量到 `/tmp/codex-usage.log`（用于度量缓存命中比例，而非拍脑袋）。

Claude Code 走同一骨架，差异在第 5 步的「提交方式」：不 spawn app-server，而是用 Agent SDK 的 `query()`，以 `persistSession`/`resume` 复用同一个 SDK 会话（等价于 Codex 的常驻线程），从 `message.session_id` 取回续传 id。两条路由共享 `render.js` 的渲染与指纹追踪。Claude 路由的权限由该 agent 的 `routeApprovalMode` 决定（映射到 SDK 的 `permissionMode`/`allowDangerouslySkipPermissions`），Codex 同理映射到 `thread/start` 权限字段。

单路的默认模型、审批模式、思考强度都来自该 agent 自己的字段（`singleModel` / `routeApprovalMode` / `reasoningEffort`，`providerModel` 与 `readRoute` 读取，现可在侧栏「子智能体 → 单路」Tab 直接配置，与委派用的 `model` 是独立字段）；进入单路后，会话仍可在**模型选择器**里切换到该 route 的其它模型——这等价于一次 `selectModel`，常驻线程会因 model 变化而重建（第 4 步）。思考强度尚未接到 agent 执行，见 §8.7。

> 第 2 步的 framing 已收敛到最小：英文角色标签（`User:` / `Assistant:` / `Tool result:` / `Developer:`）+ 一句说明「最后一条是用户新消息」。标签不能去——agent 收到的是无历史的单条 prompt。若将来 agent 侧能接收结构化多轮（Codex `thread/start` 的多 item input、Claude SDK 的多 user turn），可改为忠实透传 role，见 §12 待办。

### 8.5 会话模式切换（`/agents` 命令）

命令注册在 `commands` 上，形如 `/agents [native|single <route> [model] [effort]|multi <routes>|routes|singleRoutes]`。查询类子命令与 `status` 由 handler 直接回答；**模式变更**的全部判断（校验路由、选还原点、组 record、决定是否需要 select）在 `session-mode-logic.js` 的 `planModeChange()` 里完成，handler 只负责把结果交给 `setMode()` 执行。

- **native**：先用会话级 `agent.model.select` 还原接管前快照（`previousProvider/Model/ReasoningEffort`），**成功后才**写 `native` 记录，避免「还原失败却谎报 native」。
- **single <route> [model] [effort]**：先校验 route 在 LLM 缝上确实可路由（`routableProviders`），再按「防污染」规则快照单路之前的模型、`selectModel(route, model, reasoningEffort?)`，**切换成功后才**写记录。effort 空 = 回退到该 agent 的 `reasoningEffort` 默认（§8.4）。单路是「先切模型、再记账」。
- **multi <routes>**：只写记录（不切模型），由主模型通过子智能体工具委派。
- **routes / singleRoutes**：给 browser dock 查询用；`singleRoutes` 只返回「既是子智能体又是模型路由」的名字。

读取无参 `/agents` 时，若记录是 single 但当前模型 provider 已不是该 route，判定为陈旧记录并自动纠正为 native。

> **快照防污染（重要）**：DSH 的 `sessionController.selectModel` 会在**后台把全局默认模型 `agentDefaultModel` 也写成所选路由**（DSH 内建行为；本 bundle 因此不用它，改走只影响本会话的 `agent.model.select`）。即便如此，单路的「之前」快照**不读 `agentDefaultModel`**，因为全局默认可能已被别的会话污染成路由：会话已处于 single 时沿用既有 `previousProvider`（single A → single B 直接切换不丢原始还原点）；否则读**会话级** `agent.model.current()`（避免别的会话的单路切换污染本会话的还原点）。修复前，`single codex` → `single claude-code` 会把 codex 记成「之前」，导致 `/agents native` 还原回 codex 而非主模型。

> 目标形态（§2.2）：协作模式将取代 `multi` 的角色化编排（§2.3）。

### 8.6 网关探测（Codex gateway）

读 `~/.codex/config.toml` 的 `openai_base_url` 与 `~/.codex/auth.json` 的 token，探测可达性（`GET /models`，5 s 超时，缓存 60 s）。只有全部满足且用户**未**显式声明自己的 `model_provider`（仅 stock/openai/空才可接管）时，才把网关作为 `model_providers` 注入 spawn（`-c model_provider=gateway` + 内联 TOML 表 + `OPENAI_API_KEY` 环境变量）。否则回退账号默认。token 每分钟重读。

### 8.7 权限模式：一个直通、一个运行时消费

本 bundle 涉及两套权限配置，分属不同层、不同字符串集合，容易混淆：

| 轴 | 位置 | 写入目标 | 候选值来源 | 谁来解释 |
|---|---|---|---|---|
| `permissionMode` | 多 Agent Tab 的 provider 卡片 | 该 provider 行的 `permissionMode` | 各 provider 原生集合：Codex `never / approve-for-me / dangerously-bypass-approvals-and-sandbox`；Claude Code `dontAsk / acceptEdits / auto / plan / bypassPermissions`（`client.js` 的 `PERMISSIONS`） | 对应的 provider bundle —— 本 bundle 只直通字符串，不理解语义 |
| `routeApprovalMode` | 单路 Tab 的 agent 卡片 | 本行 `providers[]` 段（per-provider） | Codex `never / approve-for-me / dangerously-bypass`；Claude `bypassPermissions / acceptEdits / auto / plan / dontAsk`（`client.js` 的 `ROUTE_APPROVAL_FOR`） | 本 bundle（`codex-thread.js` 的 `APPROVAL_MODES` / `claude-route.js` 的 `CLAUDE_MODES`） |

第二个轴是**运行时消费**：`codex-thread.js` 的 `APPROVAL_MODES` 与 `claude-route.js` 的 `CLAUDE_MODES` 分别把 `routeApprovalMode` 翻译成各 agent 的权限参数：

| routeApprovalMode（Codex） | thread/start 字段 |
|---|---|
| `never` | `{ approvalPolicy: 'never' }` |
| `approve-for-me` | `{ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' }` |
| `dangerously-bypass` | `{ approvalPolicy: 'never', sandbox: 'danger-full-access' }` |

| routeApprovalMode（Claude） | SDK 选项 |
|---|---|
| `bypassPermissions` | `{ permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }` |
| `acceptEdits` / `auto` / `plan` / `dontAsk` | `{ permissionMode: <对应值> }` |

注意：`approve-for-me` 在两个轴里都出现，但作用层不同；而 `dangerously-bypass`（路由审批）与 `dangerously-bypass-approvals-and-sandbox`（provider 行 `permissionMode`）是两个**不同**的字符串，不要混用。同样，Claude 的 `permissionMode`（provider 行直通）与 `routeApprovalMode`（路由运行时消费）是两根不同的轴。

第三个轴 `reasoningEffort`（单路 Tab 的 agent 卡片，per-provider）：Claude 已接通 SDK 的 `effort`（`low / medium / high / xhigh / max`）；Codex 尚未接通（app-server 是原生二进制，`thread/start` 的 effort 字段未验证）。真正的「目录模式」（查询各 agent 的 `supportedEffortLevels`）仍见 §12。

## 9. DSH 平台交互点

### Host 服务（经 `ctx.get`）

| 服务 | 用途 |
|---|---|
| `configEditor` | `edit(entry, () => next)` 写回 provider 行 |
| `settings` | `update('subagent-manager', …)` 写 volatile 段 |
| `llm` | `listProviders/listModels` 读目录；`registerAdapter` 挂 Codex / Claude Code 路由 |
| `agent.model` | `select()` / `current()` 切换与读取**会话级**模型选择（single/native 的落地）。不用 `sessionController.selectModel`：后者会顺带改写全局默认模型，污染其他会话 |
| `sessions` / `workingDirectory` | 解析会话工作目录 |
| `profileContext` | profile 目录（解析 CLI 入口、网关路径） |
| `storageDomain` | 会话模式 domain |
| `commands` | 注册 `/agents` |
| `hmr` | `executing` 判断是否要跳出热重载队列再写 |
| `logger` | reconcile/写回失败告警 |

### 注入钩子（`ctx.inject`）

- `['llm']`：注册 Codex 与 Claude Code 路由（`registerAdapter([...], adapter)`；Claude 失败仅告警，不阻断）。
- `['commands']`：注册 `/agents` 命令。

### 浏览器半边

- `inject: ['slots','locale','configForms','remote','remote.commands']`
- slots：`plugins.item`（Plugins 页卡片）、`main`（侧栏独立面板页）、`conversation.composer.dock`（会话模式开关）、`conversation.hero.options`（新会话默认模式 pill）、`sidebar.panellist`（侧栏图标）。
- locale 命名空间：`subagentManager`。
- 表单来源：`configForms.get('subagent-manager')`；dock 用 `remote.commands.execute(sessionId, line, [])` 执行 `/agents`。

## 10. 关键设计决策与取舍

1. **section 是「用户意图」，provider 行是「真相」**：双向对齐 + settle 窗口 + 失败重试，解决「改了但没生效」和「页面撒谎」两类问题。
2. **volatile 段作唯一写入通道**：浏览器不直接改 profile，所有编辑经 settings 段中转，由 host 半边落盘。
3. **no-op 写**：host 从不写「已经生效」的值，访问页面不产生冗余覆盖。
4. **会话模式不进会话日志**：它是 host 伴随状态，且模型绝不能读到；用独立 storage domain 承载。
5. **single 是结构保证**：走 LLM 缝模型路由，而非 prompt 让主模型「别回答」；`singleRoutes` 也因此只列「既是子智能体又是路由」的名字。
6. **常驻线程 + 转录指纹增量**：只提交新增消息以压 token；模型/工作目录/审批模式变化、turn 失败或 20 min 空闲都丢弃重建。
7. **无人值守审批一律 decline**：整轮跑在 Codex 进程内，DSH 审批够不着，`routeApprovalMode` 是唯一约束（两套权限配置的区别见 §8.7）。
8. **目录查询缓存 + 失败退避（10 min）**：避免登录损坏时每个 tick 都重生 CLI 进程。
9. **网关自动且 fail-safe**：缺 config/token、不可达、用户已声明 provider 时一律回退账号默认。
10. **协作模式的结构保证**（目标）：角色编排由 host 侧服务驱动，而非 prompt 约定，与 single 的「结构保证」同一哲学。

## 11. 已知限制

- 行是发现而非声明：无法从本页新增 provider。
- 手工改 `cordis.patch.yml` 要到下次启动才反映（section 在启动时从行刷新）。
- 写入跑在热重载队列外：profile 重载期间保存可能稍晚落地。
- 启用/禁用/删除 provider bundle 仍需去 Plugins 列表。
- 单路支持 Codex 与 Claude Code；转发仍是「拍平 + 角色标签 + 一句 preamble」（标签已为英文，不再是 locale 泄漏）。
- 思考强度在两条路由上都已接到 agent 调用，但**目录模式**（查询各 agent 可选档位）未做：档位来自 `efforts.js` 静态表，`client.js` 持一份浏览器侧副本（模块表加载方式无法 import 兄弟文件），`test/unit.test.js` 断言两者相等。
- `/tmp/codex-usage.log` 保留（合并写入，每 2 s 至多一次）；`/tmp/sm-mode.trace` 诊断输出已删除。

## 12. 未来演进

> 新增功能的设计与流程，先写进上面相应章节，再在本节登记并勾除。

按「模式语义定义」（§2）对齐后的待办，分两条线：

### 单路模式

- [ ] 转发改为结构化透传：把拍平的 prompt 换成 agent 原生的多轮输入（Codex `turn/start` 多 item、Claude SDK 多 user message），去掉角色标签与 preamble（§2.2 #1/#2）。已完成的中间步：角色标签与 preamble 改为英文，不再有 locale 泄漏。
- [x] 单路扩展到 Claude Code：`claude-route.js`（Agent SDK 会话续传）+ `render.js` 共享渲染（§2.2 #4，Claude Code 部分）。
- [x] 审批模式归到每个 agent（`providers[].routeApprovalMode`）+ 单路 Tab agent 卡片（§8.7）。
- [x] 单路 Tab 的默认模型/审批/思考强度按 agent 配置（`singleModel` / `routeApprovalMode` / `reasoningEffort`）；进入单路后可在模型选择器按会话切换模型（§8.4）。
- [ ] 单路扩展到 SmartWork（及其它可路由 agent）：各自实现「原生格式映射 + 会话续传 + 模型/effort 目录」适配（§2.2 #4）。
- [x] Claude 思考强度接通 SDK `effort`（`low / medium / high / xhigh / max`）。
- [x] 会话级切 effort：`/agents single <route> <model> <effort>` + mode 记录 `reasoningEffort` + route 读 `request.reasoningEffort`（Claude 生效）。
- [ ] 思考强度走目录模式：查询各 agent 可选 effort 档位并在 UI 列出（Claude `supportedEffortLevels` / Codex `model/list`），取代 `ROUTE_EFFORTS` 静态表（§2.2 #3）。

### 协作模式

- [ ] 定义角色配置 schema：决策者 / 工作者 / 检查者各指派哪个 agent/模型（§2.3 #1）。
- [ ] host 侧编排服务：驱动 `plan → work → check` 迭代闭环，含最大迭代上限与状态持久化（复用 storage domain 模式）（§2.3 #2/#3）。
- [ ] 会话级角色配置入口（新会话 pill / 会话内开关）（§2.3 #4）。
- [ ] （后续）工作流模板：预定义角色编排模板，供会话选择（§2.3 #4）。

## 附：版本与构建

- 包：`@local/dsh-subagent-manager`，`package.json` 版本 `0.10.2`；纯 JS，无构建、无依赖、无原生代码。
- 目标 DSH release：`0.2.2-rc.5`（即当前桌面壳 `@deepseek-ai/dsh-desktop` 的版本，已核实，不是笔误）。
- 最新 Git tag：`v0.8.1`；`package.json` 的 `0.10.2` 尚未打 tag。**发布前请对齐：`package.json` 版本号与 Git tag**（README 的 pin 示例已改为 `#v<tag>` 占位）。
- 部署方式：目录直拷或 Git 安装，见根目录 `README.md`。
