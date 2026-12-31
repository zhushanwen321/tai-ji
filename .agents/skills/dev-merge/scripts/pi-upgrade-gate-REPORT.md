# pi-upgrade-gate 交付报告（2026-12-31）

pi 新版本发现 + taiji 已用 pi API 兼容性纯机器规则门。skill 自包含（零第三方依赖、默认离线、零 LLM），不依赖仓库生产源码改动。

## 改动文件（均在 `.agents/skills/dev-merge/`，workspace 共享实体，不入 git）

| 文件 | 改动 |
|------|------|
| `scripts/pi-upgrade-gate.mjs` | 新增（约 1150 行）：版本发现 / 已用 API 扫描 / 两版导出面比对 / CHANGELOG Breaking 交集 / pi-semantics.json piAnchor 存活检查 / 结构化 JSON 输出 / `--self-test` |
| `scripts/machine-gates.mjs` | `GATE_IDS` 增 `pi-upgrade`（smoke 之后）；新增 gate 执行块（verdict → PASS/WARN/SKIP/FAIL 映射）；头注释门清单同步 |
| `SKILL.md` | §4 机器门清单表新增 `pi-upgrade` 行；新增「pi-upgrade 门：判定与 pi 机械升级应用」小节（compatible 时按 `details.upgradeChecklist` 机械升级 + 复跑确认 no-update）；`--only` 定向复跑枚举补 `pi-upgrade` |
| `scripts/pi-upgrade-gate-report-real-1.8.0-to-1.12.0.json` | 本报告同批：真实仓库全量结构化判定结果快照 |
| 本文件 | 交付报告 |

## 机制摘要

- **verdict 四值**：`no-update`（本地最新稳定 tag == 声明版本）/ `compatible`（有新版且缺失导出、声明变更、Breaking 命中已用 API、piAnchor 失效全部为零且声明-实装一致）/ `review-required`（任一非零，WARN 不阻塞合并）/ `skip-no-repo`（自动发现落空）。
- **machine-gates 映射**：no-update/compatible → PASS；review-required → WARN（warnings[] 带 `pi-upgrade:` 前缀）；skip-no-repo → SKIP + disclosures；输出不可解析/exit≠0 → FAIL（kind tool-error）。两档默认都跑，支持 `--only pi-upgrade` 定向复跑。
- **repo 发现优先级**：`--repo` > `PI_UPGRADE_REPO` > 动态候选（taiji root 的 `..` / `../..` 下探测 `pi-mono-workspace` 工作树或 `.bare`）。显式指定无效 → exit 2 工具错误；自动候选落空 → skip-no-repo 披露。默认离线（本地 tags），`--fetch` 显式才联网。
- **与仓库既有门禁分工**：本门 = 升级前发现；`scripts/check-pi-sync.mjs` = 升级提交期派生锚点跟随；`scripts/check-pi-semantics.mjs` = 升级后实装一致 + verifiedWith 探针。三者零重叠。
- **机械比对细节**：扫 packages/extensions/apps 源码 import 面（排除 node_modules/dist/apps 下 resources 构建产物；含 `import type`/花括号/默认/命名空间/动态导入/子路径）；两版 tag 的导出面用 git show + 解析 src/index.ts 及 `export *` 递归链（visited 防环；wildcard exports 键 `./providers/*` 参与；无 exports 字段回退 main/types）；Breaking 解析取 `(current, latest]` 开闭区间；piAnchor 检查先取「旧 tag 基线文件内真实出现的标识符 token + 注释剥离」再判新 tag 存活，两 tag 均无 src 对应的 build-only 路径进 `anchorUnmapped` 如实披露不计失效。
- **退出码**：0 = 完成分析（任何 verdict）；2 = 用法/工具错误。

## 真实仓库判定结果（feat worktree，pi 1.8.0 → 本地最新 tag v1.12.0）

**verdict = review-required（WARN 不阻塞）**，运行耗时约 6-8s。明细：

