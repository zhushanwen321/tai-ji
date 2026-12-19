# model-tiers · 派发模型档位能力原语（表契约 / composer 入口 / 设置页分区）

> 骨架遵循 [API-CONTRACT §4](API-CONTRACT.md)。域：派发模型档位（model-tiers）——用户把具名档位
> （`fast` / `deep` 等）映射到「模型 + 思考等级」，subagent / workflow / managed session 派发时按名
> 引用，展开在 spawn 边界完成。分级 P1（[FEATURE-PRIORITIES §3](../../../../docs/FEATURE-PRIORITIES.md)）。
> 验收资产锚点：真机探针 `scripts/model-tiers-probe/`（T1-T4 + B1-B23，harness 自带 mock LLM）、
> 真机 UI 薄壳 `e2e/model-tiers/`（剧本实体 = 本技能 `scenarios/model-tiers-b1x-*.mjs`）、
> e2e-map 规则 `E2E-TIERS-01`（B23 探针机器对账）。逐 case 命令表 = 树形交付运行目录
> acceptance.md（不入仓）；覆盖矩阵行见 [P0-P1-COVERAGE.md](P0-P1-COVERAGE.md) P1 段。
> 相关：[model.md](model.md)（模型目录 / thinking 档位四象限解析共用规则表）、
> [ADR-0218]（四象限规则表单一语义源，decisions.md）。

## 通用前置

- faux 实例即可（UI 面 / 写侧零 LLM 消费）；真机 pi 探针（T 系 / B1-B9/B19/B21）自带
  mock LLM（provider `mockllm`，模型 mock-main/mock-fast/mock-deep），不依赖任何凭据。
- 档位存储两级：**全局默认表** `<agentDir>/config/model-tiers.json`（agentDir = `<dataDir>/agent`），
  **会话覆盖表** `<dataDir>/ext-sessions/<sid>/model-tiers.json`（ext-sessions 树域 13，删会话随整树回收）。
- 读侧三态（extension-protocol `ModelTierTableRead`，协议 view `ModelTiersView` 同形映射）：
  `ok`（表在场）/ `empty`（两份文件都不存在）/ `invalid`（损坏或 schema 外——不回落另一张表）。
  `source` 由会话覆盖文件存在性派生：`session` > `global` > `none`。

---

## tiers.table · 档位表契约（读侧三态 / 注入段 / 派发展开 / run 级快照）

- **通道**：B（派发回执 / record / journal）+ C（两份档位文件、系统提示注入段取证）
- **前置**：`requires` = none（mock LLM 探针承载）；依赖 `env.ready`
- **用于**：`E2E-TIERS-01` 全部 T 系与 B 系真机/轻量探针；B10-B17 UI 剧本的协议对账面

### 入口（用户 POV / 协议 / 副作用点）

- **用户 POV**：无直接入口（表契约是派发域的底座）；用户可见面 = tiers.composer / tiers.settings。
- **协议**：全局表 `config.getModelTiers` / `config.setModelTiers`（broadcast `config.modelTiers`）；
  会话表 `session.getModelTiers` / `session.setModelTiers` / `session.clearModelTiers`
  （reply/broadcast 复用 `session.modelTiers`，`packages/shared/src/protocol.ts` 档位域三 RPC）。
- **副作用点**：系统提示注入 `<available_model_tiers>` 段（表非空时）；`subagent_start` /
  `workflow_run` 等 工具 description 含档位用法句；派发 spawn 边界把档位名展开为
  `provider/id:level`（`--model` 词形）。

### 驱动

```js
// 全局表写 + 读回（UI 侧同通道）
const reply = await protocol.call('config.setModelTiers', { tiers }, { timeoutMs: 30_000 })
const view = await protocol.call('config.getModelTiers', {}, { replyType: 'config.modelTiers' })
// 会话覆盖表
await protocol.call('session.getModelTiers', { sessionId }, { replyType: 'session.modelTiers' })
```

真机探针（真实 pi 进程 + mock LLM）：`node scripts/model-tiers-probe/t1-global-tiers-injection.mjs` 等，
harness 自建自删 tmp 目录、按 PID 精确终止（`scripts/model-tiers-probe/harness.mjs` 头注释）。

### 断言（期望终态 / 失败信号）

- **注入**（T1）：表非空 → 主进程请求系统提示含 `<available_model_tiers>` 段、条目与文件一致、
  按 id 码点序；表空（B8）/ 读态 invalid（B9）→ 段不出现。
