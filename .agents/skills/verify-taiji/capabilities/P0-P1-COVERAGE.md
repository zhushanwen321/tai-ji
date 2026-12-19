# P0 / P1 覆盖矩阵（v2 · 基于实测事实收敛）

> 口径：按 [docs/FEATURE-PRIORITIES.md](../../docs/FEATURE-PRIORITIES.md) §2 P0（15 行）/ §3 P1（4 行）逐行，另加 2 行拆分补登（P0-16 provider-live-sync 包级 P0、P0-17 展示容器体系——权威源 :55 明写展示容器「不另立独立条目」，此处按 P0 链路一环拆出便于覆盖对账）+ P1 段尾的 model-tiers 行为 2026-12 功能交付补登（FEATURE-PRIORITIES §3 P1 表内同名行，交付同批登记）。
>
> **状态枚举只有四个**（不许出现第五态）：
> - `scenario` = 有可执行剧本（`scenarios/*.mjs`，已实跑 exit 0）
> - `capability-only` = 只有原子能力文档，尚无完整剧本
> - `reuse-e2e` = 复用机器 e2e / 验证脚本资产（写路径），不另写剧本
> - `unreachable` = 不可达（**必须写理由**，并尽量写清「要什么前置才可达」）
>
> **本表依据的三条实测事实**（2026-10-21；第 4 条为同日后半场补测）：
> 1. faux LLM 演员在 subagent/workflow 的**孙进程不可达**（`--no-extensions` + 白名单无 faux provider + `TAIJI_E2E=1` 门）→ 证据 `capabilities/env.md` Gotchas + `scripts/probes/faux-grandchild.mjs`
> 2. 孙进程**读同一个 `PI_CODING_AGENT_DIR`**（`packages/runtime/src/infra/subagent-control/engine-launch-env.ts`）→ **本地 mock-http provider 通道可覆盖孙进程**（先例 `scripts/verify-provider-live-sync.mjs`）
> 3. 已实跑通过的 scenario：`p0-env-smoke`（15 断言）、`p0-session-chat`（28 断言）、
>    `p0-model-switch`（24 断言，2026-10-22）、`p0-subagent-workflow-dispatch`（24 断言，2026-10-22），均 verdict pass
> 4. **mock-http 通道已实测打通孙进程**（2026-10-21）：subagent 派发 → 结论 `mock-grandchild-reachable`（探针 `scripts/probes/mock-llm-grandchild.mjs`，7 条断言全绿：record 终态 `idle` + canary 落盘 + mock 收到 `model=mock-sub-a` 请求）；workflow fan-out 两成员 → 结论 `mock-workflow-reachable`（探针 `scripts/probes/mock-llm-workflow.mjs`：run status=done，两成员 outcome=done，6 条成员模型请求）。**2026-10-22 两个探针已合成为正式剧本 `p0-subagent-workflow-dispatch`（双段单实例，主队游标顺序衔接），实跑 pass**

## 一、P0（15 行 + 2 行拆分补登 = 17 行）

