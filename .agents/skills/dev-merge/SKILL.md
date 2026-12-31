---
name: dev-merge
description: >-
  Use when 将当前 feature worktree 的分支合并到兄弟 dev-x.x.x 集成 worktree 并清理源
  worktree。分两档：lite（默认，只跑机器门，不走 reviewer 审查）与 pro（完整机器门 +
  横切 reviewer 审查循环）。触发词："dev-merge"、"/dev-merge"、"合并到 dev"、"合并 worktree"
  、"lite 合并"、"pro 合并"。不用于 合并到 main 并发布（用 merge skill）、创建/管理 worktree
  （用 worktree-manipulate）。
---

# dev-merge

把**当前 feat/fix worktree** 的分支合并进兄弟 `<workspace>/<dev-branch>` 集成 worktree，合并完成后清理源 worktree 与分支（默认清理）。

## 1. 参数、档位与边界

**输入**：
- 目标 dev 分支名（必填，同时是目录名，如 `dev-0.13.20`）。无参数时列出 `../dev-*` 让用户选，不猜。
- 档位（可选）：`lite`（**缺省**）或 `pro`。用户说「pro」「pro 档」「走完整审查」时用 `pro`；说「lite」「只跑机器门」或没指定时用 `lite`。

| 档位 | 机器门（同一脚本 `machine-gates.mjs`，子集随 `--tier` 分支） | reviewer 审查 | 合并与清理 |
|---|---|---|---|
| `lite` | 默认档测试优先：全仓默认档 `pnpm test`（`unit-default`）+ typecheck×5 + 守卫族 + test-growth + 静态/冒烟门；**不跑 coverage 整包插桩 / metrics** | **不跑** | 传播硬检查 → `dev-merge.sh merge` → `cleanup` |
| `pro` | 全量机器门：`unit-default`（全仓默认档单测）+ `quality-gates` 全套五组（含 coverage 增量/单文件门、blindspot、metrics）+ `test-budget` | `review-fix-loop` 承载 3 恒派 + 触发维度审查循环 | 同 lite |

**硬边界**：
- 只做本地集成合并，**不 push**（push 须用户明确授权）；合并到 main 发布走 `merge` skill；建/删 worktree 的其它操作走 `worktree-manipulate`。
- **并发约束**：目标 dev worktree 同一时刻只允许一个 dev-merge 在跑。目标 worktree 已存在时先 `git -C ../<dev-branch> status` 确认无冲突/merge 中间态，且其 git 目录无 `MERGE_HEAD`/`CHERRY_PICK_HEAD`（`dev-merge.sh merge` 也会硬拦 `MERGE_HEAD`/`CHERRY_PICK_HEAD`）。占用中则等其收尾或换目标线。
- **cwd 与路径**：所有命令在源 feat worktree 根目录执行（`cd <feat worktree>`，bash cwd 不跨调用持久，每条命令写全路径或子 shell）。skill 脚本一律用 `"$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/..."` 动态拼接；`.agents` 是 workspace 根共享实体的 symlink，skill 内脚本全 worktree 即时生效，不受分支介质错速影响。

## 2. 流程对照

| 步骤 | lite | pro |
|---|---|---|
| ① 工作区与 commit 整理 | 跑 | 跑 |
| ② 机器门（同一脚本，子集随 `--tier` 分支） | 跑（无 coverage/metrics 插桩） | 跑（全量含 coverage/metrics） |
| ③ 横切审查（reviewer） | 跳过 | 跑（仅改测试/文档时可按 §5 跳过） |
| ④ 传播检查 | 跑（硬门 block，软提示汇报） | 跑 |
| ⑤ 合并与清理 | 跑 | 跑 |

## 3. 第 ① 步：工作区与 commit 整理（AI 决策，脚本不代劳）

