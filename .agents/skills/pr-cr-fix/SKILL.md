---
name: pr-cr-fix
description: >-
  PR 完整生命周期 skill：开 PR → 多维 review → 修 must-fix → pre-merge → 推 PR。
  触发词："review and open PR"、"review 完开 PR"、"把 review 问题修了开 PR"、
  "pr-cr-fix"、"review → PR"、"提交 PR"、"创建 PR"、"push"、"提交代码"、
  "push 前检查"、"pre-push"、"review"、"审查代码"、"code review"、"帮我看看代码"。
  不用于 仅提交/推送不建 PR 的纯 git 操作（直接 git commit + git push）、
  或 push 失败排查/CI 故障诊断。
---

# PR 完整生命周期 Skill

开 PR → 多维 review → 修 must-fix → pre-merge → 推 PR。本 skill 是 PR 工作流的唯一入口。

## 前置条件 [MANDATORY]

- taiji git worktree 中，当前分支相对 main 有 commits（`git log "$PR_BASE"..HEAD` 非空）
- 有 GitHub CLI（`gh`）认证
- 全局安装 fallow（`npm i -g fallow`）——阶段 1.5 度量门禁依赖
- pi 环境走路径 1（pr-lifecycle 仓内流程脚本）：完整生命周期 = `workflow_run` 工具，`name` = 当前 taiji worktree 根下 `scripts/workflows/pr-lifecycle.js` 的**绝对路径**（本流程私有脚本，不进 `<available_workflows>`，勿在清单中查找），参数放 `args` 对象；只跑 review+fix 循环（不进门禁、不开 PR）时用内置 `review-fix-loop`（`review-fix-loop` 仍在 `<available_workflows>` 清单内，同样走 `workflow_run` + `args`）
- zcode 环境走路径 2（原生 workflow）：完整生命周期 = `CreateWorkflow` 以 `path` 指向本仓自带的 `.agents/skills/pr-cr-fix/workflows/pr-lifecycle.dwf.ts`（实体在 workspace 根共享，ADR-0074）+ args；只跑 review+fix 循环（不进门禁、不开 PR）时用全局 saved workflow `review-fix-loop`（`~/.zcode/workflows/`，无需额外安装）
- 两平台 pr-lifecycle 产物均由单源生成（单源在仓内 `packages/subagent-core/workflows/project-src/`，仓内构建入口 `node packages/subagent-core/scripts/build-project-workflows.mjs` 生成 pi 产物（`pr-lifecycle`/`merge`/`dev-merge-gates` 落 `scripts/workflows/`，`wait-until` 落包 `workflows/`）；`<workspace 根>/.agents/workflows/scripts/build-workflows.mjs` 薄壳可再同步 4 个 zcode `.dwf.ts`，`--check` 不写文件只校验）；产物不得手工维护，改语义改仓内共享源后重建。两平台均可选传观测参数 `taskId` + `executionId`（同给才启用阶段观测，缺省零行为差异；pi 侧在 `args` 对象内传字段）

## 调用约定

- `cwd`：git 根目录绝对路径（`git rev-parse --show-toplevel`）
- 确定性脚本主 agent 直接跑，不派 subagent：阶段 1.1 static gate、1.5 / 1.6 两道 gate、阶段 3a 终局三道 gate
- 阶段 2 由主 agent 直接派 workflow（路径 1 pi 跑 pi 版 pr-lifecycle 单 workflow 全链 / 路径 2 zcode 跑 zcode 版 pr-lifecycle 单 workflow 全链）或 reviewer subagent（路径 3 手工兜底），不经 subagent 封装；修复 / 补测试派 worker subagent。路径 1/2 下阶段 1 → 1.5/1.6 → 2 → simplify → 3a 全部由各自 pr-lifecycle workflow 编排，主 agent 不逐步执行（见「路径 1」「路径 2」节）；路径 3 按下列各阶段手工走。主 agent 全程只做编排 + Gate 校验 + push 前用户授权确认

---

## 阶段 1：开 PR

### 1.1 static gate（typecheck + lint，不跑测试）

主 agent 在当前 feature worktree 内直接跑（不是 main worktree）：

```bash
bash scripts/pr-pre-merge.sh --skip-tests --quiet
```

- 模式语义：typecheck **三处**（extensions + runtime + renderer）+ lint 全仓；测试步全跳过——review 前不以无插桩口径跑测试（review/修复后读数全过期），测试统一由阶段 1.6 coverage-gate 承接（插桩口径）。marker 照写，`result` 反映 typecheck + lint
- 禁止 `--no-verify` / `SKIP_LINT=1` / `SKIP_EXTENSION_LINT=1`；build 默认跳过（`PR_PRE_MERGE_SKIP_BUILD=1`），全量打包由 CI 跑

**Gate-1a**（硬 gate）：exit 0（marker `result=PASS`）才继续。FAIL 按输出中失败步骤派对应工种 worker 修复后重跑（`typecheck:extensions` / `typecheck:runtime` / `typecheck:renderer` / `lint`）。

**Gate-1a.5**（changeset 自动补全）：`.review/premerge-result.json` 的 `changeset.status` 为 `"warn"`（改了 `extensions/**/src/` 但无 changeset，WARN 不 FAIL；旧脚本形态缺该文件或缺 changeset 字段时回退按 premerge 输出中的 `WARN changeset-check` 子串判定——降级通道与移除条件见 pr-lifecycle workflow 同名注释）→ **主 agent 按 diff 逐包分类后自动处理，不 AskUserQuestion**（判断所需信息全在 diff 里，弹窗把判断推给人的代价高于 PR 内审查；[HISTORICAL] 曾为弹窗模式，用户反馈每次执行都被打断、多数 WARN 是纯注释类噪声，2026-08-23 改为自动分类）：

- **实质行为改动**（逻辑/接口/行为变化）→ 自动起草 `.changeset/<slug>.md`：type 初判按分支 conventional commits（feat→minor / fix→patch / BREAKING→major），body 英文写用户可感变化（进 CHANGELOG，遵守根 AGENTS.md changeset 准则）
- **非发布改动**（纯注释/类型注解/测试/零行为差重构）→ 跳过，在阶段汇报中列明「包名 + 跳过原因 + 证据」
- 已删除的包 checker 自动跳过（package.json 读不到）；WARN 本身不清除（事实记录），只 FAIL 才阻塞

changeset 文件随 PR diff 可审可改；type 终判仍在 merge 阶段人工定（与「PR 阶段初判、merge 人工定」SSOT 一致）。缺失 changeset 的后果：merge 时 `changeset version` 不 bump → publish 不发 → bug fix 静默丢失。dev-merge 第 1.6 步 gates 恒跑 `node scripts/changeset-check.mjs`（缺失时 WARN + 起草指令，见 dev-merge SKILL），dev 线 changeset 缺失在合入时点即暴露。

### [MANDATORY] PR_BASE：判定基点单一变量（阶段 1 开局先定）

**开局先确定 `PR_BASE`，后续所有 diff/增量口径统一用它**：`PR_BASE` = 本分支的 base 分支 = 目标 dev 分支（DEV-WORKFLOW §3「PR base = 目标 dev 分支」；从 dev 队列登记或分支创建记录确认，如 `dev-0.11.16`）。只有 dev→main 的终局 PR 才用 `PR_BASE=main`。所有门禁命令的 `--base`、`git log/diff <base>..HEAD` 口径一律传 `"$PR_BASE"`（pr-lifecycle workflow 发起时同理传 `args.base = "$PR_BASE"`）。口径错位的后果：按 main 举证时「分支增量」= 整条 dev 线未发布内容 + 本分支改动——周期后段 coverage/metrics 增量按 dev 全线行数计算（红的不是本 PR 的问题）、changeset WARN 反复列出 dev 线包、Gate-1a.5 为非本 PR 的包起草多余 changeset。

### 1.2 自动生成 PR title 和 body

**[MANDATORY] 从分支所有 commit 自动生成，英文，无需用户提供。**

1. 收集分支所有 commit：`git log "$PR_BASE"..HEAD --format="%s%n%b---"` + `git diff "$PR_BASE"..HEAD --stat`
2. 生成 PR title：conventional commit 风格（`fix(scope): short summary`；多 scope 取最核心的，或省略 scope）
3. 生成 PR body：`## Summary`（改动目的）+ `## Changes`（逐条列各 commit 关键改动，合并相关条目；有 `.changeset/*.md` 一并展示）+ `## Test plan`（typecheck/test/lint 结果）。breaking changes 必须标明

### 1.3 Push 并创建 PR

**bare repo workspace 注意**：`origin` 指向本地 bare repo，GitHub 的 remote 叫 `github`。

```bash
# 方式 A：用 pr-submit.sh（自动检测 PR 是否已存在、仅内容变化时更新）
bash scripts/pr-submit.sh --title "$PR_TITLE" --body "$PR_BODY" --base "$PR_BASE"

# 方式 B：直接 gh 命令
git push github HEAD
gh pr create --repo zhushanwen321/tai-ji \
  --head "zhushanwen321:$(git branch --show-current)" \
  --title "$PR_TITLE" --body "$PR_BODY"
```

**Gate-1**：`pr_url` 匹配 `^https://github\.com/.+/pull/\d+$`。`force_push=true` 时，阶段 3b 推 PR 加 `--force-with-lease`。

### 1.4 [OPTIONAL] skill YAML 规范校验

本会话修改过实体 skill 文件（`<workspace 根>/.agents/skills/` 下任意文件——skill 已脱离 git 跟踪，PR diff 不再包含 skill 改动，改用会话内改动事实作为触发判据）时，PR 创建前运行本 skill 内置校验脚本（依赖第三方 PyYAML，缺失时 `pip3 install pyyaml`）：

```bash
# 校验 skill SKILL.md 的 frontmatter（name/description 必填且 name 必须与 skill 目录名
# 完全一致；description 须为双引号字符串或块标量）。路径参数收 SKILL.md 文件路径或
# glob 模式，不能传目录（传目录抛 IsADirectoryError；glob 无匹配时 exit 1，判读见下）
python3 <workspace 根>/.agents/skills/pr-cr-fix/scripts/validate-skill-yaml.py <SKILL.md 文件路径或 glob 模式>
# 示例：一次校验本仓全部实体 skill
python3 <workspace 根>/.agents/skills/pr-cr-fix/scripts/validate-skill-yaml.py '<workspace 根>/.agents/skills/*/SKILL.md'
```