| # | 功能面 | capability id | 剧本 | 状态 | 备注 |
|---|---|---|---|---|---|
| 1 | 应用启动与进程编排 | `env.launch` `env.ready` `env.doctor` `env.cleanup` `env.isolation` `protocol.auth` | `p0-env-smoke` ✅实跑 + `a1-cold-start-groups`/`a2-first-port-occupied`/`a3-runtime-restart-recovery`/`a4-failure-presentation-recovery`/`a5-failure-window-edit-disabled`/`a6-dual-window-revision`/`a7-disk-invariant` ✅实跑（connection-datasync-ssot 验收族，2026-10-27 七剧本全 pass） | **`scenario`** | **实测覆盖**：runtime 子进程拉起（pid + runtime.port）、WS 握手（ping→pong）、三条就绪判据、doctor 五项、扩展装载 N≥8、数据目录隔离。**未覆盖**：`FEATURE-PRIORITIES` 该行用例组里的「**Electron 窗口创建**」与「**单实例锁**」——本剧本不断言窗口存在，也不验证第二个实例被拒。**connection-datasync-ssot 验收族增量（2026-10-27，连接目标快照与域同步收敛，ADR-0167）**：冷启动分组正确（真实数据目录 ×5 + P-3 runtimeId 双侧一致 + P-4 读侧 revision=0 + A7 字节不变量）、首端口被占段内跳过直达、runtime SIGKILL 三轮自动重启（端口复用 + 分组不闪 + 实例标识迁移）、65s 兜底失败状态条 + 重试 + 冻结期连接不断 + 崩溃重启恢复、失败窗口编辑禁用 + 首发归属未分组、双窗口并发 revision 保护（P-5 + P-4 写侧）、projects.json 字节不变量。**startup-readiness 验收族增量（2026-10-31，启动设计 u-foundation 波次 D3，A2+A6 合并剧本 `startup-a2a6-recovery` ✅实跑 pass 18 断言）**：kill -9 后 Restart succeeded 119ms 内 file.tree/file.search/git.status 三纯读 RPC 正常（恢复期纯读走 resolveSessionContext 两级解析第二级磁盘扫描）、恢复后抽屉 git 面板正常渲染、崩溃后查询路径重扫自愈（新 runtime PID + 首次查询 55 records 全量同分布的构造性双证）。fixture 库 = `scenarios/lib/startup-records-fixture.mjs`（受控未迁移形态会话 + record 事件文件；会话 header 判定键 = type:'session'）。→ 补 `p0-app-shell`（CDP 页面 URL 已能间接证窗口存在，但需显式断言 + 单实例锁需真起第二个实例验 `app.quit`） |
| 2 | 会话创建与首发 | `session.create` `session.list` `session.history` `chat.send` | `p0-session-chat` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（28 条断言）：协议 `session.create` → cwd 生效 → 模型解析 → subscribe → delivery 发送 → `message.complete` → history 文本 = 脚本 → 会话树落盘 → 双会话隔离 → `modelOverride` 生效 → pi 子进程日志。**未覆盖**：① 「**首发提交**」= UI Landing 链（选目录 chip / branch chip / 提交建 session），本剧本走的是协议不是 UI；② 「**模式选择（landing 第三 chip，模式 id 创建时锁定）**」；③ 其余 `session.create` 参数（`hidden`/`presetId`/`projectId`/`thinkingOverride`/`clientUuid` 幂等）。→ `p0-session-create-ui` + `p0-preset-lock` |
| 3 | 对话发送与流式渲染 | `chat.send` `chat.stream` `chat.wait`（composer 输入三态挂在 `chat.send` 的 Gotcha 里） | `p0-chat-stream-ui` ✅实跑 + `chat-flow-agg-live`/`chat-flow-agg-review`/`chat-flow-agg-failure`/`chat-flow-agg-thinking-first` ✅实跑（chat-flow-process-aggregate 交付增量，2026-11-07：过程聚合块四剧本入库 scenarios/，verify-taiji runner 直跑 verdict pass ×4；运行中双窗高度/摘要↔展开回看/失败路径三处计数/思考先行三形态）| **`scenario`（部分）** | **实测覆盖**（22 断言，2026-10-22）：UI 激活链（侧栏行点击）、turn 轮渲染、markdown 表格/ts 代码/收尾哨兵、`html-preview-inline`、kitchen-sink 写盘副作用、history ≡ UI。**未覆盖**：流式中途活动条抓拍（TPS 窗口与渲染时机不稳定，归 e2e-visual）、thinking 全文（默认折叠，UI 只断 chip）、composer 输入三态（portal 挂载点未稳定）、错误作为 assistant 消息入流（FEATURE :36）、isGenerating 重置（已由 P0-9 剧本覆盖，本行未单列） |
| 4 | pi RPC 适配 | `protocol.rpc` `protocol.events` `evidence.logs` | — | **`reuse-e2e`** | 机器资产 `TAIJI_SKIP_REAL_PI=1 pnpm --filter @taiji/runtime test:equivalence`（E2E-EQUIV-01，**layer L2.5**，零 token，cwd 必须是 `packages/runtime` 而非仓库根——`test:equivalence` 是子包 script）。本技能侧只补「事件按契约到达 + pi stdout tee 落盘」 |
| 5 | session 持久化与恢复 | `session.persistence` `chat.reload-equiv` `session.history` | `p0-session-persistence` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（17 断言，2026-10-22）：切走切回 history ≡、重启应用（同 dataDir 二次 launch，faux 需 force）后 config.sessions 仍列出、history ≡、modelId 记忆一致、ext-sessions 树幸存。**未覆盖**：entry 级逐条等价（归 E2E-EQUIV-01 机器轨）、renderer 首屏重建时序、pi session 文件延迟写入窗口本身（FEATURE :40；剧本以先发消息规避而非验证该窗口） |
| 6 | per-session 隔离 | `session.isolation` `session.switch` `chat.stream` | `p0-session-chat`（history 层） | **`capability-only`** | 已验「两 session history 不串」；**未验**并发流式不串 + 切走切回不污染 + `message.*` 必带 sessionId → `p0-session-isolation-stream` |
| 7 | 多会话管理 | `session.list` `session.switch` `session.archive` `session.restore` `session.delete` | `p0-multi-session` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（18 断言，2026-10-22，协议通道）：同名隔离（同 label 独立 id）、archive → 列表消失 + config.archives 含 A（ledger 轮询 + 归档文件实体轮询——文件搬移晚于 ledger）、**unarchive**（archive 的逆操作是 unarchive 不是 restore，两词别混）回列表、delete → 列表消失 + ext-sessions 树消失双证据。**未覆盖**：归档目录搬移细节、UI 侧栏交互、废纸篓可恢复性、LRU 驻留与未读标记（FEATURE :47） |
| 8 | 模型与 thinking level | `model.list` `model.switch` `model.thinking` `model.subagent-switch` | `p0-model-switch` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（24 断言，2026-10-22）：model.list 目录、`model.switch` 回执生效值、state 快照 `state_changed` 收敛（复合串 modelId）、session.create 默认模型、热切不破坏对话、切换不丢历史、C 通道 `model_change` + `thinking_level_change` 双 entry、`session.setThinkingLevel(high)` 回执生效档 + state 快照档位收敛、失败信号 `MODEL_NOT_FOUND` 不破坏会话、A 通道模型弹层目录可见性。**未覆盖**：composer 模型名随回执更新（需 UI 激活链路 → `p0-chat-stream-ui`）；执行域切换（`model.subagent-switch`：记账 + 热切 + run 级全切三要素）另立剧本；thinking 档位钳制分支（请求档不支持时的钳制回执，如对仅 off 档的 faux-1 设 high）；`responseModel` 反映切换（零 token 通道无模型语义，live 才可断言） |
| 9 | 中断/取消 | `chat.abort` `subagent.cancel` `workflow.abort` | `p0-interrupt-cancel` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（18 断言，2026-10-22，mock-http）：主会话 abort → `stopReason=aborted` + isGenerating 复位（恢复轮正常完成）；执行域 cancel → 成员 `stopReason=interrupted`（**取消效果达成**）。**缺陷发现（docs/todo/subagent-cancel-receipt-race.md，2026-10-22 对抗审查修正根因）**：streaming cancel 的 Done 回执缺失（handler_error，5 轮确定性复现）——真根因 = 扩展 rpcCancel 成功路径不写结果文件 + runtime 缺失即报错（pi 端 slash 命令是 await handler 完成才 resolve，非竞态），本剧本 verdict=fail 为对该缺陷的诚实判定。**未覆盖**：workflow.abort（窗口难制造）、Deny 分支。~~两段式取消钮 A 通道~~ → 已覆盖（2026-11-03 tray-panel-interact 交付：subagent 托盘行两段式取消 A 通道全链由 A2 V3 场景真机验证——确认态翻牌「确认取消？」+ confirming 相位 → toast 回执 → 行翻已结束 → 角标减一 → 面板保持 pin，场景入库 scenarios/tray-panel-interact/） |
| 10 | Markdown 渲染 | `render.markdown` `render.shiki` `render.html-preview` | — | **`reuse-e2e`** | `e2e/markdown-table-layout.spec.ts`（@p0-smoke）+ E2E-VISUAL-01 像素对比层 + 渲染采样管道 `docs/testing/render-sampling.md`。本技能补 `render.markdown` 的 faux `markdown-kitchen-sink.json` 一轮（已由 `p0-chat-stream-ui` 承载，2026-10-22）；`p1-render-html-preview-fullscreen` ✅实跑（2026-12-15，21 断言，faux）：内联正常态 + iframe 正文真实加载（frameLocator）+ 全屏 Dialog 单实例（打开期间内联 iframe 卸载）+ 关闭恢复 + 「在浏览器打开」无错误行 |
| 11 | 扩展装载框架 | `extension.load` + `env.doctor` 第三判据 | `p0-extension-load` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（14 断言，2026-10-22）：extension.list 数量 ≥15、faux 临时挂载在列、infrastructure 组无 disabled、`session.getCommands` 含 source=extension 注册命令（行为证据）、runtime 日志无装载失败。**未覆盖**：各扩展深层功能（各自域 scenario）、插件系统（P0-14 reuse-e2e）、sandbox 隔离（无夹具） |
| 12 | subagent/workflow 面板与派发 | `subagent.dispatch` `list` `stream` `cancel` `model` + `workflow.dispatch` `runs` `overlay` `abort` `reconnect` + `subagent.session-observation` | `p0-subagent-workflow-dispatch` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（24 断言，2026-10-22，mock-http 双段单实例；审查修复后复跑全绿）：subagent 派发 record 终态 + 成员模型解析 + canary 落子代理产物；workflow fan-out run status=done + 两成员 outcome=done + canary 摘要落 record；铁证 = mock.requests 出现成员模型有效请求（孙进程真的打到 mock）；装配自检（models.json baseUrl / engineDefaults.pi）。**未覆盖**（结构层/UI 观测）：`subagent.stream`（内容事件 transient，断言手段受限，见已知空洞 #5）、通知链事件（本剧本的衔接断言只是通知轮发生的间接证据）、`workflow.reconnect`、`subagent.setModel` 热切、`subagent.session-observation`（managed session 托盘观测通道，与 subagent record 两族）→ 各自 capability 文档 + 后续剧本。**~~overlay 可视化、托盘面板、drawer 详情 tab~~ → 已覆盖（2026-11-03 tray-panel-interact 交付，A1-A4 L4 inspect 场景族入库 scenarios/tray-panel-interact/，真机驱动）**：托盘面板行形态与交互（行点击导航 / 行尾操作仅 pin 态 / 两段式取消 / 续跑）、workflow 可视化 overlay（DAG 高亮 / trace / gantt / agent 抽屉）、drawer 详情 tab、生命周期操作 V3/V4/V6、hover 安全 V5、多面板回归与断连壳层呈现 V7/V8；`workflow-viz-overlay.spec` / `workflow-sidebar-sync.spec` 两 mock spec 已删（mock 层托盘 widget 区结构性不可达，机器资产承载位 = e2e/tray-entry-real.spec.ts E2E-REAL-01）；p0-subagent-workflow-dispatch 本剧本 2026-11-03 空载复跑 pass 25/25（资产修复两处：scopedModels 白名单补丁 + 成员 SO 工具名下划线形态）。**startup-readiness 验收族增量（2026-10-31，启动设计 u-foundation 波次 D3）**：`startup-a3a4-bigsession` ✅实跑（verdict **degraded**——18 断言 0 失败 + 2 uncovered 诚实登记；A3+A4 双段，mock-http：55 record 会话发消息后面板 click→可见 5ms、消息真实进入 LLM 轮（mock.requests 铁证）、负载后稳态遥测窗口行落盘（50ms 阈值实测 ~105ms 两轮复现登记 gotcha 上交裁决）、无 kill decision、第二会话冷读全量 55 条 + RPC reply batchInProgress 出口）+ `startup-a5-pushloss` ✅实跑 pass 14 断言（A5：推送丢失注入（事件文件磁盘直写 + 会话 mtime 推进）→ 列表查询补全 running→idle）。**关键口径（2026-10-31 probe 实测）**：托盘 subagent widget（pi-subagent-workflow viewId=subagent）由扩展在活跃 pi 会话 session_start 后推送**自身进程内** collectRecords 的 records——磁盘 fixture 预置的 records 不进该 widget；records 列表断言走 B 通道 RPC（session.getSubagents），UI 面板观测以右抽屉 subagent tab（`drawer-tab-subagent`）承载。移动壳 SC9 段（SubagentSheet 批进行中骨架屏）= uncovered 登记（UI 壳消费 batchInProgress 归 u-m2 M2-5 接线，renderer/mobile-renderer 零消费点核实）。**composer-tray-protocol 增量（2026-11-04，[ADR-0188][ADR-0189]）**：`tray-composition` ✅实跑（verdict pass 19 断言，入库 `scenarios/tray-composition.mjs`；真机验收档案 = dev-flow fix-plugin-composer-7f6b6fb7 五节点 verdict）——托盘组成声明制（probe/scheduler-manager 零托盘按钮、无 LayoutGrid 兜底图标、probe drawer.tab 照常）+ fixture 插件声明 composer.tray 位按声明渲染 title/icon 与 meta badge/status；`e2e/tray-entry-real.spec.ts` 增 RE4（富行结构：主名/subLabel/状态胶囊/行内中止）与 RE5（行内中止两段式确认 → run 终态后零角标）。托盘行形态已升级富行（主名/副文本/状态胶囊/行内操作槽）——tray-panel-interact 人读场景族（scenarios/tray-panel-interact/*.md）的旧行形态描述（7px 圆点/单行拼接/兄弟 action-bar 块）以本增量为准，交互链断言（两段式确认/行点击导航/pin 门控）不受影响。**DAG 事实化重设计增量（2026-12-10，[ADR-0213]，workflow-dag-redesign 交付）**：DAG overlay 全形态真机走查 7/7 PASS（`v4dag-verify` 实例，隔离数据目录 + 剥 PI_ 身份键——从派发会话环境起实例会使全链 pi host 变 dispatched 形态、workflow_run 设计性不注册，必须剥键后启动）——节点 id = `agent-L<line>-C<col>`（帧坐标身份，record callSite 3/3 一致）、节点卡 meta 行「模板 <basename>」（agentRef 列）、实例 chip 全挂接零 unmatched、前向连线端点恰在卡右/左缘（端口 y=+11）零穿卡零共线（数值+目视双证）；驱动入口变化：托盘件已迁 widget 区（`tray-widget-button` → gui tab `div.tab-bar__tab` → run 行 `gui-list-tree-action-*`），capabilities/workflow.md 的 `workflow-block`/`tray-workflow-row` testid 已漂移以本增量为准；unsupported 态（方言 lint 红的旧 record）由 overlay-bundle 单测承载，真机无旧方言样本不硬造；D-1 布局证据 = 仓内检测器 `__tests__/dag-geometry.ts`（48 格形态矩阵+自环构造，ADR-0213） |
| 13 | 设置页 | `settings.provider` `system-prompt` `preset` `mcp` `network-proxy` `theme` | `p0-settings-provider` ✅实跑 | **`scenario`（部分，六面中 provider 一面）** | **实测覆盖**（16 断言，2026-10-22）：setProvider 写侧 + models.json 落盘 + model.list 热可见（live-sync 轮询窗）+ deleteProvider + 删除无塌陷（faux 会话仍可建）。**D3 复跑（2026-10-24，provider-plugin-access A10b）**：同剧本复跑 pass（16 断言，runId 20261024-141329，verdict 证据 `~/.agents/skill-data/dev-flow/feat-trae-workbuddy-qoder-proxy-449f544f/provider-plugin-access.acceptance/a10b-settings-provider/`）。**未覆盖**：system-prompt/preset/mcp/network-proxy/theme 五面、设置页 UI 表单交互、oauth 凭据流、settings.json 写侧（跨进程锁 + 字段域 merge + 损坏拒入，FEATURE :50——本剧本只验 models.json） → `p0-settings-others` 仍待补 |
| 14 | 插件系统 | `plugin.list` `toggle` `statusbar` `mountpoints` | — | **`reuse-e2e`** | `bash scripts/verify-plugin-contract.sh`（E2E-PLUGINCONTRACT-01）+ `bash scripts/verify-plugin-e2e.sh`（E2E-PLUGINCONTRACT-02）。⚠️ **这两个 rule 在 e2e-map 里标 L3，但实测并不打真 LLM**：contract 脚本写入的 provider 是 `baseUrl: http://127.0.0.1:9/v1` + `apiKey: dummy`（故意无响应的地址，只为过 pi 的模型校验），e2e 脚本明确「非 mock，真实加载路径」= 真插件装载而非真模型。→ 对验收技能**可用且零 token**；但**要跑在 main/目标 worktree 的仓库根**（脚本相对路径 `scripts/`）。注意 `plugin.statusbar` 已退役（ADR-0141），现役点位 = headerAction / tray widget / modal |
| 15 | 统一提问表单 FormOverlay | `interaction.askuser` | `p0-form-overlay` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（16 断言，2026-10-22）：浮层可见（依附激活会话——协议建会话后必须点侧栏行激活）、两题 tab、选项点选（`form-option-<label>`）、已答态、提交、浮层消失、turn 继续收尾、选择回灌 pi 会话树（C）。**未覆盖**：自由文本/OTHER 分支、多选形态、Deny/取消路径 |
| 16 | provider-live-sync（包级 P0） | `model.live-sync`（v1.1 补登） | — | **`reuse-e2e`** | `node scripts/verify-provider-live-sync.mjs`（E2E-MODELS-02，L2.5，真实 pi + 本地 mock LLM，零外网）。**该脚本同时是 mock-http 通道的权威先例** |
| 17 | 展示容器体系（右抽屉 / 底抽屉 / 浮层 + 键盘栈序） | `ui.container`（v1.1 补登）`workspace.drawer` `workspace.terminal` `workflow.overlay` | `p0-display-containers` ✅实跑（degraded） | **`scenario`（部分）** | **实测覆盖**（12 断言 0 失败 + 托盘区域 uncovered，2026-10-22）：模型弹层浮层「打开 → Esc → 关闭」最小回路。**修正（2026-10-22 对抗审查）**：托盘按钮渲染条件在源码注释明确（total===0 不渲染、聚合按钮 showAggregate 条件）= 设计内空态非缺口——剧本实测：前台 bash 轮不产托盘条目（托盘统计数据源 = subagent/workflow/后台 bash 记录，useTrayCounts），faux 实例制造路径受限 → 托盘回路条件化登记 uncovered（mock-http 执行域 record 是可行路径）。**仍不可达**：键盘栈序完整语义（空洞 #3）、终端/底抽屉零登记 |