1. 看 `git status --short`（tracked + untracked 全量）：
   - 本次会话改动 → 显式路径正常 `git commit`（完成即提交）。
   - 非本次会话产生的 tracked 改动 → **不提交、不修改、不丢弃**，先问用户。
   - untracked → 本次会话产物按需纳入或删除，来源不明问用户。
2. 进入第 ② 步前 `git status --short` 必须为空（`.review/` 已在仓库 `.gitignore` 忽略，门禁产物落这里不会弄脏工作区；`machine-gates.mjs` 内建 precheck 也会拦截脏工作区）。
3. **commit 粒度**：`git log --oneline $(git merge-base github/main HEAD)..HEAD` 只有少量逻辑批次 commit 时直接跳过；有大量 `wip`/`fixup`/自动小散笔时，先按 merge skill 阶段 0.5 的粒度清单在源 worktree 整理（禁动非本次会话改动）。

## 4. 第 ② 步：机器门（两档共用脚本，子集随 `--tier` 分支）

命令（cwd = 源 feat worktree；`--tier` 按本次档位显式传 `lite` 或 `pro`，不传缺省为 `lite`）：

```bash
node "$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/scripts/machine-gates.mjs" --base <dev-branch> --tier <lite|pro>
```

**档位分工原则（测试主门 = 默认档纯 mock 单测，插桩覆盖率与集成池测试归 pro 与 CI）**：
- **两档共通跑 `unit-default`**：全仓 `pnpm test`（`scripts/run-unit-tests.mjs`）——只跑默认档 mock 单测，默认排除 `integration-fs-pool.json` 真文件系统池与 `@real-impl` 真测文件，内建负载无关的 `CPU_BUDGET_SECONDS` CPU 预算门。它最先给测试反馈，也是默认档全量单测的硬门。
- **`lite` 不跑 `coverage` 整包插桩与 `metrics`**：`coverage-gate.py` 测量覆盖率时会带 `TAIJI_TEST_INTEGRATION=1` 对改动包整包跑（含 `fs.watch` 等 OS 文件事件集成测试），插桩叠加 OS 事件超时会让未改动的集成用例连坐否决合并。因此增量覆盖率、单文件覆盖率与 CRAP/metrics 门由 `pro` 档与 CI/PR 门禁承担；`lite` 专注默认档单测 + 类型 + 静态卫生 + 冒烟 + 默认档 test-growth。
- **pro 档同样先跑 `unit-default`**：保证全仓默认档单测全绿后再进 coverage/metrics 全量门。

- 结果判定：退出码 `0` = 无 FAIL 门；`1` = 有 FAIL 门；`2` = 参数/runner 错误。
  **权威终态读 `<cwd>/.review/machine-gates.json`** 的 `verdict`（`pass` / `pass-with-warn` / `fail`）与 `gates[].status`（`PASS`/`WARN`/`SKIP`/`FAIL`），不要只凭 stdout 人读行文判断。每个门的完整子进程日志在 `.review/machine-gates-logs/<id>.log`。
- `--only` 定向复跑时，`machine-gates.json` 只在 **同 `base` + 同 `headCommit` + 同 `tier`** 下合并历史门记录（旧无 `tier` 字段产物视同 `pro`）；跨档或换 commit 不并缓存。`--qg-only` 显式指定子组时覆盖档位默认子组（两档均可定向复跑 `coverage` 等指定组）。
- 子进程**不设墙钟强杀**（遵守 ADR-0190），按固定顺序串行执行（防 quality-gates 锁冲突与 junit 互覆）。

### 机器门清单