- 强制检查项：frontmatter `name` 必填且与 skill 目录名完全一致——zcode skill 发现机制按目录名装载 skill，两者不一致时触发器与实际装载名脱节；`description` 必填非空且为双引号字符串或块标量（`>-` / `|`）——单引号是合法 YAML 但违反项目约定，计 error
- `--fix` 自动修复 plain 与双引号转义两类问题（就地改写 SKILL.md，带写副作用，修后重跑校验确认）；单引号违规不自动修，须手工改为双引号或块标量
- 退出码判读（程序化消费加 `--json`，2026-11-04 结构化）：exit 0 = 全部通过；exit 1 时按 stdout JSON 的 `kind` 字段区分成因——`no-match` = glob 模式没匹配到任何 SKILL.md 文件（查路径与模式本身，与 skill 内容无关）；`invalid` = 有文件挂了校验（按 `errors[]` 的 file+message 逐条修）。人读模式（不带 --json）的文本输出照旧：`No files matched.` 行 / `ERROR:` 行语义同上

## 阶段 1.5：度量快照 + Gate-1.5（硬门禁）[MANDATORY]

确定性代码度量（圈复杂度 / 循环依赖 / 重复 / 死代码），机器计算、脚本判定，不经 LLM。**未过 Gate-1.5 禁止进入阶段 2。**与 1.6 的执行顺序：**coverage-gate 先跑、metrics-gate 后跑**（理由见 1.6）。

### 执行（主 agent 直接跑）

```bash
python3 .agents/skills/pr-cr-fix/scripts/metrics-gate.py --base "$PR_BASE"
```

- 产出 metrics.json 于 pr-review 产物目录 `~/.agents/skill-data/pr-review/<project-slug>/`（fail/warn 清单 + 高 CRAP 靶子清单；实际目录经 `node scripts/skill-data-dir.mjs pr-review` 解析，本节下称「pr-review 产物目录」）；exit 1 = fail，exit 2 = 工具错误（中止；fallow 缺失时同样 exit 2 并给出安装命令）
- 阈值 SSOT = 仓库根 `.fallowrc.json` 的 `health` 节；脚本读取该文件，禁止在命令行另传阈值

### Gate-1.5 判定

| verdict | 含义 | 动作 |
|---------|------|------|
| `fail` | 有 fail 级 introduced 问题 | **打回**：派 worker 修复 → 重跑本脚本，上限 3 轮；超限停手上报用户 |
| `warn` | 仅 warn 级 | 放行；metrics.json 的 warn + targets 清单随 gates 输出呈报为机器报告（不做逐条 LLM 核查，见「metrics warn 档消费约定」节） |
| `pass` | 干净 | 放行 |

### 门禁项分级

- **fail**：introduced 函数圈复杂度 > 15；新增循环依赖；新增无法解析的 import（全部）
- **warn**（降级为机器报告，随 gates 输出呈报）：introduced 认知复杂度 > 15 / CRAP ≥ 30 / 死代码等 13 类（完整清单见 scripts/metrics-gate.py 的 `WARN_DEAD_CODE_KINDS`）；新增重复块

设计理由：fallow audit 无 warn 档、无真实覆盖率时 CRAP 是静态估算（噪声大），metrics-gate 用同一份 audit JSON 显式双轨判定——结构性硬指标 fail，覆盖率相关指标 warn（机器报告，不做逐条 LLM 核查）。

## 阶段 1.6：增量覆盖率门禁（Gate-1.6）[MANDATORY]

> **[HISTORICAL 2026-08-21] 曾有稳定假 pass，根因已修复并双向验收**（真实 diff 17 包
> 非空报告全绿 exit 0 + 高阈值探针 fail 方向 exit 1）。主因：OK 路径漏记 `report[pkg] =
> entry`，全部包 OK 时 report 恒空被 `all(空)==True` 判 pass；同批修复 basename 兜底误配、
> hoisting 幻影依赖（改按 package.json 声明判定，24 个 vitest 包已全部声明
> @vitest/coverage-v8）、extensions/shared 三层目录漏切、git diff 瞬态空输出四项加固。
> 完整根因链与守卫见 coverage-gate.py 头部 [HISTORICAL] 段。守卫原则：**记账不闭合
> （迭代数 ≠ 报告条目数）与 all-SKIP 一律 exit 2（工具错误），绝不静默 pass**。

**口径 [MANDATORY]**：**增量覆盖率 ≥ 80% 才达标**（业界事实标准：Sonar Way 默认「coverage on new code ≥80%」门禁，调研见 `references/coverage-industry-research.md`）。与 Gate-1.5 互补：Gate-1.5 是静态结构度量（不跑测试），Gate-1.6 跑测试量「新代码有没有被测到」。与 renderer 全量 thresholds gate（vitest.config 内、CI 强制）互补：全量阈值防整体退化，增量阈值防「新代码不写测试」。TEST-STRATEGY.md §7「以增量覆盖率为准」的工具化落地。

**执行顺序：coverage-gate 先跑，metrics-gate 后跑。** coverage-gate 产出 pr-review 产物目录的 coverage.json `files` 节（全文件级真实 lcov 覆盖率），metrics-gate 消费它把 complexity warn 中**真实文件覆盖 ≥80%** 的条目移入 covered 列表（出 warn、保留证据链），替换 fallow 静态估算。阶段 1 初跑与 3a 复跑均按 **coverage → metrics** 顺序；coverage.json 缺失或 base 不匹配时 metrics-gate 自动降级静态估算（不阻塞，报告标注 `fallow-static`）。两道 gate 都失败时按上下文重合度聚合派发：失败常同文件同源，主 agent 把两份失败明细（uncovered_files + metrics fail 清单）合成一份修复任务派单个 worker（同一文件的多类问题一次修完），修完 commit 后按序重跑两道——对应 zcode 路径 2 gate-suite step 的同款约定。

### 执行（主 agent 直接跑）

**运行位置必须是 feature worktree 根目录**：repo 根按当前 cwd 解析，在 main worktree（HEAD=base）本脚本得到的空 diff 会伪装成「无带 src/ 改动的 vitest 包」的 pass。脚本侧检查默认拦截：HEAD 与 base 指向同一 commit 时按工具错误 exit 2 终止（报错含跑错位置归因——常见成因：在 main worktree 跑 / worktree 参数传错——与恢复指引「核对执行位置后重跑」）；确属同 commit 口径自检时显式传 `--allow-same-commit` 放行（放行后保留 WARN 不静默）。

```bash
python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base "$PR_BASE"
# diff 含 packages/shared/**/src/** 时传下游追加（extension 下游已自动传播，无需传参）：
python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base "$PR_BASE" --extra-packages packages/runtime,packages/renderer
```

- 参数按空格分隔取值（`--flag value`）；等号写法（`--base=develop`）与未识别参数会 fail-fast exit 2，`--flag` 缺值同样 exit 2 并给出用法
- 自动检测 base...HEAD 改动过 `src/` 的 vitest 包（含 `extensions/shared/<lib>` 三层目录），逐包跑 `vitest run --coverage`（lcov），解析 lcov DA 行命中 × git diff 新增行号（精确路径匹配），算**可执行新增行覆盖率**
- **判定**：任一被 gate 包增量 < 80%（默认）、**文件级增量门槛违规**（新增可执行行 ≥8 的单文件自身覆盖率 < 60%，防单文件盲区被包百分比稀释；可调 `--min-file-incremental` / `--file-gate-min-lines`）或测试失败 → `verdict=fail` exit 1；**登记式豁免**：`scripts/coverage-file-exempt.json`（路径→理由映射）登记的文件退出文件级门槛（包级仍卡），报告 file_gate.exempt 可见不静默（组合根装配面/跨环境分支等单轨不可达形态适用）；**单测+集成分并合计算**（2026-12-04 用户裁决 B+A）：测量运行显式设 `TAIJI_TEST_INTEGRATION=1` 同次插桩跑池测试——池文件不再被 FS_POOL_EXCLUDE 排除，lcov 即两轨行级并集（不存在折算），80% 的对象是改动的代码、每个有改动的包逐个过线；**池内轨道披露**：专属测试在集成池登记（`test-guard/integration-fs-pool.json`，机器判据 = mkdtemp 闭包，`scripts/integration-fs-pool-scan.mjs --subjects` 唯一同源导出）的文件逐文件随 coverage.json `pool_track` 披露（其覆盖主要来自集成池执行），同时照常计入包级与文件级分母——披露仅供定位，不参与红绿豁免；披露数据失败只降级出声，不改判红绿；记账不闭合 / all-SKIP / git 瞬态异常 / HEAD==base 跑错位置且未显式传 `--allow-same-commit` → exit 2（工具错误，修复后重跑）；产出 pr-review 产物目录的 coverage.json（packages 增量口径 + file_gate 违规/豁免清单 + pool_track 披露 + files 全文件级真实覆盖率 + files_without_lcov 盲区清单 + headCommit 锚——记录生成时的 HEAD hash，供 pr-pre-merge 校验读数未过期）。SKIP 语义：按 package.json **声明**判定（非 node 解析），出现 SKIP 即配置漂移，按报告内指引补声明
- **下游传播（两种机制，互补）**：
  - **shared 手工传播**：包选择只收自身有 `src/` 改动的包，shared 改动不传播下游；diff 含 `packages/shared/**/src/**` 时传 `--extra-packages packages/runtime,packages/renderer`——实跑两包全量插桩测试，作为 shared 改动的下游兜底。**连带效应**：renderer vitest.config 内的全量 thresholds（CI 强制口径）随之生效，thresholds breach 视同测试失败走 FAIL 路径（与本次改动无关的全量退化同样拦截；该失败输出与 uncovered_files 增量口径不同源，排障注意区分）
  - **extension 下游自动传播**（2026-10-16 增；数据源 = 仓库根 `extension-dependencies.json` 反向映射，与 check-extension-dependencies.mjs 同源）：diff 含被 extensions 依赖的 `packages/*/src/**` 时，依赖方 extension 目录**自动**并入包集实跑测试，无需传参——下游包无 src/ 改动、增量口径恒过（total=0 → 100%），价值在测试执行：依赖方测试失败即 FAIL。当前映射：`packages/extension-protocol` → 10 个 extension；`packages/subagent-core` → notify-ledger-host / canvas / session-manager / subagent-workflow；`packages/session-core`、`packages/zcode-session-source` → session-reader；`packages/session-delivery`、`packages/zcode-subagent-cli`、`packages/pi-subagent-cli` → subagent-workflow。**背景**：#42 subagent-core 重构（dormant 复活即迁出）破坏 subagent-workflow 的 B6 e2e 旧断言，PR 阶段零可见、靠 merge 前全量套件兜住（595a02acb 补救）——本机制把该盲区前移到 PR 门禁。**边界**：传播源只含 `packages/*`（extension→extension 不传播）；一跳不递归；`--packages` 探针模式不自动传播（探针 = 定向读数）；stdout 打 `DOWNSTREAM` 行、报告包条目带 `downstream_of` 字段，不静默
