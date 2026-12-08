#!/usr/bin/env bash
# dev-merge.sh — 将当前 feat worktree 的分支合并到兄弟 dev-x.x.x 集成 worktree。
#
# 用法（cwd 必须在待合并 feat worktree 根目录；用当前 worktree 内的脚本副本动态拼路径，禁止写死其他 worktree 目录——会随其 cleanup 过期）：
#   bash "$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/dev-merge.sh" merge   <dev-branch>   # 预检（目标 worktree 缺失时自动创建）+ 合并
#   bash "$(git rev-parse --show-toplevel)/.agents/skills/dev-merge/dev-merge.sh" cleanup <dev-branch> [--kill-occupants]
#      # 确认已合并后删当前 worktree + 分支；--kill-occupants = 占用预检命中时授权脚本终止非宿主占用进程
#
# 退出码：
#   0  成功
#   1  预检失败 / 参数错误（错误信息含恢复动作）
#   2  合并冲突（脚本已停在 merge 中间态，冲突清单见输出；解决后 git add + git commit 完成 merge，再跑 cleanup）
#
# 设计约束（SKILL.md 为编排权威，本脚本只做机械步骤）：
# - 不自动提交未提交改动（提交是 AI 决策行为：message / 粒度 / 非本次会话产生的改动检查）
# - 不 push（push 必须用户明确授权）
# - cleanup 拒绝删除未合并分支 / 脏 worktree（脏检查在删除前由脚本 status --short 预检，rm -rf 无内建拒删）
# - cleanup 占用预检：删除前 lsof 扫描持有写句柄的进程（写句柄会让 rm 中途失败；cwd/txt/只读句柄
#   不阻断 unlink 不入列），默认拒绝并列恢复路径，--kill-occupants 授权终止非宿主占用者；
#   宿主应用链（zcode-cli / ZCode* / Claude* / ~/.zcode 下 MCP 子进程）永不自动终止——
#   杀宿主 = 杀死发起本脚本的会话自身（2026-10-04 双事故：dev 实例写句柄阻断 rm；命令名宽
#   匹配误把 ZCode 宿主当占用者杀死致会话断开）
# - cleanup 孤儿前置闸（硬保证）：占用预检之后、rm -rf 之前扫描 taiji 域孤儿进程，发现即
#   自动清理（扫描器 --kill：SIGTERM → 轮询 5s → 残留 SIGKILL）并复扫，仍残留则 die——
#   闸在删除之前，die 时 worktree/分支/登记全部未动，可直接重跑；node/扫描器缺失只 WARN
#   跳过（显式披露，不阻断）。扫描器只杀父已死的无主进程，prod 在册树（pi-holder.json
#   闭包）与 crashpad 形态豁免，自动 kill 安全
# - 删除用显式两步 rm -rf + worktree prune（先删目录后清登记，顺序与 git worktree remove 内部相反，
#   后者先删登记，目录删除失败时留下登记已失、目录内 git 全废的半删态且曾被误诊，2026-09 事故后改此）
#
# 阶段观测：merge / cleanup 阶段边界经统一命令 ~/.agents/scripts/workflow-observe.mjs
# （zsw 仓 scripts/workflow-observe.mjs 的安装 symlink）写入 workflow-observability JSONL，
# 事件契约与 dev-merge-gates workflow 内建观测（公共观测层）完全一致。观测可选：env
# WORKFLOW_OBS_TASK_ID + WORKFLOW_OBS_EXECUTION_ID 都设置才启用（主 agent 发起
# dev-merge-gates workflow 时传的 taskId/executionId 在跑本脚本前 export 同值即可贯通两段，
# env 透传由本函数包装为 CLI 参数）；未设置时 CLI 按参数缺失报用法错误，obs() 经
# || true 吞退出码不阻断（辅助通道；CLI 的 stderr 用法提示原样透出可见）。

set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }

# write_result <文件名> <JSON 字面量> — 结构化结果落盘（2026-11-04 断言结构化改造）：
# 终态判定改为消费 .review/<文件名> 的 status 字段（JSON.parse），stdout 的 OK:/SKIP:/
# CONFLICT: 前缀锚点形态退役（人读行文保留、锚前缀去除）。原子写（tmp+mv）防半写态
# 被消费；失败路径（exit 1）不写 JSON——失败信号 = 退出码 + stderr（人读），cwd 可能
# 不可用时写盘本身不可靠
write_result() {
  local file="$1" json="$2"
  local dir=".review"
  mkdir -p "$dir"
  local tmp="$dir/$file.tmp.$$"
  printf '{ "schemaVersion": 1, %s }\n' "$json" > "$tmp" && mv "$tmp" "$dir/$file"
}