| 维度 | 结果 |
|------|------|
| 缺失导出（missingUsedExports） | 0 —— 121 个已用符号（pi-coding-agent 67 / pi-ai 35（root 23 + providers/all 7 + compat 4 + models 1）/ pi-tui 18 / pi-schema 1）导出面在新 tag 完整 |
| 声明变更（changedUsedDeclarations） | 0 —— 无 value↔type 翻转 |
| Breaking Changes | 2 条（pi-tui 1.11.0 `Spacer.render()` 返回类型、pi-coding-agent 1.10.0 codemode `reachesTools`），均与已用符号零交集 |
| piAnchor 失效（anchorMissing） | **2 条，已逐条人工核实为真实漂移**：PS-84 `findExtensionModelDefaults`（v1.8.0 源码 2 处命中 → v1.12.0 零命中）、PS-90 `createToolSearchDocument`（v1.8.0 2 文件命中 → v1.12.0 零命中）；另有 223 条锚点机械检查存活 |
| anchorUnmapped | 2 条如实披露（PS-15 symbol 无标识符 token；PS-44 build-only 路径两 tag 均无 src 对应） |
| preExistingUnknown | 1 条：`ProviderConfigInput`（v1.8.0 根导出面本就没有该符号，历史遗留，只披露不判缺失） |
| 版本一致性 | 根声明与 node_modules 实装一致（pi 四包均 1.8.0），runtime pi-ai pin 1.8.0 一致 |

升级可行性结论：**已用 API 面完全兼容**，风险集中在 2 条 pi 语义锚点漂移（升级后需按 dev-flow 探针族重验 `docs/pi-semantics.json` 对应条目 PS-84/PS-90 并改写 claim 或退役条目）。机械升级命令清单已生成在报告 JSON `details.upgradeChecklist`（5 步），SKILL.md「pi 机械升级应用」小节承接。**本分支未实际执行 pi 升级，未改动任何仓库版本**。

## 验证结果

1. **`--self-test` 20/20 通过**（夹具临时 git 仓库 v1.0.0→v1.1.0，跑完自清理）：覆盖 no-update / compatible / 缺失导出（export-removed bar）/ Breaking 命中已用符号（1.1.0 bullet 命中 bar、下界版本开区间排除）/ piAnchor 失效（基线 token 存活→消失）/ skip-no-repo（自动发现落空）/ 显式无效 repo 工具错误。
2. **真实仓库 gate 运行**：`node scripts/pi-upgrade-gate.mjs --json --out /tmp/pi-upgrade-real.json` → verdict review-required，明细见上节；结构化字段齐全（currentVersion/latestVersion/verdict/isNewVersion/usedApiSummary/missingUsedExports/changedUsedDeclarations/breakingChanges/anchorMissing/details）。
3. **machine-gates 集成**：`machine-gates.mjs --base dev-0.13.21 --tier lite --only pi-upgrade` → exit 0，`.review/machine-gates.json` verdict=pass-with-warn，gate 记录 `pi-upgrade WARN`，warnings[] 正确挂 `pi-upgrade:` 前缀，明细文件落 `.review/machine-gates-logs/pi-upgrade-result.json`。
4. **无 git 脏改动**：运行后 `git status --porcelain` 计数 0（`.review/` 已 gitignore；夹具全部在 os.tmpdir() 且自清理）。

## 风险与边界（如实声明）

- **词面匹配限制**：Breaking 交集与 piAnchor token 检查是确定性词面匹配，不判语义等价——改名后旧名消失会判失效（宁可误报），新名兼容不会自动认定；`review-required` 的最终裁决归人。
- **离线边界**：默认只看本地 tags，本机仓库落后 upstream 时「最新」是本地最新，不是 npm/上游最新（`--fetch` 可拉 tags；tag 与 npm 发布仍有滞后窗口）。
- **解析盲区**：TS 导出面靠正则解析（非完整 AST），宏生成/构建期注入的导出可能漏；漏报会落 `preExistingUnknown` 披露而非假绿，当前真实仓库仅 1 条披露。
- **piAnchor 基线过滤的边界**：token 以「旧 tag 基线文件出现」为判据，注记里的普通英文词若恰好在基线代码中出现仍可能被纳入判定（当前实测弱信号 0 条）；symbol 完全是中文描述时如实进 `anchorUnmapped`。
- **upgradeChecklist 是机械映射**：列出的是 check-pi-sync/check-pi-semantics 两门禁覆盖的锚点与命令序列，不含语义裁决（探针族重验、claim 改写仍需 dev-flow 承接）。
- **review-required 不阻塞合并**：WARN 语义由门禁设计决定——升级与否由本次合并负责人显式决定并记入汇报，不存在静默路径（SKIP 亦有披露）。