- `--packages <pkg[,pkg2...]>` 是交集过滤器（支持逗号分隔多包；单包/子集探针用，会以探针产物覆盖 coverage.json，探针后重跑全量恢复）；`--extra-packages <pkg[,pkg2...]>` 是追加器（同样支持逗号分隔多包），两者语义不同、可共存。**注意**：修复 worker 还在运行时本地读数会被污染——Gate-1.6 必须在干净工作区（全部改动已 commit）跑
- 排障降载开关：时序类随机失败（单包复跑绿、gate 跑红）时用 `TAIJI_COVERAGE_GATE_SERIAL=1 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base "$PR_BASE"` 串行复跑——该 env 使测试文件串行执行，只排除 CPU 并发对时序敏感用例的干扰，不改变断言与覆盖范围

**Gate-1.6 判定**：fail → 派测试专项 subagent 补测试 → 重跑（上限 3 轮）。补测试优先级看 coverage.json 的 uncovered_files 清单（按可执行新增行缺口排序）。集成门控用例红（`TAIJI_TEST_INTEGRATION=1` 已随测量运行开启）与单测红**同轨同责**：修复任务书禁以 skip / 改门控 / 删断言方式消除失败——正面修法 = 修实现或把断言对齐现行契约（2026-12-04 用户裁决 H）。

**同 HEAD 读数复用（2026-12-04 用户裁决 C；G2-2 收据协议承接）**：同 HEAD 的 coverage/metrics 复用判定唯一归口 G2-2 门禁收据协议（`scripts/gate-receipts.mjs`）——quality-gates 与 pr-pre-merge 门内读侧跑前验收据，六要素全等即跳过重跑并在输出披露 `reused`；pr-lifecycle 的绿锚（`gate-suite-result.json` 与 `gateSuiteAnchorUsable()`）已删除，final-gates 对 coverage/metrics 直调 py 门保守照跑（复用发生在门内部读侧），workflow 层不自建第二判定轨（见设计文档 G2-2 实现登记 ⑦）。HEAD 前移即 head-mismatch 重跑，失效判定与 coverage.json 的 headCommit 锚同语义。

**并行度与耗时记录**：gate 逐包跑 `vitest run --coverage`，默认 `--maxWorkers=3`（全局规则「case 并发度 ≤3」；`TAIJI_VITEST_MAX_WORKERS` 可覆写）。每次运行把墙钟写进 coverage.json 的 `timing` 节（`total_wall_seconds` + 逐包 `wall_seconds` / `retried`），供下方「耗时预算门禁」对账；预算以 3 worker 为前提，改并行度须重标。

**reportsDirectory 竞态自愈**：vitest coverage 的临时目录是 `<包>/coverage/.tmp`；另一个 vitest coverage 实例在同一包目录启动时会清掉整个 coverage 目录，本实例随后写 `.tmp` 报 `Something removed the coverage directory … multiple Vitests with the same "coverage.reportsDirectory"`。gate 命中该特征的失败包会自动清理 `.tmp` 残留并以 `--no-file-parallelism` 串行重跑该包一次（stdout 打 `TIMING <包>: coverage reportsDirectory 竞态自愈…` 行）；重跑仍失败按 FAIL 报出——核对同一 worktree 是否有并行的 coverage 运行（quality-gates 与 pr-lifecycle gate-suite 不要同时跑）。其余失败不重试。

### 耗时预算门禁（测试耗时）[MANDATORY]

**登记处 = `scripts/test-budgets.json`**（独立登记 SSOT；文件存在 = 门禁启用）。每条预算带依据（测量日期 / 测量窗口的背景负载条件 / 原始数据位置 / 观测包络），数字按机器类别标定（现行 = 10 核 mac 本机实测，其他机器类别须另标定）。预算数字只由用户裁决修改——任何 gate 失败都不构成改数字的理由。

**判定口径**（唯一检查器 = `scripts/check-slow-tests.mjs --budgets`；跑完后读 junit 与墙钟记录做事后对账，不做中途终止）：

| 判定 | 判定量 | 证据来源 |
|------|--------|---------|
| 包总耗时 | 该包 junit 全部 `<testsuite time>` 之和（套件时间总和，不是墙钟）。两档口径分别取预算：非插桩 = `vitest run`；插桩 = `vitest run --coverage`（gate 默认 3 worker） | 本次运行产出的 junit |
| gate 自身墙钟 | 固定值预算；或「固定开销 + 所跑各包 coverage 墙钟预算之和」（所跑包未全部登记时不判定并披露） | coverage.json / metrics.json 的 `timing` 节 |

**接线**：
- 路径 1 / 2（pr-lifecycle workflow）的 gate-suite step：coverage-gate 测试全绿后，复用同一次运行的 junit 与 `timing` 对账（插桩口径），不重跑测试；测试本身红的那轮不对账（测试红的 junit 不代表真实耗时）。
- dev-merge 边界：`scripts/quality-gates.mjs` 的 `test-budget` 门（见 dev-merge SKILL 第 1.6 步）。
- 路径 3（手工编排）：主 agent 在 Gate-1.6 通过后自己跑下方手工对账命令。

**FAIL 语义**：超预算 = 失败，不是警告。workflow 内与 coverage / metrics 失败同走 gate-suite 修复子循环（3 轮上限不变），修复任务书带超预算包的 junit 最慢套件与用例清单。

**修复约束 [MANDATORY]**：只做正面修法——mock 重组件子树使 import 变轻 / 拆套件 / 消除 setup 泄漏 / 去掉每用例重复装载；先单独复跑可疑文件，区分负载型超时与真实回归。**禁止**抬高任何超时或预算数字（`scripts/test-budgets.json`、vitest `testTimeout` / `hookTimeout`、`beforeAll` / `it` 的显式预算），禁止删有效测试或放宽断言换速度，用例必须真实执行。

**跳过与工具错误**：分支上没有 `scripts/test-budgets.json` → 跳过对账，终态 `skippedSteps` 披露 `gate-suite/test-budget`（quality-gates 侧为 `test-budget: SKIP` + detail WARN），不阻塞；未登记的包 / gate 不判定、逐项披露。登记文件结构非法 = 工具错误（exit 2），不自动重试，按报错修正登记文件。

**手工对账**：

```bash
# 非插桩口径：读当前已落盘的全部 junit（跑完 pnpm test:all 之后用）
node scripts/check-slow-tests.mjs --budgets --tier plain
# 插桩口径：coverage-gate 跑完后，按其实跑包对账；墙钟取 coverage.json 的 timing.total_wall_seconds
node scripts/check-slow-tests.mjs --budgets --tier coverage \
  --junit packages/renderer/test-results/vitest-junit.xml \
  --gate coverage-gate --wall-seconds <timing.total_wall_seconds> --ran-package packages/renderer
```

退出码：`0` = 预算内或无可判定项（输出逐行披露未登记 / 陈旧 / 缺失）；`1` = 超预算；`2` = 用法错误或登记文件结构非法。

### 怎么看覆盖率（人工排查）

- 单包全量 + HTML 报告：`cd <pkg> && npx vitest run --coverage`（renderer 已配 thresholds，跌破 exit 非 0；产物 `<pkg>/coverage/index.html` 浏览器逐行看）
- 增量口径（本 PR 新增可执行行的覆盖率）：`python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base "$PR_BASE"`
- CI 产物：PR checks 页 Test (renderer) job → artifact "coverage-report"（lcov + html）

renderer 全量阈值（lines 68 / stmts 66 / branches 56 / functions 60）由 CI 强制；其余包 provider 已全部声明（增量口径由 Gate-1.6 覆盖），全量 thresholds 先测量后设阈（见 TEST-STRATEGY §7）。

## [OPTIONAL] Mutation testing 深检

覆盖率证明「代码被跑过」，mutation score 证明「断言真能抓 bug」——覆盖率高但断言弱的测试抓不住回归。**触发条件**：Gate-1.5 靶子函数补测后验证断言强度 / 修 bug 后验证回归测试真能拦截。工具选型、定向跑法与判定参考见 `references/mutation-testing.md`。

## 阶段 2：review + fix

### 审查维度集：cr-fix 代码审查默认不派，显式 `reviewers` 参数是唯一开关

**审查分层**：dev-merge 承担重语义审查（业务逻辑 / 架构边界 / 数据治理恒派 + 三触发维度 + 质量门 + changeset，见 dev-merge SKILL.md）；pr-cr-fix 的 LLM 层 = 代码简化（simplify）+ 流程合规（pr-meta 的 changeset 复核与 PR 文案）+ 机器兜底。**cr-fix 的代码审查维度默认不派**——是否派发只由发起方显式 `reviewers` 参数决定（白名单裁剪），对所有分支一律如此，**流程不读分支名做任何决策**（分支名仅作披露展示）。

type-safety / test-coverage 两维度不在可选集内：类型与测试维度分别由 tsc + eslint 机器检查、coverage-gate 机器门禁与 TEST-STRATEGY.md 领域测试点附录承接（登记见 docs/constraints.json 现行条目）。某次改动需要额外代码审查时，人工传 `reviewers` 参数指定维度。

### 阶段 1.5 / 1.6 产物消费约定

metrics.json（阶段 1.5 必然产出）与 coverage.json（阶段 1.6）落在 pr-review 产物目录，是机器报告，消费方 = gates 的机器输出（dev-merge 侧由 `scripts/quality-gates.mjs` 聚合呈报，pr-cr-fix 侧由 gate-suite 的 coverage-gate / metrics-gate 输出承载）：

- **metrics warn 档**（含 `targets.high_crap` 靶子清单）降级为机器报告——gates 输出原样呈报清单，不做逐条 LLM 核查（warn 档是启发式信号，逐条核查发现密度低）；需要深查时人工调用 code-overdesign-audit / architecture-decay-audit
- **coverage.json** 的 `uncovered_files` 与 `files_without_lcov` 由 coverage-gate 自身机器判定（增量 <80% / 文件级门槛 / 无 lcov 记录 → FAIL），修复面走 gate 修复子循环，不经人审维度
- **循环依赖条目**（metrics fail/warn）由 review-monorepo-impact 消费（仅显式 `reviewers` 指定该维度时）