# obs <start|end> <stage> <step> [附加 CLI 参数...] — 阶段边界事件（统一命令，不另造事件实现）
OBS_CLI="$HOME/.agents/scripts/workflow-observe.mjs"
obs() {
  # 未启用（id 未配置）直接返回——避免 CLI 用法错误输出污染脚本结果
  [[ -n "${WORKFLOW_OBS_TASK_ID:-}" && -n "${WORKFLOW_OBS_EXECUTION_ID:-}" ]] || return 0
  local event="$1" stage="$2" step="$3"
  shift 3
  local obsArgs=()
  [[ -n "${WORKFLOW_OBS_TASK_ID:-}" ]] && obsArgs+=(--task-id "$WORKFLOW_OBS_TASK_ID")
  [[ -n "${WORKFLOW_OBS_EXECUTION_ID:-}" ]] && obsArgs+=(--execution-id "$WORKFLOW_OBS_EXECUTION_ID")
  [[ -n "${WORKFLOW_OBS_SAMPLE_TYPE:-}" ]] && obsArgs+=(--sample-type "$WORKFLOW_OBS_SAMPLE_TYPE")
  node "$OBS_CLI" "$event" --skill dev-merge --stage "$stage" --step "$step" "${obsArgs[@]}" "$@" >/dev/null || true
}

SUBCMD="${1:-}"
DEV_BRANCH="${2:-}"
KILL_OCCUPANTS=false
if [[ "${3:-}" == "--kill-occupants" ]]; then
  KILL_OCCUPANTS=true
elif [[ -n "${3:-}" ]]; then
  die "未知参数: ${3}（cleanup 仅支持 --kill-occupants）"
fi

[[ "$SUBCMD" =~ ^(merge|cleanup)$ ]] || die "用法: bash $0 merge|cleanup <dev-branch>，如 bash $0 merge dev-0.9.11"

# ── 当前 worktree 定位 ──
CUR_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || die "当前目录不在 git 仓库内，请在待合并的 feat worktree 中运行本脚本"
CUR_BRANCH="$(git -C "$CUR_DIR" branch --show-current)"
[[ -n "$CUR_BRANCH" ]] || die "当前 worktree 处于 detached HEAD，无法合并。请先 checkout 到 feature 分支"

WS_ROOT="$(dirname "$CUR_DIR")"
DEV_DIR="$WS_ROOT/$DEV_BRANCH"

list_dev_worktrees() { ls "$WS_ROOT" | grep '^dev-' | tr '\n' ' ' || true; }

[[ -n "$DEV_BRANCH" ]] || die "缺少目标分支参数（如 dev-0.9.11）。可用 dev worktree: $(list_dev_worktrees)"