- **展开**（T2）：档位名 → `mockllm/mock-fast:medium`；带 `:level` 后缀的具体模型串原样透传；
  子进程请求 model/thinking 字段与 record 字段一致（思考等级取证口径见 Gotchas）。
- **取代关系**（T3）：会话覆盖 > 全局默认；改全局不影响已覆盖会话；删覆盖文件回落默认表。
- **快照**（T4/B22）：run 发布快照后本 run 内解析以快照为准不随文件变化；下一条消息起新表生效；
  新 run 传已删档位名报 `tier_not_found`。
- **失败信号**（B5/B6/B8/B9/B21）：未定义名 = `tier_not_found`（含 AVAILABLE 清单与恢复动作）；
  目标失效 = 现有分类化错误（not_found / scoped 排除）含档位名与配置值；空表 = `no_tiers`；
  损坏 = `tier_table_invalid` 带路径与原因、不回落另一张表。全部派发数 0、run 不创建、记账零写入。
- **子进程零派发件**（B19）：`PI_SUBAGENT_SELF_RECORD_ID` 非空的子进程无注入段、无派发工具。
- **静态边界**（B20）：档位文件写调用只在 runtime 写路径（extensions / subagent-core 零写点）；
  全仓无 registerVirtualModel。

### 证据

- **B**：派发回执 / record.model / journal model.overridden 帧（展开值词形取证）。
- **C**：两份 JSON 文件内容前后对照；mock LLM 捕获的请求体（系统提示段 / model 字段 /
  `reasoning_effort` 旁证）；探针 `PASS/FAIL/RESULT` 输出行。

### 证不了

- 真实 LLM 对档位语义的利用质量（mock LLM 只证通道与字段，不证模型行为）。
- 用户 agentDir 覆盖形态下 runtime 与扩展读到两个目录的行为分歧（已知风险 7，fail-visible）。

### Gotchas

- mock 模型条目必须声明 `reasoning: true`，否则请求体无 `reasoning_effort` 字段——思考等级断言
  优先取 spawn 参数 `--model provider/id:level` 词形或 record 字段，请求体字段只作旁证。
- pi session 文件延迟写入：首条用户消息前 session 文件可能不存在，探针读取要容忍。
- 四象限解析规则表与 E2E-MODELRES-01 单测同源（ADR-0218）：本域探针证真机展开链，
  单测证规则矩阵，两边不互替。

---

## tiers.composer · composer 档位入口（popover / 行内联动 / 继承恢复 / 窄宽 / 多视图 / 不可用展示）

- **通道**：A（popover 结构 / 徽标 / flash / 行内容）+ C（会话覆盖文件落盘 / 删除）
- **前置**：`requires` = faux；依赖 `session.create` `model.list`（supportedLevels 源）`tiers.table`
- **用于**：`scenarios/model-tiers-b10-composer-popover.mjs` `b11-inline-pickers` `b12-reset-override`
  `b14-multi-view-sync` `b15-narrow-density` `b17-missing-model`（仓内薄壳 `e2e/model-tiers/` 转发）

### 入口（用户 POV / 协议 / 副作用点）

- **用户 POV**：composer 右簇「档位」按钮（图标 + 文案 + badge=档位数，位于指标位与模型按钮之间，
  `composer-tiers-btn` / `composer-tiers-badge`）→ popover `model-tiers-popover-body`：标题 +
  来源徽标（继承全局默认 / 本会话覆盖）+ 档位行（`model-tier-row[data-tier-id]`）+ 添加钮 +
  底注「改动即保存 · 下一条消息生效」。窄宽 fit=3 退化为图标 only（badge 保留，
  `data-slot-model-tiers=aggregated`）。
- **协议**：行内编辑经 `session.setModelTiers`（继承态首编 = 复制默认表落会话覆盖）；
  恢复继承 = `session.clearModelTiers`（删覆盖文件 + popover 行回到默认表内容）；
  多视图同步 = `session.modelTiers` 广播。
- **副作用点**：会话覆盖文件 `<dataDir>/ext-sessions/<sid>/model-tiers.json` 出现 / 消失；
  「已生效」flash。

### 驱动

```js
await ui.click('testid=composer-tiers-btn')            // 开 popover
await ui.expectVisible('testid=model-tiers-popover-body')
await ui.click('testid=tier-add-btn')                  // 添加档位
await ui.fill('testid=tier-add-input', tierId)
await ui.click('testid=tier-add-confirm')
```

### 断言（期望终态 / 失败信号）