### 阶段 2 前置：约束动态加载（constraints.md 产物，落 pr-review 产物目录）

进入阶段 2 前主 agent 先跑（三路径共用，workflow 派的 review agent 与手工派的 subagent 都按 agent 定义内的消费约定自读）：

```bash
node scripts/select-constraints.mjs --base "$PR_BASE"
```

按 diff 范围从 `docs/constraints.json`（架构约束登记 SSOT）选择命中约束，落盘 pr-review 产物目录的 constraints.md：scope 为 `global` 的核心不变量每次必载，其余按改动路径前缀命中（只改 renderer 不载 extension 约束）。6 个 review agent 定义均含消费约定——清单「执行」列含 `review:review-<本维度>` 的条目必须逐条核对（条目归属以执行列 enforcement.agent 为权威，dimensions 分类值不参与归属判定）；需要完整表述时 Read「权威源」列指向的文档原文（清单里的 summary 仅导航）。

### [MANDATORY] 路径选择

**两版本 + 手工兜底**（完整 PR 生命周期 workflow 两平台产物由单源共享体生成，语义完全一致）：

- **pi 主 agent** → 路径 1（仓内内置 pr-lifecycle 单 workflow 全链）；只跑 review+fix 循环时用内置 `review-fix-loop`
- **zcode 主 agent** → 路径 2（zcode 版 pr-lifecycle 单 workflow 全链）；只跑 review+fix 循环时用全局 saved `review-fix-loop`
- **无 workflow 能力环境** → 路径 3（手工编排，上限 2 轮）

**review-fix-loop 宿主路由（循环本体）**：只跑 review+fix 循环（不进门禁、不开 PR）时按宿主路由——pi 主 agent 用 **pi 内置版** `review-fix-loop`（subagent-workflow extension 的 `workflow_run` 工具，`{"name":"<location>","args":{...}}`）；zcode 主 agent 用 **zcode 原生 saved workflow `review-fix-loop`**（全局注册 `~/.zcode/workflows/`，经 CreateWorkflow `saved: { name: "review-fix-loop", args: {...} }` 发起；`args.reviewers` = agent .md 绝对路径数组，等价 pi 版 `batch1`；`base` 等价 `target=main`；**`reviewers` 参数同名异义注意**：saved 版 = agent .md 绝对路径数组（必需），pr-lifecycle 版 = 路径子串白名单（可选，不传 = cr-fix 代码审查不派，见「审查维度集」节））。这两个「只跑循环」实体之间存在分叉（见下方差异登记表）；**完整 PR 生命周期的循环本体不分叉**——两版 pr-lifecycle 的 cr-fix 内联循环由同一份共享体单源生成（pi 产物 + zcode 产物天然同语义），与 zcode saved 版构成两份实现，改 saved 版或共享体的循环语义时须同步另一份。

两版 **pr-lifecycle 全链 workflow 语义完全一致**（同一份共享体单源生成，一致性由构建 + 对账测试保证；**3 个粗 step**：`prepare`（preflight）/ `local-verify`（全部本地门禁与全部 agent 归一：static-gate（含条件 skill-yaml）→ pr-meta（changeset 复核+缺失兜底）→ constraints → gate-suite → cr-fix（条件，默认不派）→ simplify → pre-ci-gate（CI 前确定性全集：`scripts/ci-pre-gate.mjs`）→ final-gates + 终态清扫 → orphan-sweep）/ `pr-submit`（代码冻结后一次 push 触发唯一一轮 PR CI + 开/更新 PR + 远端 ref 核验）），仅宿主发起形态不同（pi = `workflow_run`（`name` 传内置脚本 `<location>` 绝对路径、参数放 `args`）；zcode = CreateWorkflow path 发起）。共用的并行化与数据传递约定：review 阶段 **4 个一批分批并行**；聚合（独立 phase）去重合并各维度问题与修复指南（guidance）并按相关性与独立性**分组**；fix 阶段**按组并行派发（同时最多 3 组）**，commit 由循环统一显式路径执行（并行 fixer 不各自 commit）。数据传递 = **文件总线**：各角色产物全部落盘 run 目录（reviewer 报告 / aggregated.md / per-fixer 任务文档 `aggregate-4-fixer-<k>.md`，由循环从聚合分组数据确定性渲染——修复指南随文档直达 fixer），agent 之间不内联传递内容；结构化返回值只承载控制数据（计数/对账/分组 id）。

**循环本体行为差异登记表**（作用域 = pi **内置通用** `review-fix-loop` ↔ zcode 循环镜像——只跑 review+fix 循环场景的两个实体间的已知语义分叉，改任一侧前先查此表。**完整 PR 生命周期的 cr-fix 内联循环不分叉**：两版 prl 内联由同一份共享体单源生成 + zcode saved 版为另一份实现，共同熔断与复活语义：fixAttempts = 修复失败次数（仅 regressed 申报时 +1）、needs-redesign 要求条目 regressed（修了又坏）、deferred 条目跨轮保留台账且唯一复活入口 = reviewer 对注入清单的结构化 escalate 申报）：

| 差异点 | pi 内置 review-fix-loop（只跑循环） | prl 系循环镜像（zcode saved + 两版 prl 内联） | 备注 |
|---|---|---|---|
| converged 判定 | 新发现率收敛（convergeRounds 轮 ≤N 新问题且无 critical）+ 活跃清零 | 仅活跃清零（R1 全 clean 报 clean） | prl 系无「边修边冒新问题」防护，靠 stuck 兜底 |
| stuck 计数起算 | 对账数据缺失才计数式，R1 不起算 | 恒双轨且 R1 起算 | prl 系早一轮触发 |
| 会话墙钟超时 | reviewer/aggregator 1h | 无超时 | prl 系符合「任务级默认无超时」裁决（AGENTS.md 规则 19） |
| aggregator 失败 fallback | aggregated.md 解析 numeric fallback | fail-closed 无 fallback | prl 系防「结构化丢失→空 issues 假 clean」 |
| fixer prompt 增强 | minimal-fix 纪律 + 防注入 caution 段 | S7 checklist（行号锚点同步 + 依赖 pin） | 各自吸收不同实战教训 |
| pi 内置独有可选参数 | recheckAfterFix / fixAgent / reviewPrompt / fixPrompt / targetType=file\|dir\|text / fallowScan 前置批 / 多批 batch1..N / converge 参数 / rfl 仪表 | 无对应物 | 两版 prl 内联均无对应物；recheckAfterFix 需求出现时按需加 |
| autoCommit 默认 | false | saved 版 true；prl 恒统一 commit | 单跑 saved 不传参即产生 commit 副作用 |
| rawClean+对账残留走向 | 清 clean 名单重派 review 追账 | 进聚合管线多修一轮 | 两种「不假 clean」策略 |
| reviewer 定义投射 | agent .md 作为 systemPrompt（frontmatter model 传播） | 通用 persona + prompt 指示第一步 Read 定义文件 | 平台能力差异 |

#### 路径 1：pi 环境（pi 版 pr-lifecycle 单 workflow 全链）

**适用条件**：当前主 agent 是 pi agent，且有 `workflow_run` / `workflow_control` 工具（subagent-workflow extension 提供）。`workflow_run` 按脚本**绝对路径**调起：`name` 参数传当前 taiji worktree 根下 `scripts/workflows/pr-lifecycle.js` 绝对路径（`git rev-parse --show-toplevel` 取根；该私有脚本不随 npm 包分发、不进 `<available_workflows>`，也不指向 `.agents/workflows/`）。若该路径文件不存在（如分支未含此产物），先在当前 worktree 执行 `node packages/subagent-core/scripts/build-project-workflows.mjs` 生成。

> **[MANDATORY] 主 agent 直接派，禁止 subagent 封装**：`workflow_run` 异步后台运行，立即返回含 `runId` 的运行视图；完成通知（`wf-done`）经 `collect_results` 批量收取（collect id = runId），不要轮询 `status` 等完成。workflow 自己会派 review agent + fix agent，subagent 封装只是多一层中转，白耗 context。

**发起（`workflow_run`）**：调用参数只有两个字段——`name`（必填，上述 `<worktree 根>/scripts/workflows/pr-lifecycle.js` 绝对路径）与 `args`（参数对象；业务参数一律放 `args` 内，**禁止平铺到工具顶层**）：

```json
{"name":"<当前 taiji worktree 根>/scripts/workflows/pr-lifecycle.js","args":{"base":"main","maxRounds":10,"simplifyMode":"apply"}}
```

`args` 内字段：

| 字段（均在 `args` 内） | 说明 |
|---|---|
| `base` | 必填，门禁/审查基线 ref 名（dev→main 终局传 `main`，feature→dev 传目标 dev 分支；脚本要求非空，不再默认 `main`） |
| `worktree` | 可选，feat worktree 绝对路径（会话 cwd 已在该 worktree 时可省） |
| `maxRounds` | 可选，cr-fix 轮次上限（1-50，默认 10；按 JSON number 传） |
| `reviewers` | 可选，维度白名单（逗号分隔字符串，对 review-*.md 按路径子串匹配裁剪；缺省不传 = cr-fix 代码审查默认不派；显式传入 = 按白名单派发） |
| `simplifyMode` | 可选，`apply` \| `report`（默认 apply） |
| `skipSteps` | 可选，粗 step 跳过逃生舱（逗号分隔字符串，合法值 `prepare` / `local-verify` / `pr-submit`；不传 `pr-submit` 时 workflow 内一次 push，传 `"pr-submit"` 则停在 `awaiting-push` 且 `pushNeeded=true` 由主 agent 3b 手动 push） |
| `skipCrFix` | 可选布尔（默认 false）：仅跳过 `local-verify` 内的 `cr-fix` 子阶段（cr-fix 误报/申述经人工裁决后的重发接管逃生舱，不拆粗 step 粒度） |
| `taskId` / `executionId` / `sampleType` | 可选，阶段观测参数（`taskId` 与 `executionId` 同给才启用） |