| id | 内容 | FAIL 处置要点 |
|---|---|---|
| `precheck` | 非 main/dev 分支、非 detached、无 MERGE_HEAD、tracked+untracked 干净 | 按清单 commit 自己的改动或询问用户；禁 `git add -A` 盲提交 |
| `unit-default` | 全仓默认档 `pnpm test`（`scripts/run-unit-tests.mjs`：纯 mock 单测，默认排除 fs 池与 `@real-impl` 真测，内建 CPU 预算门；两档恒跑、紧随 precheck 最先执行） | 正面修失败测试或代码；禁改 `run-unit-tests.mjs` 的 `CPU_BUDGET_SECONDS` 抬预算（调预算须用户裁决），禁删测试规避 |
| `changeset` | `scripts/changeset-check.mjs --base <dev> --json`：private/ignore 声明 FAIL；缺 changeset 判 WARN 不阻塞 | WARN 由主 agent 分类：实质对外改动起草 `.changeset/*.md`（**只声明 `@zhushanwen/*` 可发布包，禁写 `@taiji/*` private 包**），纯内部/测试/注释改动跳过并写明理由。无效声明删 changeset 或移除对应包行 |
| `test-hygiene`（新增） | skill 内置增量 AST 检查（三点 diff 对 `merge-base..HEAD`）：①被改动的 `it/test` 块全弱断言（`toBeDefined`/`toBeTruthy`/`toBeFalsy`/无参 `toHaveBeenCalled` 等，DOM `.exists()` 与具体值断言豁免）；②同 describe 路径下重名 `it` 标题；③新增未挂门控的 `exec`/`execSync` 子进程调用。另有 `*ForTest`/`__*` 新增导出 WARN | 换具体值/结构断言、区分或合并重名用例、子进程挂 `TAIJI_TEST_INTEGRATION` 门控（或按 TEST-STRATEGY 合法豁免）。WARN 项披露即可 |
| `stale-ctx`（新增） | `scripts/check-stale-ctx-audit-coverage.mjs`（原孤儿守卫，防新扩展绕过 stale 语义审计，原只在没人调的 `extensions:lint` 里） | 按报错补登普查表或修包清单；脚本不存在时记 SKIP 并披露 |
| `smoke` | skill 内 `pi-extension-smoke.mjs`：真实 pi 加载本 worktree 全部扩展入口（零 LLM） | 按失败入口修 `package.json#main` 或加载期崩溃；`skip`（pi 不可用）不阻塞但必须披露 |
| `pi-upgrade`（新增） | skill 内 `pi-upgrade-gate.mjs`：读本地 pi git 仓库 tags 找最新稳定版，有新版则机械比对 taiji 已用 `@earendil-works/*` 包与符号（扫 packages/extensions/apps 源码 import 面，含 import type/子路径）在新 tag 的导出面缺失/变更、两版本间 CHANGELOG Breaking Changes 与已用 API 交集、`docs/pi-semantics.json` piAnchor 在新 tag 是否仍可机械定位（旧 tag 基线 token 过滤，无法机械映射的锚点如实披露不计缺失）；默认离线（本地 tags，不 fetch），零 LLM | verdict 映射：`no-update`/`compatible` → PASS；`review-required`（缺失导出/声明变更/Breaking 命中/piAnchor 失效任一非零，或声明与实装版本不一致）→ **WARN 不阻塞**，逐条复核明细后决定升级或显式跳过并记入汇报；`skip-no-repo` → SKIP 披露（`export PI_UPGRADE_REPO=<pi git-dir 或工作树>` 后 `--only pi-upgrade` 复跑）；输出不可解析 → FAIL tool-error。完整结构化报告落 `.review/machine-gates-logs/pi-upgrade-result.json`（verdict/missingUsedExports/changedUsedDeclarations/breakingHits/anchorMissing/anchorUnmapped/upgradeChecklist） |
| `quality-gates` | `quality-gates.mjs --side dev-merge --base <dev> --json`：`lite` 固定加 `--only typecheck,test,test-growth`（typecheck×5、4 守卫测试族 taste-lint/resources-plugins/builtin-ext-bundle/scripts-guards、无插桩默认档 test-growth 文件数与 CPU 棘轮）；`pro` 不加 `--only` 跑全套五组（另含 coverage 包 ≥80% / 单文件 ≥60%、coverage-blindspot、metrics）；传 `--qg-only` 时两档都按指定组跑 | 见下方「quality-gates FAIL 分型」 |
| `test-budget` | `pro` 档跑 `check-slow-tests.mjs --budgets`（用 `coverage.json` 的 `timing` 与 junit 按 `--tier coverage` 对账）；**`lite` 档固定非阻塞 SKIP**，理由写入 `disclosures`（coverage 未跑，默认档全量 CPU 预算已由 `unit-default` 承担） | 只做正面优化（mock 重组件/拆套件/消 setup 泄漏），**禁止改 `test-budgets.json` 抬高数字**；无标定前提时门自身判 SKIP，如实披露不阻塞 |