# merge 时目标 worktree 缺失 → 自动创建（cleanup 不创建：清理语义下目标必须已存在）
# 复用全局 worktree-manipulate 的创建脚本：分支已存在则检出，不存在则基于 main 新建
# （本仓库 dev 集成分支惯例从 main fork），并经 .bare/custom-hooks/setup-worktree.sh
# 完成 pnpm 依赖安装 + Electron/pi 缓存链接——merge commit 的 pre-commit 检查依赖它们
CREATE_WORKTREE_SH="$HOME/.agents/skills/worktree-manipulate/create-worktree/create-worktree.sh"
if [[ ! -d "$DEV_DIR" ]]; then
  if [[ "$SUBCMD" != "merge" ]]; then
    die "目标 worktree $DEV_DIR 不存在，无法 cleanup。可用 dev worktree: $(list_dev_worktrees)"
  fi
  [[ -f "$CREATE_WORKTREE_SH" ]] || die "创建脚本不存在: $CREATE_WORKTREE_SH。恢复动作: 先安装 worktree-manipulate skill，或手动创建 worktree: git -C $CUR_DIR worktree add $DEV_DIR -b $DEV_BRANCH main"
  echo ">> 目标 worktree $DEV_DIR 不存在，自动创建（分支 $DEV_BRANCH 基于 main，含依赖安装，可能需要数分钟）"
  if ! bash "$CREATE_WORKTREE_SH" "$DEV_BRANCH" main; then
    die "自动创建 worktree 失败。恢复动作: bash $CREATE_WORKTREE_SH $DEV_BRANCH main；或改用已存在的 dev worktree: $(list_dev_worktrees)"
  fi
  [[ -d "$DEV_DIR" ]] || die "创建脚本已执行但 $DEV_DIR 仍不存在，中止"
  # worktree 级 config 补写（git-cwt 包装层职责，create-worktree.sh 不做）：共享 config
  # core.bare=true 下，自动创建的 worktree 若无 config.worktree 覆盖会被 git 解析成
  # bare 仓库（status/merge 全部报「该操作必须在一个工作区中运行」，check_clean 还会
  # 把它误报成「有未提交改动」）。同族记录见 ~/.shell/07-git-ws.sh [2026-09-11] 注释。
  DEVGIT="$(git -C "$CUR_DIR" rev-parse --git-common-dir)/worktrees/$DEV_BRANCH"
  git --git-dir="$DEVGIT" config --worktree core.bare false
  git --git-dir="$DEVGIT" config --worktree core.hooksPath "$DEVGIT/hooks"
  echo ">> worktree $DEV_DIR 已自动创建（分支 $DEV_BRANCH 基于 main）"
fi

# ── 公共预检：两边 worktree 都必须干净（tracked 改动）──
# 注意 set -e 交互：diff --quiet 的 rc==1（有未暂存改动）是本函数刻意放行的形态
# （只拦 staged 与结构损坏），裸命令写法会被 set -e 静默杀死——必须经 || rc=$? 捕获。
check_clean() {
  local dir="$1" label="$2"
  local rc=0
  git -C "$dir" diff --quiet 2>/dev/null || rc=$?
  if [ "$rc" -ge 2 ]; then
    die "$label git 状态读取失败（exit $rc）——多为 worktree 结构损坏（bare 误解析/登记缺失），先修复 git 链再重跑"
  fi
  git -C "$dir" diff --cached --quiet 2>/dev/null \
    || die "$label 有未提交改动（tracked）。先按提交策略处理（自己的改动 commit；非本次会话产生的改动先询问用户），再重跑本脚本"
}

is_merged() { git -C "$DEV_DIR" merge-base --is-ancestor "$CUR_BRANCH" "$DEV_BRANCH"; }

# 占用进程分类（输入 "CMD:PID" 多行经 stdin）→ 全局 KILLABLE_PIDS / HOST_OCCUPANTS。
# 宿主链 = agent 宿主及其子进程（命令名 zcode-cli/ZCode*/Claude* 前缀，或命令行含 ~/.zcode/
# 路径的 MCP 子进程）——它们的句柄多为 cwd 继承（不阻断 unlink）且绝不能被脚本自动终止。
classify_occupants() {
  KILLABLE_PIDS="" HOST_OCCUPANTS=""
  local entry pid cmdline
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    pid="${entry##*:}"
    cmdline="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    # lsof 对含空格的命令名输出转义形态（如 ZCode\x20），宿主判定用前缀匹配：
    # 误判成宿主（不杀）代价远小于漏判（杀宿主断会话），宽容方向固定
    if [[ "$entry" =~ ^(zcode-cli|ZCode|Claude) ]] || [[ "$cmdline" == *"/.zcode/"* ]] || [[ "$cmdline" == *"zcode-cli"* ]]; then
      HOST_OCCUPANTS+="  ${entry}  ${cmdline}"$'\n'
    else
      KILLABLE_PIDS+="${pid} "
    fi
  done
}

scan_write_occupants() { lsof -wn +D "$CUR_DIR" 2>/dev/null | awk 'NR>1 && $4 ~ /^[0-9]+[wu]/ {print $1":"$2}' | sort -u || true; }