- `workflow_control` 动作词表：`status`（查单个 run 视图）、`list`（本会话全部 run，唯一不需 `runId` 的动作）、`stop`（中断运行中的 run，不收终、可恢复）、`discard`（把 running/interrupted run 结算为 cancelled）、`resume`（恢复非终态中断 run，须 `runId`）、`setModel`（切换后续 step 模型，须 `runId` + `model`，可选 `thinkingLevel`）。
- workflow 按 `base` 锁 commit hash 后编排全部 3 个粗 step（`local-verify` 内完成全部代码修改、门禁与清扫后，才在末尾 `pr-submit` 一次 push 定稿代码并触发唯一一轮 PR CI）。主 agent 一次发起：已获 push 授权时只做「等完成通知 → 披露」；未预授权 push 时发起传 `skipSteps: "pr-submit"` 走 3b push 授权断点

**发起前披露义务 [MANDATORY]**（与路径 2 同款）：告知用户 simplifyMode 默认 **apply**——code-simplify 的「先报告、确认后改」确认断点已被该模式显式覆盖，**A 档（行为不变）高置信简化会在 push 授权之前自动改码并独立 commit**（`refactor: code-simplify — N 项`）；B 档（行为敏感）与低置信项只进报告不落地。用户不接受时传 `simplifyMode: "report"`。

**终态与处置**：return 契约与处置动作与路径 2 完全一致（`status=awaiting-push` 含 `prUrl/headSha/remoteSynced/pushNeeded/terminated/simplify/gates/subStages/sweptFiles/skippedSteps/review/nextAction`；`status=failed` 含 `failedStep/failedSubStep/error/failure（结构化 detail）/subStages/recovery`，pr-submit 已成功时另含 `prUrl`）——按路径 2「终态映射表」执行。**断点恢复规则**：非终态中断 run（用户 `stop` 或进程退出等）可用 `workflow_control {action:"resume", runId}` 按冻结源码恢复；failed 等终态不可 `resume`（会拒绝且不写事件），处置后重新 `workflow_run`（默认**不传 `skipSteps`** 全链重发：pr-submit 幂等更新既有 PR；cr-fix 误报人工接管传 `skipCrFix: true`；只有人工明确接管某个粗 step 时才传 `args.skipSteps`）。重发起前先确认无残留 gate 子进程（`pgrep -f "pr-pre-merge|coverage-gate|metrics-gate"`），避免与新 run 并发写产物目录。

cr-fix 内联循环的熔断语义与路径 2 完全一致：某 agent `mustFix === 0 且 suggestion === 0` 判 clean（修复范围 = 全部等级）；连续 3 轮 must_fix 不降 → `terminated=stuck`；问题经 2 次修复均复发（regressed）→ `terminated=needs-redesign`（fixAttempts 计修复失败次数，not-fixed 由 stuck 防线承接；deferred 条目唯一复活入口 = reviewer 对注入清单的结构化 escalate 申报）；fixer 疑似误报走 `disputed` 申述（file:line 反证，格式非法即 ES3 违规；合法申述豁免 must-fix 记账并随 failed 终态 error 的申述清单带出）；cr-fix `stuck`/`max-rounds`/`needs-redesign`/`needs-human` 一律 failed 人工接管（不放行，语义同路径 2 门禁收紧条款）。

**只跑 review+fix 循环时**（不进门禁、不开 PR）：改用 pi 内置通用 `review-fix-loop`（与 zcode saved 版存在差异，见「循环本体行为差异登记表」）——`targetType=git-diff` + `target=main`（base 启动时锁 hash 防 ref 漂移）；⚠️ `batch1` 必须传 **.md 绝对路径**（/ 或 ~/ 开头）逗号分隔，禁止相对路径/裸名；`autoCommit=true` fix 后自动 commit；`skipCleanAgents=true` 单轮 clean 的 agent 下轮跳过；`recheckAfterFix` 默认 false（省 token），担心 fix 引入回归时传 true 开强回归重审。

#### 路径 2：zcode 环境（原生 pr-lifecycle 单 workflow 全链）

**适用条件**：当前主 agent 是 zcode（有 `CreateWorkflow` 工具）。无需任何插件依赖。

pr-lifecycle（`.agents/skills/pr-cr-fix/workflows/pr-lifecycle.dwf.ts`）以 **3 个粗 step** 编排全部阶段：`prepare`（preflight 机器预检）→ `local-verify`（全部本地检查与全部 agent 统一收进一个大 step：static-gate 静态门禁（含条件 skill-yaml）→ pr-meta = changeset 复核 + PR 元数据起草 → constraints 动态加载 → gate-suite（coverage + metrics 聚合门禁 + 耗时预算对账 + 增长快照门 test-growth（`quality-gates.mjs --only test-growth --json` 定向消费，SKIP = 门未执行不当 PASS、FAIL 带 `needs-human:` 短路交人工、修复 agent 禁改 `scripts/test-growth-snapshot.json` 且提交被机械检查）+ PR 规模披露）→ cr-fix（条件——默认不派，显式 `reviewers` 才派；内联循环与全局 saved `review-fix-loop` 同源）→ code-simplify（固化契约 `agents/simplify-apply.md`）→ **pre-ci-gate（`scripts/ci-pre-gate.mjs` CI 前本地确定性检查全集：holder/main 等 5 处缺漏 typecheck、4 族守卫测试（taste-lint/resources-plugins/builtin-ext-bundle/scripts-guards）、Invariants 全仓守卫、compat judge，及按 package.json/tsup diff 触发的 dist build + publish-surface；红走 3 轮修复循环）** → final-gates 四道联动 + 终态清扫 + e2e 影响面披露 → orphan-sweep）→ `pr-submit`（在代码彻底冻结后执行唯一一次 push 触发一轮 PR CI、开/更新 PR，并核验远端分支 ref == 本地 HEAD；`status` 返回 `awaiting-push` 但远端已同步时 `remoteSynced=true, pushNeeded=false`）。**粗 step 内子阶段定位**：内部子阶段以 `runSubStage` 承载，`stages`/`subStages` 与失败 `failedSubStep` 如实给出细粒度状态，但不进 `STEP_IDS` 与 `skipSteps`（观测边界只按粗 step 切分）。**agent 上下文重合度合并约定**：两个会话各自必须加载的工作上下文重合高且无独立性要求的合并为一个 agent 一次处理——changeset 与 pr-meta 输入全同（commits + diff stat + changeset 清单）合为一个会话；coverage 与 metrics 失败常同文件同源，gate-suite 每轮聚合两道明细派单个修复会话（同文件多类问题一次修完）。独立视角要求的会话不合并（显式 reviewers 模式下各维度 reviewer 各自 fresh eyes 读同一份 diff 是 review 的对价）。主 agent 一次发起，只做「等终态 → 披露 →（未预授权 push 时）push 授权」。

**发起（CreateWorkflow）**：

```
CreateWorkflow:
  path: <repo 绝对路径>/.agents/skills/pr-cr-fix/workflows/pr-lifecycle.dwf.ts
  args:
    base: main            # 必填，门禁/审查基线 ref 名
    reviewers: [...]      # 可选，维度白名单（缺省不传 = cr-fix 代码审查默认不派；显式传入 = 按白名单派发，见「审查维度集」节）
    maxRounds: 10         # 可选，cr-fix 轮次上限
    simplifyMode: apply   # 可选，apply | report
    skipSteps: [...]      # 可选，粗 step id 逃生舱（仅 prepare / local-verify / pr-submit）
    skipCrFix: false      # 可选布尔，true = 仅跳过 cr-fix 子阶段（人工裁决误报后的重发接管）
    worktree: /abs/...    # 可选，feature worktree 绝对路径——宿主会话目录即该 worktree 时可省；
                          # zcode 会话目录绑 workspace 根（bare 容器非 git 仓库）时必传
  name: "PR 生命周期"
```

- 脚本 args 白名单 fail-fast（拼错键直接报错不静默回落）；`skipSteps` 合法值 = 3 个粗 step id（`prepare` / `local-verify` / `pr-submit`），被跳过的粗 step 终态逐项披露。子阶段不再单独接受 `skipSteps`：cr-fix 误报人工接管传 `skipCrFix: true`；changeset 复核、静态门、coverage、pre-ci-gate 均在 `local-verify` 内顺序执行（不要用 `skipSteps` 跳过 `local-verify` 带病交付）
- run 后台执行，完成通知自动回流（禁止轮询）；中途被停止（用户 / provider 故障 / 进程退出）→ `ResumeWorkflowRun` 续跑（引擎 journal 重放，已完成的 ask 与 world.run 不重付费）

**发起前披露义务 [MANDATORY]**：告知用户 simplifyMode 默认 **apply**——code-simplify 的「先报告、确认后改」确认断点已被该模式显式覆盖（固化契约 `agents/simplify-apply.md`），**A 档（行为不变）高置信简化会在 `local-verify` 内自动改码并独立 commit，随后经 pre-ci-gate/final-gates 验证并由 `pr-submit` 推出**（`refactor: code-simplify — N 项`）；B 档（行为敏感）与低置信项只进报告不落地。用户不接受时传 `simplifyMode: "report"`（完全不改码）。同时披露：未传 `skipSteps: "pr-submit"` 时 `pr-submit` 会在本地全绿后于 workflow 内直接执行唯一一次 push 并开/更新 PR。

**终态映射表**（脚本 return 必含 `status`；成功另含 `prUrl/headSha/remoteSynced/pushNeeded/terminated/simplify/gates/subStages/sweptFiles/skippedSteps/review/nextAction`——`review` = cr-fix 执行披露（默认不派 / 显式 reviewers 指定的维度清单）；失败另含 `failedStep/failedSubStep/error/failure/subStages/recovery`）。**工作区残留语义**：流程不因未提交改动中途停机（修复轮 / cr-fix 重试 / simplify 均只记 log）；`local-verify` 尾部 final-gates 后做**终态清扫**——全部残留显式路径提交（`chore: prl end-of-run sweep`），使 HEAD == 门禁刚验证过的工作树，随后 `pr-submit` 把该 HEAD 一次 push 推出，清单进 `sweptFiles` 随终态披露：