### quality-gates FAIL 分型与定向复跑

1. **`needsBaseline: true`（首见包 `test-growth`）**：按根 `AGENTS.md` 2026-12-22 standing policy，**主 agent 直接登记基线，不逐次问用户、不派 fixer 改快照**：
   - 主 agent 先确认该包测试耗时已正面收敛（有明显浪费先优化），再跑结果 JSON `detail` 里给出的 `node scripts/test-growth-gate.mjs --base <dev> --accept --reason "<正面收敛说明>" --accept-keys "<包目录逗号>"`，显式路径单独 commit `scripts/test-growth-snapshot.json`（禁同时提交其它改动）。
   - 然后定向复跑 `machine-gates.mjs --base <dev-branch> --tier <lite|pro> --only quality-gates`（`--tier` 必须与本次合并档位一致，`pro` 不传 `--tier` 会退成 lite 子组、丢掉 coverage 分母）。
2. **`kind: "tool-error"` 或 exit 2（锁冲突/环境/工具错误）**：不派盲改代码的 fixer。锁冲突先查是否有别的会话在跑 quality-gates（等其结束或人工协调后重跑，**不要并发重跑**）；环境问题按报错恢复后带 `--tier` 重跑 `--only quality-gates`。
3. **普通质量门 FAIL**：主 agent 直接修，或派 coder 子 agent 修（任务书写明：只修本次失败直接相关的门项，显式路径 commit，禁 `--no-verify`，禁改 `test-growth-snapshot.json`、禁 `--accept`）。
   - 修完 commit 后优先**定向复跑**失败门：`machine-gates.mjs --base <dev-branch> --tier <lite|pro> --only quality-gates`（也可传 `--qg-only typecheck,test` 等组缩小范围；`pro` 复跑 coverage 用 `--qg-only coverage`）。
   - **pro 档 coverage 门测试失败的额外归因要求**：pro 的 `coverage` 子组带 `TAIJI_TEST_INTEGRATION=1` 整包跑，若红因是未改动 `src/` 的 OS 集成测试（如 `fs.watch` 超时）而非改动代码或覆盖率不达标，先单独无插桩复跑该失败测试文件并记录归因，不得直接放宽覆盖率阈值或给快照 `accept`；仅覆盖率数值不达标按补测试/豁免裁决正常流程处理。
   - 每个失败门最多 2 轮修复；仍红停下呈报用户失败详情，**不进第 ④/⑤ 步合并**。
   - 其它门定向复跑用 `--only test-hygiene`（或 `unit-default` / `changeset` / `stale-ctx` / `smoke` / `pi-upgrade` / `test-budget` 组合，复跑时同样带 `--tier`），不必每次重跑全套。

### pi-upgrade 门：判定与 pi 机械升级应用

`pi-upgrade` 是纯机器规则门（`pi-upgrade-gate.mjs`，自包含零第三方依赖，`node <skill>/scripts/pi-upgrade-gate.mjs --self-test` 可独立自检）：

