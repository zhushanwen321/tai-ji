---
name: merge
description: >-
  Use when 合并分支并发布（GitHub Release 交付 Electron 产物 + 可选 npm 发布）。
  触发词："合并"、"merge"、"发布"、"release"、"上线"。
  不用于 纯分支合并（不发布）、日常编码中的合并操作（合并数组/对象等）、
  或 npm 预发布 / 测试版发布（用 prerelease skill，仓库脚本 scripts/npm-prerelease.sh / prerelease-test.sh）。
---

# merge

执行 9 阶段合并发布流程，最终通过 GitHub Release 交付 Electron 产物（DMG/EXE/AppImage）；阶段 6.5 完成 GitCode 国内镜像（附件 + 代码/README）与 README 安装版本更新（中英双页、国内/国外双通道）。

> **双发布线**：本项目同时维护两条独立的发布线：
> - **Electron 发布线**（`v*` tag → `release.yml` → DMG/EXE/AppImage）—— 阶段 4
> - **npm 发布线**（`npm-*` tag → `release-npm.yml` → @taiji/* + @zhushanwen/pi-* npm 包）—— 阶段 4N（可选）
>
> 两套 tag 前缀（`v*` vs `npm-*`）互不干扰，CI concurrency group 隔离。阶段 4N 仅在本次 PR 含 `extensions/` 改动时执行（人工版本判定机制，详见阶段 4N）。

## 前置条件

- **`WS_ROOT` 变量约定**：`WS_ROOT` = workspace root（bare repo 模式，含 `.bare/`，所有 worktree 均为其直接子目录）。**动态推导，不写死路径**：`WS_ROOT="$(git worktree list | head -1 | awk '{print $1}' | xargs dirname)"`（worktree list 首行是 workspace root 下的 `.bare` 裸仓库条目，取 dirname 即 workspace root；在任意 worktree 内执行均可）。`.agents` 实体在 **`$WS_ROOT` 本身**（workspace 根单一实体，各 worktree 经 symlink 共享，ADR-0074）——skill 脚本一律经 `bash "$WS_ROOT/.agents/skills/merge/scripts/<脚本>"` 绝对路径调用（实体恒存在），禁止写死某个 worktree 内的 `.agents` 路径
- feature 分支有已创建的 PR
- GitHub CLI 已认证

## 执行路径

**pi 环境首选（merge 仓内流程脚本）**：调用 `workflow_run` 工具，`name` = taiji 仓 worktree 下 `scripts/workflows/merge.js` 的**绝对路径**（taiji 仓私有流程脚本，不进 `<available_workflows>`，勿在清单中查找；取当前会话所在 taiji worktree 根拼接，若该分支尚未含此产物，先在当前 worktree 跑 `node packages/subagent-core/scripts/build-project-workflows.mjs` 生成或改用已含此文件的 worktree 路径），业务参数全部放 `args` 对象内（如 `{"name":"<worktree>/scripts/workflows/merge.js","args":{"worktree":"<feature worktree 绝对路径>","squashMode":"auto","maxRescueRounds":2}}`）。`worktree` 必传且不得为 `main`；可选 `prNumber` / `squashMode` / `maxRescueRounds` / `skipSteps`（逗号分隔字符串）及观测参数 `taskId`/`executionId`/`sampleType`（字段 schema 以该脚本 `@pi-meta` 为准，数字按 JSON number 传）。完成后经 `collect_results` 收 `wf-done` 通知；控制用 `workflow_control`。

**zcode 环境首选路径 2（workflow）**：CreateWorkflow `path` 指向 `<workspace>/.agents/workflows/merge.dwf.ts`，`args.worktree` = feature worktree 绝对路径（必传，不得为 main）。workflow 承载阶段 0→7 的 Electron 发布主链（**6 个粗 step 串行**：`init` / `premerge` / `merge-ci` / `release` / `gitcode-sync` / `cleanup`；内部子阶段顺序不变，全部命令经 `world.run` + worktree 包装执行，不依赖会话 bash）；可选参数 `prNumber`（缺省由 init.sh 取）、`squashMode`（auto|skip）、`maxRescueRounds`（默认 2）、`skipSteps`（粗 step id 人工接管逃生舱——警告：任何被 skipSteps 跳过的粗 step 都会触发阶段 7 零未决失败清理门禁 `needs-human`，正常恢复请不传 `skipSteps`）。发布链建议同时传观测两参 `taskId=merge` + `executionId=v<目标版本>-<YYYYMMDD-HHmmss>`（字母数字开头，仅字母/数字/`-`/`.`）——粗 step 的边界事件落 `~/.agents/skill-data/workflow-observability/merge/<executionId>.jsonl`（内部子阶段状态见终态 `stages`），供事后发布审计对账（含 failed 事故回溯）；缺省不传零行为差异。

- 粗 step 与子阶段映射（两平台一致）：`init`（preflight + init.sh + squash-check 含判定 agent）、`premerge`（premerge 含 rescue agent + prune-devlink）、`merge-ci`（pr-merge + post-merge-ci）、`release`（version-check + e2e-select + bump-release + npm-detect + notes agent + verify）、`gitcode-sync`（6.5 四子步）、`cleanup`（阶段 7）。`skipSteps` 合法值只有上述 6 个粗 id；子阶段状态全量记在终态 `stages` 中，`failedSubStep` 精确定位失败子阶段。
- CI 闸口语义（最后一道检查）：`pr-merge.mjs` / `wait-for-ci.mjs` / `verify-ci-release.mjs` 在 CI 非 success 时下钻到 **job 级归因**（`scripts/merge/lib/ci-diagnose.mjs`）：① 纯「0 步骤执行的 runner 未认领/排队取消」（`infra-cancelled`）在脚本内部自动 `gh run rerun --failed`（带次数上限与冷却防重）并继续轮询，**不再误判为代码失败中断 workflow**；② job 已执行步骤后被取消（如 job timeout 超时取消）单独归类，限 1 次自动重跑后仍复发才停回；③ 真实代码/检查失败不自动 rerun，当场拉取失败 job、失败 step 清单与每失败 job 完整日志落盘（`<ws>/.tmp/ci-failures/`），stdout 输出紧凑诊断摘要 + 末行 `CI_FAILURE_JSON` 结构化块。
- 异常处置三层：脚本内既有韧性（含上述 CI 基础设施取消自动 rerun）→ `FAILURE_ROUTES` 机器分类路由（幂等网络类 retry、CI 等待超时 retry-extended、白名单 rescue、其余 escalate 停回）→ rescue 兜底 agent（仅阶段 1 本地验证 / 3.5 版本校验 / 4 bump commit 三个白名单场景，修复后由流程重跑原脚本判定，不信 agent 自报成功）
- 阶段语义与本 SKILL 的差异（已裁决）：0.5 = agent 判定无需整理放行、需整理停回出计划（`needs-squash-approval`，主 agent 按阶段 0.5 人工段整理后**传 `squashMode: "skip"`** 重新发起，勿用 `skipSteps`）；3.7 = 只圈清单不跑真机（同本 SKILL 默认语义）；4N = 检测到 extensions 改动时主链继续、`npmHandoff` 移交主 agent 人工段；5 = agent 撰写双语 notes + `gh release edit`（已定稿含双语言标记且过 emoji 检查的 notes **幂等不覆盖重写**）；6.5.2 的「人工过目 git diff」= diff 记入终态报告披露
- 终态：`released` / `failed` / `needs-squash-approval` / `needs-human`，含 `stages`（粗 step + 子阶段状态）、`npmHandoff`、`skippedSteps` 与恢复指引。失败时另含 **`failedStep` / `failedSubStep` / `failure` 结构化失败对象**（`failure.kind` / `failure.summary` 一句话根因 / `failure.detail.diagnosis`（失败 run/job/step、每 job 完整日志落盘路径与错误尾部）/ `failure.detail.logFile`（脚本完整日志路径）/ `failure.detail.rerunCommand`）——主 agent 拿到 `collect_results` 即可直接判断失败原因与处置动作，无需再调 `gh` 查失败 job。`released` 后主 agent 承接：4N 人工段（若 npmHandoff.detected）、3.7 真机 e2e 定夺、三节合并总结
- 恢复：zcode run 被中断 → ResumeWorkflowRun（journal 重放）；pi run 控制经 `workflow_control`（动作仅 `status`/`list`/`stop`/`discard`/`resume`/`setModel`，除 `list` 外须带 `runId`，`setModel` 另须 `model`）——非终态中断 run 用 `{"action":"resume","runId":"wf-..."}` 恢复，`stop` 中断运行且可恢复、`discard` 结算为 cancelled；**failed 等终态不可 `resume`，处置后重新 `workflow_run` 时默认【不传 `skipSteps`】直接全链幂等重发**（init/premerge 幂等且 premerge 有同 HEAD 门收据复用、bump-release 远端 tag 幂等预检、notes 定稿幂等预检、gitcode 断点续传）；`needs-squash-approval` 人工整理完成后传 `squashMode: "skip"` 重发（不占 `skipSteps`）。仅当用户明确接管并确认某个粗 step 已人工验证完成时才传 `skipSteps`（且按 `[HISTORICAL]` 零未决失败规则，被 skipSteps 跳过的环节仍会触发阶段 7 清理门禁 `needs-human` 保留现场交人工确认清理——这是有意设计，非 bug）
- 单源维护：pi 与 zcode 产物统一由仓内 `packages/subagent-core/workflows/project-src/`（`merge.shared.ts` + 两壳）经 `node packages/subagent-core/scripts/build-project-workflows.mjs` 生成，禁止手改产物；`<workspace 根>/.agents/workflows/scripts/build-workflows.mjs` 薄壳额外同步 zcode `.dwf.ts`（绝不在 `.agents` 生成 pi `.js`）

**人工兜底路径（不走 workflow 时）**：主 agent 按下方「9 阶段流程」逐阶段执行。

## 9 阶段流程

### 阶段 0: 初始化

⚠️ **关键**：第一个参数是 **feature worktree 目录名**（如 `feat-new-feature`），不是 `main`。脚本会自动检测 `$WS_ROOT/main` 用于 bump/tag/push。传 `main` 会导致阶段 7 删除 main worktree。

⚠️ **cwd 隔离 [MANDATORY]**：bash 工具每次调用都是独立 shell，cwd **不跨调用持久**——每次 reset 到 session 启动目录（通常是 feature worktree，即被合并的分支目录），前序 bash 调用或脚本内部的 `cd` 对后续调用**无效**（与 AGENTS.md §8 一致）。

**强制规则**：所有操作 main worktree 的 bash 调用，必须在**当条命令开头**自包含 `cd $WS_ROOT/main && <cmd>`，不能依赖代码块里前一行的 `cd`，更不能假设"上一步 cd 过了"。操作 workspace root 同理自包含 `cd $WS_ROOT && <cmd>`。受影响阶段：3 / 3.5 / 4 / 4N / 5 / 6（都在 main worktree 操作）。

**为什么不能在 feature worktree 操作**：阶段 2 起 feature 分支已合并，阶段 7 会删除 feature worktree；version bump / commit / tag / push 等写操作落在 feature worktree 会污染已合并分支、导致 main 实际未变更。详见阶段 7 的 [HISTORICAL] 说明。

```bash
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/init.sh <worktree-dir>
```

参数说明：
- `<worktree-dir>` — feature worktree 目录名（basename），如 `feat-extensions-widget`

脚本输出 `WS_ROOT`、`BRANCH_NAME`、`PR_NUMBER`，后续阶段需要这些值。

### 阶段 0.5: commit 整理（合并过细分 commit）

> **执行时机**：阶段 0 之后、阶段 1 本地验证之前——先把分支整理成最终形态再验证，阶段 1 本地验证与阶段 2 PR CI 覆盖的都是整理后的代码。改写历史会使 PR CI 重新触发，阶段 2 等待的是新一轮 CI，时序自洽。

**目标**：AI 单元工作流（dev-flow / cw 等）按单元逐笔提交，feature 分支上会积累大量过细 commit（单元笔、流程自动生成/文档同步小笔、fixup/typo/文案笔）。本阶段把 `merge-base` 之后的 commit 重组为**逻辑批次级**序列，使 main 侧 `--no-ff` 保留的分支历史可读、可 bisect。commit 数量少或已符合粒度时输出「无需整理」直接放行，不强行合并。

**硬约束 [MANDATORY]**：

1. **改写范围**：只重组 `git merge-base github/main HEAD..HEAD` 区间内的本分支 commit；main 侧既有历史绝不触碰
2. **备份先行**：整理前打备份分支 `git branch backup/pre-squash-$(date +%m%d-%H%M)`——整理错误整链可恢复；阶段 7 清理时一并删除
3. **每个整理后的 commit 必须自洽**：可编译、受影响测试通过——重组冲突解决后跑受影响包测试再继续
4. **force push 只用 `--force-with-lease`**，禁止裸 `--force`
5. **他人 commit 不动**：区间内存在 author 非本工作流的 commit → 停下询问用户，禁止自动改写
6. **已在 review 的 PR**：整理会刷新 PR diff，若有进行中的人类 review 意见未处理完 → 先问用户再整理
7. **区间内 merge commit 不碰**：重写会牵连重放其后全部 commit（冲突面陡增）→ 从最后一个 merge commit 之后重划整理起点，无法重划则放弃整理
8. **重组 commit 全程走正常 pre-commit**（禁 `--no-verify`）——`reset --soft` 路线（路线 A，默认）下每笔重组 commit 都触发 hook，逐笔过检查；这也是路线 A 优先于 rebase 的原因之一（rebase 逐笔重放不触发 hook，且需要交互 TTY，agent 环境会挂死）。rebase 作为批准替代路线（路线 B）见下方「执行方式」，须满足其补偿要求
9. **工作区先清空**：`git status --short` 非 empty（tracked + untracked）→ 先按全局提交策略处理完再进入本阶段

**执行方式**（两步分离：先计划后应用，应用是确定性操作）：

```bash
cd $WS_ROOT/<worktree-dir>
BASE=$(git merge-base github/main HEAD)
git branch backup/pre-squash-$(date +%m%d-%H%M)
git reset --soft "$BASE"
# 按「重组计划表」分组重新暂存 + commit（精确 add，禁 -A/.）
# ... 分组 add + git commit 循环，逐笔走 pre-commit ...
git push github HEAD --force-with-lease
```

- **第一步·重组计划**：对照下方判定清单逐笔标注 `保留` / `折入 <目标>` / `重写 message`，产出计划表（每行附一句理由）。这是唯一需要判断力的步骤
- **第二步·确定性应用**：`reset --soft` 把全部改动退回暂存区，按计划表分组重新 `git add`（精确路径）+ commit——`reset --soft` 不动工作区，无丢改动风险；commit message 按重组批次重写（英文 conventional 风格）
- **第三步·机械校验**（见下方校验清单，不全过不算完成）

**路线 B（批准替代）：rebase 整理**（2026-09-23 v0.10.3 发布期验证：62 → 35 commit 三轮收敛，tree-hash 等价）。适用：整理批次多（两位数 commit、多轮分组）或按笔重写 message 而非重新分组暂存时——`reset --soft` 路线在批次多时逐笔 hook + 重新暂存成本过高。约束 [MANDATORY]：

1. 只能以**非交互形态**执行（`GIT_SEQUENCE_EDITOR` / `git rebase --onto` 等机制）；交互 TTY rebase 在 agent 环境会挂死（硬约束 8 的既有警告不变）
2. rebase 逐笔重放**不触发 pre-commit hook**——整理完成后必须**补跑一轮全量检查**补偿（`pnpm lint` + 类型检查 + 受影响域测试，等价阶段 1 口径），禁因「rebase 只是重放」跳过
3. 机械校验 1-4 全过才算完成（tree-hash 等价在 rebase 路线下同样是防丢 hunk 的核心护栏）
4. 硬约束 1-7、9 对路线 B 同样生效（备份先行 / force-with-lease / 他人 commit 不动等）

**粒度判定清单**（基准 = 「一个 commit 是一个自包含的逻辑变更 + 该笔状态可构建/测试通过」，依据 Google eng-practices / Git 官方 ProGit / GitLab 官方文档 / #git 共识文 / Conventional Commits FAQ，五源一致；判据是逻辑边界，**不是行数或笔数**）：

**该合并（折入）：**
- IF message 匹配 wip / fixup / oops / tmp / typo / lint fix / review feedback 类，且 diff 归属于区间内某笔逻辑单元 → 折入该笔
- IF 流程自动生成的小笔（snapshot 重生成、lockfile、构建配置补依赖、registry 同步等 2-5 行笔）单独存在无可说明的价值，是上一笔代码变更的直接后果 → 折入引发它的那笔
- IF 文档同步小笔（设计文档 / 登记表随代码回写）→ 折入对应代码 commit（项目「同 commit 回写」纪律优先于业界默许）
- IF 对本分支更早一笔的直接修正（补漏文件、review 修复）且无独立 revert 价值 → 折入
- IF 相邻两笔同 type 同 scope、合并后 message 更清晰 → 合并为一笔

**必须保留（不得合并）：**
- IF 两笔 type 不同（refactor / feat / fix / docs 独立清理）→ 保持分离
- IF 一笔可独立 revert 且有独立 revert 场景（配置 / 实验与代码分离、两个不相关 feature）→ 保持分离
- IF 纯改名 / 纯移动与其内容修改分属两笔 → 保留分离
- IF 合并后 message 将含两个以上 type 语义或无法一行说清 → 不合并
- IF 区间内某笔被外部依赖（cherry-pick 过到别处）→ 标记不可动
- 兜底：**拿不准 → 保留**（合并是单向损失信息的操作，保留可逆）

**机械校验（重组后必须全过）：**
1. **终态字节级一致**：`diff <(git diff "$BASE" <旧HEAD>) <(git diff "$BASE" <新HEAD>)` 必须为空——stat 一致不代表内容一致，这是防重组丢 hunk 的核心护栏（备份分支在此刻仍指向旧 HEAD）
2. `git range-diff "$BASE" <旧HEAD> <新HEAD>` 核对逐笔映射，无意外消失/新增的笔
3. 对最终态跑一次受影响域测试（增量口径，按本次改动范围）
4. 每笔 message 符合 conventional 风格且单 type

### 阶段 1: 本地验证

```bash
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/pre-merge-check.sh "$WS_ROOT/<worktree-dir>"
```

阶段 1 调用项目内 pre-merge-check.sh（依赖安装、类型检查 + 守卫测试（单次 quality-gates `--only typecheck,test` 调用，ADR-0169 ① 口径）、lint、构建，以及第 4 步 Git 状态检查——有未提交变更或未推送 commits 会 FAIL 阻塞合并）。类型检查与守卫测试的出口 = `scripts/quality-gates.mjs`（typecheck 四处：extensions/runtime/renderer/mobile-renderer + SUITES 四族守卫——单一登记处，不再由本脚本自带清单）。`set -e` 运行，任一检查失败即以非零退出码中断，失败项上下文（命令输出尾部 / 失败文件清单）随错误打印，须按输出定位修复后重跑同一命令。

**全量单测不在阶段 1 本地重跑**：同一 commit 的完整 CI（test job 全量）由阶段 2 的 PR CI 等待裁决，本地重复跑只加时长不加覆盖。**merge 门禁不跑 e2e**——e2e / 真实进程 / 真实 LLM 用例只在开发阶段按改动范围跑（清单由 tech-design 的 e2e 影响面评估 + dev-flow 验收计划表圈定），执行准则 SSOT = AGENTS.md「测试」节。GitHub CI 同样从不跑 e2e（`TAIJI_SKIP_REAL_PI=1` + 无凭证注入 + 无 darwin pi binary）。

> **CI 判定层自动重跑与诊断（workflow 路径 1/2 与手工调脚本同样生效）**：`pr-merge.mjs` 内部已实现「0 步 runner 取消自动 rerun 继续等」（默认上限 8 次）与「真实失败当场输出 job 级诊断 + 完整日志落盘 + `CI_FAILURE_JSON` 行」。因此主 agent 不再需要因 runner 排队取消手工跑 `gh run rerun`，也不需再额外调 `gh run view` 查失败 job。

**[HISTORICAL] real-pi 失败归因纪律（2026-09-15 事故，禁止盲目重试）**：事故前 premerge 曾全量并发扫并跑了真实 LLM 等价性用例，`send-queue-e2e` 120s 事件超时——根因是跨包并发饱和 CPU 使真实轮次延迟越过预算，不是代码缺陷（junit 的 seen types 显示 LLM 在推进）。处置是结构性的：门禁只跑单测、e2e 移出 merge/PR；若开发期按改动范围跑 e2e 失败，先读 `packages/runtime/test-results/vitest-junit.xml` 的 failure 详情（seen types 区分「LLM 在推进但慢」与「真死锁」），禁止不经归因就直接重试，禁止放宽断言或膨胀预算换绿灯。

ℹ️ **pnpm workspace 单步安装**：项目使用 pnpm workspace（`packages/* + apps/*`），`pnpm install` 一次装完所有依赖，无需手动 cd 子目录。与脚本内自动安装同口径：根目录执行 `pnpm install --frozen-lockfile`（脚本只在 `node_modules` 或 `node_modules/.pnpm` 缺失时才自动装）。如果 pre-merge-check.sh 未自动处理依赖安装，需手动执行：

```bash
pnpm install --frozen-lockfile
```

### 阶段 1.5: Dev-Link 清理

> **无条件执行**。跨 worktree 扫描所有 `.env.dev-extensions`，移除 `TAIJI_EXTENSION_PATHS` 中指向即将删除的 feature worktree 的路径条目（dev-link 写入的是环境变量路径，不是 symlink）。

```bash
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/prune-dev-link.sh "$WS_ROOT/<worktree-dir>"
```

`<worktree-dir>` 是阶段 0 传给 init.sh 的 feature worktree 目录名。**`$WS_ROOT/` 前缀必须带上**——脚本要求实参是已存在的目录路径（`[ ! -d "$1" ]` 检查，传裸目录名且 cwd 不在 workspace root 时 exit 2），命令模板里的 `"$WS_ROOT/<worktree-dir>"` 就是完整路径。脚本自己向上查找 `.bare` 定位 workspace root，无需手动算路径。

**为什么要清理**：dev-link 让 pi 通过 `TAIJI_EXTENSION_PATHS` 加载本地源码 extension。标准用法下 link 指向当前 worktree 自己的 `extensions/`，删 worktree 时该 worktree 内的 `.env.dev-extensions` 随之删除——不会残留。但存在**跨 worktree 残留**场景（用户在 main worktree 里 link 指向 feature worktree 测改动、手动编辑/复制 `.env.dev-extensions` 跨 worktree）：这些残留 link 在 feature worktree 删除后指向不存在的路径，下次 `pnpm dev` 时 pi 加载报 ENOENT。本阶段在删 worktree 前兜底清理所有这类残留。

**输出语义**：无残留时输出「无残留 link」并 exit 0；有残留时逐个列出被移除的路径并 exit 0。两种情况都不阻塞后续阶段。

### 阶段 2: PR CI + 合并

```bash
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/pr-merge.sh <pr-number>
```

bash timeout >= 2400s（pr-merge 内部 CI 等待预算 30 分钟 + 合并/sync/依赖补装时间；外层 timeout 必须大于内部预算，否则慢构建合法等待被外层截断）

检查 PR CI 状态并通过 PR 合并（`gh pr merge --merge --delete-branch --match-head-commit`，merge commit 绝不 squash；match-head-commit 保证判定时的 head 与合并时的 head 一致——判定通过后 PR 又被推新提交时 gh 拒绝合并，脚本会提示直接重跑（幂等），封住检查-合并竞态窗口）。

> 实现位置：判定与流程逻辑在仓库 `scripts/merge/pr-merge.mjs`（skill 内本脚本是薄壳，经 main worktree 调起恒取 main 最新版）；CI 判定数据 = PR head commit 的 **workflow runs**（`gh run list --commit <sha>`，与阶段 3 wait-for-ci 同源同判定器）——「有 runs 必等全部完成才裁决」，不依赖 check-rollup 的注册窗口形状（Greptile 等机器人 check run 不进判定）；等待上限 30 分钟。

**无 run 防误判**：30 秒宽限内未检测到 head commit 触发的 workflow run 时，脚本不判「CI 通过」，exit 1 并输出排查指引（ci.yml 路径过滤如只改 docs/ 可能不触发 → 确认无需 CI 时人工合并），不会在 CI 完全未运行时开始合并。

脚本内部自动 sync 本地 main（`git fetch github && git reset --hard github/main`），无需手动执行。sync 后自动按 lockfile 同步 main 依赖（`pnpm install --frozen-lockfile`，一致时快速跳过）——合入可能前进 lockfile 而 `node_modules` 已存在不会触发缺失性安装，漏装会让 pi 实装版本滞留旧版、被后续 pi-semantics 守卫拦截。

### 阶段 3: Post-merge CI

```bash
cd $WS_ROOT/main
git fetch github
MAIN_SHA=$(git rev-parse github/main)
bash .agents/skills/merge/scripts/wait-for-ci.sh "$MAIN_SHA"
```

bash timeout >= 2700s（wait-for-ci 内部默认 2400s 超时 + 轮询收尾余量；外层 timeout 必须大于内部预算，否则慢构建合法等待被外层截断）

等待 main 分支 CI 通过。wait-for-ci.sh 是薄壳（实现在仓库 `scripts/merge/wait-for-ci.mjs`，经 main worktree 恒取 main 最新版）。需传入 commit SHA（推荐 `$MAIN_SHA` = main 最新 HEAD）；**省略 SHA 时读取 merge 状态文件**（`<workspace 根>/.merge-state/current.json`）的 `mergeSha`——仅当 `stage === 'merged'` 时消费（pr-merge 阶段落盘的 merge commit；`headSha` 是 PR head，对应的是阶段 2 已裁决过的 PR 侧 runs，不能作为本阶段判定对象）——阶段 2 正常跑过后可直接 `bash .agents/skills/merge/scripts/wait-for-ci.sh` 不带参数。

> ⏱ **超时语义**：默认 2400s 超时（15s 一轮轮询；main push CI 含 e2e-visual/e2e-behavior 两个 30 分钟档 job，600s 旧默认必超时）。超时时 exit 2 并提示仍有几个 workflow 在运行——此时询问用户处理，或用 `--timeout 3600` 拉长重跑：`bash .agents/skills/merge/scripts/wait-for-ci.sh "$MAIN_SHA" --timeout 3600`。

> ⚠️ **边界**：commit 在约 30s 内「查询成功且无任何 workflow run」时，wait-for-ci.sh 视为「无 CI」直接放行（exit 0）——merge commit 因 ci.yml 路径过滤可能未触发任何 run。此时 exit 0 ≠「CI 通过」，须先用 `gh run list --commit "$MAIN_SHA" --repo zhushanwen321/tai-ji` 人工确认是否存在 run；确认无 run 属预期（如纯 docs 改动）才可继续，不得把该放行误判为「CI 通过」。gh 查询持续失败（网络/限流/登录态）与此分流：轮询到超时后 exit 2 工具错误，不放行——按超时同样处理（先 `gh auth status` / 手动 `gh run list` 核查，恢复后重跑）。

### [MANDATORY] 阶段 3.5: 版本校验

在 bump 版本之前，必须确认代码版本与最新正式 release 一致。
此校验防止版本号被跳过（例如从 v0.4.6 直接跳到 v0.4.8）。

```bash
cd $WS_ROOT/main
bash scripts/check-version-bump.sh
```

- **Exit 0（通过）**：代码版本 == 最新正式 release，可以安全 bump

> [HISTORICAL] **禁止同版本 re-upload**（2026-08 自动升级可靠性设计 m6）：GitHub release asset
> 无世代 ID，同版本号重新上传会改变 asset sha256，破坏升级链路以 digest/sha256 为依据的信任校验
> （下载缓存与 E1 观测均按版本号键控）。版本校验通过只允许 bump 到新版本，发现产物
> 缺陷一律 bump 新版本重发，不得删除重传同版本号 asset。
- **Exit 1（失败）**：版本不匹配，或 pi 协议契约测试失败（W25 接线），会输出具体原因

失败时需要检查：
1. 是否有 prerelease（`-beta.N`）占用了目标版本号？清理后重试
2. 是否已经手动 bump 过版本？执行 `cd $WS_ROOT/main && pnpm version <latest_release_version> --no-git-tag-version` 回退
3. 可能是之前的 pre-release 测试未还原？运行 `cd $WS_ROOT/main && git reset --hard github/main` 重置
4. 版本号一致仍 exit 1？是 pi 协议契约测试失败（W25 接线：pi 依赖版本变更时先跑
   `packages/runtime/src/__tests__/equivalence/pi-protocol-contract.test.ts`，红 = 上游协议漂移）——
   先处理协议漂移再 bump，不要动版本号

### 阶段 3.7: L3 e2e pre-tag 冒烟

> **执行时机**：阶段 4 打 tag 之前。正式 merge 发布线专属——prerelease（`*-beta.*`，prerelease skill 线）不走本阶段；pre 模式或无 L3 触发面时输出「本轮无 L3 资产，跳过」即过（合法跳过，非失败）。

阶段 1 的 merge 门禁不跑 e2e（与 CI 同口径），但正式发布打 tag 前须对**发布触发面的 L3 真机资产**做一次按需冒烟——清单由 e2e 调度器从 docs/testing/e2e-map.json SSOT 圈定，不靠人工背清单：

```bash
cd $WS_ROOT/main && node scripts/select-affected-e2e.mjs --release
```

脚本圈出 trigger ∈ {on-release, on-pi-bump} 的全部 rule（当前 = rename A2 真机 + M1 models-json-sanitize 真机零 mock；每条 rule 附 `运行` 命令与空载串行标注，输出集为空即按上方跳过语义放行）。pi bump 时联动既有 W25 门禁（`pi-protocol-contract` 契约测试，脚本输出 E2E-EQUIV-02）——阶段 3.5 的 check-version-bump.sh 已内联该测试，此处红则先解决协议漂移再进阶段 4。

**人工定跑哪些**：
- **A2（`E2E-RENAME-02`）烧真实 token [MANDATORY 用户确认]**：必须用户在场明确确认后才跑
- **faux/mock 轨不在此阶段跑**：CI 已覆盖（mock 轨 = CI 同口径单测、faux 轨 = faux 通道探针），发布前不强制重跑
- **真机 L3 按触发面跑**：M1 models-json-sanitize（`E2E-MODELS-01`）在本次发布含 pi bump 时跑，按脚本标注空载串行

### 阶段 4: 版本 bump + 发布

> [MANDATORY] **git 关键操作纪律（全流程适用，commit/tag/push 一律如此）**：单命令执行 + 输出重定向文件 + 显式核对退出码，**禁止接进任何管道链**——`| head` 会 SIGPIPE 中途杀 commit（hook 执行一半中断，看似已执行）；`| tail` 不产生 SIGPIPE 但管道退出码 = tail 的 0，hook 拒绝的非零退出码被 `&&` 当成功放行（2026-09-23 v0.10.3 发布期坏 npm tag 推上远端的根因，同类教训已发生两次）。skill 内命令模板随流程直接可查，不依赖 memory 召回。

```bash
cd $WS_ROOT/main

# ⚠️ 本代码块每条 bash 调用必须自包含 `cd $WS_ROOT/main &&`（见阶段 0 cwd 隔离）。
#    bash 工具 cwd 不跨调用持久，会 reset 到 feature worktree，导致 bump 落错分支。
# ⚠️ 先确认当前分支是 main（pr-merge.sh 的 sync 会强制 checkout main，
#    但阶段 4 执行前必须二次确认，防止意外）
git branch --show-current  # 必须输出 main，否则 git checkout main

# ⚠️ 必须使用 --no-git-tag-version：所有 package.json 的变更必须在同一个
#    commit 中，否则第二次 version 因 tag 已存在而失败，导致 apps/electron
#    的版本号未提交，CI 从 apps/electron/package.json 读取到旧版本号。

# 1. 纯修改文件，不创建 commit 和 tag。
#    注意：pnpm@10 在 root 执行（不带 -r）只 bump root 包，并非递归 bump 所有包；
#    实际变更 = 本行根 package.json + 下一行 apps/electron/package.json，共两个文件
pnpm version patch --no-git-tag-version
cd apps/electron && pnpm version patch --no-git-tag-version && cd ../..

# 2. 原子提交：两个 package.json 在同一个 commit。
#    commit 后必须核对 exit=0 且 HEAD 前进（git 关键操作纪律，见阶段 4 顶部 [MANDATORY]）
VERSION=$(node -p "require('./package.json').version")
git add package.json apps/electron/package.json
TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "chore: bump version to ${VERSION}" > /tmp/merge-commit.log 2>&1; echo "exit=$?"; tail -5 /tmp/merge-commit.log

# 3. 手动打 tag，确保指向包含两个文件变更的 commit。
#    push 前核对 tag 指向（在本地拦截坏 tag，不等 push 后 CI 兜底）
git tag "v${VERSION}"
[ "$(git rev-parse "v${VERSION}^{commit}")" = "$(git rev-parse HEAD)" ] || { echo "FATAL: tag v${VERSION} 未指向 HEAD，禁止 push" >&2; exit 1; }

# 4. 推送 commit + tag（逐条核对退出码）
git push github HEAD > /tmp/merge-push.log 2>&1; echo "exit=$?"; tail -3 /tmp/merge-push.log
git push github "v${VERSION}" > /tmp/merge-push-tag.log 2>&1; echo "exit=$?"; tail -3 /tmp/merge-push-tag.log

# [MANDATORY] 等待 CI 完成并验证产物
# 此命令会轮询 CI 直到完成，验证 dmg/exe/AppImage 全部存在
# exit 非 0 则必须修复直到通过
# （verify-ci-release.sh 是薄壳，实现在 scripts/merge/verify-ci-release.mjs）
bash scripts/verify-ci-release.sh "v$(node -p "require('./package.json').version")"
```

**Electron 特化说明**：
- Release CI（`release.yml`）由 tag push 触发
- DMG/EXE/AppImage 由 CI 构建，不在本地生成
- 本地构建验证是预防措施，不产生最终交付物

### 阶段 4N: npm Extension 发布（可选）

> **仅在本次 PR 含 extension 改动（`extensions/` 有变更）时执行。** 纯 Electron 改动（如只改 packages/ 或 apps/）跳过本阶段。
>
> npm 发布线与 Electron 发布线**完全独立**：
> - Electron 走 `v*` tag（阶段 4）→ `release.yml` → DMG/EXE/AppImage
> - npm 走 `npm-*` tag（本阶段，格式 `npm-<slug>-<date>-<time>`）→ `release-npm.yml` → npm registry（@taiji/* + @zhushanwen/pi-*）
>
> **本阶段采用人工版本判定机制**（不再用 `changeset version` 自动推算 type，避免 shouldBumpMajor/applyLinks 把声明的 minor 误放大成 major）。完整设计见 docs（版本号人工判定机制）。脚本：`scripts/check-version-changes.sh` + `scripts/apply-version.sh`。
>
> **dev-npm 预发布线不受本阶段影响**：预发布（`dev-npm-*` 分支 → `release-npm-dev.yml`）仍走 `changeset version` + `changeset pre` 全流程，两条机制并存。

#### 4N.1 检查需要版本处理的包

```bash
cd $WS_ROOT/main && git fetch github && git reset --hard github/main
# ⚠️ merge 后本地 main == HEAD，「main..HEAD」range 为空，check-version-changes 会扫不到 PR 改动 →
# NEEDS_VERSION=false 误跳过 4N。必须用 PR 的 merge commit range（PR 前 main..PR merge commit，
# 即 merge commit 的 first-parent diff）：
PR_MERGE=$(gh pr view "$PR_NUMBER" --repo zhushanwen321/tai-ji --json mergeCommit --jq '.mergeCommit.oid')
bash scripts/check-version-changes.sh "${PR_MERGE}^1..${PR_MERGE}"
```

脚本输出：
- `NEEDS_VERSION=true|false`（false = 本次无源码改动，跳过 4N）
- `CHANGED_PACKAGES`：已声明 changeset 的包 + 声明的 type（只显示不采纳）
- `UNDECLARED_PACKAGES`：改了 src 但无 changeset（PR 漏声明警告）—— 非空则补写 `.changeset/<slug>.md` 后重跑
- `ANCHOR_ONLY_PACKAGES`：仅 package.json 依赖版本范围跟随更新（如 pi peer ^0.84.1→^0.84.4）、无 src 改动——**不是漏声明**；按对齐 patch 先例（79e16b5b0，pi 0.84.1 对齐发 18 个纯版本范围 patch）纳入 4N.2 人工定 type（通常 patch），保持 npm 元数据与仓内一致
- `DEPENDENTS_OF_CHANGED`：**传递闭包**，自己没改 src 但通过 workspace: 直接/间接引用了已 bump 包、须 patch 重发刷新 tarball 范围的包（标注层数与触发链路）
- `LINKED_GROUPS_AFFECTED`：linked 组受影响参考（不强制对齐）

**决策面 = `CHANGED_PACKAGES` ∪ `ANCHOR_ONLY_PACKAGES` ∪ `DEPENDENTS_OF_CHANGED`**，三者都要进 4N.2/4N.3。

#### 4N.2 人工定 type [MANDATORY 人工决策]

**人工只需对 `CHANGED_PACKAGES` 定 type**（自己 src 改了的包）。`DEPENDENTS_OF_CHANGED` 的 patch 由 4N.3 脚本自动执行（规则一确定性，无需人工传参）。

对 `CHANGED_PACKAGES` 的每个包，按准则定 major/minor/patch：

| type | 准则 |
|------|------|
| major | 多个重要功能，或架构升级 |
| minor | 少量功能，或单一功能新增 |
| patch | 纯问题修复 |

**dep 传播（两条规则）**：
- **规则一（机械，自动）**：`DEPENDENTS_OF_CHANGED` 的包由 apply-version.sh 自动 patch bump（刷新 tarball 里 workspace:* 解析后的范围，避免消费者 ERESOLVE 或被固定在旧版本）
- **规则二（语义，人工）**：`CHANGED_PACKAGES` 里某包自身代码受 breaking 影响 → 在其 type 里直接体现（人工定 minor/major）
- linked 组不强制版本对齐；fixed 组（当前空）若启用则整组同步（apply-version.sh 兜底）

> 参考 `.changeset/*.md` 的 type 初判，但不绑死。可能出现「声明 minor 但实际该 patch」——以人工判断为准。

#### 4N.3 改 version + 生成 CHANGELOG

```bash
cd $WS_ROOT/main
# 人工只传 CHANGED_PACKAGES 的 type；DEPENDENTS_OF_CHANGED 由脚本自动 patch
# ⚠️ dependents-from 的 range 同 4N.1：用 PR merge commit range，不是「main..HEAD」（merge 后为空）
PR_MERGE=$(gh pr view "$PR_NUMBER" --repo zhushanwen321/tai-ji --json mergeCommit --jq '.mergeCommit.oid')
bash scripts/apply-version.sh \
  --changed @zhushanwen/pi-<pkg-a>=minor @zhushanwen/pi-<pkg-b>=patch \
  --dependents-from <(bash scripts/check-version-changes.sh "${PR_MERGE}^1..${PR_MERGE}")
```

脚本：CHANGED_PACKAGES 按 type semver bump + DEPENDENTS_OF_CHANGED 自动 patch（规则一）+ 生成 CHANGELOG（CHANGED 用 changeset body，DEPENDENTS 用自动 `chore: refresh dependency range` 条目）+ 消费（删除）.changeset/*.md + fixed 组一致性校验。

验证：
```bash
cd $WS_ROOT/main
git diff -- extensions/universal/*/package.json extensions/taiji/*/package.json extensions/shared/*/package.json packages/*/package.json | grep '^[+-]  "version"'
git diff --name-only | grep CHANGELOG
ls .changeset/*.md 2>/dev/null | grep -v README.md && echo "⚠️ 未消费的 changeset 残留" || echo "✓ changeset 全消费"
```

> **不确定时可先 --dry-run**：`bash scripts/apply-version.sh --changed ... --dependents-from <(...) --dry-run` 预览将做的改动，不写文件。

#### 4N.4 commit + tag + push

```bash
cd $WS_ROOT/main
SLUG="<本次发布主题-kebab>"   # 人工定，来自 PR 标题
STAMP=$(date +%Y%m%d-%H%M)

# git 关键操作纪律见阶段 4 顶部 [MANDATORY]：单命令 + 重定向 + 显式退出码 + tag 指向 push 前核对
# ⚠️ extensions 包在两层目录下（universal/taiji 分组），glob 必须写两层——zsh 零匹配会中止整条命令
#    另加 .changeset 记录 apply-version 消费掉的 changeset 删除，避免脏工作区
# ⚠️ packages/subagent-core/src/index.ts 必须显式列入：CORE_PACKAGE_VERSION 与 package.json
#    双写（smoke 测试守护一致性），apply-version bump subagent-core 时会同步改它——
#    不列入则该文件遗留在工作区、版本 commit 缺一半（tarball 与声明版本漂移）
git add extensions/universal/*/package.json extensions/taiji/*/package.json extensions/shared/*/package.json packages/*/package.json \
        packages/subagent-core/src/index.ts \
        '**/CHANGELOG.md' .changeset
TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "chore: version bump — <包与版本摘要>" > /tmp/merge-4n-commit.log 2>&1; echo "exit=$?"; tail -5 /tmp/merge-4n-commit.log

# npm-* tag（不绑单一版本号，多包不同步时不误导；release-npm.yml 不从 tag 解析版本）
git tag "npm-${SLUG}-${STAMP}"
[ "$(git rev-parse "npm-${SLUG}-${STAMP}^{commit}")" = "$(git rev-parse HEAD)" ] || { echo "FATAL: npm tag 未指向 HEAD，禁止 push" >&2; exit 1; }

git push github HEAD > /tmp/merge-4n-push.log 2>&1; echo "exit=$?"; tail -3 /tmp/merge-4n-push.log
git push github "npm-${SLUG}-${STAMP}" > /tmp/merge-4n-push-tag.log 2>&1; echo "exit=$?"; tail -3 /tmp/merge-4n-push-tag.log
```

#### 4N.5 验证 npm 发布

`npm-*` tag push 触发 `release-npm.yml` CI：
1. `pnpm install --frozen-lockfile`
2. **Verify NOT in prerelease mode**（检查 `.changeset/pre.json` 不存在；若残留会整批误发 dev tag，CI hard fail）
3. `pnpm --filter @zhushanwen/extension-protocol build` + `pnpm extensions:typecheck`
4. `pnpm changeset publish`（预查 registry，只发未发布版本；extensions 直接发 .ts 源码）

验证 CI 完成 + npm 上线——**整块一次执行，禁止拆开并行**：探测起点必须是 CI run 完成（`changeset publish` 是 CI 最后一步，探测窗口若早于它完成会整体落在发布前，误报「未上线」）；run 按 headSha 自动发现（npm tag 指向 HEAD，4N.4 已核对）：
```bash
cd $WS_ROOT/main
# 第 1 段：等本次 tag 触发的 release-npm.yml 完成（--exit-status：run 失败时返回非零）
SHA=$(git rev-parse HEAD)
RUN_ID=""
for i in 1 2 3 4 5 6; do
  RUN_ID=$(gh run list --workflow=release-npm.yml --repo zhushanwen321/tai-ji --limit 5 --json databaseId,headSha \
    | jq -r --arg sha "$SHA" '.[] | select(.headSha == $sha) | .databaseId' | head -1)
  [ -n "$RUN_ID" ] && break
  echo "  release-npm.yml run 尚未出现，10s 后重查"
  sleep 10