case "$SUBCMD" in
  merge)
    # 互斥检查：目标 worktree 的 git 目录存在 MERGE_HEAD / CHERRY_PICK_HEAD 即拒绝发起
    # （上一轮 merge 冲突未收尾时再发起会被 git 拒绝或搅乱两轮操作；git 目录定位与
    # 上方自动创建分支同款推导：--git-common-dir/worktrees/<worktree 名>）
    DEV_GIT_DIR="$(git -C "$CUR_DIR" rev-parse --git-common-dir)/worktrees/$DEV_BRANCH"
    if [[ -e "$DEV_GIT_DIR/MERGE_HEAD" || -e "$DEV_GIT_DIR/CHERRY_PICK_HEAD" ]]; then
      die "目标 worktree $DEV_DIR 已有进行中的合并/拣选（git 目录存在 MERGE_HEAD/CHERRY_PICK_HEAD），先处理完再发起：git -C $DEV_DIR status 看冲突并解决提交，或中断 git -C $DEV_DIR merge --abort / git -C $DEV_DIR cherry-pick --abort 后重跑"
    fi
    check_clean "$CUR_DIR" "当前 worktree ($CUR_BRANCH)"
    check_clean "$DEV_DIR" "$DEV_BRANCH"

    obs start merge merge
    if is_merged; then
      write_result "merge-result.json" '"status": "already-merged", "branch": "'"$CUR_BRANCH"'", "devBranch": "'"$DEV_BRANCH"'"'
      echo ">> $CUR_BRANCH 已是 $DEV_BRANCH 的祖先（已合并过），无需重复 merge，可直接跑 cleanup"
      obs end merge merge
      exit 0
    fi

    echo ">> git -C $DEV_DIR merge --no-ff $CUR_BRANCH"
    if git -C "$DEV_DIR" merge --no-ff "$CUR_BRANCH"; then
      write_result "merge-result.json" '"status": "merged", "branch": "'"$CUR_BRANCH"'", "devBranch": "'"$DEV_BRANCH"'"'
      echo ">> $CUR_BRANCH 已合并进 ${DEV_BRANCH}（--no-ff 保留分支历史）"
      echo "NEXT: 确认无误后运行 bash $0 cleanup $DEV_BRANCH 清理源 worktree"
      obs end merge merge
    else
      # 文件名先转义反斜杠与双引号再包引号（JSON 字符串安全；git 对含引号路径会原样输出）
      write_result "merge-result.json" '"status": "conflict", "branch": "'"$CUR_BRANCH"'", "devBranch": "'"$DEV_BRANCH"'", "conflictFiles": ['"$(git -C "$DEV_DIR" diff --name-only --diff-filter=U | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/' | paste -sd ',' -)"']'
      echo ">> 以下文件需要解决（在 $DEV_DIR 内处理）：" >&2
      git -C "$DEV_DIR" diff --name-only --diff-filter=U >&2 || true
      echo "HINT: 解决冲突后 cd $DEV_DIR && git add <files> && git commit 完成 merge，再跑 cleanup 子命令" >&2
      obs end merge merge
      exit 2
    fi
    ;;

  cleanup)
    # 闸 1：cwd 所在 worktree 检出 dev-* 分支即拒绝（覆盖跨 dev 误用：如在 dev-0.9.11 内 cleanup dev-0.9.10）
    [[ "$CUR_BRANCH" != dev-* ]] || die "当前 worktree 检出的是 dev 集成分支（${CUR_BRANCH}），拒绝 cleanup。cleanup 必须在待清理 feat worktree 根目录内运行"
    # 闸 2：拒绝 cleanup 目标自身（覆盖 dev worktree 内检出非 dev-* 分支的残余路径）
    [[ "$DEV_DIR" != "$CUR_DIR" ]] || die "当前已在 ${DEV_BRANCH} worktree 内，拒绝 cleanup 自身。请在待清理 feat worktree 根目录内运行"
    is_merged || die "$CUR_BRANCH 尚未合并进 ${DEV_BRANCH}，拒绝清理。先跑 merge 子命令（或处理完冲突后 git commit 完成 merge）"
    check_clean "$DEV_DIR" "$DEV_BRANCH"

    # 闸 3：源 worktree 脏检查前移（tracked + untracked 一并拦，git 完好时采集、结果可信）。
    # 删除动作是显式 rm -rf，没有 git worktree remove 的内建拒删兜底，此闸是拿掉内建检查的交换条件
    UNTRACKED="$(git -C "$CUR_DIR" status --short)" \
      || die "读取源 worktree 状态失败（见上方 git 报错）。尚未删除任何东西，先排查 git 状态后重跑：bash $0 cleanup $DEV_BRANCH"
    if [[ -n "$UNTRACKED" ]]; then
      # 不自动 clean：删未提交/未跟踪文件是破坏性操作，须用户检视确认（脚本不内置强删，见 SKILL.md 安全语义）
      die "源 worktree 有未提交/未跟踪文件，rm -rf 会无条件删除它们，脚本拒绝继续。git status --short 清单：