1. **版本发现**：当前版本 = 根 package.json 的 `@earendil-works/pi-coding-agent` 声明（并与 node_modules 实装对账，不一致记入 `details.versionMismatch` 并判 review-required）；最新版 = 本地 pi git 仓库 tags（`v*` 稳定版，semver 最大）。仓库解析优先级：`--repo` 参数 > `PI_UPGRADE_REPO` 环境变量 > 动态候选（taiji root 的 `..` / `../..` 下探测 `pi-mono-workspace` 工作树或 `.bare`）；不写死绝对路径，显式指定无效报工具错误 exit 2，自动候选落空判 `skip-no-repo`。`--fetch` 显式传参才联网 fetch tags，缺省离线。
2. **兼容性机械比对**（仅当有新版）：扫描 packages/extensions/apps 源码（排除 node_modules/dist/apps 下 resources 构建产物）import 面两版 `@earendil-works/*` 导出面（git show + 解析 src/index.ts 及 re-export 链）判缺失（export-removed / module-missing）与声明变更（value↔type 翻转）；解析两版间 CHANGELOG Breaking Changes 与已用符号求交；pi-semantics.json piAnchor 在新 tag 的存活检查（旧 tag 基线 token 过滤 + 注释剥离；两 tag 均无 src 对应的 build-only 路径在 `anchorUnmapped` 如实披露，不计失效）。
3. **与仓库既有门禁分工**：本门是升级前发现；`check-pi-sync.mjs`（派生锚点跟随）与 `check-pi-semantics.mjs`（实装一致 + verifiedWith 探针）在升级提交期/升级后跑，三者不重叠。

**gate 判定 `compatible` 时的机械升级应用**（命令清单已按目标版本插值在报告 `details.upgradeChecklist`，按序执行）：

1. 版本声明 bump：根 package.json devDeps（pi-coding-agent/pi-ai/pi-tui，精确版本禁 caret）→ `packages/runtime/package.json` 双 pin → `extensions/*/*/package.json` pi 依赖跟随（check-pi-sync S5 对账）。
2. 构建期派生锚点：`.github/workflows/build.yml` `PI_VERSION` env → `scripts/prepare-pi-resources.sh` 默认值 → `packages/shared/src/pi-distribution.ts` `PI_VERSION` 常量 → `packages/shared/src/constants.ts` `KNOWN_PI_API_TYPES`（S6 红时报错打印期望值）。
3. `ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install` → `pnpm gen:builtin-providers` 重生成快照并同 commit → `bash scripts/prepare-pi-resources.sh` 下载新 pi 二进制（自动缓存）。
4. 机器门复验：`node scripts/check-pi-sync.mjs` → `node scripts/check-pi-semantics.mjs`（verifiedWith 过期时按报错输出的探针族重验命令跑探针，全绿后把 `docs/pi-semantics.json` verifiedWith 批量更新为新版本再复跑）。
5. `pnpm test`（unit-default 同口径）确认无回归；升级落**独立 commit**（`chore: upgrade pi to x.y.z`，不夹带业务改动）。
6. 复跑本门确认 verdict → `no-update`：`node <skill>/scripts/machine-gates.mjs --base <dev-branch> --tier <lite|pro> --only pi-upgrade`。

升级时机由本次合并负责人决定：`compatible` 不强制升级（PASS 放行）；`review-required` 升级前必须逐条复核漂移明细。本分支不实际执行升级时在汇报记一句「pi 有新版 x.y.z，gate 判定 compatible/review-required，未升级」。

## 5. 第 ③ 步：横切审查（仅 pro 档）

**可跳过条件**：`git diff --name-only $(git merge-base <dev-branch> HEAD)..HEAD` 全部命中测试文件（`__tests__`、`*.test.*`、`*.spec.*`）或 `.md` 文档 → 跳过并在汇报写一句理由。触及任一其它源码文件即跑。