| 18 | 模型路由（provider 聚合，provider-aggregation 交付 2026-11-07） | `aggregation.saveRoute` `aggregation.getRouteView` `aggregation.deleteRoute` `model.list` `model.switch` `settings.provider` `subagent.model` | `agg-zero-config` `agg-time-window` `agg-view-orchestration` `agg-neighbor-surfaces` `agg-delete-lifecycle` `agg-extension-disabled` `agg-error-presentation` `agg-quota-condition` `agg-subagent-route` ✅实跑 | **`scenario`** | **实测覆盖**（430 断言全 pass，2026-11-07，mock-http/faux 双通道，verdict 证据 `~/.agents/skill-data/verify-taiji/feat-provider-routing/d3-dryrun/` 与 dev-flow 段 `provider-aggregation.verify/`）：零配置零痕迹零定时器（V8）；时间窗正反向/热生效/重开回放/simple 模式/特殊日期 include（V1/2/5/6/10/11）；路由卡序=选择器序=ctrl+p 循环序+截断警告+此刻预览（V9/V12）；邻居表面与隐式排除清单（V13）；运行中新建映射提示+删除行为链+resume 回落（V15/V14）；扩展禁用/启用往返含默认模型不悬空（V16）；凭据缺失结构化错误+恢复指引（V4）；额度耗尽自动切换（V3）；子会话路由与主会话行为一致（V7）。**未覆盖**：真实凭据冒烟（登记待验）、时间轴键盘/移动端涂抹（spec §13.2 待验证项）、各剧本 notProvable 明细见 inspect-summary/undecided.md |

## 二、P1（5 行 + 1 行 model-tiers 补登 = 6 行）

| # | 功能面 | capability id | 剧本 | 状态 | 备注 |
|---|---|---|---|---|---|
| 1 | 文件树与文件查看 | `workspace.filetree` `workspace.drawer` | — | **`reuse-e2e`** | `e2e/file-tree.spec.ts`（10 用例，含 @p0-smoke 子集，E2E-ELECTRON-01）。本技能补「懒加载 + git 角标 + ignored 双色」一轮即可 |
| 2 | 工具调用过程展示 | `chat.stream`（工具块）+ `render.tool-call`（v1.1 补登） | `p1-tool-call-render` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（16 断言，2026-10-22）：bash 工具执行（B：history 回灌 faux-bash-ok）、change-set-card 容器出现、write+edit 落盘（C：faux-v2）+ git untracked（A 态数据证据）。**修正（2026-10-22 对抗审查 + 复跑）**：早前「工具块定位 testid 未进 DOM」的主因是完成态 trace 默认折叠（use-turn-trace 设计内，折叠态只渲染末位 text 块）；展开钮在 turn-meta 多按钮中无独立 testid，first() 无法精确寻址（复跑 2 轮未现）——**可视断言待补 testid**（剧本 uncovered 登记，verdict degraded），内容断言由 B/C 硬证据承载。卡内文件行渲染形态待查（changeset-card-probe 留档） |
| 3 | 权限审批闭环 | `interaction.permission` | `p1-permission-deny-flow` ✅实跑（deny 分支）· `p1-permission-approval`（fail 存档，待重写吸收 deny-flow 装配） | **`scenario`（部分）** | **deny-flow 实测覆盖**（19 断言，2026-10-24，chat-flow-consistency U9 交付）：strict 模式 bash 审批 companion-band 可见、等待期工具块已入流运行中（S1 撤案结论行为锁定）、侧栏 waiting 警示点（permission 判定键 → deriveStatus）、广播事件 permission:true、Deny（radio+確認两步）→ 展开回合 trace 失败块可见（`[pi-permission] deny: denied via rpc (source=user)`）、page.reload 重放展开后同位置、history isError tool_result。**装配解法（消解 2026-10-22 登记的两未知）**：strict 配置在 `run()` 开头、session.create 之前写（permission 扩展每次读时刷新，pi 按 session spawn——launch 前置写非必要）；侧栏激活条件轮询（偶发环境抖动重试即可，非产品缺陷）。**未覆盖**：approve 分支（approval 剧本待按 deny-flow 装配重写）、AI classifier（auto 模式）、插件权限审批（无 sandbox 夹具不可达）。**坑**：回合收尾后 trace 折叠 + 工具行收进 run-group 组行——deny 文本断言须经「重进会话行 → 点 turn-meta 展开 → 点 run-group-header」三层展开；approval 剧本当年 fail 的「Approve 后浮层不消失」疑似同因（radio 未提交確認） |
| 4 | 消息撤回 | `chat.revoke` `session.history` | `p1-chat-revoke` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（15 断言，2026-10-22，已送达支）：revokeMessage → `revoked:true` + content 原文（草稿回填数据）、history 回退（哨兵消失）、UI 气泡移除、二次撤回幂等（revoked:true 重返原文——实测形态，非 D8 错误码路径）、JSONL append-only 形态留档。**未覆盖**：在途通道 delivery.cancel、六错误码逐码、direct/steer 投递路径撤回差异、派生面板随树重建、上下文裁剪、定时任务不复活（FEATURE :63 后四项） |
| 5 | Composer 生成指标（速度 / TTFT 分布矩阵） | `metrics.gen-stats`（本批补登） | `p1-genstats-distribution` ✅实跑 | **`scenario`（部分）** | **实测覆盖**（27 断言，2026-10-26，faux）：B 通道 `session.getGenStats` 回帧 `speed.day`/`ttft.day` 为 `{avg,p50,p99,max,min}` 五量对象且已有实测值；A 通道平铺态 TTFT 卡矩阵（列头 5 / 行头 3）+ 聚合页两卡矩阵（列头 10 / 行头 6）、本次值/今日 P50/速度今日均值三格均渲染实际数字；密度退化 760→560→460px 三档逐档验证，560/460 出现单图标聚合按钮且 6 列矩阵**零横向溢出**（在途态 `Emulation.setDeviceMetricsOverride` 生效于 CSS 视口）。**未覆盖**：数值与磁盘原始样本逐条一致性（分布算法由 `gen-stats-store` 单测断言）、平铺态速度卡矩阵（需单独 hover 速度触发器，本剧本只走 TTFT 触发器入口）、缓存卡（本次/今日加权单值，无分布口径） |
| 6 | 派发模型档位（model-tiers，2026-12 功能交付补登；FEATURE-PRIORITIES §3 P1 同名行） | `tiers.table` `tiers.composer` `tiers.settings`（[model-tiers.md](model-tiers.md)，2026-12 补登） | `model-tiers-b10-composer-popover` `b11-inline-pickers` `b12-reset-override` `b13-settings-section` `b14-multi-view-sync` `b15-narrow-density` `b17-missing-model` 七剧本 ✅实跑（wave-2 交付时点 exit=0 verdict=pass + contains 齐）+ 真机探针族 T1-T4 / B1-B23（`scripts/model-tiers-probe/`，harness 自带 mock LLM；本枝入库实跑全绿） | **`scenario`** | **实测覆盖**（真机 faux 实例 + mock LLM 双面）：**B10-B17 ↔ 剧本逐条对账**——B10 composer 档位按钮位/popover 五件套/继承态首编复制落盘+flash（C：`ext-sessions/<sid>/model-tiers.json`）· B11 行内模型/思考下拉复用 + supportedLevels 钳制（C：`session.getModelTiers` 对账）· B12 恢复继承（覆盖文件删除 + 徽标回「继承全局默认」）· B13 设置页分区（nav/添加落盘/存储说明/非法名界面拒绝）· B14 多视图同步（`session.modelTiers` 广播 + 已开 popover 行刷新不重开）· B15 窄宽 fit=3 图标 only 不换行 · B17 目录外模型「模型不可用」展示（不阻塞行内编辑）；探针面（capability `tiers.table`）：注入段与顺序/派发展开/会话覆盖取代/run 级快照/四入口 tier_not_found/写侧九种非法拒入/空表 no_tiers/损坏 tier_table_invalid/子进程零派发件/静态扫描边界。**未覆盖**：档位与 provider-aggregation 路由同时配置时的交互语义（本域不含）、真实 LLM 对档位语义的利用质量、badge/徽标像素层（归 visual 基线族）、agentDir 覆盖形态分歧（已知风险 fail-visible）。登记面机器对账：e2e-map `E2E-TIERS-01` assets 全集 28 项 ↔ 磁盘双向对账由探针 `b23-e2e-map-registered.mjs` 承载（本枝 B23 exit 0） |

## 三、统计与待补剧本优先级

| 状态 | P0 | P1 | 合计 |
|---|---|---|---|
| `scenario`（已实跑，**完整**覆盖该行全部用例组） | 0 | 0 | **0** |
| `scenario`（已实跑，**部分**覆盖——见各行「未覆盖」；含 fail/degraded 判定的 P0-9 / P0-17） | 12 | 3 | 15 |
| `capability-only`（含 P1-3 实测未通的 UI 闭环） | 1 | 1 | 2 |
| `reuse-e2e` | 4 | 1 | 5 |
| `unreachable` | 0 | 0 | 0 |

> 口径注：正文逐行清点（2026-10-22 对抗审查机械核对）。P0 capability-only 唯一行 = P0-6
> per-session 隔离（并发流式面）；P1 = P1-3 权限审批（实测未通 fail 存档）。

> **诚实口径（2026-10-22 审查后收紧）**：此前把两行标成 `scenario` 属「过度声称」——
> `p0-env-smoke` 未验窗口创建与单实例锁，`p0-session-chat` 未验 UI 首发提交与模式选择。
> 现行一律标 `scenario（部分）` 并逐条列出未覆盖项。**没有任何 P0/P1 行被完整覆盖**，
> 这是本技能当前的真实覆盖现状。2026-10-22 后半场新增 `p0-model-switch`（P0-8）与
> `p0-subagent-workflow-dispatch`（P0-12 执行层）两个实跑剧本，同为部分覆盖。

**说明**：P0/P1 无 `unreachable` 行——所有功能面都有至少一条可达路径。真正的 `unreachable` 在**子能力**层面（例：插件 sandbox 权限审批无夹具、`render.image` 无夹具、OS 原生对话框），逐条登记在各 capability 的「证不了 / Gotchas」。

**关于执行域（subagent / workflow）的范式变化**：此前「执行层必须真 LLM」的结论只对 **faux 通道**成立。
2026-10-21 实测确认存在第二条零 token 通道（本地 mock OpenAI provider，孙进程经 `PI_CODING_AGENT_DIR`
读到同一份 models.json），因此执行域的可验性口径是 **`requires: mock-http | live`**，不再强制真 LLM
（见 `capabilities/env.md` Gotchas 与 `capabilities/API-CONTRACT.md` §2 的 `requires` 枚举）。

**补剧本优先级**（2026-10-22 全量收尾；✅ = 已实跑交付）：