$UNTRACKED
先检视上述文件：本次会话产生的按提交策略处理；来源不明的询问用户；确认全部可丢弃后执行 git -C $CUR_DIR clean -fd，再重跑：bash $0 cleanup $DEV_BRANCH"
    fi

    # 闸 4：占用进程预检——持有写模式句柄的进程会让 rm -rf 中途失败（删除期间文件被持续
    # 写入重建 → "Directory not empty"，2026-10-04 dev 实例事故）。lsof +D 全目录扫描对大
    # 仓库较慢（10-30s 属正常），无占用时直接通过。命中时默认拒绝并列恢复路径；宿主链
    # 永不自动终止，仅 WARN（其 cwd/只读句柄不阻断删除）
    OCCUPANTS="$(scan_write_occupants)"
    if [[ -n "$OCCUPANTS" ]]; then
      classify_occupants <<< "$OCCUPANTS"
      if [[ -n "$KILLABLE_PIDS" && "$KILL_OCCUPANTS" == true ]]; then
        echo ">> 终止占用进程（TERM → 3s → KILL）: $KILLABLE_PIDS"
        kill $KILLABLE_PIDS 2>/dev/null || true
        sleep 3
        kill -9 $KILLABLE_PIDS 2>/dev/null || true
        sleep 1
        OCCUPANTS="$(scan_write_occupants)"
        classify_occupants <<< "$OCCUPANTS"
      fi
      [[ -z "$HOST_OCCUPANTS" ]] || echo "WARN: 以下宿主链占用不自动终止（其句柄多为 cwd/只读，不阻断删除；若删除仍失败按恢复配方人工处置）：
$HOST_OCCUPANTS"
      if [[ -n "$KILLABLE_PIDS" ]]; then
        die "源 worktree 被以下进程占用（持有写句柄，rm -rf 会中途失败）：
$OCCUPANTS
恢复路径二选一：
① 逐个核实为扎根本 worktree 的 dev 实例 / background 任务后精确终止（kill <pid>，禁 pkill 宽杀），再重跑：bash $0 cleanup $DEV_BRANCH
② 授权脚本代为终止并删除：bash $0 cleanup $DEV_BRANCH --kill-occupants
宿主链（zcode-cli / ZCode / Claude / ~/.zcode 下 MCP 子进程）永不自动终止——杀宿主会杀死发起本脚本的会话自身"
      fi
    fi

    # 闸 5：孤儿进程前置闸（硬保证：cleanup 必须确保孤儿清理，不只呈报）。
    # 放在 rm -rf 之前而非删后收尾检查的原因：本闸 die 时 worktree 目录、分支、worktree
    # 登记全部未动，git 状态完好，直接重跑 cleanup 即可；收尾位置 die 会落在「目录已删、
    # 清理未完成」的模糊态，状态机不干净。探测写法沿用收尾检查原写法（git rev-parse 动态
    # 解析 toplevel，禁写死其他 worktree 路径——见本文件头部约定）
    if command -v node >/dev/null 2>&1 && ORPHAN_SCRIPT="$(git rev-parse --show-toplevel 2>/dev/null)/scripts/orphan-process-scan.mjs" && [[ -f "$ORPHAN_SCRIPT" ]]; then
      if ORPHAN_REPORT="$(node "$ORPHAN_SCRIPT" 2>&1)"; then
        ORPHAN_SCAN_PASSED=true
        echo ">> 孤儿进程扫描：未发现孤儿进程"
      else
        ORPHAN_SCAN_PASSED=false
        echo ">> 发现孤儿进程，先打印清单再自动清理（--kill：SIGTERM → 轮询 5s → 残留 SIGKILL）："
        echo "$ORPHAN_REPORT"
        ORPHAN_KILL_OUT="$(node "$ORPHAN_SCRIPT" --kill 2>&1)" || true
        echo "$ORPHAN_KILL_OUT"
        # --kill 后复扫裁决：通过才算清理完成；未通过 die（本闸在 rm -rf 之前，git 状态未动可安全重试）
        if ORPHAN_RECHECK="$(node "$ORPHAN_SCRIPT" 2>&1)"; then
          echo "$ORPHAN_RECHECK"
          # N 取 --kill 终态行（格式固定 `PID  exited  command`）计数；解析不到不硬凑数字
          ORPHAN_KILLED_N="$(printf '%s\n' "$ORPHAN_KILL_OUT" | grep -cE '^[[:space:]]*[0-9]+[[:space:]]+exited[[:space:]]' || true)"
          if [[ "$ORPHAN_KILLED_N" =~ ^[0-9]+$ ]] && [[ "$ORPHAN_KILLED_N" -gt 0 ]]; then
            echo ">> 孤儿进程已清理（$ORPHAN_KILLED_N 个）"
          else
            echo ">> 孤儿进程已清理"
          fi
        else
          echo "$ORPHAN_RECHECK" >&2
          die "孤儿进程清理失败（--kill 后复扫未通过：SIGTERM+SIGKILL 后仍存活，或扫描器自身故障，原始输出见上方 stderr）。cleanup 中止于删除 worktree 之前：目录、分支、worktree 登记全部未动，git 状态完好，可安全重试。