**审查对象与维度**：分支增量（`<dev-branch>` 作为 target，`review-fix-loop` 内部自动 `merge-base` 锁基点，保证审查 diff 与本分支增量一致、不混入 dev 线积累）。恒派 3 维 + 触发 3 维（定义在 `<skill>/agents/`，绝对路径用 `"$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/agents/..."` 解析）：
- 恒派 `batch1`：`review-business-logic.md,review-arch-boundary.md,review-data-governance.md`（绝对路径逗号分隔）。
- 触发（命中才加进 `batch2`；**无触发则完全不传 `batch2`**——`review-fix-loop` 要求 `batchN` 编号连续、非空）：
  - diff 触及 `tsup.config.` / `electron-builder.` / `.github/` → 加 `review-electron-build.md`；
  - diff 触及任意 `package.json` / `pnpm-workspace.yaml` / `.changeset/` → 加 `review-monorepo-impact.md`；
  - diff 触及 `extensions/**/src/**` → 加 `review-extension-api.md`。

**执行步骤**：
1. 生成动态约束清单：`node scripts/select-constraints.mjs --base "$(git merge-base <dev-branch> HEAD)"`（产物含 `<cwd>/.review/constraints.md`，把其绝对路径写进 `reviewPrompt`）。脚本失败则不派审查（先排查 base 与仓库状态）。
2. 发起 `review-fix-loop` workflow：
   - **pi 宿主**：用 `workflow_run` 工具，`name` 取 `<available_workflows>` 里 `review-fix-loop` 的 `<location>` 绝对路径；参数**只放 `args` 对象内**（boolean/number 传 JSON 原类型，勿传字符串）：
     ```js
     {
       targetType: "git-diff",
       target: "<dev-branch>",
       autoCommit: true,
       maxRounds: 4,
       batch1: "<3 个恒派 reviewer .md 绝对路径逗号串>",
       // batch2: "<触发的 reviewer .md 绝对路径逗号串（有才传）>",
       reviewPrompt: "<审查范围 = 分支增量（merge-base(target,HEAD)..HEAD）；约束清单见 <cwd>/.review/constraints.md（只核对执行列标 review 且归本维度的条目）；测试改动另按 test-quality 写后五查核对（断言能否抓回归/是否弱断言/测试专用缝隙）；每个问题给出 Fix suggestion 与证据>",
       fixPrompt: "只修复申报的问题与直接相关文件；显式路径 commit，禁 git add -A、禁 --no-verify；禁修改 scripts/test-growth-snapshot.json 或执行 --accept；遇到 pre-commit 拦截按报错正面修复",
     }
     ```
   - 发起后**等完成通知**，不要 bash sleep 或轮询。需要状态查询只用 `workflow_control(action="status", runId=...)` 做一次失联排查。
3. 终态处置（简洁三档）：
   - **可继续**：workflow 收敛/clean，或剩余项只有 suggestion/minor（随分支带走，写进汇报与 commit/TODO 说明）。若结束时工作区留有本轮自动修复的未提交改动，先核对归属（仅属本轮修复的文件）commit 后再继续。
   - **仍有 must-fix / stuck / max-rounds**：主 agent 先核对剩余清单真实性（防误报）；能直接正面修则修并显式 commit（修后跑相关测试），需要业务取舍或连续修不好的停下来呈报用户，**must-fix 未清不合并**。
   - **fix-failure / aggregator-failure / review-failure**：读返回的 `message`/run 目录报告，按恢复指引处理；修不了则呈报用户，不在失败状态硬合并。

## 6. 第 ④ 步：传播检查（两档共用）

硬检查语义 = **目标线 ⊇ main**（合入落点线不落后 main；不以源 feature 线落后为由拦截）。

```bash
# 目标 worktree 已存在（每条命令自包含 cd）：
cd <workspace>/<dev-branch> && node scripts/check-line-propagation.mjs --target HEAD
# 目标 worktree 不存在、但分支已存在（在源 worktree 内跑）：
cd <feat-worktree> && node scripts/check-line-propagation.mjs --target <dev-branch>
# 目标分支也不存在：跳过并在最终汇报记一句（第⑤步将基于 main 新建，构造性 ⊇ main）
```