done
[ -n "$RUN_ID" ] || { echo "✗ 60s 内未见本次 commit 触发的 run，先核对 tag 是否 push 成功：git ls-remote github 'refs/tags/npm-*'"; exit 1; }
gh run watch "$RUN_ID" --repo zhushanwen321/tai-ji --exit-status || { echo "✗ release-npm.yml 失败，先归因：gh run view $RUN_ID --log-failed（勿盲目重打 tag）"; exit 1; }

# 第 2 段：registry 探测（必须带具体版本号查——packument 任何版本都返回 200，验不出新版本发布）。
# 探测逻辑与参数收在 scripts/probe-registry.mjs（单点）：重试 60s × 7（末次探测 t=360s 覆盖实测最长传播）、
# 单次请求 20s 超时（无 curl 挂起）；超限时脚本输出「传播延迟 vs 真失败」的判断材料——
# 延长等待（--retries 加大重跑）或按发布失败处理由执行方裁决，
# 「逐包 200 才算过」底线不变（禁止放宽为「CI 绿即过」）。
node scripts/probe-registry.mjs \
  "@zhushanwen/pi-<pkg>@<version>"   # 4N.4 输出的待发布包@版本 清单，空格分隔逐个列出
```

**[MANDATORY] 禁止本地 `pnpm changeset publish` / `npm publish`**：npm 发布由 CI 完成（NPM_TOKEN 认证）。本地只做 version bump + tag push。

### 阶段 5: Release Notes + Release

```bash
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/release.sh
```

从 conventional commits 自动生成 Release Notes 草稿（双语三节结构：feat → 新增功能、perf → 功能优化、fix → 修复缺陷、breaking → 重大变更；条目为 commit 原文，须按全局规范 `~/.agents/guide/release-notes.md` 定稿）并创建/更新 GitHub Release。也可指定 tag 和 notes 文件：`cd $WS_ROOT/main && bash .agents/skills/merge/scripts/release.sh v0.6.5 --notes ./my-notes.md`。**notes emoji 门禁**：release.sh 在每次把 notes 写入 GitHub Release（edit / create）前经 `.githooks/check_doc_emoji.py` 校验，含 emoji 直接 exit 1（fail-closed：检测脚本缺失同样拦截）；流程末尾的定稿校验段（下方代码块）对已写入的 release body 复检同一规则。实现位置：release.sh 是薄壳，实现在仓库 `scripts/merge/release.mjs`（经 main worktree 恒取 main 最新版）。

> **notes 写入语义**：release.sh 仅在创建 / Draft 态重写 notes；release 已发布（非 draft）且现有 notes 已含 `<!-- LANG:` 语言标记（视为已定稿）时不会被覆盖重写——已定稿 release 需改动手动执行 `gh release edit <tag> --notes-file <双语文件>`。

> ⚠️ **release.sh 自动 notes 在 merge 末尾常不准**：脚本用 `git describe HEAD^` 找上一个 tag，但 merge 流程末尾 HEAD 已远超当前 tag（经过 bump + skill 更新 + 4N bump 等 commits），`git describe HEAD^` 会返回**当前 tag**，导致 range = `<当前tag>..HEAD` 几乎为空、自动 notes 退化。实际执行中建议跳过自动生成，直接按全局规范（`~/.agents/guide/release-notes.md`）手写双语 notes 后用 `gh release edit <tag> --notes-file <双语文件>` 覆盖（见下方 [MANDATORY] 要求）。

**[MANDATORY] 撰写 Release Notes 前必须先读两级规范**

1. **全局写作规范（SSOT）**：`~/.agents/guide/release-notes.md` —— 受众定位、三节结构、条目写法（30 字模糊化、排序与合并）、双语格式与完整示例均以该指引为准
2. **本项目特化补充**：[docs/release-notes.md](../../../docs/release-notes.md) —— 展示位（升级按钮 hover 浮层按用户语言提取 `<!-- LANG:xx -->` 段渲染）与 release.sh 草稿行为

**[MANDATORY] Release Notes 必须中英双语**

`<!-- LANG:en -->` 在前、`<!-- LANG:zh -->` 在后，标记独占一行（格式细节与完整示例见全局指引）；本项目前端会根据用户语言偏好自动提取对应部分，无标记的旧 release 向后兼容。

**[MANDATORY] 校验 Release Notes 双语格式**

在创建 Release 后，必须校验 Release Notes 包含双语标记：

```bash
cd $WS_ROOT/main