- **结构**（B10）：按钮在右簇正确位（DOM 顺序）、popover 五件齐全、继承态徽标「继承全局默认」。
- **首编复制**（B10）：继承态添加档位 → 徽标切「本会话覆盖」+ flash + 覆盖文件出现且原档位保留。
- **行内联动**（B11）：行内模型按钮 = composer 同款下拉（搜索 + provider 分组 + 选中勾）；
  行内思考按钮只列该模型 supportedLevels；换到 supportedLevels 更少的模型 → 档位钳制
  （协议对账 `session.getModelTiers`）。
- **恢复继承**（B12）：有覆盖 → 恢复链接在场 → 点击 → 文件删除、行回默认表、徽标回「继承全局默认」；
  无覆盖 → 链接不在场。
- **多视图同步**（B14）：popover 打开时另一视图经协议改表 → 已打开 popover 行刷新为 reply 终态，
  不重开弹层；广播帧在场。
- **窄宽密度**（B15）：fit=3 → 图标 only、bar 单行不换行、聚合按钮与发送位在场。
- **不可用展示**（B17）：手改覆盖表指向目录外模型 → 行显示「模型不可用」（danger 色）+ 配置值；
  其它行正常；该行下拉仍可打开（不阻塞编辑）。

### 证据

- **A**：截图（popover / 徽标 / flash / 窄宽 bar）+ DOM 断言输出（testid 在场与文本值）。
- **C**：覆盖文件出现 / 消失 + 内容对照（fast/deep 保留的复制语义）。

### 证不了

- badge / 徽标的像素级视觉（归 visual 基线族）；popover 内滚动容器行为（无长表 fixture）。

### Gotchas

- 七个 UI 剧本共用同一 dev 实例（资源键 `dev-app`）串行；**每个剧本结束必须把全局默认表恢复为空、
  删会话覆盖**（acceptance 已知风险 5）；异常退出后重跑前先手动复位。
- 剧本起步态 = 全局默认表预置 fast/deep 后新建会话（继承态）；直接复用旧会话可能带脏覆盖。
- 行内 popover 是嵌套 Popover（B11 已实测 reka 嵌套开合正常）；若外层被连带关闭按 E20 裁决
  抽列表体子组件，禁弱化断言。

---

## tiers.settings · 设置页模型档位分区（全局默认表管理）

- **通道**：A（nav / 表单 / 错误提示）+ B（`config.setModelTiers` 写侧）+ C（全局文件落盘）
- **前置**：`requires` = faux（无对话轮，faux 仅满足 launch 的 LLM 通道前提）；依赖 `env.ready`
- **用于**：`scenarios/model-tiers-b13-settings-section.mjs`（薄壳 `e2e/model-tiers/b13-settings-section.mjs`）

### 入口（用户 POV / 协议 / 副作用点）

- **用户 POV**：设置页左侧导航「模型档位」项（深链/点击进 `model-tiers-page`）→「默认档位」卡：
  档位行（id / 模型 / 思考等级）、「＋ 添加档位」、删除；底部说明含存储位置
  （model-tiers.json 路径）与「下一条消息」生效文案。
- **协议**：`config.setModelTiers`（整表写，reply/view 读回）；非法名写侧整条拒绝。
- **副作用点**：`<agentDir>/config/model-tiers.json` 落盘；`config.modelTiers` 广播。

### 驱动 / 断言

- nav 项存在且可进入内容页（`SETTINGS_NAV=modelTiers`）。
- 添加档位 fast → 全局文件落盘且 `tiers[0].id=fast`（`GLOBAL_FILE_WRITTEN`，以文件内容为准）。
- 底部说明含存储位置与生效时机文案（`STORAGE_NOTE_SHOWN`）。
- 非法名（如大写开头）保存 → 界面错误提示在场 + 文件内容不变（`INVALID_NAME_REJECTED_UI`）；
  界面拒绝是 B7 写侧校验九种非法表的 UI 投影。

### 证据

- **A**：截图（分区 / 错误提示态）+ DOM 断言输出。
- **B/C**：`config.getModelTiers` 读回 + 全局文件内容前后对照。

### 证不了

- 会话级生效（设置页只管全局默认表；会话覆盖归 tiers.composer）。

### Gotchas

- runtime `getPiAgentDir()` 与用户 agentDir 覆盖可能落到两个目录（已知风险 7）——断言文件路径
  以 RPC view 的 `path` 字段为准，不自行拼 `<dataDir>/agent`。
- 写侧损坏拒入（文件非法时不静默重置），修复指引含文件路径；断言「文件不变」而非「UI 恢复」。