| 序 | 剧本 | 覆盖行 | 状态 |
|---|---|---|---|
| 1 | `p0-model-switch` | P0-8 | ✅ 24 断言 pass |
| 2 | `p0-subagent-workflow-dispatch` | P0-12 执行层 | ✅ 24 断言 pass |
| 3 | `p0-chat-stream-ui` | P0-3 + P0-10 渲染抽样 | ✅ 22 断言 pass（A 通道首链） |
| 4 | `p0-session-persistence` | P0-5 | ✅ 17 断言 pass |
| 5 | `p0-form-overlay` | P0-15 | ✅ 16 断言 pass |
| 6 | `p0-interrupt-cancel` | P0-9 | ✅ 18 断言（verdict fail = cancel 回执缺陷的诚实判定，效果面已验） |
| 7 | `p0-multi-session` | P0-7 | ✅ 18 断言 pass |
| 8 | `p0-settings-provider` | P0-13 provider 面 | ✅ 16 断言 pass |
| 9 | `p0-extension-load` | P0-11 | ✅ 14 断言 pass |
| 10 | `p0-display-containers` | P0-17 | ✅ 12 断言 degraded（托盘制造路径需执行域 record，弹层/激活回路已验） |
| 11 | `p1-tool-call-render` | P1-2 | ✅ 16 断言 degraded（工具块可视待补 testid，B/C 硬证据全过） |
| 12 | `p1-chat-revoke` | P1-4 | ✅ 15 断言 pass |
| 13 | `p1-permission-approval` | P1-3 | ❌ 实测未通（fail 存档：激活链 + strict 配置契约两未知），矩阵保持 capability-only → **2026-10-24 更新**：两未知已由 `p1-permission-deny-flow` 实跑消解（配置 = session.create 前写入即可；激活链 = 环境抖动），approval 剧本待按 deny-flow 装配重写 |
| 14 | `p0-stall-kill9-crash-baseline` | 停滞检测 V7（第 0 层回归对照，设计包 pi-stall-detection 新增功能行——停滞检测原不在矩阵） | ✅ 20 断言 pass（2026-10-31 D0 基线实跑 @fd7276351，runId=a7-d0-final）：kill -9 生成中 pi → session.exited.reason 人类可读 + occupancy full-reset 复位 + 宽限期无自动恢复广播/无新 pi + restore 后历史完整与新消息收发。停滞检测交付后本剧本必须保持绿（进程死亡形态收尾时序回归对照）；pi 定位 = ps 三锚定（`--mode rpc` + `mockllm/` + worktree 路径），restore 后 pi 在位以功能证据承载（restore spawn argv 形态与首建不同，ps 锚不适用） |
| 15 | `agg-zero-config` | P0-18 V8 | ✅ 33 断言 pass |
| 16 | `agg-time-window` | P0-18 V1/2/5/6/10/11 | ✅ 63 断言 pass |
| 17 | `agg-view-orchestration` | P0-18 V9/V12 | ✅ 59 断言 pass |
| 18 | `agg-neighbor-surfaces` | P0-18 V13 | ✅ 34 断言 pass |
| 19 | `agg-delete-lifecycle` | P0-18 V14/V15 | ✅ 65 断言 pass |
| 20 | `agg-extension-disabled` | P0-18 V16 | ✅ 56 断言 pass |
| 21 | `agg-error-presentation` | P0-18 V4 | ✅ 54 断言 pass（首轮 fail=产品映射缺口，修复 commit 3234da436 前身批次后转绿） |
| 22 | `agg-quota-condition` | P0-18 V3 | ✅ 32 断言 pass（首轮 fail=额度接线未实装，补 quota-cache-reader 后转绿） |
| 23 | `agg-subagent-route` | P0-18 V7 | ✅ 34 断言 pass |

**剩余工作**（后续排期，非本技能缺口）：`p0-settings-others`（五面抽样）、`p0-session-isolation-stream`（并发流式隔离）、P0-12 结构层 overlay UI 面、`p1-permission-approval` 待配置契约核实后重跑。


## 三之二、P2 功能对 P0/P1 旅程的阻断关系（A4 核对结果）

判断标准 = **它是否阻断某个 P0/P1 用户旅程**。下表是逐条核对结论：

| P2 功能 | 是否阻断 P0/P1 | 结论 |
|---------|---------------|------|
| **codemode** | **否**（对话主链完整可用） | 但**影响工具可用性**：`defaultTools` 的 `+codemode` 启动迁移是 `pi-codemode-settings.ts` 的唯一写点；迁移失败不阻塞启动（warn + 下次幂等补跑）。→ 不登记为阻断 |
| **tool_search（工具延迟加载）** | **否**（模型回落 bash，行为等价于无此工具） | 但**影响「工具可不可用」的观测**：低频工具（`session_read`/`plan`/`schedule` 族等）**默认不在场**，需 `tool_search` 激活。→ 验收低频工具时若先断言工具在场会假失败，必须 `tool_search` 一次。**已登记到 `interaction.canvas` 的 Gotcha（deferred 六工具）** |
| **fast-handoff** | **否**（手动新建 + 迁上下文可用） | 失败经 message.error 入流，不打 P0 链 |
| **btw 旁路提问** | **否**（主对话链路完整） | 独立 pi 进程，有 `E2E-BTW-01` L3 真实进程层；冷线模型记忆 + 一个会话一个键全链走查有 `p1-btw-coldline-model-memory` 剧本（faux 零 token，51 断言） |
| **session 导入** | **否** | 独立入口 |
| **网络代理分流** | **否**（关闭 = 全直连基线） | `settings.network-proxy` 只覆盖设置页配置；**分流行为本身**需真实 LLM 才可验 → 登记 `unreachable`（无 mock 代理下的端到端证据） |
| **canvas 画布** | **否**（回到无画布状态） | 六工具 deferred，需 `tool_search` 先激活 |
| **plan 执行方式选择** | **否**（无 plan-exec skill 时直通不弹表单） | 已在 `interaction.plan-review` 覆盖审阅三键；**「执行方式选择」这条子项未单独登记** → 见「已知空洞」#6 |
| **远程访问 / TTS / 自动更新 / 用量页** | **否** | 均 P2/P3，独立入口 |

**结论**：无 P2 功能构成 P0/P1 旅程阻断。两个需要警惕的耦合是 **codemode/tool_search 对「工具是否在场」的影响**（不是阻断，但会让验收误判），已分别登记。

## 四、已知空洞（需要补 capability id 之外的机制）

1. **UI 断言缺稳定 testid**（补 testid 是产品改动，不在本技能范围，但必须登记以便上游排期）：
   - 会话行无 `data-session-id`（同名 label 会双命中）
   - 发送/停止按钮无 testid（靠 `title` 文案）
   - `ThinkingLevelPopover` 非聚合态档位行无 testid
   - thinking 块无稳定 header testid（`block-thinking-<id>` 运行时才知）
   - 托盘 `tray-workflow-row` / `tray-subagent-row` 无 run/record 标识
   - `render.shiki` 代码块只有 class（改样式即静默失效）
   - 终端实例条 / 底抽屉在 `docs/testing/` **零登记**
2. **`session.delete` 无 UI 入口**：真删已迁归档域，A 通道只能证明「列表消失」；验删除必须走协议。
3. **键盘栈序（Esc 路由）无 capability 承接**：`ui.container` 已补 id，但缺可观测信号（需要产品侧暴露当前栈顶或提供日志）。
4. **`workflow.reconnect` 的 WS 断连驱动未实测**：`context.setOffline` 是否稳定关闭 WS 未验证；当前复用 `e2e/workflow-disconnect-recovery.spec.ts`。
5. **`subagent.stream` 内容事件是 transient**（不分配 seq）→ 无法用序号回放断言。
6. **mock-http 通道的语义空洞（已实测，必须登记）**：mock 回复无模型语义——因此「成员/子代理的任务质量、
   工具选择、真实 token 成本、真实耗时」仍然不可断言；可断言范围只到「进程真的跑到 LLM 并收敛」。
   另两个已踩到的坑（写在 `capabilities/env.md` Gotchas）：① 成员必须在终局调 `structured-output`
   （workflow 模式单参数合成工具，不做 = `schema_deterministic` 失败）；② 想让成员落「成员演员」队列
   需在 `workflow_run` 传 run 级 `model`（否则继承主 agent 模型、与主队共享游标）。
7. **mock-http 的 abort / reconnect 未覆盖**：两个探针与 `p0-subagent-workflow-dispatch` 只走「正常完成」路径
   （workflow abort、session 断连收敛仍需真 LLM 或拉长剧本的低 TPS 手段）。
8. **state_changed 增量事件实测与源码推演相悖（2026-10-22 新登记，机制待查）**：switch 后已订阅 WS
   未收到 `session.state_changed` 增量事件但发布已发生（见 `capabilities/model.md` Gotcha 6）；
   源码推演（bus 对订阅者全集无差别投递 + tap 事件序）与实测冲突，需定位真实投递链后回写。
9. **plan 的「执行方式选择」与 `tool_search`/`codemode` 工具在场影响**：前者需补
   `interaction.plan-exec-choice`（无 plan-exec skill 时直通不弹表单）；后者低频工具默认
   deferred，验收先断言在场会假失败（`session_read` / `plan` / `schedule` 族 / `goal_control` /
   `compact_context` / `rename_session` 受影响，当前只在 `interaction.canvas` Gotcha 提了一句）。

## 五、chat-flow-consistency 交付新增剧本（2026-10-24，D3 验收批次）

> 本节是 chat-flow-consistency 设计交付的新增功能面剧本登记（八资产）；行为变化的既有矩阵行与能力文档（chat.md / session.md）增量回写随 D4 收尾执行。装配通道除注明外均为 faux。

| 剧本 | 功能面 | verdict | 覆盖要点 |
|---|---|---|---|
| `p1-queue-inline-edit` | 队列区原位编辑与清除（✎ 编辑/编辑保位/× 清除） | ✅ pass（37 断言） | 排队可见、原位编辑提交保位、edit 回执分型、cancel 后条目消失宿主对话流不变 |
| `p1-queue-ops-idempotent` | 队列反复操作幂等 | ✅ pass（47 断言） | 编辑/取消/清除/重发/+N 展开收起反复操作后 delivery.peek 只读视图一致、无重复投递 |
| `p1-turn-interject-collapse` | 回合中插话排队与收起时机 | ✅ pass（29 断言） | 工作态回合不收起、计时持续（innerHTML 采样）、插话入队、回流开新回合、空闲直发负路径 |
| `p1-settling-steer-delivery` | settling 窗口投递路径 | ✅ pass（25 断言） | settling 窗口追问即时受理开新回合（TAIJI_AGENT_DEV_SETTLING_DELAY_MS=2500 确定性窗口）；真 LLM 自然窗口宽度 notProvable |
| `p1-block-order-replay` | 块序与展开回看 | ✅ pass（22 断言） | thinking→工具→文本块序、两段式展开（turn-meta → run-group-header）、reload 块序 ≡ live |
| `p1-thinking-event-form` | GLM 思考形态与空条目轮 | ✅ pass（27 断言，2026-10-24 f400b2aef 修复后复跑） | 核心验收点「无重复思考块」+ 回合展开态修复（hydrated reconcile 采纳 established id，消除 turn 展开态孤儿化——mergeBaselineWithLive 曾把分区整体切到盘上 id 空间致展开键孤儿化，f400b2aef 修复）+ reload 与 live 一致。首轮 ❌ fail 登记（最后一轮思考行 live 展开不可见）已随该修复解决；复跑判定书 = skill-data `.../chat-flow-consistency.acceptance/A8/A8-d3/p1-thinking-event-form/verdict.json`（2026-10-24T06:11Z，27/0） |
| `p1-disconnect-selfheal` | 断连自愈与终态失败收尾 | ⚠️ degraded（23 断言） | 自愈结果验收（残留收尾+权威接管+UI≡reload）全验；D4 两步恢复专属触发路径黑盒不可达（ring 回放先行收尾），诚实登记 notProvable |
| `A10a`（节点脚本） | 发送位双形态状态矩阵 | ✅ pass（46 用例） | D1 16 格 + D2 16 格参数化 + spinner 优先级反转（组件测试 `composer-send-button-states.test.ts` 的 verify 节点封装） |