# 本代码块独立取版本（shell 变量不跨代码块持久，不会从阶段 4 的代码块带过来）
VERSION=$(node -p "require('./package.json').version")

# 获取刚创建的 release body
RELEASE_BODY=$(gh release view "v${VERSION}" --json body -q '.body')

# 校验是否包含中英双语标记
if ! echo "$RELEASE_BODY" | grep -q '<!-- LANG:en -->'; then
  echo "ERROR: Release Notes 缺少英文标记 <!-- LANG:en -->"
  exit 1
fi

if ! echo "$RELEASE_BODY" | grep -q '<!-- LANG:zh -->'; then
  echo "ERROR: Release Notes 缺少中文标记 <!-- LANG:zh -->"
  exit 1
fi

echo "✓ Release Notes 双语格式校验通过"

# 校验 Release Notes 不含 emoji（与 release.sh 写入前门禁同一实现，
# 检测逻辑 SSOT = .githooks/check_doc_emoji.py）
echo "$RELEASE_BODY" > /tmp/release-notes-emoji-check.md
if ! python3 .githooks/check_doc_emoji.py /tmp/release-notes-emoji-check.md; then
  echo "ERROR: Release Notes 含 emoji（禁止）——删除 emoji 后 gh release edit 重写"
  rm -f /tmp/release-notes-emoji-check.md
  exit 1