| scriptResult.status | 主 agent 动作 |
|---|---|
| `awaiting-push` | ① **逐项披露 skippedSteps** 与 `review` 判定；② 汇报 prUrl / headSha / gates / terminated / simplify / **sweptFiles（终态清扫清单）**；③ **按 `remoteSynced` 分流**：`remoteSynced=true`（默认）= workflow 内 `pr-submit` 已把最终定稿 HEAD push 到远端并核验 `local HEAD == remote ref`，**3b 不再重复 push**（远端已是最终 HEAD，重复 push 无意义），直接进入下一阶段等 PR CI；`remoteSynced=false`（发起时传了 `skipSteps: "pr-submit"`）→ 向用户请求 push 授权后执行 `git push github HEAD --force-with-lease`（push 恒带 `--force-with-lease`，远端有新提交时安全拒绝），push 后验证远端 ref 一致 |
| `failed` | 先读结构化 `failure`（`failure.summary` / `failure.detail`（含 preCi 明细、logFile 路径））与 `failedStep/failedSubStep/error` 定位，无需盲目调工具重查：gate/pre-ci-gate 修复子循环 3 轮超限 → 人工修复、显式路径 commit 后**重新发起（不传 skipSteps）**；exit 2 工具错误 → 按输出修复后重发；`pr-submit` push/gh 失败 → 处置远端连通性 / `gh auth status` 后重发（幂等更新既有 PR）；cr-fix `stuck`/`max-rounds`/`needs-redesign`（`failedSubStep=cr-fix`）→ 按报告路径人工判定：**误报 → 重发并传 `skipCrFix: true`（仅跳 cr-fix 子阶段）；真问题 → 修复 commit 后重发**；cr-fix `needs-human` → 按申述清单裁决（真问题修复后重发，误报传 `skipCrFix: true` 接管），裁决结论逐项披露 |

**断点恢复语义**：run 被**中断**（非 failed 终态——用户停止 / provider 故障 / 进程退出）→ `ResumeWorkflowRun` 原地续跑（zcode journal 重放；pi 用 `workflow_control resume`）；**failed 终态**（gate 超限 / cr-fix 熔断 / 工具错误）→ 处置后**重新发起（默认不传 `skipSteps`）**。cr-fix 重跑 = loop 整体重跑（fix commit 已进 git 历史，重跑面向当前 diff，已修复问题不再报出；若已人工裁决误报用 `skipCrFix: true`）。脚本有结构性错误（编译诊断 / 逻辑错）→ 编辑 run 的脚本文件后 `AmendWorkflow`（导入已完成工作为缓存，只重付改动部分）。

**门禁语义映射声明（两版 pr-lifecycle 相对路径 3 手工流程的四处收紧/承接，均非降级）**：

1. **修复范围收紧**：cr-fix 循环修复全部等级（must-fix + suggestion）且 clean 判定要求 suggestion 同为 0——严于路径 3「SUGGESTION 顺手修、INFO 忽略」。
2. **real-pi 分工**（SSOT = AGENTS.md「测试」节）：final-gates 的 test:runtime 由 pr-pre-merge.sh 内置 `TAIJI_SKIP_REAL_PI=1` 只跑 unit 轨（与 CI test-runtime job 同口径），real-pi 等价性用例在开发阶段按改动范围跑（tech-design e2e 影响面评估 + dev-flow 验收计划表圈定，机器对账入口 = `node scripts/select-affected-e2e.mjs --base <base>`，SSOT = `docs/testing/e2e-map.json`）。final-gates 不设 real-pi 凭证预检、不解析输出 skip 标记：skip 标记是 unit 轨的预期输出，不构成失败。
3. **stuck 收紧为 failed**：`stuck`/`max-rounds`/`needs-redesign`/`needs-human` 一律 failed 人工接管（两版 pr-lifecycle 同语义）。对照「只跑循环」实体（pi 内置 review-fix-loop / zcode saved）的放行语义——全链路径下该放行语义不存在：cr-fix 接管必须经 `skipCrFix: true` 参数（仅跳过 `cr-fix` 子阶段、不拆粗 step），且终态逐项披露保证知情。
4. **Gate-3 三分量承接**：`pr_exists` = `pr-submit` 子阶段 done（成功开/更新 PR）；`premerge.result == "PASS"` = `final-gates` 子阶段 done；`local_ahead_of_origin == 0` 由 `pr-submit` 远端 ref 核验（`remoteSynced=true`）达成。

#### 路径 3：无 workflow 能力环境（手工编排，上限 2 轮）

**适用条件**：既非 pi 环境也非 zcode 环境（无 `workflow_run` 工具 / 无 CreateWorkflow 时的兜底）。

##### 派发前：按 diff 选维度（主 agent 自己跑）

路径 3 与 pr-lifecycle 的 preflight 回退语义对齐：目标维度集 = **6 agent 回退集（3 恒派 + 3 触发路径判定）**，type-safety / test-coverage 不进集（承接方式见「审查维度集」节）。按**路径匹配**（不做语义判断——不可审计、漏派无解释），`git diff main...HEAD --name-only` 对照下方「派发前：按 diff 选维度」处的回退集触发条件表：

- **恒派 3 维**：business-logic / arch-boundary / data-governance 无条件派
- **触发 3 维**：electron-build（diff 含 `packages/runtime/**`、`apps/electron/**` 或 runtime `package.json` 依赖变更才派）、monorepo-impact（diff 触及任一 workspace 包面或根级依赖声明才派）、extension-api（diff 含 `extensions/**` 才派）

electron-build 排除条件刻意收得很紧：`packages/runtime/**` 任何改动（不只打包配置）都保留该维度——runtime 源码的 CJS 兼容违规（`import.meta.url`）是其重要检查项（AGENTS.md 关键规则 12「事故最高发」）。映射表保守取向：宁可多派不漏派。

##### 第 1 轮

**Step 1 — 确认变更范围**（主 agent 自己跑）：
```bash
git diff main...HEAD --stat
node scripts/select-constraints.mjs --base "$PR_BASE"   # 产出 pr-review 产物目录的 constraints.md（命中约束清单，reviewer 消费）
```

**Step 2 — 并行派 reviewer subagent**：选中维度全派。**并行上限 ≤5**（全局 AGENTS.md subagent 约束），按维度子集数分批（超过 5 个维度分两批；不足 5 个一批派完；或按全局规则「一般用 3 个」分三批）。每个 subagent 的 task 必须包含：

- worktree cwd（绝对路径，避免 multi-worktree cwd 陷阱）+ 审查 `git diff main...HEAD` 的全部变更
- focus（见下方「维度 → Agent 映射」表对应审查焦点）
- agent 定义文件路径（`<repo>/.agents/skills/dev-merge/agents/review-<维度>.md`；subagent 须复读原文获得完整 checklist，含其通用判据 read 引用的用户级技能文件）
- pr-review 产物目录的 constraints.md 命中约束清单（存在时必须消费：「执行」列含 `review:review-<本维度>` 的条目逐条核对——条目归属以执行列 enforcement.agent 为权威；权威源文档按需 Read 原文）
- `output 路径：<绝对路径>` + `Write report to: <绝对路径>`（双措辞兼容 agent 约定）
- 「输出格式：YAML frontmatter（verdict/must_fix）+ Findings 表格（优先级 | 文件 | 行号 | 类别 | 描述 | 修复方向），优先级用 MUST_FIX/SUGGESTION/INFO」
- 「完成后用 structured-output 返回 `{report_file, must_fix, suggestion}`」

**Step 3 — 主 agent 手工聚合**：收集各 subagent 结构化结果 → 按 (file, line, description) 三元组去重 → 按优先级排序（MUST_FIX → SUGGESTION → INFO）→ 写 `aggregated.md`（含 `## Summary` + `- Must-fix: N` + `- Suggestions: N` 行，便于核对）

**Step 4 — 修复 MUST_FIX**（条件触发，`must_fix > 0` 时）：

- 按文件归属分组，每组派 1 个 `worker` subagent 并行修复（≤5）。worker task 含：review 报告原文路径（worker 必须复读）+ 本组问题清单 + 「全部修复，不分严重等级」+ 「修复后 `pnpm -r typecheck` 通过」；完成后 commit `fix: review round 1 — N must-fix`
- **每条先验证真实性再修**：worker 逐条读代码证实 review 断言；不成立的（误报）在报告列「已验证不成立 + 证据（file:line + 逻辑）」，不盲改
- **测试类问题派独立测试 subagent**，与修复 worker 分离：补测试 / 验证修复有效性（bug 类修复要求「修前红修后绿」——回归测试在旧代码上必须 fail、新代码上 pass，证明测试真能抓 bug 而非凑数）

##### 第 2 轮（条件触发）

**全部选中维度 clean（`must_fix=0`）且无 fix commit → 跳过第 2 轮，直接进阶段 3**（代码零改动，复验无对象）。否则**只重派「上轮 `must_fix > 0` 的维度」**，上轮 clean 的维度不重审——对齐路径 1 `skipCleanAgents: true` 语义，两路径行为一致；重派维度天然复验自己报的问题已修。重复第 1 轮 Step 2-4。第 2 轮结束即终止；残留 MUST_FIX 上报用户决策。

> 为什么上限 2 轮 + 条件跳过：第 1 轮发现问题、第 2 轮验证修复，是手工编排下回归防护的最小完整单元；全 clean 零修复时该动机不成立，条件跳过。更多轮需要自动化编排支撑（即路径 1 的 workflow）。用户对某次修复不放心时可手动要求重派全部维度（等价路径 1 `recheckAfterFix=true`），不进默认流程。

### 维度 → Agent 映射（三路径共用）

Agent 定义位于 dev-merge skill 目录 `agents/review-<维度>.md`，本 skill 仅经显式 `reviewers` 参数引用。**现行 agent 定义 6 个**（显式 `reviewers` 参数时的可选范围，默认整集不派发，见「审查维度集」节）：