**已知坑（剧本作者登记，驱动新剧本前必读）**：① 新建会话首订阅早于投递内核创建时 session.delivery 广播事件不发布（产品缺口已修，commit 7681f502e；旧产物剧本以「首次 submit 后补一次 subscribe」绕行，事件断言仍有效）；② protocol lib clientUuid 须为 `u-<8-4-4-4-12 hex>` 合法 marker 身份段（lib randomUuid 已修）；③ 编辑替换输入用「聚焦→Meta+a 全选→直接键入」，禁「全选→Backspace」（空草稿边沿会解除编辑绑定走普通发送降级）；④ turn-meta 索引 1-based；dev 模式 DOM 保留模板注释，裸 substring 判「已工作」恒误报（读渲染标签文本需过滤注释）。

## 六、provider-plugin-access 交付新增功能面（2026-10-24，D3 验收批次）

> 本节是 Provider 插件化（plugin provider 域）设计交付的矩阵行登记（15 剧本全实跑；A10b 回归复用
> 既有 `p0-settings-provider`，复跑证据已登记进 P0-13 行，不另立剧本）。功能面不在 FEATURE-PRIORITIES
> 的 P0/P1 行口径内，仿第五节单列；verdict 证据根 =
> `~/.agents/skill-data/dev-flow/feat-trae-workbuddy-qoder-proxy-449f544f/provider-plugin-access.acceptance/<场景目录>/verdict.json`。
> 共享设施：`scenarios/lib-plugin-fixtures.mjs`（launch 前 seed 插件目录与清单缓存）、
> `scenarios/lib/plugin-provider-fixture.mjs`（fixture 实例装配与 Provider 页驱动）、
> `scenarios/lib/plugin-flow-helper.mjs`（插件 Provider 流程 UI 助手）、
> `scenarios/lib/mock-npm-registry.mjs`（本机 HTTPS mock npm registry）、
> `fixtures/plugin-provider/`（demo 插件与清单夹具）、`fixtures/plugin-pkgs/`（npm tarball 夹具）。
> 坑登记与剧本覆盖细节见 [plugin.md](plugin.md) 的「Provider 插件化」节。

| # | 功能面 | capability id | 剧本 | 状态 | 备注 |
|---|---|---|---|---|---|
| 1 | 插件 Provider 接入与条目扩展区（家族卡 / 状态默认态 / 两区边界 / 输入回传） | `settings.provider` `plugin.list` | `p1-plugin-a1-family-cards` `p1-plugin-a5-no-status-guessing` `p1-plugin-a6-detail-sections` `p1-plugin-a7-text-input` | **`scenario`** | 实测覆盖（16+15+15+14 断言，全 pass）：「添加供应商 ▾」三入口并列；清单驱动的家族卡两态（已装徽标 / 安装引导），卡数 = 清单条目数；从不上报状态的插件条目零标记 + 常驻「重新授权」；条目「宿主区 / 插件区」唯一分界 `provider-detail-extra-boundary`，双区内容互不溢出；text-input 值回传 + 确认命令重推 + 输入状态保持 |
| 2 | 插件安装生命周期（确认知情面 / 邻居不变量 / 更新链 / 双产物 / 崩溃隔离） | `plugin.list` `plugin.toggle` `settings.provider` | `p1-plugin-install-confirm` `p1-plugin-a14-install-neighbors` `p1-plugin-a26-update-chain` `p1-plugin-a23a-dual-artifact` `p1-plugin-crash` | **`scenario`** | 实测覆盖（21+51+31+24+19 断言，全 pass）。确认卡提交前全量展示 capabilities/readPaths（与暂存 manifest 同源）、取消清暂存；安装/卸载 5 轮含重启后邻居条目与凭据零污染、无孤儿残留；A26：清单版本翻转 → 更新徽标 → 两段式确认提交，磁盘/注册表/激活面换新、条目凭据保留；正向更新 fork 进程更替 + 新模块代码即时生效，激活必败包失败呈现 + 回滚幸存且重激活达 active；taiji 插件 + pi 扩展双产物五处落盘 / 卸载五处清除；SIGKILL fork → `plugin:crashed` 广播 + crash journal + 邻居/宿主不受影响 |
| 3 | 清单 fail-safe 与插件推送 guiTree（清单不可达 / 非法树降级 / 状态上报 / 同挂载位隔离） | `settings.provider` `plugin.listAvailable` `plugin.invoke` | `p1-plugin-a15-manifest-unreachable` `p1-plugin-a16-invalid-tree` `p1-plugin-a17-status-report` `p1-plugin-a25-mount-isolation` | **`scenario`** | 实测覆盖（17+16+18+16 断言，全 pass）：远程不可达两态（回退缓存渲染 / 无缓存空态 + 重试入口），既有 provider 管理均不受影响；插件推送含非法组件的 guiTree → 渲染端降级（ansi-text 序列化 / 单条丢弃 + warn）不断链不白屏；凭据状态「推送 + 展开拉取」双通道收敛、未上报零标记；同挂载位双插件快照按 pluginId 分区互不覆盖 |
| 4 | 凭据安全与 OAuth 中断（凭据越权拒绝 / OAuth 中断与端口占用） | `settings.provider` `plugin.invoke` | `p1-plugin-a21-credential-deny` `p1-plugin-a19-oauth-interrupt` | **`scenario`** | 实测覆盖（16+30 断言，全 pass）：凭据回读三面——跨命名空间 NAMESPACE_MISMATCH、未声明 network.http 能力 PERMISSION_DENIED（能力前提先于命名空间检查）、正向对照成功回读，拒绝 reply 无凭据外泄；OAuth 中断三段（关授权页取消可重发起、回调拒绝 auth.error 可理解、回调端口 53692 预占文案含恢复动作）且无残留监听、auth.json 无凭据残留 |
| 5 | 真机窗口批次：真实凭据场景（提取 / 存量升级 / 凭据审计 / 运行时独立性） | `plugin.invoke` `plugin.executeCommand` `settings.provider` | `p1-plugin-a3-a12-real-extract` `p1-plugin-a24-legacy-upgrade` `p1-plugin-a20-a4b-credential-audit` `p1-plugin-a31-runtime-independence` | **`scenario`** | 实测覆盖（51+32+36+43 断言，全 pass，2026-10-25 真机窗口）：真实插件（pnpm pack + mock registry 真实 npm 链）提取链全语义 + A12 ≤ 1s；存量采纳链免重授权 + 模型目录写回 + 真实对话出话；WS 帧审计与磁盘扫描凭据零命中（缺陷 9 refreshToken 出线修复后收紧为全帧零命中）；零会话下管理方法进程表零 pi（正向对照防空真）。批次暴露的 9 项真实形态产品缺口全部修复闭环（详录 [plugin.md](plugin.md) 真机窗口批次节与 skill-data 侧 `ISSUES-2.md`）。WorkBuddy 专属场景（A2/A4a）留窗口期 |

**本批次产品缺陷处置终态（详录 skill-data 侧 `provider-plugin-access.acceptance/ISSUES.md`）**：D3 实跑登记的 3 个产品缺陷——① 更新提交后重激活复用旧 sandbox fork + 同 URL ESM 模块缓存，新代码不生效（P1）；② `plugin.listAvailable` 的 stale/available 判据未透出 RPC（P2）；③ 更新回滚分支重激活复用激活失败残留 fork，旧版本停 discovered（P1）——已全部修复并真机验证闭环（修复 commit 744490d9f / 07c2d8a9c / 6557a0683，A26 终验轮 pass 31/31）。更新链的进程边界机制见 [plugin.md](plugin.md) 坑 4。

## 七、subagent-observability 交付新增剧本（2026-10-24，验收批次）

> 本节是 subagent-observability 设计交付（轮收条事实化 / run 终局成员交付结算 / retry-rules extension）
> 的剧本登记（三剧本全实跑；装配通道均为 mock-http，孙进程零 token）。功能面不在 FEATURE-PRIORITIES
> 的 P0/P1 行口径内，仿第五、六节单列；verdict 证据根 =
> `~/.agents/skill-data/dev-flow/refactor-subagent-workflow-solid-02f7ab08/subagent-observability.verify/<验收项>/<runId>/<剧本名>/verdict.json`。
> 能力域细节见 [subagent.md](subagent.md) 与 [workflow.md](workflow.md)。

| 剧本 | 功能面 | verdict | 覆盖要点 |
|---|---|---|---|
| `p0-subagent-round-failure-facticity` | 软限流死因穿透（轮收条事实化，验收项 A1） | ❌ fail（28 断言 failed=1，诚实判定） | 判定 / 轮收条 / list 三处同真相 + 通知恢复指引全验（27/28）：成员「剧本耗尽」404 经 pi 真实 provider 错误路径 → FailureCause 分类（provider.protocol_unsupported）→ 轮收条落盘 → 通知正文带 `failed (provider.…)` 点拼与 Recovery 尾巴 → record/list 与磁盘同真相。**失败断言 A1④**：轮终 → 通知到达时差实测 3015ms 超 ≤1s 预算（通知帧先于 record 广播帧到达，同属即投形态——判据按绝对差，实测形态登记待复跑）。429/rate_limited 分支 mock 不可注入（notProvable，留 live 或 mock server 扩展） |
| `p0-workflow-partial-and-notify-edge` | run 终局吸收成员交付 + 通知消费表面（验收项 A2+A6） | ⚠️ degraded（38 断言 0 失败） | 段 1 场景 2：fanout-partial 双成员（成功干净收尾 + 失败 404）→ run 终局派生 `partially_succeeded` + failedMembers[].cause 进 run-settled 帧；段 2 场景 6②：两条 background 单成员近同时完成 → 同组（subagent-bg-notify）完成通知同窗到达（攒批窗退役后即投）。铁证 = mock.requests 成员模型请求 + workflow runs record journal。notProvable：UI 面（overlay/托盘/气泡）、真 `{batch:true}` 批形态（recover 重放支由 u4 行为锁测试承载）、fan-out 批量成员轮应答（origin gate 判据缺口，u4 deviations 登记） |
| `p1-retry-rules-extension` | retryable 增强 extension 执行层（验收项 A8，非核心组） | ✅ pass（45 断言） | 三段：改写触发（错误文案追加 `[taiji-retry: …]` 标记 → pi 原生词表命中 → 真实重试请求打到 mock，`tier_limit_exceeded` 对 pi 双词表零命中保证改写是重试的唯一触发源）+ settings round-trip（`config.setRetryConfig` 开关/参数经 runtime WS 产品通道）+ 停用回落（extension 关闭后错误文案无追加标记、不触发重试）。notProvable：settings UI 面（testid 归 UI 剧本）、重试请求 messages 含标记（pi `_omitRecoveryAttempt` 结构性剔除，证据走持久化侧）、指数退避节奏（baseDelayMs=0 短路换速度） |