fi
rm -f /tmp/release-notes-emoji-check.md
```

如果校验失败，需要编辑 release 添加双语标记：
```bash
# shell 变量不跨代码块持久，先取版本
VERSION=$(node -p "require('./package.json').version")

# 编辑 release body（保留原有内容，添加语言标记）
gh release edit "v${VERSION}" --notes-file ./release-notes-bilingual.md
```

### 阶段 6: 交付物验证（Electron 特化）

⚠️ **不可跳过**。这是阶段 7 的硬性前置条件。

```bash
cd $WS_ROOT/main
bash scripts/verify-ci-release.sh "v$(node -p "require('./package.json').version")"
```

脚本会自动：
- 轮询 CI workflow 直到完成
- 等待 GitHub Release 创建
- 验证所有平台产物（dmg + exe + AppImage）完整性

**exit 0 前不得进入阶段 7。** exit 非 0 必须修复。

可选的本地验证脚本（项目根目录 `scripts/` 下）：

```bash
cd $WS_ROOT/main
bash scripts/postbuild-validate.sh
bash scripts/validate-runtime-bundle.sh
```

### 阶段 6.5: GitCode 国内镜像同步（Electron 发布线）

> **前置**：阶段 6 已 exit 0（GitHub Release 产物完整）。**目的**：国内用户下载加速——GitCode CDN 实测约 15 MB/s，GitHub 跨境直连 0.4-0.8 MB/s。
> CI 的 gitcode-sync job 已于 2026-09-16 移除（runner 跨境直传大附件必然超时，且镜像失败会污染 run conclusion 误导 verify-ci-release.sh）——镜像全部收敛到本阶段本地执行。
> prerelease（`*-beta.*`，prerelease skill 线）不走本阶段：README 安装段永远指向最新正式版。

**前置 env**：`GITCODE_TOKEN`——token 经 zsh 配置链仅交互式 shell 可见（`~/.zshrc` 无显式 export），非交互环境（agent bash）用 `zsh -ic '<命令>'` 载荷执行（v0.11.4 发布实测：直接 bash 载荷 exit 2 且无日志，`zsh -ic` 两次一次成功）；`GITCODE_REPO=qq_18433817/tai-ji`（GitHub variable GITCODE_REPO 的权威值，勿凭记忆写 owner）。

#### 6.5.1 附件镜像（下载 GitHub → 上传 GitCode，幂等可重跑）

```bash
cd $WS_ROOT/main && source ~/.zshrc >/dev/null 2>&1; GITCODE_REPO=qq_18433817/tai-ji \
  node scripts/gitcode-release-sync.mjs sync-from-github "v$(node -p "require('./package.json').version")"
