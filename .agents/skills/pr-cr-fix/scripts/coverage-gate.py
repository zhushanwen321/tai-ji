#!/usr/bin/env python3
"""coverage-gate.py — pr-cr-fix 阶段 1.6 增量覆盖率门禁（Gate-1.6）。

[HISTORICAL 2026-08-21] 曾稳定假 pass，根因已查实并修复（验收：真实 diff 全量 17 包
非空报告 + 高阈值探针双向）：
1. 主因：OK 路径构建 entry 但从未执行 `report[pkg] = entry`（仅 SKIP/FAIL 路径记录）。
   全部包 OK 时 report 恒空 → 旧代码 `all(空)==True` 判 pass → coverage.json 出现
   verdict=pass 且 packages={}（产物证据）。这解释了 KNOWN-ISSUE 全部症状：包迭代、
   vitest 实跑、report 恒 0、无 traceback、python -I 复现；exec 内联曾正确检出 FAIL
   是因为 FAIL 路径有记录。修复：OK 路径补记录 + `len(report)==len(pkgs)` 记账闭合
   守卫（不闭合即 exit 2）+ all-SKIP 改判工具错误 exit 2（旧代码 all(空)==True 的
   同族坑）。
2. lcov SF 是包相对路径（SF:src/App.vue），旧版按 basename 兜底匹配，同名文件
   （多个 index.ts）会拿错 hits_map。修复：去包前缀后全字符串精确匹配。
3. node-linker=hoisted（ADR-0032）下 renderer 的 devDep 提升使 13 个未声明包幻影
   可用（provider 探针恒 True）。修复：按 package.json 声明判定，全部 vitest 包
   已补声明 @vitest/coverage-v8。
4. 纵深防御（非主因）：并发 git 进程活动下 `git diff` 偶发空输出——git_diff_names()
   以 rev-list 为锚做瞬态判定 + 3 次重试 + 空输出且有 commit ahead 时 exit 2。
5. extensions/shared/<lib> 三层目录曾被 parts[:2] 切到不存在的 extensions/shared/
   package.json 而静默漏门禁。修复：pkg_dir_of() 按前缀分层切片。
6. [2026-09-22 盲区] extensions/universal|taiji/<pkg>（同为三层）仍被旧特判折叠成
   无 package.json 的组目录、resources/plugins/<name> 落在 PKG_PREFIXES 外——6 包
   40 个 src 文件 + scheduler-manager 668 行合入时 gate 零可见。修复：pkg_dir_of()
   改为向上探测最近含 package.json 的祖先（深度不再硬编码）、resources/plugins/
   前缀纳入 PKG_PREFIXES（builtin 插件包根平铺布局走 flat 档 include）、前缀内
   缺装配的目录记 unmeasured 显式登记（stderr + coverage.json），静默路径清零。
7. [HISTORICAL 2026-11-07] HEAD==base 跑错位置（main worktree / worktree 参数传错）
   曾只 WARN + exit 0 并覆写 coverage.json 为空报告——静默假 pass 与本脚本防假
   pass 的设计意图相悖。升格：默认 exit 2 拦截并给出跑错位置归因与恢复指引；
   确需同 commit 口径自检时显式传 --allow-same-commit（旧行为）。

对 base...HEAD 改动过 src/ 的 workspace 包跑 `vitest run --coverage`（lcov），
解析 lcov 的 DA 行命中数据 + git diff 新增行号，计算**可执行新增行的覆盖率**。
增量覆盖率 < min-incremental（默认 80%，业界新代码覆盖事实标准——Sonar Way 默认
门禁；2026-08-21 从 50% 起步值 ratchet 上调）→ fail（exit 1）。

口径说明：
- 分母 = 新增行中出现在 lcov DA 记录里的行（可执行行；注释/空行/类型声明不计）
- 分子 = 其中被至少一个测试命中（DA hits > 0）的行
- 单测+集成分并合计算（2026-12-04 用户裁决 B）：覆盖率测量运行显式设
  TAIJI_TEST_INTEGRATION=1 同次插桩跑池测试——池文件不再被 FS_POOL_EXCLUDE 排除，
  行级并集 = 同一次 vitest 运行的 lcov 天然聚合，不存在折算。80% 的对象是改动的
  代码（A 裁决）：包只是测量单位非放水单位，每个有改动的包逐个过线。
- 池内轨道披露：专属测试在集成池登记（test-guard/integration-fs-pool.json，机器
  判据 = mkdtemp 闭包，扫描器唯一同源）的改动文件随 entry.pool_track 逐文件披露
  （其覆盖主要来自集成池执行），同时并入包级分母——披露数据仅供定位，不参与
  红绿豁免；扫描器失败只降级披露并出声，不影响覆盖率判定。
- 与 renderer 全量 thresholds gate（vitest.config 内，防线不同）互补：全量阈值防整体
  退化，增量阈值防「新代码不写测试」。TEST-STRATEGY.md §7「以增量覆盖率为准」的
  工具化落地。

各包启用条件：package.json devDependencies 声明 @vitest/coverage-v8（按声明而非
node 解析，原因见上 [HISTORICAL] #3）。未声明的包记 SKIP 并给出启用指引。

用法：python3 coverage-gate.py [--base main] [--min-incremental 80] [--packages a,b]
      [--extra-packages a,b] [--allow-same-commit] [--debug]
      --packages：交集过滤器，只收窄 changed_packages() 结果（无 src/ 改动的包不在
      集合内，任何参数值都加不进去）。
      --extra-packages：追加器，无条件并入包集合（不要求该包有 src/ 改动；典型用途：
      diff 含 packages/shared/src 时传 --extra-packages packages/runtime,packages/renderer
      承接下游兜底，见 pr-cr-fix 精简设计 D12）。追加包无新增行时走 total=0 → 100% 记
      OK 的现有路径；路径无效或缺 vitest.config.ts 记 FAIL 条目，不静默跳过。
      下游传播（自动，无需传参）：changed packages/* 包被 extensions 依赖时（反向映射
      见仓库根 extension-dependencies.json），依赖方 extension 目录自动并入包集实跑
      测试——无 src/ 改动 → 增量恒过，价值在测试执行（#42 subagent-core 重构破坏
      subagent-workflow B6 e2e、PR 门禁零可见的盲区，由此在 PR 阶段兜住）。--packages
      探针模式不自动传播。报告包条目带 downstream_of 字段标明联动来源。
退出码：0 = pass；1 = fail（增量不足或测试失败）；2 = 工具错误（git 异常 / 记账不闭合 /
      all-SKIP 配置错误 / argv 参数错误 / HEAD==base 跑错位置且未显式传 --allow-same-commit）
耗时记录：coverage.json 的 timing 节（total_wall_seconds + 逐包 wall_seconds / retried）
是耗时预算对账（scripts/check-slow-tests.mjs --budgets）的墙钟证据来源；总墙钟从本
脚本进程启动计到报告写出，不含调用方包装层。

reportsDirectory 竞态自愈：vitest 的 coverage 临时目录是 <包>/coverage/.tmp；另一个
vitest coverage 实例在同一包目录启动时会 rm -rf 整个 coverage 目录，本实例随后写
.tmp 即 ENOENT（vitest 归一文案 "Something removed the coverage directory … multiple
Vitests with the same coverage.reportsDirectory"）。命中该特征的失败包：清理 .tmp 残留
后以 --no-file-parallelism 串行重跑一次（coverage-gate 内各包本就串行，冲突来自并行的
另一入口，如 quality-gates 与 pr-lifecycle gate-suite 同时在同一 worktree 跑）；重跑仍
失败按 FAIL 报出并指明核对并行 coverage 运行。只重跑这一类特征，其余失败不重试。

产出：coverage.json（packages 增量口径 + files 全文件级真实覆盖率，后者供
      metrics-gate.py 替换 fallow 静态估算消费）。产物目录迁移过渡期（design.md §7
      风险 2）双写：新根 `~/.agents/skill-data/pr-review/<project-slug>/`（经
      node scripts/skill-data-dir.mjs 解析）与旧 `.review/` 同内容——读方脚本（入 git
      随分支传播）未全切前旧路径必须继续有效；读方全部切完后的残留清理批删双写。
      coverage.json 带 base + headCommit 双锚（headCommit 供 pr-pre-merge.sh 防止
      worktree 重建后「base 相同但内容过期」的陈旧产物被采信，design.md §7 风险 3）。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

MIN_INCREMENTAL_DEFAULT = 80.0
# 进程起点（coverage.json timing.total_wall_seconds 的起算点）
_T0 = time.monotonic()
# coverage reportsDirectory 竞态的错误特征：vitest 4.1.9 coverage 基类 normalizeCoverageFileError
# 的归一文案，以及写 <reportsDirectory>/.tmp/coverage-N.json 时的原始 ENOENT
COVERAGE_DIR_RACE_SIGNATURES = (
    'multiple Vitests with the same "coverage.reportsDirectory"',
    "Something removed the coverage directory",
)
COVERAGE_TMP_ENOENT_RE = re.compile(r"ENOENT[^\n]{0,200}?[\\/]\.tmp[\\/]coverage-\d+\.json")
# S4 文件级增量门槛默认值（防单文件盲区被包百分比稀释，见 main() 内注释）
MIN_FILE_INCREMENTAL_DEFAULT = 60.0
FILE_GATE_MIN_LINES_DEFAULT = 8
# 只对这些前缀下的包做 gate（apps/electron 无独立 vitest 包；resources/plugins =
# builtin 插件包，2026-09-22 显式裁决纳入——scheduler-manager 装配 vitest 后盲区合入
# 的 MF-1-7 形态不允许再发生；前缀内缺装配的包由 unmeasured 登记显式出声，不静默）
PKG_PREFIXES = ("packages/", "extensions/", "resources/plugins/")
# builtin 插件包根平铺布局的源文件扩展（无 src/ 段，判据与 workspace 包不同）；
# 匹配用 .search（后缀锚定）——re.match 锚串首，对完整 repo 路径恒不命中
PLUGIN_SOURCE_SUFFIX = re.compile(r"\.(ts|tsx|mts|vue)$")

# 测试文件形态（__tests__ 路径段 / .test|.spec 后缀，含 colocation 布局）不算源。
# 为什么必须排除：测量侧（run_coverage 的 coverage 排除 + vitest 对 test 后缀的默认
# 排除）使测试文件恒无 lcov 记录，若收进新增文件清单必然落入 no_lcov → 下游
# quality-gates 机器盲区判定（judgeNoLcov）把新增测试文件自身误报为
# 「未被任何测试加载的盲区」（2026-09-29 单轮 71 条违规全为此形态）。判定侧与
# 测量侧口径对齐后，no_lcov 只剩真源文件的盲区信号。
TEST_FILE_RE = re.compile(r"__tests__/|\.(test|spec)\.[cm]?[jt]sx?$")

# 下游传播数据源（仓库根）：extension → 其依赖的 packages/* 包。与
# check-extension-dependencies.mjs 同源消费；缺失/解析失败时降级为不传播并出声。
EXTENSION_DEPS_JSON = "extension-dependencies.json"

DEBUG = False


def debug(msg: str) -> None:
    if DEBUG:
        print(f"[debug] {msg}", file=sys.stderr)


# ── 通道 3：gates 增量进度落盘（gates-concurrency 分析 §3）─────────────────────
# quality-gates.mjs 持锁后经环境变量传入本桶进度文件路径（与互斥锁同桶）；未设置
# （本地单跑本脚本）时零开销不写。包级事件把挂死定位从「哪道门」下沉到「哪个包」
# ——2026-12-11 三轮挂死停在 runtime 包的 coverage，包级 started 事件就是末行答案。
GATES_PROGRESS_ENV = "TAIJI_GATES_PROGRESS_FILE"
_progress_path = os.environ.get(GATES_PROGRESS_ENV, "").strip()
_progress_seq = 0


def progress_event(event: str, **fields) -> None:
    """追写一行 JSONL 进度事件（只追加；O_APPEND 单行原子，与 quality-gates 写者不串行拆行）。

    写失败静默：进度文件是排障证据不是判定输入，任何写入故障不得影响门禁本身。
    """
    global _progress_seq
    if not _progress_path:
        return
    _progress_seq += 1
    payload = {
        "seq": _progress_seq,
        "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "event": event,
        "pid": os.getpid(),
        **fields,
    }
    try:
        with open(_progress_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except OSError:
        pass


def sh(cmd: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


POOL_REGISTRY_REL = "test-guard/integration-fs-pool.json"
POOL_SCAN_SCRIPT_REL = "scripts/integration-fs-pool-scan.mjs"


def load_pool_subjects(repo_root: Path) -> tuple[frozenset[str], list[str]]:
    """池内轨道披露数据（合并测量口径：池文件随同次插桩真跑并入分母，本表只作披露）。

    数据源 = 池扫描器 --subjects 导出（唯一同源：judgeTestFile 成员判定 + resolveSpecifier
    一阶解析，与登记表生成器/漂移检查器同一实现）。返回 repo 相对源码路径全集（跨包闭包
    已摊平——A 包池内测试可驱动 B 包源文件）。登记表文件只作启用开关：缺失 = 本仓未启用
    集成池，披露关闭。扫描器失败/输出非法同样关闭披露并出声——覆盖率判定不受影响
    （测量来自同次插桩全量执行，subjects 不参与红绿豁免）。
    """
    if not (repo_root / POOL_REGISTRY_REL).is_file():
        return frozenset(), [f"{POOL_REGISTRY_REL} 不存在——池内轨道披露关闭（本仓未启用集成池），覆盖率判定不受影响"]
    res = sh(["node", str(repo_root / POOL_SCAN_SCRIPT_REL), "--subjects", str(repo_root)], cwd=repo_root)
    if res.returncode != 0:
        tail = (res.stderr or res.stdout).strip()[:200]
        return frozenset(), [f"池扫描器失败 exit {res.returncode}——池披露关闭（判定不受影响）：{tail}"]
    try:
        data = json.loads(res.stdout)
        raw = data["packages"]
        subjects: set[str] = set()
        for pkg, tests in raw.items():
            for refs in tests.values():
                subjects.update(f"{pkg}/{s}" for s in refs)
        return frozenset(subjects), []
    except (json.JSONDecodeError, KeyError, AttributeError, TypeError) as exc:
        return frozenset(), [f"池扫描器输出非法（{exc}）——池披露关闭（判定不受影响）"]


def load_exempt_files(repo_root: Path) -> dict[str, str]:
    """文件级门槛豁免清单（2026-11-04 manifest 化）：scripts/coverage-file-exempt.json
    是唯一判定源——file 路径 → 理由映射。旧「文件头 2400 字符内 coverage-file-gate-exempt:
    标记」检索退役（窗口截断漏识别与 fixture 引用误豁免同源消失）。清单缺失/畸形 =
    空映射（无豁免，方向安全：不会把应豁免的误豁免，只会按违规拦——补登记后重跑）"""
    manifest = repo_root / "scripts" / "coverage-file-exempt.json"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
        entries = data.get("entries")
        if not isinstance(entries, list):
            print(f"WARN: {manifest} entries 非数组——按无豁免处理", file=sys.stderr)
            return {}
        out: dict[str, str] = {}
        for e in entries:
            if isinstance(e, dict) and isinstance(e.get("file"), str) and isinstance(e.get("reason"), str):
                out[e["file"]] = e["reason"]
        return out
    except FileNotFoundError:
        return {}
    except (json.JSONDecodeError, OSError) as exc:
        print(f"WARN: {manifest} 读取失败（{exc}）——按无豁免处理", file=sys.stderr)
        return {}


def resolve_review_dirs(repo_root: Path) -> tuple[Path, Path | None]:
    """解析 gate 产物目录 → (旧 .review/ 目录, 新 pr-review 目录或 None)。

    新目录经 node scripts/skill-data-dir.mjs 解析（impl-spec §2.2：路径解析全仓单一出口，
    slug = realpath + sha256 前 8 位）。解析失败（node 缺失 / 脚本缺失）不炸门禁：
    WARN 后返回 None，产物照常落旧目录——旧路径在过渡期必须持续有效（design.md §7
    风险 2 的读方兼容面），新目录写失败只降级不出声跳过。
    """
    legacy = repo_root / ".review"
    script = repo_root / "scripts" / "skill-data-dir.mjs"
    try:
        proc = subprocess.run(
            ["node", str(script), "pr-review", str(repo_root)],
            capture_output=True, text=True, timeout=15)
    except OSError as e:
        print(f"WARN: 新产物目录解析失败（node 调用异常：{e}），本 run 只写旧目录 "
              f"{legacy}；恢复：确认 node 可用且 scripts/skill-data-dir.mjs 存在后重跑",
              file=sys.stderr)
        return legacy, None
    if proc.returncode != 0 or not proc.stdout.strip():
        print(f"WARN: 新产物目录解析失败（skill-data-dir.mjs exit={proc.returncode}："
              f"{proc.stderr.strip()[:200]}），本 run 只写旧目录 {legacy}；"
              f"恢复：检查 scripts/skill-data-dir.mjs 完整性后重跑", file=sys.stderr)
        return legacy, None
    return legacy, Path(proc.stdout.strip())


def write_coverage_json(review_dirs: tuple[Path, Path | None], payload: dict) -> None:
    """coverage.json 唯一写出口：旧目录 + 新目录同内容双写（迁移过渡期，design.md §7 风险 2）。

    新目录为 None（解析失败降级）时只写旧目录。mkdir parents=True：新目录按日期首次
    创建时父链（~/.agents/skill-data/pr-review/<slug>）尚不存在。
    """
    legacy_dir, new_dir = review_dirs
    text = json.dumps(payload, indent=2, ensure_ascii=False)
    legacy_dir.mkdir(exist_ok=True)
    (legacy_dir / "coverage.json").write_text(text)
    if new_dir is not None:
        new_dir.mkdir(parents=True, exist_ok=True)
        (new_dir / "coverage.json").write_text(text)


def normalize_extra_packages(extra_arg: str | None) -> str:
    """--extra-packages 的规范清单（G2-2 argsSignature 约定）：排序去重逗号串，无则 empty。

    锚定调用参数而非最终包集合：downstream 自动传播 / changed_packages 是门行为，
    同参数必同行为，收据 argsSignature 只需锚定「影响范围参数」本身。
    """
    if not extra_arg:
        return "empty"
    items = sorted({x.strip() for x in extra_arg.split(",") if x.strip()})
    return ",".join(items) if items else "empty"


def write_gate_receipt(repo_root: Path, gate: str, base: str, artifact: Path | None,
                       wall_seconds: float | None = None,
                       arg_pairs: list[str] | None = None) -> None:
    """门 exit 0 后写 G2-2 收据（Head-Receipt Protocol 写侧，经 gate-receipts.mjs CLI）。

    失败（node 缺失 / 脏树 D-dirty 不落盘 / 用法错误）只 stderr 一行 WARN，不改门退出码
    与 verdict 行——收据缺失只损失读侧复用机会，判定权威在本脚本。新产物目录解析失败
    降级时 artifact 传 None，write 侧按 artifact-required 拒写（同走本 WARN，不静默）。
    不加 timeout（ADR-0190：不新增墙钟判死；node + git 本地调用，挂死由用户手动停止）。
    """
    cmd = ["node", "scripts/gate-receipts.mjs", "write", "--gate", gate, "--mode", "full"]
    for pair in (arg_pairs or []):
        cmd += ["--arg", pair]
    cmd += ["--base-ref", base]
    if artifact is not None:
        cmd += ["--artifact", str(artifact)]
    if wall_seconds is not None:
        cmd += ["--wall", str(wall_seconds)]
    cmd += ["--json"]
    try:
        proc = subprocess.run(cmd, cwd=repo_root, capture_output=True, text=True)
    except OSError as e:
        print(f"WARN: {gate} 收据写入未执行（node 调用异常：{e}）——门判定不受影响", file=sys.stderr)
        return
    if proc.returncode != 0:
        out = " ".join((proc.stdout or proc.stderr).split())
        print(f"WARN: {gate} 收据未写（gate-receipts exit={proc.returncode}）"
              f"{('：' + out[:200]) if out else ''}——门判定不受影响", file=sys.stderr)


def git_diff_names(repo_root: Path, base: str) -> list[str]:
    """git diff --name-only，带瞬态空输出防护。

    并发 git 进程活动下 diff 偶发空输出（2026-08-21 假 pass 根因 #1）。以
    rev-list 为锚区分：无 commit ahead 时空 diff 合法；有 commit ahead 时空 diff
    只能是瞬态——重试 3 次，仍空按工具错误中止（exit 2），绝不判 pass。
    """
    for attempt in range(1, 4):
        proc = sh(["git", "diff", f"{base}...HEAD", "--name-only", "-M"], repo_root)
        if proc.returncode != 0:
            print(f"ERROR: git diff 失败：{proc.stderr.strip()}", file=sys.stderr)
            sys.exit(2)
        lines = [l.strip() for l in proc.stdout.splitlines() if l.strip()]
        if lines:
            return lines
        rc = sh(["git", "rev-list", "--count", f"{base}..HEAD"], repo_root)
        ahead = int(rc.stdout.strip()) if rc.returncode == 0 and rc.stdout.strip().isdigit() else -1
        if ahead == 0:
            return []
        print(f"WARN: git diff 输出为空但 {base}..HEAD 有 {ahead} 个 commit（疑似瞬态），"
              f"重试 {attempt}/3", file=sys.stderr)
        time.sleep(1)
    print(f"ERROR: git diff 连续 3 次空输出而 {base}..HEAD 有 commit——git 异常，中止。"
          f"恢复：确认无并发 git 进程后重跑本脚本", file=sys.stderr)
    sys.exit(2)


def head_equals_base_guard(repo_root: Path, base: str, allow_same_commit: bool) -> None:
    """HEAD 与 base 指向同一 commit 时的跑错位置守卫（默认 exit 2 拦截）。

    repo 根按当前 cwd 解析（git rev-parse --show-toplevel）；在 main worktree
    （HEAD=base）里跑时 git diff 恒空，脚本会按「无带 src/ 改动的 vitest 包」
    判 pass 并覆写 coverage.json 产物为空报告——静默假 pass 与该脚本防假
    pass 的设计意图相悖，故默认按工具错误 exit 2 拦截并给出归因与恢复指引。
    此处比较 rev-parse 出的 SHA（不同 ref 名指向同一 commit 时同样命中）；
    base ref 解析失败时不拦（后续 git diff 会以 exit 2 正常报错）。
    --allow-same-commit 是显式逃生舱（确需同 commit 口径自检时传），放行后
    保留 WARN 提示不静默。
    """
    head = sh(["git", "rev-parse", "HEAD"], repo_root)
    tip = sh(["git", "rev-parse", base], repo_root)
    head_sha = head.stdout.strip()
    if not (head.returncode == 0 and tip.returncode == 0 and head_sha and head_sha == tip.stdout.strip()):
        return
    if not allow_same_commit:
        print(f"ERROR: HEAD 与 base={base} 相同（指向同一 commit）——gate 跑错位置"
              f"（常见：在 main worktree 跑 / worktree 参数传错）。核对执行位置"
              f"（应为 feature worktree 根）后重跑；确需同 commit 口径显式传"
              f" --allow-same-commit", file=sys.stderr)
        sys.exit(2)
    print(f"WARN: HEAD 与 base={base} 指向同一 commit（--allow-same-commit 显式放行），"
          f"git diff 恒为空，本 run 按「无带 src/ 改动的 vitest 包」口径判定", file=sys.stderr)


def pkg_dir_of(repo_root: Path, repo_file: str) -> str | None:
    """repo 相对文件 → 所属包目录（向上探测最近含 package.json 的祖先）。

    [HISTORICAL 2026-09-22 盲区] 旧实现按前缀特判切片（extensions/shared/ 三层、
    其余两层）：extensions/universal|taiji/<pkg> 被折叠成无 package.json 的组目录、
    resources/plugins/<name> 落在 PKG_PREFIXES 外——两者都被 changed_packages 的
    is_file 过滤静默吞掉（6 包 40 个 src 文件 + scheduler-manager 668 行合入时
    gate 零可见，MF-1-8）。修复：分层深度不再硬编码，从文件父目录逐级向上（最多
    3 层：packages/<pkg> 两层、extensions/<group>/<pkg> 与 resources/plugins/<name>
    三层），最近含 package.json 的目录即包根；候选必须落在 PKG_PREFIXES 之下，
    探测跳出前缀即 None（组目录无 package.json 的中间态由 changed_packages 记
    unmeasured，不静默）。
    """
    parts = repo_file.split("/")
    for depth in range(min(len(parts) - 1, 3), 1, -1):
        candidate = "/".join(parts[:depth])
        if not candidate.startswith(PKG_PREFIXES):
            break  # 前缀是路径段前缀，一旦跳出更浅的候选不可能再命中
        if (repo_root / candidate / "package.json").is_file():
            return candidate
    return None


def changed_packages(repo_root: Path, base: str) -> tuple[dict[str, list[str]], dict[str, str]]:
    """返回 ({包目录: 改动的源文件列表}, {包目录: 不测量原因})。

    源文件判据：/src/ 路径段（workspace 包布局），或 resources/plugins/ 前缀下的
    源扩展（builtin 插件包根平铺布局——index.ts 在包根，无 src/ 段）。测试文件
    （__tests__ 路径段 / .test|.spec 后缀，TEST_FILE_RE）不算源——测量侧恒不产出其
    lcov 记录，收进清单必然落入 no_lcov 误报盲区（见 TEST_FILE_RE 注释）。前缀内但
    缺 package.json / vitest.config.ts 的目录记入 unmeasured（gate 输出显式登记
    「改动不测量」，不静默跳过）。
    """
    pkgs: dict[str, list[str]] = {}
    unmeasured: dict[str, str] = {}
    for f in git_diff_names(repo_root, base):
        if TEST_FILE_RE.search(f):
            continue
        in_plugin_prefix = f.startswith("resources/plugins/")
        if "/src/" not in f and not (in_plugin_prefix and PLUGIN_SOURCE_SUFFIX.search(f)):
            continue
        pkg = pkg_dir_of(repo_root, f)
        if pkg is None:
            continue
        if not (repo_root / pkg / "package.json").is_file():
            unmeasured.setdefault(pkg, "缺 package.json（非包目录布局）")
            continue
        if not (repo_root / pkg / "vitest.config.ts").is_file():
            unmeasured.setdefault(
                pkg, "缺 vitest.config.ts（无测试装配，改动不测量；装配后自动纳入）")
            continue
        pkgs.setdefault(pkg, []).append(f)
    return pkgs, unmeasured


def load_downstream_map(repo_root: Path) -> tuple[dict[str, set[str]], str]:
    """changed packages/* 包目录 → 依赖它的 extension 目录集合（数据源 = 仓库根
    extension-dependencies.json，与 check-extension-dependencies.mjs 同源）。

    为什么需要它：包选择只收自身有 src/ 改动的包——被 extension 依赖的 packages 包
    （如 subagent-core）改动时，依赖方 extension 的测试不会跑。2026-10-16 #42 的
    形态：subagent-core 重构（dormant 复活即迁出）破坏 subagent-workflow 的 B6
    e2e 旧断言，PR 阶段门禁零可见，靠 merge 前全量套件兜住（595a02acb 补救）。
    本映射把「被 extension 依赖的 packages 包」纳入下游传播，结构性堵住该盲区。

    边界（刻意收窄，防 fan-out 失控）：
    - 传播源只含 packages/* 目录（extension→extension 依赖不传播；如后续需要，
      按同数据结构把 name_to_dir 的扫描面扩到 extensions/ 即可）；
    - 传播目标只含 extensions/ 目录（shared→runtime,renderer 的 packages 间下游
      不在本映射内，仍走 SKILL.md 手工 --extra-packages，D12 既定规则）；
    - 一跳（不递归传递依赖）。
    JSON 缺失/解析失败 → 空映射 + 警告串（调用方 stderr 出声，不阻塞门禁）。
    """
    path = repo_root / EXTENSION_DEPS_JSON
    if not path.is_file():
        return {}, f"{EXTENSION_DEPS_JSON} 缺失，跳过 extension 下游传播"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        return {}, f"{EXTENSION_DEPS_JSON} 解析失败（{e}），跳过 extension 下游传播"
    # packages/* 目录 → npm 名（只认 workspace packages/ 前缀下的包为传播源）
    name_to_dir: dict[str, str] = {}
    packages_root = repo_root / "packages"
    if packages_root.is_dir():
        for child in sorted(packages_root.iterdir()):
            pj = child / "package.json"
            if not pj.is_file():
                continue
            try:
                name = json.loads(pj.read_text(encoding="utf-8")).get("name")
            except (OSError, json.JSONDecodeError):
                continue
            if name:
                name_to_dir[name] = f"packages/{child.name}"
    downstream: dict[str, set[str]] = {}
    for ext in data.get("extensions", []):
        edir = ext.get("directory")
        if not edir:
            continue
        for dep in ext.get("dependsOn", []):
            src_dir = name_to_dir.get(dep.get("package"))
            if src_dir:
                downstream.setdefault(src_dir, set()).add(edir)
    return downstream, ""


def coverage_declared(pkg_dir: Path) -> bool:
    """包 package.json 是否声明 @vitest/coverage-v8。

    按声明而非 node 解析判定：node-linker=hoisted 下根提升使 node 解析恒真，
    未声明包靠 renderer 的 devDep 幻影可用，renderer 删依赖即静默全 SKIP
    （2026-08-21 假 pass 根因 #3）。
    """
    try:
        pkg = json.loads((pkg_dir / "package.json").read_text())
    except (OSError, json.JSONDecodeError):
        return False
    deps = {**pkg.get("devDependencies", {}), **pkg.get("dependencies", {})}
    return "@vitest/coverage-v8" in deps


def resolve_npx() -> str:
    """解析 npx 可执行路径（不在 PATH 时按确定性顺序探测绝对路径）。

    非交互 shell（AI agent 执行体 / 最小 CI 环境）常缺版本管理器的 bin 目录：
    本仓 fallow 经 Homebrew 前缀 symlink 暴露而 npx 无对应安排，subprocess 直调
    "npx" 会 FileNotFoundError 裸 traceback 退出（exit 1 且不产 coverage.json，
    聚合层只能报「产物不可读」）。探测顺序：PATH → nvm 安装布局（取最高版本，
    版本管理器是工具链权威）→ Homebrew / 系统前缀。解析失败 = 工具错误 exit 2
    （与 metrics-gate 对 fallow 缺失的处理同语义），报错列出全部探测位置与恢复动作。
    """
    found = shutil.which("npx")
    if found:
        return found
    candidates: list[Path] = []
    nvm_root = Path.home() / ".nvm" / "versions" / "node"
    if nvm_root.is_dir():
        versions = sorted(p for p in nvm_root.iterdir() if p.is_dir())
        if versions:
            candidates.append(versions[-1] / "bin" / "npx")
    candidates += [Path("/opt/homebrew/bin/npx"), Path("/usr/local/bin/npx")]
    for c in candidates:
        if c.is_file() and os.access(c, os.X_OK):
            return str(c)
    searched = ", ".join(["PATH"] + [str(c) for c in candidates])
    print(f"ERROR: 未找到 npx。已探测：{searched}。"
          f"恢复：安装 Node.js（含 npx）并使其出现在 PATH，或在有 npx 的环境中重跑本脚本",
          file=sys.stderr)
    sys.exit(2)


def looks_like_coverage_dir_race(output: str) -> bool:
    """vitest 输出是否命中 coverage reportsDirectory 竞态特征（见文件头「竞态自愈」段）。"""
    return any(sig in output for sig in COVERAGE_DIR_RACE_SIGNATURES) or COVERAGE_TMP_ENOENT_RE.search(output) is not None


def resolve_max_workers() -> int:
    """vitest 并行度（run_coverage 注释的同名规则；timing 节登记实际取值）。"""
    return int((os.environ.get("TAIJI_VITEST_MAX_WORKERS") or "3").strip() or "3")


def run_coverage(pkg_dir: Path, npx_cmd: str, flat_layout: bool = False) -> tuple[bool, str, dict]:
    """包内跑 vitest --coverage 产 lcov。返回 (ok, 说明, timing)。

    timing = {wall_seconds, retried, race_detected}：本包 vitest 子进程墙钟（含竞态自愈
    重跑的一次）与是否触发过自愈，写进 coverage.json 的 timing.packages 节。

    TAIJI_SKIP_REAL_PI=1 与 CI 同口径（TEST-STRATEGY §4 双轨设计）：真实 pi 子进程用例
    不在覆盖率测量目标内（慢且环境敏感，插桩开销下必超时），走 mock 双轨即可。
    TAIJI_TEST_INTEGRATION=1（2026-12-04 裁决 B：单测+集成同次插桩）：池文件默认档被
    FS_POOL_EXCLUDE 排除，env 关闭时其行是测量盲区——开启后集成门控用例与默认档用例
    在同一次 vitest 运行内执行，lcov 即两轨行级并集，覆盖率判定不再有池内盲区。
    reportsDirectory 显式固定：防包级 vitest.config 覆盖默认输出位置。
    flat_layout（resources/plugins 插件包，包根平铺：index.ts 在包根、测试在
    __tests__/）：include= 整包 + exclude __tests__；workspace 包维持 src/ 档。
    """
    lcov = pkg_dir / "coverage" / "lcov.info"
    cov_include = "." if flat_layout else "src"
    cov_exclude = "__tests__/**" if flat_layout else "src/**/__tests__/**"
    # 并行度默认 3（2026-11-29 全局规则「case 并发度 ≤3」）：本脚本经 workspace 根 .agents 被
    # 全部 worktree（含 main）共享，改这里即全局生效；coverage 门禁是降载场景不追求极限速度。
    # 同窗实测（renderer 全量 coverage）3 与 5 worker 墙钟持平，3 worker 下单文件套件耗时约低
    # 四成，vitest 默认 5s / 10s 预算余量更大。可用 TAIJI_VITEST_MAX_WORKERS 覆盖。
    max_workers = str(resolve_max_workers())
    cmd = [
        npx_cmd, "vitest", "run", "--coverage",
        f"--maxWorkers={max_workers}",
        "--coverage.reporter=lcov", "--coverage.reporter=json-summary",
        "--coverage.reportsDirectory=coverage",
        f"--coverage.include={cov_include}",
        f"--coverage.exclude={cov_exclude}",
    ]
    # 降载开关（opt-in，默认口径不变）：TAIJI_COVERAGE_GATE_SERIAL=1 时测试文件串行跑。
    # 背景：11 包连跑的包内默认并发下，faux 真进程时序断言（idle-pi-reclaim）与 vitest
    # worker teardown 竞态会随机 1 例级失败（单包复跑均绿、断言本身无问题）——串行只排除
    # CPU 竞争对时序敏感用例的干扰，不改变任何断言与覆盖范围。
    if os.environ.get("TAIJI_COVERAGE_GATE_SERIAL") == "1":
        cmd.append("--no-file-parallelism")
    env = {**os.environ, "TAIJI_SKIP_REAL_PI": "1", "TAIJI_TEST_INTEGRATION": "1"}
    # npx 走绝对路径（resolve_npx 兜底 PATH 缺失）时，把同 bin 目录前置进子进程
    # PATH：npx shebang 是 `#!/usr/bin/env node`，且 vitest 链路内 node/npm 需同套
    # 工具链，避免 PATH 里残存的异版本 node 与解析出的 npx 版本错配
    env["PATH"] = f"{Path(npx_cmd).resolve().parent}:{env.get('PATH', '')}"
    debug(f"run_coverage: {' '.join(cmd)}  (cwd={pkg_dir})")
    started = time.monotonic()
    proc = subprocess.run(cmd, cwd=pkg_dir, capture_output=True, text=True, env=env)
    wall = time.monotonic() - started
    timing = {"wall_seconds": round(wall, 1), "retried": False, "race_detected": False}
    output = proc.stdout + proc.stderr
    if proc.returncode != 0 and looks_like_coverage_dir_race(output):
        # 竞态自愈（文件头「竞态自愈」段）：只对这一类特征清残留 + 串行重跑一次
        timing["race_detected"] = True
        print(f"WARN: {pkg_dir.name} 的 coverage 运行命中 reportsDirectory 竞态特征——"
              f"清理 coverage/.tmp 残留后串行重跑一次（重跑仍失败 = 同 worktree 存在并行的 coverage 运行）",
              file=sys.stderr)
        shutil.rmtree(pkg_dir / "coverage" / ".tmp", ignore_errors=True)
        started = time.monotonic()
        proc = subprocess.run(cmd + ["--no-file-parallelism"], cwd=pkg_dir,
                              capture_output=True, text=True, env=env)
        wall += time.monotonic() - started
        timing["retried"] = True
        timing["wall_seconds"] = round(wall, 1)
        if proc.returncode != 0:
            return False, (f"测试失败（exit={proc.returncode}；reportsDirectory 竞态自愈重跑后仍失败——"
                           f"确认同 worktree 没有并行的 coverage 运行，如 quality-gates 与 pr-lifecycle "
                           f"gate-suite 同时跑）：\n{(proc.stdout + proc.stderr)[-800:]}"), timing
    if proc.returncode != 0:
        return False, f"测试失败（exit={proc.returncode}）：\n{(proc.stdout + proc.stderr)[-800:]}", timing
    if not lcov.is_file():
        return False, f"未产出 {lcov.relative_to(pkg_dir.parent)}", timing
    return True, "", timing


def parse_lcov(lcov_path: Path) -> dict[str, dict[int, int]]:
    """lcov → {SF 路径（包相对）: {行号: hits}}。SF 段内 DA:line,hits 累加。"""
    coverage: dict[str, dict[int, int]] = {}
    current: str | None = None
    for raw in lcov_path.read_text(errors="replace").splitlines():
        if raw.startswith("SF:"):
            current = raw[3:].strip()
            coverage.setdefault(current, {})
        elif raw.startswith("DA:") and current:
            line_no, hits = raw[3:].split(",")[0:2]
            d = coverage[current]
            n = int(line_no)
            d[n] = d.get(n, 0) + int(hits)
        elif raw == "end_of_record":
            current = None
    return coverage


def added_lines(repo_root: Path, base: str, files: list[str]) -> dict[str, set[int]]:
    """git diff -U0 提取每个文件的新增行号（新增 + 修改行，即 + 侧 hunk 全部行）。"""
    result: dict[str, set[int]] = {}
    for f in files:
        d = sh(["git", "diff", f"{base}...HEAD", "-U0", "-M", "--", f], repo_root)
        lines: set[int] = set()
        for m in re.finditer(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", d.stdout, re.M):
            start = int(m.group(1))
            count = int(m.group(2)) if m.group(2) is not None else 1
            lines.update(range(start, start + count))
        if lines:
            result[f] = lines
    return result


def incremental_pct(coverage: dict[str, dict[int, int]], pkg: str,
                    added: dict[str, set[int]],
                    pool_files: frozenset[str] = frozenset(),
                    ) -> tuple[float, int, int, list[str], list[str], list[dict], list[dict]]:
    """(增量覆盖率%, 覆盖行数, 可执行新增行数, 未覆盖文件清单, 无 lcov 记录文件清单,
    文件级明细, 池内轨道桶明细)。

    lcov SF 是包相对路径（SF:src/App.vue），added 是 repo 相对（packages/<pkg>/src/App.vue）：
    去包前缀后全字符串精确匹配。禁止 basename 兜底——同名文件（多个 index.ts）会拿错
    hits_map（2026-08-21 假 pass 根因 #2）。无 lcov 记录的新文件不入分母（无可执行行或
    未被任何测试加载），但列出供 debug。文件级明细（S4）= 每个有可执行新增行的文件的
    executable/hit/pct，供文件级门槛消费——包百分比会稀释单文件零覆盖盲区。

    池内轨道披露（2026-12-04 裁决 B 合并测量口径）：rel_file ∈ pool_files 的文件逐文件
    随 entry.pool_track 披露（其覆盖主要来自集成池测试执行），同时照常并入包级分母——
    env=1 同次插桩下 lcov 已是单测+集成两轨行级并集，不存在「折算」；文件级门槛照常
    适用（单文件盲区判定不豁免池内文件）。pool_entries 只作披露，不参与红绿豁免。
    """
    covered = total = 0
    uncovered_files: list[str] = []
    no_lcov: list[str] = []
    file_details: list[dict] = []
    pool_entries: list[dict] = []
    for rel_file, lines in added.items():
        sf_key = rel_file[len(pkg) + 1:] if rel_file.startswith(pkg + "/") else rel_file
        hits_map = coverage.get(sf_key)
        if hits_map is None:
            no_lcov.append(rel_file)
            continue
        executable = [n for n in lines if n in hits_map]
        if not executable:
            continue
        hit = sum(1 for n in executable if hits_map[n] > 0)
        if pool_files and rel_file in pool_files:
            pool_entries.append({
                "file": rel_file, "executable": len(executable), "hit": hit,
                "uncovered": len(executable) - hit,
                "pct": round(hit / len(executable) * 100, 1),
            })
            debug(f"pool-track {rel_file}: executable={len(executable)} hit={hit}")
            # 不再退出分母（合并测量口径）：披露照记，行照常进 covered/total 与
            # file_details——文件级门槛不豁免池内文件
        if hit < len(executable):
            # 条目语义 = 未覆盖行数/总可执行行（I-13 修正：旧格式 (hit/total) 是已覆盖数，
            # 与字段名 uncovered 直觉相反，下游按「未覆盖 X 行」消费会系统性夸大缺口）。
            uncovered_files.append(f"{rel_file} ({len(executable) - hit} uncovered / {len(executable)})")
        file_details.append({
            "file": rel_file, "executable": len(executable), "hit": hit,
            "pct": round(hit / len(executable) * 100, 1),
        })
        covered += hit
        total += len(executable)
        debug(f"match {rel_file}: executable={len(executable)} hit={hit}")
    pct = (covered / total * 100) if total else 100.0
    return pct, covered, total, uncovered_files, no_lcov, file_details, pool_entries


# argv 契约：--flag value 空格分隔取值。等号写法（--base=develop）与本脚本无关，
# 按未识别参数 fail-fast——静默忽略会让「参数拼错/写错形式」伪装成正常门禁结果
# （eg: --base=develop 回落默认 main，跑出来一切正常但基线是错的）。
VALUE_FLAGS = ("--base", "--min-incremental", "--min-file-incremental",
               "--file-gate-min-lines", "--packages", "--extra-packages")
BOOL_FLAGS = ("--debug", "--allow-same-commit")


def parse_argv(args: list[str]) -> None:
    """argv 预检：未识别参数 fail-fast、--flag 缺值友好报错（均 exit 2）。

    主解析按 `args.index(flag) + 1` 精确取值，无法感知拼错 / 等号写法 / 缺值：
    这些错误要么静默回落默认值，要么在 flag 位于末尾时抛裸 IndexError。本预检
    只诊断不改写取值——成功路径的解析逻辑完全不变。孤立位置参数（典型 = 布尔
    flag 的空格假值形态 `--allow-same-commit false`）同样按未识别参数报错——
    静默忽略会让显式假值意图反转成 flag 生效。
    """
    usage = ("用法：python3 coverage-gate.py [--base main] [--min-incremental 80] "
             "[--min-file-incremental 60] [--file-gate-min-lines 8] "
             "[--packages a,b] [--extra-packages a,b] [--allow-same-commit] [--debug]"
             "（等号写法 --flag=value 不支持，请用空格分隔取值）")
    i = 0
    prev_flag = ""
    while i < len(args):
        arg = args[i]
        if arg.startswith("--"):
            if arg in VALUE_FLAGS:
                if i + 1 >= len(args) or args[i + 1].startswith("--"):
                    print(f"ERROR: {arg} 缺少参数值。{usage}", file=sys.stderr)
                    sys.exit(2)
                i += 2
                prev_flag = arg
                continue
            if arg in BOOL_FLAGS:
                i += 1
                prev_flag = arg
                continue
            print(f"ERROR: 未识别的参数 {arg}。已知参数：{', '.join(VALUE_FLAGS + BOOL_FLAGS)}。"
                  f"{usage}", file=sys.stderr)
            sys.exit(2)
        # 走到这里的非 `--` token 必是孤立位置参数（VALUE_FLAGS 的取值已被 i += 2
        # 消费，不会落进本轮迭代）——前一个 flag 是布尔项时大概率是空格假值形态
        # （静默忽略会把显式假值意图反转成 flag 生效），否则是误粘的裸 token；
        # 两种都按未识别参数 fail-fast，括注按上下文给
        hint = (f"（前一个参数 {prev_flag} 是布尔 flag：不接受空格取值，出现即生效、"
                f"无 false 写法——需要开关只写 flag 本身，不需要则不传）"
                if prev_flag in BOOL_FLAGS else "（本脚本不接受位置参数——核对参数拼写）")
        print(f"ERROR: 未识别的参数 {arg}{hint}。"
              f"已知参数：{', '.join(VALUE_FLAGS + BOOL_FLAGS)}。"
              f"{usage}", file=sys.stderr)
        sys.exit(2)


def main() -> None:
    global DEBUG
    args = sys.argv[1:]
    parse_argv(args)
    base = args[args.index("--base") + 1] if "--base" in args else "main"
    min_pct = float(args[args.index("--min-incremental") + 1]) if "--min-incremental" in args else MIN_INCREMENTAL_DEFAULT
    # S4 文件级增量门槛：包百分比会稀释单文件盲区（PR #20 组 A 的 A2 形态——
    # composer-shell.ts 6/6 全未覆盖但所在包 93.6% 过线）。对新增可执行行 ≥
    # min_file_lines 的文件单独卡线，防稀释；阈值 60% 拦「严重稀释」（0%/13%/37% 型），
    # 78-90% 边缘属断言强度问题（不可守卫化，归 review）。min_file_lines 排除小文件噪声。
    min_file_pct = float(args[args.index("--min-file-incremental") + 1]) if "--min-file-incremental" in args else MIN_FILE_INCREMENTAL_DEFAULT
    min_file_lines = int(args[args.index("--file-gate-min-lines") + 1]) if "--file-gate-min-lines" in args else FILE_GATE_MIN_LINES_DEFAULT
    # --packages 与 --extra-packages 语义不同、可共存：前者是交集过滤器（只收窄
    # changed_packages() 结果，无 src/ 改动的包加不进去）；后者是追加器（无条件并入
    # 包集合，见文件头 docstring）
    only = args[args.index("--packages") + 1].split(",") if "--packages" in args else None
    extra_arg = args[args.index("--extra-packages") + 1] if "--extra-packages" in args else None
    allow_same = "--allow-same-commit" in args
    DEBUG = "--debug" in args

    # repo 根按当前 cwd 解析：cwd 不在 git 仓库内（典型 = 会话目录绑在 workspace 根，
    # bare repo + worktree 容器本身不是 git 仓库）时按契约走 exit 2 工具错误——旧代码
    # 让 CalledProcessError 裸抛，traceback + exit 1 会被读成「门禁不通过」而非「跑错
    # 目录」，排查方向被带偏（2026-11-02 dev-merge-gates dwfrun-0aa1e74b 同族事故的
    # 手工路径侧）
    root_probe = sh(["git", "rev-parse", "--show-toplevel"])
    if root_probe.returncode != 0 or root_probe.stdout.strip() == "":
        print(f"ERROR: 当前目录不在 git 仓库内（git rev-parse --show-toplevel exit "
              f"{root_probe.returncode}）——repo 根按当前 cwd 解析，本脚本必须在待测 "
              f"feature worktree 根目录运行。恢复：cd 到目标 worktree 根后重跑",
              file=sys.stderr)
        sys.exit(2)
    repo_root = Path(root_probe.stdout.strip())
    review_dirs = resolve_review_dirs(repo_root)
    # 提前解构：收据写侧（两处 exit 0 点）与末尾报告行共用同一 new_dir（新产物目录锚）
    legacy_dir, new_dir = review_dirs
    # head 锚（design.md §7 风险 3）：写进 coverage.json 供 pr-pre-merge.sh 双比对——
    # worktree 删除重建可复用同一 project-slug，base 相同 ≠ 产物新鲜；解析失败写空串，
    # 读方按缺失处理（视为不匹配并拦截）
    head_commit = sh(["git", "rev-parse", "HEAD"], repo_root).stdout.strip()
    head_equals_base_guard(repo_root, base, allow_same)
    pkgs, unmeasured = changed_packages(repo_root, base)
    if only:
        pkgs = {k: v for k, v in pkgs.items() if k in only}
    # 前缀内但缺装配的目录：显式登记「改动不测量」——静默跳过正是 2026-09-22 盲区
    # 根因（extensions/<group>/<pkg> 折叠丢失 + resources 落前缀外，MF-1-8）
    if unmeasured:
        print("WARN: 前缀内目录改动不测量（缺装配，登记如下，不静默）：", file=sys.stderr)
        for pkg_dir_name, reason in sorted(unmeasured.items()):
            print(f"  UNMEASURED {pkg_dir_name}: {reason}", file=sys.stderr)
    # --extra-packages 追加（在 --packages 过滤之后，追加不受交集过滤器影响）。追加包
    # 不要求 src/ 改动（setdefault：已在 changed 集合的包保留原 files 列表）。路径无效/
    # 缺 vitest.config.ts 的同样并入集合（记账闭合守卫要求每个迭代包产出 report 条目），
    # 由主循环开头记 FAIL——不静默跳过
    extra_invalid: dict[str, str] = {}
    if extra_arg:
        for p in dict.fromkeys(x.strip() for x in extra_arg.split(",") if x.strip()):
            pkgs.setdefault(p, [])
            if not (repo_root / p / "package.json").is_file():
                extra_invalid[p] = (f"--extra-packages 追加包无效：{p} 缺 package.json"
                                    "（目录不存在或非 workspace 包）；恢复：修正路径后重跑")
            elif not (repo_root / p / "vitest.config.ts").is_file():
                extra_invalid[p] = (f"--extra-packages 追加包 {p} 缺 vitest.config.ts，"
                                    "无法跑 coverage；恢复：补齐 config 或从 --extra-packages 移除该包")
    # 下游传播（自动，2026-10-16 增）：changed packages/* 命中 extension 反向依赖
    # （extension-dependencies.json）时，把依赖方 extension 并入包集实跑测试。下游包
    # 无 src/ 改动 → 走 total=0 → 100% 的既有路径（增量口径恒过），价值在测试执行：
    # 依赖方测试失败即 FAIL——#42 subagent-core 重构破坏 subagent-workflow B6 e2e、
    # PR 门禁零可见的盲区，由此在 PR 阶段兜住。探针模式（--packages）不自动传播：
    # 探针 = 定向读数，自动传播会稀释探针语义。shared→runtime,renderer 仍走手工
    # --extra-packages（D12 既定规则，见 SKILL.md）。
    downstream_map, downstream_warn = load_downstream_map(repo_root)
    downstream_of: dict[str, list[str]] = {}
    if not only:
        for src_pkg in sorted(pkgs):
            for ext_dir in sorted(downstream_map.get(src_pkg, ())):
                if not (repo_root / ext_dir / "vitest.config.ts").is_file():
                    print(f"WARN: 下游 extension {ext_dir}（被 {src_pkg} 变更牵连）缺 "
                          f"vitest.config.ts，跳过联动（依赖方配置漂移，不阻塞本门禁）",
                          file=sys.stderr)
                    continue
                if ext_dir not in pkgs:
                    pkgs[ext_dir] = []
                    print(f"DOWNSTREAM {ext_dir}: 依赖方联动测试（{src_pkg} 有 src/ 改动）")
                downstream_of.setdefault(ext_dir, []).append(src_pkg)
    if downstream_warn:
        print(f"WARN: {downstream_warn}", file=sys.stderr)
    if not pkgs:
        # git_diff_names 已在源头拦截瞬态空 diff；到达此处 = diff 非空但没有
        # src/ 改动的 vitest 包（纯 docs/scripts 改动），合法 pass
        print(f"Gate-1.6 pass：base={base} 无带 src/ 改动的 vitest 包")
        write_coverage_json(review_dirs, {
            "verdict": "pass", "base": base, "headCommit": head_commit,
            "packages": {}, "unmeasured": unmeasured, "note": "no changed vitest packages",
        })
        # G2-2 写侧：全量模式 exit 0 写收据。--packages 窄跑是探针，不写：窄跑的收据与全量
        # run 六要素全等（argsSignature 只锚 extra-packages），读侧一旦接入就会被窄结论顶替全量门
        if not only:
            write_gate_receipt(repo_root, "coverage", base,
                               artifact=(new_dir / "coverage.json") if new_dir is not None else None,
                               wall_seconds=round(time.monotonic() - _T0, 1),
                               arg_pairs=[f"extra-packages={normalize_extra_packages(extra_arg)}"])
        sys.exit(0)

    report: dict[str, dict] = {}
    verdict = "pass"
    npx_cmd = resolve_npx()
    # 池内轨道披露（2026-12-04 裁决 B 合并测量口径：池文件随同次插桩真跑并入分母；
    # 本表仅逐文件披露哪些改动文件由集成池测试驱动，不参与红绿豁免）。装载失败只
    # 降级披露并出声，覆盖率判定不受影响。
    pool_subjects, pool_notes = load_pool_subjects(repo_root)
    for note in pool_notes:
        print(f"  POOL-TRACK: {note}")
    # 耗时记录（coverage.json timing 节）：逐包 vitest 墙钟与是否触发过竞态自愈
    pkg_timing: dict[str, dict] = {}
    # 全文件级真实覆盖率（repo 相对路径 → executable/hit/pct），供 Gate-1.5 metrics-gate
    # 替换 fallow 静态估算消费；仅 OK 包贡献（SKIP/FAIL 包无 lcov）
    file_cov: dict[str, dict] = {}
    for pkg, files in sorted(pkgs.items()):
        pkg_dir = repo_root / pkg
        entry: dict = {"changed_src_files": len(files)}
        # 包级进度事件（通道 3）：started 先落盘——挂死时末行停在哪个包一目了然
        progress_event("package-started", gate="coverage-gate", pkg=pkg)
        if pkg in downstream_of:
            entry["downstream_of"] = downstream_of[pkg]
        # --extra-packages 追加包合法性失败（路径无效/缺 config）：记 FAIL 条目，
        # 参照下方 SKIP/FAIL 记账风格，不静默跳过
        if pkg in extra_invalid:
            entry.update({"status": "FAIL", "reason": extra_invalid[pkg]})
            report[pkg] = entry
            verdict = "fail"
            print(f"  FAIL {pkg}: {extra_invalid[pkg]}")
            progress_event("package-finished", gate="coverage-gate", pkg=pkg, status="FAIL",
                           durationMs=0, keyLines=[extra_invalid[pkg][:300]])
            continue
        if not coverage_declared(pkg_dir):
            entry["status"] = "SKIP"
            entry["note"] = "未声明 @vitest/coverage-v8；启用：cd %s && pnpm add -D @vitest/coverage-v8" % pkg
            report[pkg] = entry
            print(f"  SKIP {pkg}: {entry['note']}")
            progress_event("package-finished", gate="coverage-gate", pkg=pkg, status="SKIP",
                           durationMs=0, keyLines=[entry["note"][:300]])
            continue
        ok, err, pkg_timing[pkg] = run_coverage(pkg_dir, npx_cmd, flat_layout=pkg.startswith("resources/plugins/"))
        if pkg_timing[pkg]["race_detected"]:
            print(f"TIMING {pkg}: coverage reportsDirectory 竞态自愈（{'重跑通过' if ok else '重跑仍失败'}），"
                  f"墙钟 {pkg_timing[pkg]['wall_seconds']}s")
        if not ok:
            entry.update({"status": "FAIL", "reason": err})
            report[pkg] = entry
            verdict = "fail"
            print(f"  FAIL {pkg}: {err.splitlines()[0] if err else ''}")
            progress_event("package-finished", gate="coverage-gate", pkg=pkg, status="FAIL",
                           durationMs=int(pkg_timing[pkg]["wall_seconds"] * 1000),
                           keyLines=[(err.splitlines()[0] if err else "")[:300]])
            continue
        cov = parse_lcov(pkg_dir / "coverage" / "lcov.info")
        debug(f"{pkg}: lcov SF={len(cov)} files, changed={len(files)}")
        for sf, hits in cov.items():
            executable = len(hits)
            hit = sum(1 for h in hits.values() if h > 0)
            file_cov[f"{pkg}/{sf}"] = {
                "executable": executable, "hit": hit,
                "pct": round(hit / executable * 100, 1) if executable else 100.0,
            }
        added = added_lines(repo_root, base, files)
        pct, covered, total, unc, no_lcov, file_details, pool_entries = incremental_pct(
            cov, pkg, added, pool_files=pool_subjects)
        # S4 文件级门槛：新增可执行行 ≥ min_file_lines 的文件，自身增量 < min_file_pct 即
        # 违规（包整体过线不能稀释单文件盲区）。违规不覆盖包级判定——两者独立，任一红即红。
        # 豁免机制（manifest 登记式）：scripts/coverage-file-exempt.json（路径→理由）
        # 唯一判定源（load_exempt_files 装载）→ 该文件退出文件级门槛（包级仍卡），
        # 报告登记为 exempt（可见不静默）——适用面：组合根装配接线（单测不可达，
        # 行为由 e2e/bundle 验证承载）、跨环境分支（本轨结构性不可达，另轨由专项守卫
        # 覆盖）、workflow 构建产物（生成物不测）。池内轨道披露文件照常进本门槛
        # （合并测量口径下它们在分母内，单文件盲区判定不豁免池内文件）。
        raw_violations = [f for f in file_details
                          if f["executable"] >= min_file_lines and f["pct"] < min_file_pct]
        file_violations = []
        file_exempt = []
        exempt_map = load_exempt_files(repo_root)
        for v in raw_violations:
            reason = exempt_map.get(v["file"])
            if reason is not None:
                file_exempt.append({"file": v["file"], "pct": v["pct"],
                                    "executable": v["executable"], "reason": reason})
            else:
                file_violations.append(v)
        summary_file = pkg_dir / "coverage" / "coverage-summary.json"
        overall = ""
        if summary_file.is_file():
            try:
                g = json.loads(summary_file.read_text()).get("total", {})
                overall = f"（全量 lines {g.get('lines', {}).get('pct', '?')}%）"
            except json.JSONDecodeError:
                pass
        entry.update({
            "status": "OK", "incremental_pct": round(pct, 1),
            "covered_executable_added_lines": covered,
            "executable_added_lines": total,
            "overall": overall, "uncovered_files": unc,
            "files_without_lcov": no_lcov,
            "file_gate": {"min_file_pct": min_file_pct, "min_file_lines": min_file_lines,
                          "violations": [{"file": v["file"], "pct": v["pct"],
                                          "executable": v["executable"]} for v in file_violations],
                          "exempt": file_exempt},
            # 池内轨道披露（合并测量口径）：逐文件披露（覆盖来自集成池执行），
            # 已照常并入包级分母——见 incremental_pct docstring
            "pool_track": {"lines": sum(e["executable"] for e in pool_entries),
                           "covered": sum(e["hit"] for e in pool_entries),
                           "files": [{"file": e["file"], "executable": e["executable"],
                                      "hit": e["hit"], "uncovered": e["uncovered"]}
                                     for e in pool_entries]},
        })
        if pct < min_pct:
            entry["status"] = "FAIL"
            entry["reason"] = f"增量覆盖率 {pct:.1f}% < {min_pct}%"
            verdict = "fail"
        elif file_violations:
            entry["status"] = "FAIL"
            worst = min(file_violations, key=lambda v: v["pct"])
            entry["reason"] = (
                f"文件级增量门槛：{len(file_violations)} 个新增文件自身覆盖率 < {min_file_pct}%"
                f"（最差 {worst['file']} {worst['pct']}% = {worst['hit']}/{worst['executable']} 行，"
                "包整体过线不能稀释单文件盲区）；恢复：为违规文件补测试（见 file_gate.violations）"
                "或该文件属不可测面时在 PR 说明并经裁决后调整"
            )
            verdict = "fail"
        report[pkg] = entry
        pool_txt = (f" [池内轨道 {len(pool_entries)} 文件 {sum(e['executable'] for e in pool_entries)} 行已并入分母]"
                    if pool_entries else "")
        print(f"  {entry['status']:<4} {pkg}: 增量 {pct:.1f}% ({covered}/{total} 可执行新增行){pool_txt} {overall}")
        # 包完成事件：status 与 duration 对齐 coverage.json 的记账；keyLine 取判定行首
        progress_event("package-finished", gate="coverage-gate", pkg=pkg, status=entry["status"],
                       durationMs=int(pkg_timing[pkg]["wall_seconds"] * 1000),
                       keyLines=[entry.get("reason", f"增量 {pct:.1f}% ({covered}/{total} 可执行新增行)").splitlines()[0][:300]])

    # 记账闭合：每个进入迭代的包必须产出 report 条目，堵住任何静默路径
    if len(report) != len(pkgs):
        print(f"ERROR: 迭代 {len(pkgs)} 包但 report 只有 {len(report)} 条——记账不闭合，中止",
              file=sys.stderr)
        sys.exit(2)
    # all-SKIP = 工具配置错误（无任何包可评估），不判 pass——2026-08-21 假 pass 根因 #3
    if report and all(v.get("status") == "SKIP" for v in report.values()):
        print("ERROR: 全部包 SKIP（无一声明 @vitest/coverage-v8）——门禁空转视为配置错误，"
              "不判 pass。恢复：见上方各包 SKIP 行的启用指引", file=sys.stderr)
        write_coverage_json(review_dirs, {
            "verdict": "error", "base": base, "headCommit": head_commit,
            "packages": report,
            "reason": "all packages SKIPped - coverage provider undeclared everywhere",
        })
        sys.exit(2)

    out = {"verdict": verdict, "base": base, "headCommit": head_commit,
           "min_incremental": min_pct,
           "min_file_incremental": min_file_pct, "file_gate_min_lines": min_file_lines,
           "pool_track_meta": {"registry": POOL_REGISTRY_REL, "enabled": bool(pool_subjects),
                               "subject_files": len(pool_subjects), "notes": pool_notes},
           "packages": report, "files": file_cov, "unmeasured": unmeasured,
           "timing": {"max_workers": resolve_max_workers(),
                      "total_wall_seconds": round(time.monotonic() - _T0, 1),
                      "packages": pkg_timing}}
    write_coverage_json(review_dirs, out)
    print(f"Gate-1.6 verdict={verdict}  min_incremental={min_pct}%  (base={base}, pkgs={len(report)})")
    for pkg, e in report.items():
        if e.get("status") == "OK":
            print(f"  OK   {pkg}: 增量 {e['incremental_pct']}% "
                  f"({e['covered_executable_added_lines']}/{e['executable_added_lines']} 可执行新增行) {e.get('overall','')}")
        else:
            print(f"  {e['status']:<4} {pkg}: {e.get('reason') or e.get('note')}")
    if new_dir is not None:
        print(f"报告: {new_dir / 'coverage.json'}（双写: {legacy_dir / 'coverage.json'}，过渡期）")
    else:
        print(f"报告: {legacy_dir / 'coverage.json'}")
    # G2-2 写侧：全量模式 verdict=pass（exit 0）写收据；fail 不写（verdict 只认 pass 可复用）；
    # --packages 窄跑是探针不写（同上：窄结论不得顶替全量门）
    if verdict == "pass" and not only:
        write_gate_receipt(repo_root, "coverage", base,
                           artifact=(new_dir / "coverage.json") if new_dir is not None else None,
                           wall_seconds=round(time.monotonic() - _T0, 1),
                           arg_pairs=[f"extra-packages={normalize_extra_packages(extra_arg)}"])
    sys.exit(1 if verdict == "fail" else 0)


if __name__ == "__main__":
    main()
