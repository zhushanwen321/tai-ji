# 派发模型档位（model-tiers）

用户给「模型 + 思考等级」的组合起具名档位（如 `fast` / `deep`），subagent / workflow / managed
session 派发时按名引用——agent 说「用 fast 跑」即可，不必记具体模型串。档位表两级：全局默认表
`<agentDir>/config/model-tiers.json` + 会话覆盖表 `<dataDir>/ext-sessions/<sid>/model-tiers.json`；
展开在派发 spawn 边界完成，run 发布快照后一个 run 内解析不随文件变化。

> 权威层：capability = [capabilities/model-tiers.md](../capabilities/model-tiers.md)
> （`tiers.table` / `tiers.composer` / `tiers.settings`）+ 覆盖矩阵行
> [P0-P1-COVERAGE.md](../capabilities/P0-P1-COVERAGE.md) P1 段第 6 行；可执行剧本 =
> `scenarios/model-tiers-b1x-*.mjs` 七件。本文件是叙事摘要。

## Sub-features

- `mt-table` 档位表契约：读侧三态（ok / empty / invalid，不回落另一张表）、系统提示注入段、
  四入口派发展开与 tier_not_found / no_tiers / tier_table_invalid 失败信号、run 级快照。
- `mt-composer` composer 档位入口：右簇按钮 + popover（来源徽标 / 行 / 添加 / 底注）、行内
  模型与思考下拉复用、恢复继承、窄宽图标 only、多视图同步、「模型不可用」展示。
- `mt-settings` 设置页「模型档位」分区：全局默认表管理（添加 / 改模型 / 删除 / 非法名界面拒绝）。

## How to get to it (user POV)

- composer 右簇「档位」按钮（badge = 档位数）→ popover 直接编辑当前会话表。
- 设置页左侧导航「模型档位」→「默认档位」卡管理全局表。
- 派发侧：agent 工具调用传档位名（subagent_start / workflow_run / create_managed_session /
  set_session_model 等），对用户表现为子任务用了配置的模型。

## Driving it (verify-taiji)

Preconditions：

- faux 实例即可（UI 面零 LLM 消费）；七个 UI 剧本共用 dev 实例（资源键 `dev-app`）串行，
  每剧本结束把全局默认表恢复为空 + 删会话覆盖（复位自律）。
- 真机探针（T1-T4 / B1-B23）自带 mock LLM 与 tmp 目录自建自删，不依赖实例：
  `node scripts/model-tiers-probe/<case>.mjs`（cwd = 仓库根）。

- **表契约**。跑探针 t1-t4（注入段 / 派发展开 / 会话覆盖取代 / run 快照）与 B5/B8/B9
  （失败信号三族）；断言取 `PASS/RESULT` 输出行。
- **composer 面**。跑薄壳 `node e2e/model-tiers/b10-composer-popover.mjs --repo . --artifacts-dir
  .run/model-tiers-artifacts/b10`（b11-b17 同形）：断言退出标记 contains（TIER_BUTTON_IN_BAR、
  SOURCE_BADGE=session、OVERRIDE_FILE_WRITTEN 等）。
- **设置页面**。`e2e/model-tiers/b13-settings-section.mjs`：添加档位 → 全局文件落盘；
  非法名 → 界面错误提示 + 文件不变。
- **Proof**。UI 剧本三件套（截图 + DOM 断言输出 + 档位文件对照）落 artifacts 目录；
  探针的输出行本身就是断言证据。

## Gotchas

- 思考等级取证优先取 spawn 参数 `--model provider/id:level` 词形或 record 字段；mock 模型条目
  必须声明 `reasoning: true` 否则请求体无 `reasoning_effort`（请求体字段只作旁证）。
- 剧本起步态 = 全局表预置 fast/deep 后**新建会话**（继承态）；复用旧会话可能带脏覆盖表。
- 档位文件写调用只在 runtime 写路径（B20 静态扫描守边界）；扩展 / subagent-core 侧出现写点即违规。
- 逐 case 命令与预期 contains 的权威表 = 树形交付运行目录 acceptance.md case 表（不入仓）；
  资产登记对账由 `scripts/model-tiers-probe/b23-e2e-map-registered.mjs` 机器检查。