```

脚本输出「完成：N 个文件（新传 X，跳过 Y）」即成功；失败重跑断点续传——未完成附件从未断点继续、已完整附件直接跳过。预期 405MB 级耗时约 1-3 分钟（上传 3 路并发；下载 4 路并发）。**附件下载断点续传（2026-10-22 v0.11.13 发布定型）**：下载落按 tag 键控的跨进程缓存目录（`<tmp>/gitcode-sync-cache/<tag>/`），`.part` 临时文件 + `curl -C -` 续传 + 慢速通道检测（60s 窗口平均低于 64KB/s 即中断本次尝试——curl --speed-limit 原生判定，可用 TAIJI_GITHUB_DL_SLOW_BPS 覆写），直连判慢后同轮改走代理、后续轮次跳过直连；无代理可切时首轮慢速即 fail-fast 带指引（不再按 15 轮白磨，2026-12-28 v0.13.20 发布实录无代理直连 60 分钟磨 200MB、挂代理后 188s 下完 330MB），最多 15 轮；正式文件仅在大小与 GitHub 侧完全一致时由 `.part` 改名产生。代理来源优先级 = `--proxy <url>` 参数 > `TAIJI_GITHUB_DL_PROXY` > 既有 `*_proxy` 环境变量（代理可能是局域网地址无法探测，只认显式配置）——境外大附件（DMG/EXE）直连慢速/断流是发版常客，断点续传把「整条重跑全量重下」收敛为「从未断点继续」；发起时显式传 `--proxy <url>`（或 TAIJI_GITHUB_DL_PROXY）可把慢速直连自动切换到代理通道。[HISTORICAL] curl 单发执行必须不带 `--retry`：curl 内置重试沿用启动时探测的续传偏移，与 `-C -` 组合会把 `.part` 回卷重写（v0.11.13 发布实测 119MB 回卷至 28MB）；重试由脚本外层循环承载，每轮 curl 重新探测 `.part` 大小。上传 + 远端验证全部通过后自动清理缓存目录；任何失败路径缓存保留供重跑续传。上传完成后脚本自动做附件推送后验证（2026-09-07 复盘补齐，与 6.5.3 的引用集验证同标准）：name 集合比对（缺失即 exit 非 0；GitCode 多出附件只 WARN——按补齐语义处理、不删人工补件）+ 逐件 Range 探测远端大小与本地比对（抓截断/同名旧件残留，走匿名直链 = 终端用户同一链路）。「附件镜像完成」同样是 exit 0 语义，无需手动逐件复核。

#### 6.5.2 README 安装版本更新（中英双页 + 国内/国外双通道）

```bash
cd $WS_ROOT/main && node .agents/skills/merge/scripts/update-readme-install.mjs "$(node -p "require('./package.json').version")"
```

脚本只替换 README.md / README_EN.md 的 `<!-- INSTALL:BEGIN/END -->` 区块内版本号（区块含国内 GitCode / 国外 GitHub 双通道安装命令；替换只动 semver 三段版本号，文件名其余部分不受影响）。**人工过目** `git diff README.md README_EN.md` 后提交推送：

```bash
cd $WS_ROOT/main
git add README.md README_EN.md
TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "docs: bump install version to v$(node -p "require('./package.json').version") in README"
git push github HEAD:main
```

> README commit 是发布后的 docs 跟进（晚于 tag），属预期；push main 通常不触发 release workflow（tag 已存在），CI 至多多跑一轮常规测试。

#### 6.5.3 仓库镜像（代码 + README 一起对齐 GitCode）

```bash
cd $WS_ROOT/main && source ~/.zshrc >/dev/null 2>&1; \
  GITCODE_REPO=qq_18433817/tai-ji node scripts/gitcode-release-sync.mjs push-repo --ref-source github