| 维度 | Agent 实体 | 审查焦点 |
|------|-----------|---------|
| 架构边界 | `agents/review-arch-boundary.md` | Electron 分层（main/preload/renderer/shared）、runtime 三层（transport/services/infra）、WS session 隔离、IPC/emit 规范、数据目录隔离、路径白名单动态化、ENV SSOT、Extension vs Plugin 边界、v3 视图拓扑 |
| 业务逻辑 | `agents/review-business-logic.md` | 逻辑正确性、边界条件、异常路径、回归风险、错误状态重置（isGenerating/streamingMessage）、emit 单 payload、Promise.allSettled、streaming 生命周期、session 双状态、文件持久化与 Store 同步 |
| Electron 打包 | `agents/review-electron-build.md` | tsup 配置（noExternal/Worker entry/CJS 兼容）、electron-builder（files/asarUnpack/symlink）、子进程启动、打包验证三阶段 |
| 扩展接口 | `agents/review-extension-api.md` | Pi 扩展 tool/command schema 完整性、向后兼容性、扩展规范合规（docs/extensions/extension-conventions.md + development-guide.md） |
| Monorepo 影响 | `agents/review-monorepo-impact.md` | workspace 包间依赖（packages/* + apps/* + extensions/* + extensions/shared/*）、循环依赖、公共 API 变更对下游影响 |
| 数据治理 | `agents/review-data-governance.md` | pi 文件直写（绝对写规则）、第二写入者、事件直写状态、renderer 零派生、未登记缓存、扩展数据通道（appendEntry/get_entries）、登记表同步。准绳：docs/architecture/data-source-governance.md + data-source-registry.md |

Pi Extension 接口契约 checklist（SDK 签名核对 / spec 偏差记录 / schema 一致性 / 类型断言守卫）已并入 `agents/review-extension-api.md`，该 agent 审查时自动覆盖，主 agent 不另行逐条核对。

### 严重度分级

- **MUST_FIX** — 必须修复，阻塞合并。对应架构约束违规、会导致 bug、违反 [HISTORICAL] 规则的问题
- **SUGGESTION** — 强烈建议修复。不阻塞但影响代码质量、可维护性
- **INFO** — 可选改进。代码风格、文档、轻微品味问题。每条条目格式：`[SEVERITY] file:line — 问题描述` + `→ 建议修复方式`

### [OPTIONAL] 文档/prompt 质量审查（CoT Leakage）

**触发条件**：diff 触及 `.agents/skills/`、`.agents/agents/`、AGENTS.md、`docs/`、`.cw/` 中的 prompt 文本（排除 node_modules/构建产物/记录的模型输出与 fixture）。唯一测试（只读 HEAD、无会话记录的读者能否解析每个引用、验证每个断言）、泄漏分类法、非 leakage 白名单与过度修剪陷阱见 `references/cot-leakage.md`。

---

## 阶段 3：pre-merge + push

### 3a — 终局三道 gate（主 agent 直接按序跑）

阶段 2 修复会改代码，1.5/1.6 初跑读数已过期。**顺序固定 coverage → metrics → pre-merge**（coverage 的 files 节供 metrics 分流，见 1.6；pre-merge 注入值来自 coverage-gate 测试判定）。**① 同样必须在 feature worktree 根目录运行**——repo 根按当前 cwd 解析，HEAD 与 base 同一 commit（main worktree）时脚本按工具错误 exit 2 拦截（防止跑错位置产出空报告假 pass，见 1.6 运行位置警示）：

```bash
# ① coverage-gate：测试第 2 遍（插桩口径）+ 覆盖率终值；diff 含 shared src 时同样传 --extra-packages（见 1.6；extension 下游自动传播无需传参）
python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base "$PR_BASE"
# ② metrics-gate：结构度量终值
python3 .agents/skills/pr-cr-fix/scripts/metrics-gate.py --base "$PR_BASE"
# ③ pre-merge 终局：typecheck 三处 + lint 实跑；test:runtime 实跑；test:extensions/renderer 以注入值计
bash scripts/pr-pre-merge.sh --test-result <PASS|FAIL> --quiet
```

- ③ 注入值 = ① 的测试判定（任一被 gate 包测试失败 → 注入 FAIL）。脚本校验 pr-review 产物目录的 coverage.json 存在且 base 与 head 双锚与当前一致（headCommit 锚 = ① 生成时记录的 HEAD hash，HEAD 前进后旧读数失效，防注入过期读数），不一致 exit 2 → 恢复：重跑 ① 后再 ③
- **任一 gate FAIL 仍走完 ③ 写 marker**（pr-status.sh 可见终态），Gate-3a 拦截不 push；按失败输出派 worker / 测试 subagent 修复后**从 ① 头部重跑**。路径 2 例外：pr-lifecycle 的 final-gates 在 coverage 失败时短路返回（不跑 metrics/pre-merge、marker 不写），直接进修复子循环——省时且语义等价（修复轮从 ① 头部重跑覆盖全部三道）

**Gate-3a**（硬 gate）：三道 gate 全部 exit 0 且 marker `result=PASS` 才继续。coverage-gate exit 1 → 增量不足派测试 subagent 补测试 / 测试失败按失败用例派 worker；metrics-gate fail → 派 worker 修复；pre-merge FAIL → 按失败步骤对应工种修复。

**e2e 影响面披露（非门禁）**：Gate-3a 通过后跑 `node scripts/select-affected-e2e.mjs --base <base>`，向用户披露本次 diff 影响的 e2e 资产（受影响 rule 清单 + 各自运行命令，SSOT = `docs/testing/e2e-map.json`）。PR/merge 门禁不跑真实 LLM e2e（见下方「real-pi 测试分工」），此披露只保证「哪些 e2e 面被本次改动触及、由开发阶段承接」对用户可见，不阻塞流程。

**孤儿进程硬保证（orphan-sweep，机器执行不靠会话自觉）**：pr-lifecycle workflow 在 `local-verify` 粗 step 收尾（final-gates 与终态清扫之后）执行 `orphan-sweep` 子阶段（`scripts/orphan-process-scan.mjs` 三步：扫描 → 发现孤儿即 `--kill`（SIGTERM→5s→残留 SIGKILL，只杀父已死的无主进程，prod 在册树与 crashpad 形态豁免）→ 复扫）。残留 → 该粗 step fail（`failedStep=local-verify`、`failedSubStep=orphan-sweep`；逐个核实残留清单后精确 kill 再重发）；扫描器缺失（旧分支）→ skippedSteps 披露跳过；扫描器自身故障（exit ∉ {0,1}）→ 工具错误 fail。终态摘要含 orphan-sweep 行。dev-merge 侧对称保证 = dev-merge.sh cleanup 闸 5 前置闸（rm -rf 前，残留 die）。

**real-pi 测试分工 [MANDATORY]**：CI 不跑 real-pi 测试（ci.yml test-runtime 显式设 `TAIJI_SKIP_REAL_PI=1`，只跑凭证无关子集）；**PR/merge 门禁同样不跑**（SSOT = AGENTS.md「测试」节）——3a 的 `test:runtime` 以 `TAIJI_SKIP_REAL_PI=1` 只跑 unit 轨，与 CI 完全同口径（skip 标记属预期输出，不是验收缺口）。真实 pi 等价性用例（live ≡ reload 基线，SSOT 见 TEST-STRATEGY.md「等价性测试双轨」）在**开发阶段按改动范围**执行：清单由 tech-design 设计文档的 e2e 影响面评估圈定、dev-flow 验收计划表承接，空载串行跑（跨包并发会饱和 CPU 使真实 LLM 轮次延迟越过事件预算）；涉及 pi 协议链路 / entry reducer / replicated-states 失效收敛的改动，开发期跑对应子集，不进 PR/merge。

### 本地验证缩窄声明（CI 承接）

本流程下**未被 diff 触及的包本地测试 0 遍**，由 CI 四个 test job 覆盖全部测试线承接——test-runtime / test-renderer（含全量 thresholds）/ test-main / test-extensions（`pnpm extensions:test` 跑全部 pi-* 包）。**real-pi 无例外承接方**：CI skip、本地 3a 也以 `TAIJI_SKIP_REAL_PI=1` 只跑 unit 轨——real-pi 由开发阶段按改动范围承接（见「real-pi 测试分工」）。被 diff 触及的包测试恰 2 遍（1.6 插桩 + 3a 插桩终值；runtime 线 = 1.6 插桩 + 3a 无插桩专项，物理不可合并）。

### 3b — push（需用户授权）

**[MANDATORY] push 前必须获得用户明确授权。** pre-merge 通过后，告知用户结果，等待用户确认后再 push。

```bash
git push github HEAD:<branch>
# force_push=true 时
git push github HEAD:<branch> --force-with-lease
```

**路径 1 / 2（pr-lifecycle workflow）**：workflow 末尾 `pr-submit` 已在本地全部门禁过后对最终定稿 HEAD 执行了唯一一次 push（`pr-submit.sh` 恒 `--force-with-lease`）并返回 `remoteSynced=true`——此时 3b 只核验远端 ref（`git rev-parse HEAD` 与远端一致）**不再重复 push**；仅当 workflow 返回 `pushNeeded=true`（发起时传了 `skipSteps: "pr-submit"` 保留手动 push 授权断点）或走阶段 3 路径 3 手工编排时，才在本步获用户授权后执行 `git push github HEAD:<branch> --force-with-lease`（裸 `--force` 禁止）。

PR 已在阶段 1 开好，同分支 push 即自动更新 PR。push 后验证远端 ref 等于本地 HEAD（`git rev-parse HEAD github/<branch>`），可选跑 `scripts/pr-status.sh` 确认 PR 健康，已有 PR 时 `gh pr checks` 看 CI。

push 了发布 tag（`v*`/`npm-*`）时必须等 CI 构建完成并验证产物存在，不能 push 后直接宣布完成（见根 AGENTS.md「发布与 CI 验证」）。

### 按包路径选择测试范围（日常 push 场景）

当用户只需要 push 到已有 PR 分支（不走完整 PR 流程），按 `git diff` 定位改动包，只跑相关证据，拒绝反射性跑全量套件（CI 拥有穷尽覆盖；本地是「我的改动是否把对应包弄挂了」的最小证据）：

- **packages/<pkg>/** → 进该 workspace 跑 `npx vitest run`（可 `-t <name>` 聚焦）+ 改动文件的 eslint
- **extensions/** → `pnpm run extensions:typecheck && pnpm run extensions:lint && pnpm run extensions:test`
- **apps/electron/** → `pnpm run build` + 改动文件的 eslint
- **docs/、.agents/、*.md** → 文档检查（`git diff --check` + 通读 + SSOT 一致性核对）
- **共享包**（packages/shared 等）→ 该包测试 + 依赖它的包测试；共享契约改动才加相邻包
- **跨包横跨全仓** → 全量本地预演的正当理由

同一 diff 刚跑过的检查不重复跑。push 前相关检查失败：停下修复或说明，不要 push 后指望 CI 兜底。仅当用户明确要求、诊断 CI 失败、或改动横跨全仓时才跑完整本地预演（`pnpm run lint` + 各 workspace vitest + `pnpm run extensions:test` + `pnpm run build`）。

### Gate-3 双层判定

| 层 | 判定 |
|----|------|
| 硬 gate | `pr_exists && local_ahead_of_origin == 0 && premerge.result == "PASS"` |
| 软 gate | 阶段 2 `terminated` 非 `needs-redesign`（`needs-human` 须已按 disputed 申述裁决——内置版 = `result.disputed`，prl 版 = failed 终态 error 中的申述清单）+ 阶段 3a PASS |

---

## 关键约束 [MANDATORY]

1. **阶段顺序不可调换**：1（PR + static gate）→ 1.5（度量门禁）→ 1.6（增量覆盖率门禁；执行时 coverage 先于 metrics）→ 2（review+fix）→ 3（pre-merge + push）；Gate-1.5 fail 时禁止进入阶段 2，Gate-1.6 fail 时补测试后重跑（上限 3 轮）
2. **主 agent 不跑 review/fix 实现命令**：review 委托 workflow（路径 1 pi / 路径 2 zcode）或 subagent（路径 3）。确定性脚本（gate 脚本 / commit / push / pr-status.sh / pr-submit.sh）主 agent 可直接跑
3. **push 必须用户授权**：任何 push 操作前必须告知用户结果并获得确认
4. **force-push 决策传递**：阶段 1 `force_push=true` → 阶段 3b 必须用 `--force-with-lease`；裸 `--force` 禁止。（路径 2 pr-lifecycle 下无此判定链：3b 恒 `--force-with-lease`，见 3b 节）
5. **禁止 skip 开关**：`SKIP_LINT=1` / `SKIP_EXTENSION_LINT=1` / `--no-verify` / `eslint-disable` 静默。检查不通过 = 流程中止，唯一出路是修复代码让检查通过
6. **pr-pre-merge.sh 是 stage marker 唯一写入方**：阶段 1.1（`--skip-tests`）与 3a（`--test-result PASS|FAIL`，注入值取自刚跑的 coverage-gate 测试判定）必须调它，不能直接跑 `npx vitest run` 替代（marker 不写则 Gate-3 恒 not_run）。无参全量模式仅供手动预演，流程内禁用——1.1 应 `--skip-tests`、3a 应 `--test-result`（两模式互斥，传错 exit 2）

## 反模式

| 反模式 | 后果 |
|--------|------|
| 主 agent 自己跑 review 代码 | 越权，review 应委托 |
| 耗时预算超预算时抬预算 / 抬超时换绿灯（改 `scripts/test-budgets.json` 数字、vitest `testTimeout` / `hookTimeout`、`beforeAll` / `it` 显式预算） | 掩盖真实变慢；预算只由用户裁决修改，正面修法见「耗时预算门禁」节 |
| pi 环境下阶段 2 手写 review subagent 并行/分批（绕过 workflow） | 复现 review-fix-loop 已有能力，漂移风险 |
| zcode 环境手工编排 review subagent 分批（应走 pr-lifecycle 单 workflow） | 复现 workflow 已有能力，聚合/轮次/熔断/断点恢复全靠手写，漂移风险 |
| zcode 环境走完整 PR 生命周期却绕过 pr-lifecycle 直接裸调 saved review-fix-loop | 丢失 PR 阶段门禁 / 断点恢复 / code-simplify 编排；仅 review+fix 循环（不进门禁、不开 PR）单跑 saved 版为合法场景 |
| pi 环境走完整 PR 生命周期却绕过 pr-lifecycle 直接裸调内置 review-fix-loop | 丢失 PR 阶段门禁 / code-simplify 编排；仅 review+fix 循环（不进门禁、不开 PR）单跑内置版为合法场景 |
| 阶段 2 派 subagent 封装 workflow | 多一层无增益中转 |
| workflow 后台 run 后轮询 status/list 等结果（pi / zcode 通用） | 通知自动回流（pi notifyDone / zcode 完成通知），轮询白耗 |
| 阶段 1.1 跑无参全量 pre-merge（应 `--skip-tests`） | review 前空跑一遍无插桩全量测试，review/修复后读数全部过期作废 |
| 阶段 3a 跑无参全量 pre-merge（应 `--test-result`） | extensions/renderer 线与 coverage-gate 同批测试背靠背重复执行 |
| 第 1 轮全 clean 且无 fix commit 仍派第 2 轮 | 纯空转 subagent（条件跳过） |
| 派发前凭语义判断跳过维度（不查路径映射表） | 不可审计、漏派无解释 |
| 阶段 3a 直接跑 vitest 替代 pr-pre-merge.sh | marker 不写 |
| 未获用户授权就 push | 违反 push 授权约束 |
| 删/改 dev-merge/agents/ 下的 review agent（type-safety / test-coverage 已退役除外——登记见 docs/constraints.json） | 破坏 review 维度完整性 |

## 失败恢复

| 失败 | 动作 |
|------|------|
| Gate-1 拿不到 URL | 重试阶段 1；gh 认证问题先 `gh auth login` |
| Gate-1a static gate FAIL | 按失败步骤（typecheck 三处 / lint）派对应工种 worker 修复后重跑 |
| Gate-1.5 fail 超 3 轮 | 上报用户决策（不自动继续，不进阶段 2） |
| Gate-1.6 增量覆盖率 <80% | 派测试专项 subagent 按 coverage.json uncovered_files 补测试 → 重跑（上限 3 轮；超限上报用户） |
| Gate-1.6 耗时预算超预算（test-budget FAIL） | 先核对背景负载（`uptime`）；负载正常则做正面修复（mock 重组件 / 拆套件 / 消除 setup 泄漏）后重跑（workflow 内走 gate-suite 修复子循环，上限同 3 轮）。禁止抬高 `scripts/test-budgets.json` 的预算或任何超时数字，改预算须用户裁决 |
| Gate-2（只跑循环）`terminated=needs-redesign` | 结构性问题，上报用户决策（不自动重试） |
| Gate-2（只跑循环）`terminated=needs-human` | fixer 误报申述转人工：按 `result.disputed` 反证逐项裁决——真问题修复后进阶段 3，误报 ack 后进阶段 3；裁决结论逐项披露（disputed 条目格式非法仍会 fix-failure，见 fix-failure 行） |
| Gate-2（只跑循环）`terminated=stuck` | 看 aggregated.md 判断是 reviewer 误报还是真问题；误报可人工 ack 后进阶段 3，真问题上报用户（两版 pr-lifecycle 全链的 stuck 一律 failed，处置见下行 pr-lifecycle 行——不适用本行 ack 语义） |
| Gate-2（路径 1/2）cr-fix 环境类失败（review-failure / aggregator-failure / fix-failure） | pr-lifecycle 已自动重试 1 次（fix-failure 且工作区有未提交残留时不重试直接 failed——error 文案自带说明）；failed 终态按 `error` 恢复指引处置（检查引擎凭证 / 模型配额后重新发起，cr-fix 整体重跑） |
| Gate-2（路径 1/2）cr-fix 终态 `stuck` / `max-rounds` / `needs-redesign` | failedStep=local-verify、failedSubStep=cr-fix：读 error/failure 中报告路径（`~/.agents/skill-data/review-fix-loop/<project-slug>/prl-<hash>/`）人工判定——误报重新发起并传 `skipCrFix: true`，真问题修复 commit 后重新发起 |
| Gate-2（路径 1/2）cr-fix 终态 `needs-human` | failedStep=local-verify、failedSubStep=cr-fix：按 error/failure 中申述清单（fixer 反证 file:line）逐项裁决——真问题修复 commit 后重新发起，误报传 `skipCrFix: true` 接管，裁决结论逐项披露 |
| 3a coverage-gate exit 1 | 注入 `--test-result FAIL` 写 marker 后拦截：增量不足派测试 subagent 补测试、测试失败按失败用例派 worker；从 3a ① 重跑 |
| 3a pre-merge exit 2（coverage.json 缺失 / base 不一致） | 工具错误：重跑 3a ① coverage-gate 后再 ③ |
| Gate-3a pre-merge FAIL | 按 `failed_step` 重派 worker 修复后从 3a ① 重跑 |
| 阶段 3b push 冲突 | `git fetch && git rebase` 后重试；重写历史后重审未解决的 review 线程 |
| （路径 1/2）pr-lifecycle failed（任意 failedStep/failedSubStep） | 一律先读 return 的 `failure`（结构化摘要与 detail，含日志路径/pre-ci 失败清单）与 `error` / `recovery`（pr-submit 已成功时 return 另含 `prUrl`，重跑幂等更新既有 PR）；处置（修复 commit / 环境修复）后重新发起（默认不传 `skipSteps`；cr-fix 人工裁决误报接管传 `skipCrFix: true`；仅人工明确接管整个粗 step 时才传 `skipSteps`/`args.skipSteps`，详见路径 2 终态映射表） |
| （zcode 路径 2）run 被中断（用户停止 / provider 故障 / 进程退出，非 failed） | `ResumeWorkflowRun` 原地续跑（引擎 journal 重放，已完成 ask 与 world.run 零成本）；脚本本身有结构性错误时编辑 run 脚本文件后 `AmendWorkflow` |

## 本 skill 目录结构

```
.agents/skills/pr-cr-fix/
├── SKILL.md              # 本文件
├── agents/               # simplify-apply.md（pr-lifecycle simplify step 的 code-simplify 固化契约：覆盖声明 / 引用锚点 / 维护义务；不全局暴露）。review-<维度>.md 定义在 dev-merge/agents/，本 skill 经显式 reviewers 参数引用
├── references/           # 触发场景才 read：coverage-industry-research.md（覆盖率调研）/ cot-leakage.md（CoT Leakage）/ mutation-testing.md（Mutation 深检）
├── scripts/              # metrics-gate.py / coverage-gate.py（含 --extra-packages）/ validate-skill-yaml.py
└── workflows/
    └── pr-lifecycle.dwf.ts  # 路径 2（zcode）PR 全生命周期单 workflow 产物（/* zcode-workflow */ 块
                            # 声明 args；CreateWorkflow path 调用）。生成物勿手工维护——单源在仓内
                            # packages/subagent-core/workflows/project-src/，由仓内构建器生成 zcode 产物，
                            # 或跑 <workspace 根>/.agents/workflows/scripts/build-workflows.mjs 薄壳同步

（路径 1 的 pi 版全链 workflow 产物在本仓 scripts/workflows/pr-lifecycle.js（taiji 私有脚本，
不进 npm 包也不进 <available_workflows>），由同一仓内共享体 project-src/pr-lifecycle.shared.ts
+ project-src/pr-lifecycle.pi.tpl.js 生成，skill 以绝对路径用 workflow_run 发起；其 cr-fix
内联循环与 zcode 产物同源（同一份共享体），与全局 saved
review-fix-loop.dwf.ts 为两份实现，改 saved 版或共享体的循环语义时须同步另一份）
```

---

## 标记说明

| 标记 | 含义 | 修改约束 |
|------|------|----------|
| `[MANDATORY]` | 流程强制要求 | 必须严格遵守 |
| `[OPTIONAL]` | 可选步骤 | 可根据实际情况决定 |