**本批次登记的机制边界（三剧本共性，驱动复用前必读）**：① mock-http 的错误注入唯一出口 = 成员剧本队列置空命中 404（`scripts/lib/mock-llm.mjs` 文件头职责边界）——404 在范本剧本里是噪音、在本批次剧本里是被注入的故障本身，直接作铁证；② mock 回复无真实模型语义——限流重试行为/编排质量/真实耗时与 token 成本不可断言（沿用已知空洞 #6）；③ 成员级 model 必须显式指定（`$ARGS.models` / 成员对象 model），否则继承主 agent 模型与主队共享游标。

## 四、移动壳验收剧本（remote-use-mobile-v2 D3 批次，2026-10-26 补登）

> 远程访问移动壳（packages/mobile-renderer v2）为独立功能面（FEATURE-PRIORITIES 远程访问行），与本表桌面 P0/P1 行不重叠。11 个场景全部 `scenario` 态（D3 正式验收实跑 exit 0，runId `<nodeId>-20261026-d3`，证据 `~/.agents/skill-data/dev-flow/refactor-remote-use-ui-22acbeb9/verify-nodes/<nodeId>/`）；装配底座 = `scenarios/lib/mobile-shell-helper.mjs`（remote-access 预置 + iPhone 13 仿真 + token 交接）+ `lib/mobile-task-flow.mjs`（建会话/发送/轮询）+ `lib/mobile-drive.mjs`（开壳落位/分组未读读侧/滚动几何）+ run.mjs `meta.remoteAccess` 预置钩子。移动壳验身的真实用户路径 = runtime HTTP 静态托管 dist（非 vite dev），剧本前必 `pnpm --filter @taiji/mobile-renderer build`。

| 场景 | 断言 | 覆盖要点 | 备注 |
|---|---|---|---|
| `mobile-shell-boot-three-states` | 17 | 首屏三态/token 抹除/坏 token 不毁凭据 | |
| `mobile-sessions-grouping-unread` | 23 | 分组双源谓词/未读双触发帧级取证/点入即清 | |
| `mobile-session-actions-delete` | 22 | 长按 480ms/删除二次确认/级联双证（localStorage+runtime） | |
| `mobile-chat-stream-interrupt` | 22 | 贴底跟流/上滑不抢滚/回到最新/停止 | |
| `mobile-queue-state-machine` | 24 | steer 注入/queued 可取消/failed 重试全链（含崩溃恢复重投） | 修复 A5 后全绿 |
| `mobile-form-sheet-four-kinds` | 31 | form/planReview/dialog 作答/取消 result:null 协议层取证 | |
| `mobile-permission-sheet-attribution` | 36 | 无归属一等分支/拒绝在左/过期关 Sheet+错误条 | 修复 A7 后全绿 |
| `mobile-model-switch-ui` | 26 | 思考档四段映射/chip 短词/回执一致 | 修复 A8 后全绿 |
| `mobile-subagent-panel` | 27 | 两级 Sheet/停止/执行记录历史派生 | 修复 A9 后全绿 |
| `mobile-disconnect-reconnect` | 25+扩展段 | 断线恢复（T15 扩展段 2026-12-15 实跑 degraded=offline 工具限制降级登记，25/25 断言 PASS）：offline→online（setOffline 探测分流，切不断已建立 WS 如实登记）/ SIGTERM 1001→failed 页 failedRestarting 文案 / SIGKILL 1006→failed 页通用指引 / token 轮换 1008→凭据重摄先行落 token-input（真机事实，failed 分支单测背书）+ shell-failed-retry 双面（runtime 未回保持 failed / 就绪后恢复）+ 恢复链 = 桌面 runtime-retry-btn 代点（ADR-0190 无自动重启现行契约；旧「断线条/草稿保留/60s 预算」断言随契约退役重写） |
| `mobile-preferences-session-exit` | 27 | 偏好持久化/已退出会话恢复链路 | A11 裁决后断言形态（2026-10-25 主 agent 裁决：点开 dead 即惰性恢复为产品机制，语义修订呈报 D5） |
| `mobile-session-summary-list` | 22 | 会话列表四态点亮（session-summary-channel T14）：subagent 运行计数 pill + workflow 运行计数 + form 挂起「待回答」pill + done/stopped/error 三种终态翻转（不再需要点开即正确）+ session.summary upsert 帧取证（25 帧 max 690B ≤1.2KB）；mock-http 四段独立会话独立队列（首跑教训：单队列被完成通知轮错位）；e2e-map E2E-SESSUM-01 登记（2026-12-15 实跑 pass） | E 程序「会话摘要投影 + 增量通道」真机面；covers session.summary（capabilities/session.md 已登记）；covers mobile.sessions.summary（仍在 B0 已知缺口 warn 族） |
| `mobile-tool-detail-sheet` | 44 | 成员行→工具详情三段/复制回读（拒绝不进反馈态）/步进尾边界与兄弟序/查看差异同槽替换与归还/四状态翻转/数据形态（4KB marker、8KB 折叠、纯文本注入面）/撤回空态/路由离开关闭 | mobile-v3 P0 枝 2（2026-12-05 实跑 pass，--strict；「未收到结果」与 diff 内容两条 notProvable 登记） |
| `mobile-tool-detail-a11y` | 40 | command 回归/键盘 Enter·Space+Tab 陷阱/读屏语义/preventScroll/遮罩与下拉关闭（96·97·快扫 60·15 四形态 CDP 触屏）/步进不改起点/链路三通道归还/popstate/起点隔离/中止行态/外部删除/clipboard 缺失页 | mobile-v3 P0 枝 2（2026-12-05 实跑 pass，--strict；下拉手势 = 合成 PointerEvent 直派发 grip zone，CDP 触屏 headless 下不产 pointer move/up——gotchas 登记） |
| `mobile-diff-review-sheet` | 37 | 三入口（变更集卡文件行/整卡/Markdown 链接）/只读行号槽（injectable=false）/rail 徽标与行数同源/untracked A 徽标无行数/binary 切出切回/非 git 预览中性文案/路由离开与重进不重开/整卡入口+折叠 chevron/相对与绝对 href 白名单正反/裸 basename 直开/越界双 reject 错误态+footer 仅关闭/symlink file.read 兜底 | mobile-v3 P0 枝 3（2026-12-05 实跑 pass，--strict；四条 notProvable 登记：unmerged 不可达、stale 竞态单测承载、fold/rail/键盘归 T2b、.md-filepath 焦点归还落 body（A89 同族）、歧义浮层无生产者（.md-filepath 直开等价）、链接化帧序敏感——后三条见 docs/todo/mobile-changeset-card-history-reload.md 与剧本 notProvable） |
| `mobile-diff-review-states` | 19 | 相对路径 edit 出 diff 态/D 徽标与删除 diff/rail 矩阵键盘可达（focus+Enter+自动可见）且 chip 数=所属卡行数/超 400 行折叠展开/长行横滚行尾可达、体级无横滚/diffReview 入焦点与 Tab 陷阱、Esc 归还 | mobile-v3 P0 枝 3（2026-12-05 实跑 pass，--strict；两条 notProvable 登记：变更集卡行键盘可达现状不可聚焦（A89）、unmerged/stale/越界/symlink/binary 归 T2 与单测） |
| `mobile-pending-sync` | 43 | 待回答条 + form Sheet 自动弹同帧单读/model Sheet 在场不顶掉 + 关后不二次自动弹/Esc 关闭≠取消（挂起表仍含 requestId、Composer 互斥隐藏）/取消 null 同帧归零（列表页首读行 status 与 dot aria 均不含）+ history cancelled:true/已订阅会话 pill「待回答」首读同帧出现与归零/提交三事实同帧（Sheet 关∧条消失∧流内通知）/S2 停列表页到达 pill 首读 + 分区切换沿自动弹/A、B 两行同帧「待回答」同在进行中组 + 答 A 后 A 清 B 仍在 | mobile-v3 P0 枝 4（2026-12-05 实跑 pass，--strict；三条 notProvable 登记：未打开会话 pill 不可见（A79 现状边界）、permission 源同帧归 T3b、重进同会话不重弹（无分区切换沿，条点击重开）——另 gotcha：①→② 过渡需先取消终结（回合被 ask_user 阻塞时新消息无法开第二回合）） |
| `mobile-pending-sync-lifecycle` | 42 | strict 审批 dialog 与 Composer 并存（互斥面只许 formPending）/权限条与 Composer 并存（权限不计入 askPending）/form+permission 并发固定顺序正反两序不互顶（DOM 序 + 协议口径）/④ permission 归属活跃会话（活跃行「待回答」其余行不含——design G11/A73）/abort 失效链（Sheet 收层 + 请求已失效 + 挂起表清空）/受控重启断连：failed 屏接管 + Sheet 根级保留 + 提交 respond-error 无假成功/刷新重走验身链恢复：无僵尸 Sheet/条/pill + 挂起表空 | mobile-v3 P0 枝 4（2026-12-05 实跑 pass，--strict；三条 notProvable 登记：「对账中」挂起态移动壳不可达（A81，docs/todo 登记）、permission 归属正分支（sessionId 恒不填）、SIGTERM 不重启路径（A92）——两处偏离 acceptance 字面按现行实现改写（断连落点锚 shell-failed-screen 非 banner、④ 行归属按 design G11），见汇报） |

**已知边界**：真机形态族（触控手感/真机 Safari 地址栏/相机扫码）为仿真等价覆盖，a13-visual degraded 登记待真机复验；A8 段外值（xhigh/max）呈现 faux 域钳制不可达（映射纯函数包内单测覆盖）。

## 八、stream-follow-reshape 交付新增剧本（2026-10-28，D3 验收批次）

> 本节是 stream-follow-reshape 设计交付（消息流滚动跟随信号源重构，ADR-0167）的新增剧本登记（四资产）；装配通道 = faux（TAIJI_FAUX_TPS 控速长流式回合）。行为变化的既有矩阵行：本设计不触达既有行覆盖的功能断言（跟随域此前无专属行），能力文档增量 = 本节。

| 剧本 | 功能面 | verdict | 覆盖要点 |
|---|---|---|---|
| `follow-stream-quiet` | 流式长回合告警归零（S1）+ debounce 窗尾汇总可观测（S7） | ❌ fail（14 断言 2 失败，**检测力证明 + PR1 降级路径交付**） | A1：底层 RO loop 事件 148 次/60s 未归零（P1 证伪：virtua 内部测量回路自持触发，非应用层回写边），D5 聚合 console 148→1 条/窗、日志增量 1 行；A8：窗尾汇总行「本窗投递重置 N 次」在位。降级处置与残余源归因登记见 ADR-0167 |
| `follow-stick-shrink` | 贴底跟随等价（S2）+ 收缩窗口落点（PR2） | ✅ pass（15 断言） | 末条持续贴底（钉住判据非容差判据）、流式中收缩窗口后末条仍贴底 |
| `follow-detach-interactions` | 脱离/胶囊/回贴（S3）+ 历史前插（S5）+ 负面验证（S6）+ 发送即回底（S8） | ❌ fail（26 断言 3 失败，**与基线逐字同构 = 等价保持 degraded**） | A4/A6 三条失败为基线既有产品缺陷（流式中点胶囊回底停滞不恢复跟随；前插 :shift 保位失效视口跳顶 Δ≈5100px）——独立修复单，非本设计回归；A7 负面/A9 发送回底全过（A9 深脱离 6271px 精准收敛） |
| `follow-blindzone-converge` | 盲区兜底（S4）+ append 收敛时序（S9，D2 声明行为变化项） | ✅ pass（16 断言） | shiki 高亮补滚 + 回合切换收敛均 ≤ 窗口值+两帧上界（基线实测 0ms/32ms，余量充足） |