```

⚠️ **`--ref-source github` 本地必传**：本仓唯一 remote 是 `github`，不显式传 src 脚本无法确定推送源，会把过期分支状态推上 GitCode 造成分支漂移。脚本 push 前自动 `fetch <src> --prune` 刷新分支跟踪视图（防 GitHub 旁路变更——web 端合并/他人 push 后本地视图过期，推旧位置再被推送后验证打回），保证 GitCode 与 GitHub 分支集严格一致（--force --prune 对齐）。首次全量约 2 分钟（pack ≈ 490MB），后续发布秒级增量。

⚠️ **tags 与 HEAD 由脚本内部处理（勿手动换 refspec）**：tags 不推本地 `refs/tags/*`——本仓还会 fetch pi-mono upstream，同名 `v*` tag 空间互相污染（2026-09-07 实测本地 478 vs GitHub 191：285 个 pi 上游 tag 混入，另有 v0.3.15 这类 GitHub 侧重打后本地残留的过期旧位置 tag——普通 fetch 永不更新已有 tag），脚本会先 fetch 到 `refs/remotes/github-tags/*` 独立命名空间再从该处推送；分支 refspec 展开前脚本会先删 `github/HEAD` symref——否则会尝试在 GitCode 创建 `refs/heads/HEAD`（保留关键字），pre-receive hook 一票否决整个 push。推送完成后脚本自动逐条比对 GitCode 与 GitHub 的引用集，不一致即 exit 非 0，无需手动 ls-remote 复核。

#### 6.5.4 验证（GitCode 匿名直链可达）

数据正确性已由 6.5.1（附件 name 集合 + 逐件大小）与 6.5.3（分支+tags 引用集）的推送后验证机器保证，本步只做一次终端用户视角的匿名下载链路冒烟测试（302→CDN 链路可达性）：

```bash
curl -sL -o /dev/null -w '%{http_code}\n' -r 0-1048575 --max-time 60 \
  "https://gitcode.com/qq_18433817/tai-ji/releases/download/v$(node -p "require('./package.json').version")/TaiJi-$(node -p "require('./package.json').version")-mac-arm64.dmg"
# 期望输出 206（302→CDN→Range 206）；404 = 附件缺失，回 6.5.1 重跑
```

### 阶段 7: 清理（终结阶段）

⚠️ **终结步骤**：阶段 7 是整个 merge 流程的**最后一步**。`remove-worktree.sh` 执行完毕后**立即输出合并总结收尾**，禁止再调用任何 bash 工具做"删除确认"或执行额外任务。

如果执行后 bash 工具报 ENOENT / cwd 不存在——这是删除 worktree **已成功**的最强确认（当前 shell 的 cwd 落在被删目录内），不是错误。详见底部 [HISTORICAL] 阶段 7 后 bash 工具失效处理。

调用本 skill 的 remove-worktree.sh 清理 feature worktree 和本地分支（命令全文见下方「自动化执行」代码块，本阶段只此一个命令版本，避免出现不一致的两个副本）。`--force` 跳过已合并检查并强制删除（含未提交/未跟踪内容，删除前会列出将销毁的清单）——分支已删除（远程 delete-branch）时本地 `git branch --merged` 检查会误判，故恒用 `--force`。**同步其他 worktree 的默认行为**：不带 `--skip-sync` 时，脚本会对 workspace 内其他非 main worktree 逐个执行 `git merge --no-ff github/main`；发生冲突时不自动 abort，冲突态保留在该 worktree 待人工处理（脚本结束报告列出冲突 worktree 与处理命令）。`--skip-sync` 跳过整个同步段——阶段 7 恒带该参数，因为 pr-merge.sh 已 sync 过 main，且发布收尾阶段不应顺带改动其他 worktree 的工作区。

删除目录前脚本自动执行**驻留进程预检**：持有该 worktree 树内文件句柄的进程（`lsof +D` 权威枚举）分两档——阻塞档（如残留的 `pnpm dev` 进程树回写 vite 缓存，会与 `rm` 竞态致删除失败）被拦截，非 force 时拒绝删除并列出精确 kill 清单，`--force` 时自动整树终止（TERM → KILL）；仅 cwd 挂靠档（编辑器 / AI 会话 bash）只提示不拦截。**宿主链 / 自身祖先链永不自动终止**：命令名 `zcode-cli`/`ZCode*`/`Claude*` 前缀、命令行含 `/.zcode/` 路径的 MCP 子进程、以及本脚本的自身祖先链，一律从阻塞清单剔除只 WARN——杀宿主 = 杀死发起本脚本的会话自身（判据与 dev-merge.sh 对齐，误判方向固定为不杀）。若主 agent 自身 bash cwd 在该 worktree 内，删除后 bash 失效属预期（见下方 [HISTORICAL] 节）。

脚本内含**远端分支卫生段**（在删除 worktree 目录前执行）：对 `refs/remotes/github/*` 做确定性清扫——排除 `main`、现行 dev 集成线（版本号最大的 dev-* 分支，动态识别）、`dependabot/**`（活 PR）后，已合并进 main 的远端分支自动删除（纯祖先判定，main 已含全部工作，删除零损失）；未合并的报告分支名与领先 commit 数，留人工裁决。单条删除失败记 warning 不阻断主流程。判定基于段内自 fetch 的新鲜视图（`--force` 路径同样覆盖）。

门禁 [MANDATORY]：阶段 7 启动前**必须**确认**全流程零未决失败**——阶段 0 到 6.5 每一个已执行的阶段/子步骤（含 4N 各子步、6.5.1-6.5.4）都已 exit 0 或已明确闭环。**任一中间环节失败/被拒/未验证完成，绝对禁止执行本阶段清理**：必须停下向用户汇报失败详情（现象、已尝试的处置、候选方案），与用户讨论解决路径——修复后重跑失败阶段，或用户明确表态「带病收尾/放弃该环节」后才可继续。worktree 删除不可逆，带着未决失败清理 = 永久失去修复现场（修复所需上下文、复现环境、未推产物清单全部丢失）。

> [HISTORICAL] 2026-09-07 v0.9.14 发布事故：6.5.3 仓库镜像被 GitCode pre-receive 全量拒收（含 main）且未解决，主 agent 按「仅阶段 6 是硬门禁」的旧语义照常执行了阶段 7 删除 worktree，镜像问题当场失去现场，被用户严厉纠正。本门禁自该事故起从「仅看阶段 6」收紧为「全流程零未决失败」，不允许削弱回旧语义。同日根因定位并修复（见 6.5.3 第二条警告与脚本 [HISTORICAL] 注释）：`github/HEAD` symref 被 refspec 展开成创建保留关键字分支 `HEAD`，pre-receive 一票否决整个 push；修后镜像重跑对齐（分支+tags 与 GitHub 零差异）、6.5.4 匿名下载 206，v0.9.14 的阶段 6.5 正式闭环。

⚠️ **cwd 隔离 [HISTORICAL]**：bash 工具每次调用都是独立 shell，cwd **不跨调用持久**，reset 到 session 启动目录（通常是 feature worktree 内）。`remove-worktree.sh` 内部有 `cd "$WORKSPACE_ROOT"` 自我保护，但那只对脚本当次执行有效——脚本退出后，下次 bash 调用的 cwd 又 reset 回 session 启动目录。

若 session 启动目录就是即将删除的 feature worktree，脚本删掉该目录后，后续 bash 调用的 cwd 指向已删除目录 → ENOENT。

**自动化执行阶段 7 时，调用 remove-worktree.sh 的那条 bash 命令必须自包含 `cd $WS_ROOT/main &&`**（见阶段 0 cwd 隔离）。即便如此，删除后 session 启动目录已不存在，**后续任何 bash 调用仍可能 ENOENT**——因此阶段 7 必须是流程最后一步，删除后立即收尾，不再调 bash（手动终端执行则脚本内部的 cd 足够，因为终端 shell 的 cwd 会跟随 cd）。这与 AGENTS.md §8「multi-workspace cwd 不跨调用持久」是同一类陷阱。

```bash
# 阶段 0.5 做过 commit 整理时：先删其备份分支（机械校验已用毕，须在删 worktree 前执行）。
# 逐个判定而非 glob 全删：backup 分支可能由并行会话在途创建（2026-10-30 实证漏删竞态——
# 本管线阶段 7 的 glob 跑在先、并行会话的 backup 打在后，永远删不到）——
# ahead-of-main = 0（全历史已在 main）删之零损失；非零 = 可能是并行在途备份，保留并在总结呈报
git for-each-ref 'refs/heads/backup*' --format='%(refname:short)' | while read -r b; do
  ahead=$(git rev-list --count "main..$b")
  if [ "$ahead" = "0" ]; then
    git branch -D "$b" && echo "已删备份分支 $b（ahead=0，全历史已在 main）"
  else
    echo "保留 backup 分支 $b（领先 main ${ahead} 笔——并行在途或未吸收，随总结呈报）"
  fi
done
cd $WS_ROOT/main && bash .agents/skills/merge/scripts/remove-worktree.sh <branch-name> --force --skip-sync
```

## AI 操作步骤

### 1. 创建 todo 清单

收到合并指令后立即创建 todo：

| # | 文本 | 命令 |
|---|------|------|
| 1 | 初始化环境（阶段 0） | |
| 1.5 | ⚠️ commit 整理（阶段 0.5） | 备份分支 → `merge-base..HEAD` 重组成逻辑批次 → `--force-with-lease`；粒度判定见阶段 0.5 清单 |
| 2 | 本地验证（阶段 1） | |
| 2.5 | ⚠️ Dev-Link 清理（阶段 1.5） | `cd $WS_ROOT/main && bash .agents/skills/merge/scripts/prune-dev-link.sh "$WS_ROOT/<worktree-dir>"` |
| 3 | PR CI + 合并（阶段 2） | |
| 4 | Post-merge CI（阶段 3） | |
| 5 | ⚠️ 版本校验（阶段 3.5） | `bash scripts/check-version-bump.sh` |
| 5.7 | ⚠️ L3 e2e pre-tag 冒烟（阶段 3.7） | `node scripts/select-affected-e2e.mjs --release`（人工定跑；A2 烧真实 token 须用户在场确认） |
| 6 | Electron 版本 bump + 发布（阶段 4） | `bash scripts/verify-ci-release.sh ...` (在 push 后调用) |
| 6N | ⚠️ npm 发布（阶段 4N，可选） | 仅含 extensions/ 改动时执行：人工定 type（check + apply 脚本）+ npm-* tag |
| 7 | 创建 Release（阶段 5） | |
| 8 | ⚠️ 确认交付物（阶段 6） | `bash scripts/verify-ci-release.sh ...` |
| 8.5 | ⚠️ GitCode 镜像 + README 版本（阶段 6.5） | sync-from-github → update-readme-install → commit/push → push-repo --ref-source github → curl 206 验证 |
| 9 | 清理 worktree（阶段 7，终结步骤） | 前置：全流程零未决失败（任一环节失败必须先汇报讨论，见阶段 7 门禁）；删除后直接输出总结，不再调 bash |

### 2. 执行约束

- 所有阶段脚本必须在 workspace root 或其子目录（非目标 worktree）内执行
- 阶段 1 和阶段 6 的检查**零容忍**，所有错误必须当场直接修复
- bash timeout >= 2100s（verify-ci-release 内部 CI 等待预算默认 30 分钟 + 阶段 2 等待，外层 timeout 必须大于内部预算，否则慢构建被外层截断）

### 3. 故障恢复

每个阶段独立执行。失败后修复重跑同一阶段即可；但**任何阶段失败未闭环时禁止进入阶段 7 清理**（见阶段 7 门禁 [MANDATORY]）——必须先向用户汇报失败详情并讨论处置，修复重跑取得 exit 0 后才可清理，或经用户明确授权后带病收尾。

### 4. 合并总结报告结构 [MANDATORY]

阶段 7 后的收尾总结（阶段 0.5 后的 commit 整理总结同理）按三节组织，**禁止把不同性质的事项混在一节**（事故混进偏差清单会稀释严重性，人工绕过混进「零失败」会假性闭环）：

1. **事故**（发生了实质损害/风险的事项）：现象、根因、修复、防再犯措施，四要素齐备
2. **流程偏离**（对 skill 流程的有意偏离）：偏离点、理由、补偿验证。经本次验证有效的偏离应回写本 skill 成为批准路径（如阶段 0.5 路线 B），否则下次执行者要么重复「偏离 + 补偿」要么走低效路线
3. **遗留债务清单**：本次靠人工绕过/临时处置但未从根源修复的工具缺陷与流程债——**逐条列出，注明跟进方式**。「零未决失败」只覆盖流程门禁语义；人工绕过的工具债不算闭环，必须在此节显式暴露

## [HISTORICAL] 禁止跳过检查

所有 githooks 和自动化检查（lint、ruff、脚本检查、pre-commit hook、CI 检查等）报告的问题，**必须当场直接修复**。绝不允许通过 `SKIP_*` 环境变量、`--no-verify`、`eslint-disable`、`# noqa` 等方式绕过或静默。检查不通过 = 流程中止，唯一的出路是修复代码让检查通过。

此规则来源于多次事故：跳过检查掩盖了真实 bug，上线后才发现问题，修复成本远高于当时直接解决。

## [HISTORICAL] 阶段 7 后 bash 工具失效处理

阶段 7 `remove-worktree.sh` 删除的是 feature worktree 目录。如果在执行该脚本时，主 agent 的 bash 工具 cwd 恰好在该目录内，删除后 **bash 工具会失效**（后续命令报 ENOENT "No such file or directory" 或类似 cwd 错误）。

**这是删除已成功**的最强确认信号——**不是错误**。原因：

1. bash 工具每个命令在新 shell 内执行，shell 的 cwd 继承自某处（具体继承语义取决于 harness 实现）
2. 目标 worktree 目录已被 `rm -rf` 真实删除（删除语义见下条）
3. 现有 shell 的 cwd 指向不存在的目录 → 新命令的 bash 进程启动即失败

**正确处理**：

- 删除 worktree 这一步**必须是 merge 流程的最后操作**
- 执行完 `remove-worktree.sh` 后**立即输出合并总结收尾**，不再调用任何 bash 工具做"再次确认"或执行其他任务
- 如果 bash 失效已发生，**不要再尝试调用 bash**——这只会循环报错
- 此时不需要（也不可能）做 git status / ls / pwd 等确认；删除本身的成功（无论脚本 exit 0 还是 bash 后续失效）已经说明清理完成
- 例外：如果脚本 **exit 非 0 且 bash 仍正常返回**（没出现工具层报废错误），说明删除没走完，按失败点分两类——**rm -rf 失败**：登记与分支均未动，目录可能残缺，排查文件锁/权限/挂载后重跑脚本，或执行脚本打印的单命令；**prune 失败**：目录已删、仅登记残留，且 prune 在删本地分支之前执行——分支仍残留，重跑脚本无效（worktree 目录已删除，脚本会提前 exit 1），须手工按序补跑 `git -C "$WS_ROOT/.bare" worktree prune` 清登记 + `git -C "$WS_ROOT/.bare" branch -D <branch-name>` 删本地分支。两类都不得当成"删除已完成"
- **[HISTORICAL] 半删态识别（旧版脚本或手工操作产生；现行脚本结构上不再产生）**：worktree 目录还在，但目录内一切 git 命令报 `fatal: not a git repository`，且 `.bare/worktrees/<name>/` 登记已消失——这正是 `git worktree remove` 内部「先删登记、后删目录」在目录删除失败时留下的形态（2026-09-10 v0.9.16 发布实测 `Directory not empty`）。恢复：从**兄弟 worktree**（不是待删除的目录本身）执行单命令 `git -C <main-wt> merge-base --is-ancestor <feat-branch> <main> && rm -rf <feat 目录> && git -C <main-wt> worktree prune && git -C <main-wt> branch -D <feat-branch>`（is-ancestor 在链首，未合入即中止不删任何东西；rm -rf 在链尾，失败即停、剩余状态仍可诊断）。该命令删除会话 cwd 所在目录 → 必须作为最后一条 bash 命令，之后只用 read/write 类工具收尾

**反模式**：删除后为"确认"再跑 `git worktree list` / `ls <worktree-dir>` → bash ENOENT → 误判为"删除失败"或"流程出错"→ 尝试 `cd $WS_ROOT` 重试 → 可能进一步混乱。

## 项目特化

- **交付方式**：GitHub Release + Electron 产物（DMG/EXE/AppImage）
- **版本管理**：根 `package.json` + `apps/electron/package.json`（阶段 4 内联命令原子 bump 两个文件）
- **构建验证**：本地 `pnpm run build` + CI 全量构建

---

## 标记说明

| 标记 | 含义 | 修改约束 |
|------|------|----------|
| `[HISTORICAL]` | 历史经验总结的规则。来自实际事故和教训，经验证有效后固化为规则 | **不允许删除或削弱**。修改时只能在原有基础上补充，不能降低要求 |
| `[MANDATORY]` | 流程强制要求。不遵守会导致流程失败或产生严重后果 | 必须严格遵守 |
| `[OPTIONAL]` | 可选步骤。可根据实际情况决定是否执行 | 可根据项目需求调整 |