恢复动作：逐个核实上方 stderr 残留清单后精确 kill <pid>（禁 pkill 宽杀），再重跑：bash $0 cleanup $DEV_BRANCH"
        fi
      fi
    else
      echo "WARN: 孤儿进程前置闸跳过：node 或 <worktree>/scripts/orphan-process-scan.mjs 不可用（多为 feat 分支早于该脚本合入），孤儿清理硬保证未执行"
    fi

    # 先 cd 出待删目录（macOS 删除 cwd 所在目录后 shell cwd 悬空，后续命令无法执行）
    cd "$DEV_DIR"
    obs start cleanup cleanup
    # 显式两步删除：先删目录、后清登记。git worktree remove 内部顺序相反（先删登记后删目录），
    # 目录删除失败时留下半删态；本顺序下任何一步中途失败，登记与分支都未动，状态永远可从 dev 侧诊断重试
    echo ">> rm -rf $CUR_DIR && git worktree prune（显式两步，登记不先于目录消失）"
    if ! rm -rf "$CUR_DIR"; then
      die "目录删除失败（见上方 rm 报错，rm 的 stderr 原样透传）。git 登记与分支均未动、dev 侧状态完好。
排查根因（文件锁 / 权限 / 外部挂载等）并解除后，一条命令完成清理：
rm -rf $CUR_DIR && git -C $DEV_DIR worktree prune && git -C $DEV_DIR branch -D $CUR_BRANCH
（agent 会话注意：该命令删除会话默认 cwd 所在目录，执行后本会话 bash 报废，应作为最后一条 bash 命令）"
    fi
    # prune 幂等，只清"目录已丢失"的登记，不碰活跃 worktree
    git worktree prune \
      || die "worktree 登记 prune 失败（无破坏性：目录已删、分支未动）。恢复命令：git -C $DEV_DIR worktree prune"
    # is_merged 闸门已证明合入 dev；-D 避免依赖 upstream/HEAD 校验的不确定性，已合并与否由 is_merged 闸门保证
    git branch -D "$CUR_BRANCH" \
      || die "分支 $CUR_BRANCH 删除失败。恢复命令：git -C $DEV_DIR branch -D $CUR_BRANCH"
    # 落点 = 当前 cwd = dev worktree 的 .review/（feat 侧目录此刻已删；消费方按 SKILL 读 dev 侧路径）
    write_result "cleanup-result.json" '"status": "cleaned", "branch": "'"$CUR_BRANCH"'", "worktree": "'"$CUR_DIR"'"'
    echo ">> worktree $CUR_DIR 与分支 $CUR_BRANCH 已清理"
    obs end cleanup cleanup
    echo "NOTE: 原 worktree 目录已删除，会话默认 cwd 已悬空。手动终端：显式 cd 到 ${DEV_DIR} 继续；agent 会话：见 SKILL.md「bash 会话报废信号解码」，停止 bash 调用直接收尾"
    ;;
esac