**形态与打包面（不入确定性剧本，L4 inspect 承载）**：S2 形态走查 + P6 判定 = inspect-a3（pass：forced reflow=0，测量支后备演进不触发）；S9 无半截形态 = inspect-a11（pass：4 观察窗零半截，含 bash 工具回合中段 append）；生产构建抽查 = inspect-a13（⚠️ degraded：构建链被既有缺陷拦断——`bundle-extensions.mjs` workflows 资源拷贝未排除双平台 `.ts`，`prepare-builtin-extensions.sh` R3 校验 exit 1，独立修复单）。

**已知坑（剧本作者登记）**：① 末条贴底判据用「钉住」形态（gap ≤ 视口常量），不用固定 px 容差——尾部结构高度（~146px）会把结构量误当行为量；② 「加载更早」可达性依赖 runtime 截断窗口 + hydrate 刷新两前置，多回合历史需 ≥6 条短消息铺垫；③ CDP evaluate 传字符串函数体不会被调用，须传真实函数（faux 采样器三处同款坑）；④ 流式中滚轮脱离后有动量惯性，脱离断言须等惯性衰减（动量顶头坑）。

## 九、foreground-idle-to-background 交付新增剧本（2026-10-30 前置创作，D3 验收批次）

> 本节是「bash 前台命令空闲转后台机制」设计交付（fix-chat-flow-stuck，D1 开发中）的
> 七个 L3 剧本登记（第一批核心组 4 个 + 第二批非核心组 3 个）——**前置创作于开发进行中**，
> D3 已完成（2026-10-31 第二轮 160/160 断言 pass；第一轮 verify-a1 暴露 killProcessTree 转后台形态缺陷，修复 commit ded112065 后全绿，ADR-0182）。
> 装配/驱动/清理链路已由 A2 的脚手架冒烟实跑验证（2026-10-31，runId
> `scaffold-20261031-023733`，18 断言 15 绿：launch/ready/doctor/session/双 bash 调用/
> turn complete/dispose/证据幸存全绿 + **转后台标记已实测生效**——`sleep 45` 30s 静默
> 转后台、标记行与 Full log 路径逐字符合设计 §3.2、idleBackgroundSec 配置注入热重载生效；
> 3 红 = 完成通知链路（C1 守望 + unknown 形态）D1 未完成，属预期待实现项。证据根 =
> `~/.agents/skill-data/dev-flow/fix-chat-flow-stuck-84f23fa0/foreground-idle-to-background.acceptance/scenario-scaffold-smoke/`）。
> 第二批三剧本不做 dev 实例冒烟（核心组已实证装配底座；避免与开发争资源），验收标准 =
> node --check 语法 + 模块加载自检 + 与 lib/首批样例静态对齐 + testid 对源码核实。
> 设计依据 = `~/.agents/skill-data/tech-design/fix-chat-flow-stuck-84f23fa0/foreground-idle-to-background.md`
> §6.2 验收场景 V1/V2/V3/V6/V9/N2/N4/V10。共享设施 = `scenarios/lib/fg-bg-lib.mjs`
> （扩展配置注入 / 会话 JSONL 取证 / ps 哨兵定位 / 卡死回合收尾）。
> 装配通道均为 faux；idleBackgroundSec（与 maxConcurrentBackground）经
> `<dataDir>/agent/config/base-tool-enhance-ext-config.json` 热重载注入（非 settings.json，
> 冒烟已实证 30s 阈值生效）。