- **硬红 = block**：在目标 dev worktree 内 `git merge main`（需先在目标线解决合并提交），再重跑 `--target HEAD` 转绿后才进第 ⑤ 步。目标 worktree 不存在而分支存在的，先用 `git-cwt <dev-branch>` 建好目标 worktree 再做 `git merge main`。
- **软提示与文件交集**（兄弟线未传播摘要 + `node scripts/cross-branch-overlap.mjs`）：作为信息项汇总进最终汇报呈报用户即可，**不作为中途停等逐线裁决的门槛**；若交集显示高风险重叠，在汇报里明确点出供用户决定后续线粒度吸收。

## 7. 第 ⑤ 步：合并、冲突与清理

### 目标分支不存在时的 base 选择（先于 `merge` 子命令判断）

`dev-merge.sh merge` 在目标 worktree 不存在时会自动创建，且**自动创建分支恒以 `main` 为 base**。因此：
- 用户要求新 dev 基于**队尾 dev**（DEV-WORKFLOW §5 操作 2「高版本包含低版本」）时：**先**用 `git-cwt <dev-branch> <队尾dev分支>`（在源 worktree 内执行，git-cwt 在 PATH）创建目标 worktree 并检出既有/新建分支，**再**跑 `dev-merge.sh merge`（目标 worktree 已存在则不会重建）。
- 用户明确基于 main 新建（或队列为空）→ 直接跑下面的 `dev-merge.sh merge`，脚本自动创建。

### 合并

```bash
cd <feat-worktree> && bash "$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/dev-merge.sh" merge <dev-branch>
```

读 `<cwd>/.review/merge-result.json`（脚本终态结构化文件）的 `status`：
- `merged` / `already-merged` → 直接进 cleanup。
- `conflict`（exit 2，`conflictFiles` 数组）→ 在**目标 dev worktree** 解冲突（每条命令自包含 `cd`）：
  1. 按两侧改动意图合并，两侧都看不懂时停下问用户，不猜。
  2. **测试文件冲突解完先跑相关测试再 commit**（防机械保留两侧同名 `it` 导致旧标题带新断言假绿）。
  3. `cd <workspace>/<dev-branch> && git add <解决后的文件> && git commit`（走 pre-commit，问题当场全修，禁 `--no-verify` / `SKIP_*`）。
  4. commit 完成后 **`cd <feat-worktree>` 回到源 worktree**，再跑 cleanup（cleanup 靠 cwd 定位待删源 worktree）。

### 清理源 worktree（默认自动执行；仅用户明确说「不清理」才跳过）

```bash
cd <feat-worktree> && bash "$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/dev-merge.sh" cleanup <dev-branch>
```

- 脚本安全闸已内置：未合并拒绝删、源 worktree `git status --short` 非空（tracked+untracked）删除前拒绝、写句柄占用 `lsof` 预检（默认拒绝并列 PID；主 agent 核实为扎根本 worktree 的 dev 实例后精确 `kill <pid>`，或用户授权后加 `--kill-occupants`，**宿主进程链永不自动杀**）、taiji 孤儿进程预清闸。清理拒绝时按报错排查后重跑，**不要擅自 `git clean -fd` 强删来源不明文件**。
- 删除语义 = `rm -rf <源目录>` + `worktree prune` + `branch -D`。
- **完成权威判据**：`<workspace>/<dev-branch>/.review/cleanup-result.json` 的 `status === "cleaned"`（写在 dev 侧）。cleanup 成功后当前会话的 cwd 已不存在，**立即停止一切后续 bash 调用**（包括 `git worktree list` / `git log` 复核——`cd <别处>` 也救不了 cwd 已被删的工具层拒绝；还需读文件只用 `read` 工具读 dev 侧 `cleanup-result.json`）。随后直接输出合并总结：目标 dev、档位（lite/pro）、合并 commit、各机器门结论（含 WARN/SKIP 与 `test-growth` 基线登记情况）、pro 审查结论、已清理的 worktree/分支、未推送声明。