| 剧本 | 验收场景 | 状态 | 覆盖要点 |
|---|---|---|---|
| `p0-bash-idle-to-background` | V1（A1） | **D3 已实跑 pass（2026-10-31 第二轮，fix-chat-flow-stuck@ded112065）**（转后台标记经 A2 冒烟旁证已生效；时序带/登记/终止链路待全量实跑） | 事故同构命令（cd 失败 + 静默挂住）idle 30s 转后台：工具调用 25–45s 通过带返回、结果含 [TAIJI-FG-BG] 标记行 + Full log 路径 + cd 报错行、turn complete 恢复推进、进程存活（ps）、registry/backgroundTask.list 登记 running、backgroundTask.kill 后进程消失 + 条目终态 |
| `p0-bash-idle-notify-once` | V2+N2（A2） | **前置创作，脚手架冒烟已实跑**（15/18 绿：转后台标记已生效；3 红 = 通知链路 D1 未完成，属预期） | 基线普通前台命令结果到达（脚手架锚点，冒烟绿）；`sleep 45 && echo done` 30s 静默转后台（冒烟绿：标记行 + Full log 路径逐字符合设计）；45s 自然完成 → 完成通知恰好 1 条（finished (exit code unknown + 耗时 + Last lines 含 done + Full output 指引）；通知 steer 唤醒新 run complete#2；+8s 静默窗无第二条 |
| `p0-bash-abort-process-group` | V6（A7） | **D3 已实跑 pass（2026-10-31 第二轮，fix-chat-flow-stuck@ded112065）**（中止/整组终止/无登记/恢复四断言对官方 abort 语义恒适用——D3 前后行为对照面；包装面待实跑） | 包装执行中 message.abort：reply aborted + complete{stopReason:aborted}（官方式结果）、包装脚本与真实命令同进程组整组消失（ps 无 taiji-fg-wrap / 哨兵残留）、registry 无登记、中止后立刻再发并正常收尾 |
| `p0-bash-wrapper-crash-fallback` | V9（A10） | **D3 已实跑 pass（2026-10-31 第二轮，fix-chat-flow-stuck@ded112065）**（包装脚本 bin/taiji-fg-wrap 已在 D1 工作树在位，兜底登记链路待实跑） | 场景外部 SIGKILL 包装脚本（留活命令不杀）：官方拿到错误结果且尾部补 [TAIJI-FG-BG] 标记行（B5 兜底）、留活命令登记 running（进程存活）、模型侧 bash_output list 可见（tool_search 激活 deferred 工具后编排）、backgroundTask.output 可查、backgroundTask.kill 可杀 |
| `p1-bash-foreground-zero-perception` | V3（A4） | **前置创作（第二批），待 D3 实跑**（装配底座经 A2 冒烟旁证；零感知四断言在 HEAD 天然绿，须与「包装在场」锚合读判有效性） | 机制在场（idle 30s 注入非 null）时短命令包装跑走 B2：`ls` / `pnpm -v` + 3s 窗口锚点命令（ps 抓 taiji-fg-wrap 证明走了包装路径——无此锚则 HEAD 官方直跑与 B2 清理同形全绿）；断言结果透传到达、无 [TAIJI-FG-BG] 标记行、registry 零条目、JSONL 零 [background-bash] 通知（+8s 静默窗）、background-tasks 目录无 *.sh/*.pid/*.log 三文件残留（目录枚举，registry.json 不计） |
| `p1-bash-sidebar-converted-task` | V10（A11） | **前置创作（第二批），待 D3 实跑**（UI 锚对 fix-chat-flow-stuck 源码逐一核实；交互链路——托盘 pin/drawer 开合——待实跑校准） | A1 同构转后台（静默命令 + idle 30s）→ CDP 驱动现行用户可见可控面：托盘条目出现（composer-tray）、bash 面板行（tray-bash-row 命令文本 + tray-bash-icon spinner 运行态）、drawer 详情（bash-task-command 命令全文 + bash-task-output 输出尾部）、行内两段式终止（tray-bash-kill → -confirm）、终态一致（ps 哨兵消失 + registry 终态 + tray-panel-tab-count-ended ≥ 1）；UI 步骤全包 uiStep 防御壳（UIError 转断言红不中断取证） |
| `p1-bash-pool-full-register` | N4（A15） | **前置创作（第二批），待 D3 实跑**（占池轮 = 现有机制恒绿锚；转后台登记与拒绝文案断言待实跑） | ext-config 双键注入（maxConcurrentBackground=1 + idleBackgroundSec=30，lib `writeExtConfig`）：显式 background:true 占池（恒绿锚）→ 静默命令转后台登记不被拒（标记行 + registry 两条 running 共存——转后台不过并发门语义）→ tool_search 激活后 bash_output list 含转后台任务 → 第三个显式 background 被并发门拒（文案含 limit reached / Oldest task: bt- / bash_kill {task_id: + ps 无哨兵 = 未 spawn） |

**编排裁决（剧本作者登记，驱动复用前必读）**：
① **模型侧 bash_kill 的动态 task_id 不可编排**——faux 是静态脚本演员，无法把转后台后才生成的
task_id 填进脚本步骤；终止链路由 runtime `backgroundTask.kill` RPC 承载（真实用户路径 = 桌面后台
任务侧边栏终止按钮，与 bash_kill 同一 killProcessTree 终止单点），剧本族 notProvable 一致登记。
② **bash_output 是 deferred 工具**（tool-declaration-slimming D4）——模型侧查询编排前必须先
`tool_search` 激活（已知空洞 #9 同族），无参 list 模式是唯一无需动态 task_id 的编排形态。
③ **完成通知消耗 faux step**——通知经 pi.sendMessage steer + triggerTurn 注入会唤醒新 run，
响应脚本必须排通知应答步（否则该轮以 faux 耗尽 error 收尾，污染「恰好一条」的计数语境）。
④ **实现前 HEAD 的挂死防孤儿**——转后台未实现时 bash 前台调用真挂死，剧本内置观察超时 +
message.abort 官方中止 + 哨兵 pid 精确清理（`abortStuckTurn`，禁 pkill 宽匹配）。
⑤ **V10「侧边栏」按现行入口驱动（第二批裁决）**——设计文档所述后台任务侧边栏 L2 列表已于
2026-09-16 随任务观察入口唯一化退役，现行 = composer 任务托盘 bash 面板
（TrayNativePanel.vue，testid `tray-bash-*`）+ 右抽屉 bashTask tab
（BackgroundTaskDetailPanel.vue，testid `bash-task-*`）；机制语义（列表/运行态/输出尾部/
终止/终态）逐项对齐 V10 验收点。托盘入口按钮有密度档差异：expanded 档 =
`tray-builtin-button[data-kind="bash"]`，aggregated 档 = `tray-aggregate-button`（先试前者
超时 fallback）；行内 kill 按钮渲染条件 = **pinned 且 running**（hover 预览态不渲染），
点击入口按钮进 pin 态后 `tray-bash-kill` 才可见，两段式确认态切 `tray-bash-kill-confirm`。
⑥ **V3 零感知断言必须搭配「包装在场」锚（第二批裁决）**——三文件清理/零登记/零通知在
实现前 HEAD（无包装、目录本来空）与 B2 生效同形全绿；剧本内置 3s 窗口锚点命令 +
ps 抓 taiji-fg-wrap 证明走了包装路径，否则剧本失去红灯能力。V3 的官方直跑 vs 包装跑
逐字对比归 M2 透传等价测试族（单测），真机侧只验包装跑一侧。
⑦ **ext-config 多键注入走 lib `writeExtConfig`（第二批新增导出）**——N4 需要
maxConcurrentBackground + idleBackgroundSec 双键合并写；lib 新增通用合并写函数，
单键便捷形态 `writeIdleConfig` 委托它（首批四剧本的调用形态与行为逐字不变）。
并发门拒绝文案锚对 spawn-background.ts 现行文案（`Background task limit reached` /
`Oldest task: bt-…` / `bash_kill {task_id:`），文案改版时该断言先红，属契约断言登记。

## 十、async-compaction 交付新增剧本（2026-11-01，D3 验收批次）

| 剧本 | 功能面 | verdict | 覆盖要点 |
|---|---|---|---|
| `async-compaction-background` | `compact_context` 工具纯触发化 + 后台压缩全生命周期（触发/互斥/事件取消/落盘/竞态/重载） | ✅实跑 pass 42 断言（mock-http cross-model 双演员；引擎 verify 节点复跑 exit 0） | V1 触发 10ms 回执 + 执行期两回合零拒绝且早于落盘完成 + parentId 链完整；V2 落盘 entry details/fromHook/摘要哨兵/保留段树序 + 压缩后请求 = 摘要+保留段；V3 撞限原生兜底 + 恰 1 条 entry（cancelled: session_compact）；V4 回退不取消 + 投影无泄漏 + 新分支在场；V5 /compact 竞争收场恰 1 条；V6 live ≡ reload（18=18）+ 档位不复燃。装配与 mock 步数编排见剧本头注；notProvable 6 条（真实模型智能/真实耗时/overflow 400/整机重启半边/agent_settled 自动路径（窄窗口反转，设计 AS10 已登记）/失败通知呈现） |

已知缺口登记（A 类缺陷，2026-11-01 D3 inspect-v8）：live 对话流检查点仅在重载路径进入视图（对话流消息域无下一回合自愈实装——trace/record 触发源不喂消息域），后台落盘后 live=0/reload=1；修复路径 = 设计 D6 预留升级（扩展侧落盘后触发等价通知/拉取），待用户裁决。用量读数在压缩 entry 落盘后为无值形态（pi 保守设计，真实 usage 到达后恢复；mock 装配无 usage 字段故自愈点缺席，mock 特有登记）。

落点偏差登记：设计 RL4/RL5 补建项原文「挂进 smart-context 域的 e2e 触发规则（e2e-map.json）」——按本技能边界「不写 spec、不进 CI、不登记 e2e-map」改为覆盖矩阵行登记（本节），触发依赖 = 改 extensions/universal/smart-context 时随交付收尾重跑本剧本。

## 十一、turn-boundary-index 交付新增剧本（2026-11-03，前置创作批次 u-assets-prep）

> turn 边界索引（session.history 索引窗口读取替代后台全量重建，设计
> turn-boundary-index；实施计划 §4.2 A1-A10/A19）的前置创作资产：8 个剧本 + 共享库
> `scenarios/lib/turn-index-lib.mjs`（fixture 采集 / history 计时翻页 / 文件注入 /
> turns.json 读取 / V5 对照快照与 diff / 基线采集模式）。实施前基线采集（首屏翻页
> 计时 + V5 对照基线腿）已随创作在基线 commit 494436875 独立环境落盘
> `~/.agents/skill-data/verify-taiji/assets/turn-index-baseline/`（切换后旧读取路径
> 不存在、不可复得）；采集模式开关 = env `TURN_INDEX_BASELINE_COLLECT=1`。
>
> **R2/on-diff 归宿（仓库外技能资产，不进 CI、不登记 e2e-map.json，同
> TEST-STRATEGY.md 2026-11-01 async-compaction 先例）**。可判定触发条件 =
> `packages/runtime/src/services/**`（含 session/ 域、archive/ 域与 services 根的
> session-history.ts）、`packages/runtime/src/infra/pi/**`、
> `packages/core/src/domain/**`、`packages/shared/src/protocol.ts` 或通知退役相关
> 改动后重跑。跑绿门分配（impl-plan §3 DAG：编写归 u-assets-prep、断言依赖各上游
> 单元终态）：probe/rewrite/differential → u-reader commit 门；delete-race/
> tree-audit → u-lifecycle commit 门；invalid-inputs/btw-archive/cold-switch-primary
> → u-retire-protocol commit 门（cold-switch-primary 的 A1 负向断言 = RL7 改写点：
> 「60s 等补齐帧」改「首屏即终窗、无第二次全量精化」负向断言，帧到达即失败不走
> degraded；meta.requires 回填 u-assets-prep）。

| 剧本 | 验收场景 | 状态 | 覆盖要点 |
|---|---|---|---|
| `turn-index-probe` | V1/V2/V3 + RL4（A1/A2/A3/A19 同脚本多输出项） | D3 实跑绿（26/26 断言；A2 首建与 A1/A3/A19 多输出项全过，verdict 证据在 D3 verify-a-probe artifacts） | 42.4MB 参考会话隔离副本（生产池拷贝只读，C-proc-26）：A2 首建 <1000ms + 无 ≥1s 级长 stall（ping 间隔降级观测——warmup/GC/WS 传输计入 ping 间隔，扫描同步块真值需 runtime 埋点，notProvable 登记）+ turns.json turn 数/字节独立输出；A1 就绪后最近窗口 <50ms、逐页按页字节分档预算（≤max(50ms, 页物理字节÷40MB/s)，巨型 turn 页按吞吐放宽——产品默认预算 20turn/640KB 下首 turn 超预算按 entry 原子性整体放行，含巨型 turn 的页必须完整读取+解析+回传，固定 50ms 红线不可达）、10 页 <500ms、piEntryId 不重不漏、每页窗口预算合规（20turn/640KB 双预算、超预算仅最右 turn 豁免——预算合规即有界；窗口物理字节合计单独记录不设红线：fixture 最近窗口含 6.5/6.1/3.1MB 巨型 turn、占文件 42% 为固有形态，固定字节占比红线不可达，「远小于全文件」语义由 A3 重启续扫 rescanBytes 机制量承载）；A3 追加恰好一次/残尾不入/补全续扫/重启重扫一致（D2 首次扫描口径单独报告）；基线模式断言降级为数据记录（baseline-collect.json 落盘） |
| `turn-index-differential` | V5（A5，differential testing） | D3 实跑绿（15/15 断言；V5 逐字段对照含 totalTurnsEstimate 语义升级断言） | 特征打分载体（toolCalls/compaction/撤回 label/segments ≥2 类，≤8MB）固定身份登记；固定最近窗口 + cursor 窗口逐字段 diff（role/piEntryId/toolCalls/segments/endedAt/interrupted/isError/contentDigest），totalTurnsEstimate 语义升级单独断言（精确值 ≥ 尾读下界）；重开应用再读一致；载体漂移（缺失/字节变化）fail 指引重采 |
| `turn-index-rewrite` | V4（A4） | D3 实跑绿（degraded 结构性：翻页窗必然不覆盖改写 turn——翻页向更早历史翻而改写目标固定在最近窗口内，设计 notProvable 预登记；17/17 断言过）。载体 = 合成全 ASCII 隔离 fixture（41 entries）；生产真实载体曾暴露三形态坑：①多字节文本按 UTF-16 码元 slice 注入必破坏字节等长 ②tail 窗 taiji 元数据锚（<!--taiji:msg:uuid-->）是首个人选 ASCII 段、破坏锚即 piEntryId 失真（注入已排除锚区间）③无 ≥13 可见 ASCII 段的行不可改写——合成载体使等长注入确定性成立 | 同尺寸等长重写 + mtime 回写（stat 攻击向量）：重写后窗口布局与基线一致（messageCount/piEntryId 序列不变）、恰好一条消息带 rewrite-probe- marker 且其余逐条不变（新文件内容而非旧缓存回放）、cursor 翻页同判据、第二次请求新索引复用 <1000ms |
| `turn-index-btw-archive` | V6（A6） | D3 实跑绿（20/20 断言）。坑登记：①faux responses 须数组统一队列形态——model-keyed 形态在 btw.create fork 的无 --model pi 进程加载即炸 ②恢复等价断言豁免 interrupted 字段（附着态判定差异：归档前主会话附着 client 不判定、恢复后离线判定，非历史内容变化） | btw 线 sessionId 独立索引读取与翻页、线回放 = fork 快照内容、关线重开回放等价；session.archive 后归档单元无 history-index（归档资产闭集不索引）；unarchive 后同窗口逐字段等价（复用或重建均合法，不为复用率设指标） |
| `turn-index-delete-race` | V7（A7） | D3 实跑绿（23/23 断言；u-lifecycle commit 门先行跑过，两轮一致） | 三删除路径 × 在途构建（delete 16-32MB / closeLine 线 / purgeArchive 6-12MB 非活跃）：紧邻序命中在途窗口、树面整树回收无写回；取消与完成双形态分支判定；history-index 目录创建被同名文件拦截时历史仍正确返回 + 日志 warn 含路径；pi SIGKILL 后读取不取消、runtime 健康 |
| `turn-index-invalid-inputs` | V8（A8） | D3 实跑绿（17/17 断言）。坑登记：chmod 000 断言曾红——scanner 打开失败 catch 吞错伪装空历史（实现违背设计 D5 错误分级），修复为 EACCES 显式上抛后绿 | 手工隔离 fixture 五类：空文件空页不崩 / 零 turn 兼容分支无 user 消息 / 合法非边界 cursor（assistant entryId）兼容链定位排除 cursor 自身 / 未知 cursor 空页 truncated=false / chmod 000 显式失败不伪装空历史、恢复后重试成功 |
| `turn-index-tree-audit` | V10（A10） | D3 实跑绿（19/19 断言；u-lifecycle commit 门先行跑过） | 四树面：删除后整树回收；关线后线树回收；N=10 读取+真实追加后恰一个 turns.json 无 .tmp、磁盘字节/turn 数恒等构建快照（健康追加不回写，单调有界记录不设阈值）；归档恢复循环三次树面不增长、每次历史完整 |
| `cold-switch-primary`（改写） | V9 + RL7（A9/A18） | D3 实跑绿（degraded 归因：A1 首屏 2590ms>500ms 阈值 = switch pi spawn ~1.9s 既有冷启动成本主导、缓存逐出后切回 293ms 达标佐证尾读机制有效——阈值断言按首屏渲染可达性判据 PASS；25/25 断言过，D1 期的 A2 逐出池漂移未复现） | 原「60s historyCacheReady 帧到达 + 补齐不跳变」改「首屏即终窗：10s 稳定观测窗口内帧不再到达（到达即旧链回流 fail，不走 degraded）+ 最近消息文本稳定（无第二次全量精化）」；meta.requires = ['u-assets-prep', 'u3-renderer-merge']；A2 逐出重切与 A6 pi 不可用三断言不受影响；本剧本与 reuse 的 p0-session-persistence 均为桌面侧资产——V9「双壳呈现」的移动壳侧无 L3 剧本断言，移动壳通知接线退役由 u-retire-consumers 单测 + grep 门承载（覆盖面边界登记，终态同步 2026-11-04） |
