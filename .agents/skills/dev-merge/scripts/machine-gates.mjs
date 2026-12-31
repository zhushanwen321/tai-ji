#!/usr/bin/env node
/**
 * machine-gates.mjs —— dev-merge 机器门统一入口（lite / pro 两档同脚本，子集随 --tier 分支）。
 *
 * 两档测试策略（测试主门 = 默认档纯 mock 单测，插桩覆盖率与集成池测试归 pro / CI）：
 * - 两档共通：unit-default 门（根目录 `pnpm test` = scripts/run-unit-tests.mjs 全仓默认档单测，
 *   默认档内建排除 fs 池与 @real-impl 真测，自带负载无关 CPU_BUDGET_SECONDS 预算门）+ changeset /
 *   test-hygiene / stale-ctx / smoke / pi-upgrade（pi 新版本发现 + 已用 API 兼容性，兼容风险 WARN 不阻塞）。
 * - lite（缺省）：quality-gates 只跑 --only typecheck,test,test-growth（typecheck×5、4 守卫测试族、
 *   无插桩默认档 test-growth 文件数/CPU 棘轮）；不跑 coverage 整包插桩与 metrics 门，test-budget
 *   （依赖 coverage.json timing 对账）记非阻塞 SKIP 并写入 disclosures。
 * - pro：unit-default 照常跑；quality-gates 跑全套五组（另含 coverage 增量/单文件门 +
 *   coverage-blindspot + metrics——coverage 测量按 coverage-gate.py 内建口径带
 *   TAIJI_TEST_INTEGRATION=1 / TAIJI_SKIP_REAL_PI=1 整包插桩）；test-budget 按 coverage 口径对账。
 * - --qg-only 显式指定子组时覆盖档位默认子组（两档均可定向复跑任意组，如 --qg-only coverage）。
 *
 * 设计原则：
 * - 零 LLM、零 reviewer：纯机器判定，lite 跑完本脚本即完成门禁（pro 在通过后另起审查）。
 * - 顺序执行（gate 间不并发）：避免 quality-gates 工作树锁冲突、coverage junit 互相覆盖
 *   与 CPU 超订；`--only` 支持失败门定向复跑（precheck 恒跑，除非 --allow-dirty）。
 * - 不设墙钟强杀（遵守 ADR-0190 时间判死禁令）：子进程不因超时被杀，stdout/stderr 全量
 *   实时写 `.review/machine-gates-logs/<gate>.log`，结束才输出精简汇总与结构化 JSON。
 * - 退出码：0 = 无 FAIL 门（WARN / SKIP / needs-baseline 以外的 PASS 语义见 gates[]）；
 *   1 = 存在 FAIL 门；2 = runner 自身用法错误。
 *   注意：`test-growth` 首见包（needs-human）单列 `kind: "needs-baseline"`（status=FAIL，
 *   needsBaseline=true）——由主 agent 按 2026-12-22 standing policy 登记基线后 `--only
 *   quality-gates` 复跑，不进代码 fixer 循环。
 *
 * 用法（cwd = 待合并 feat worktree 根）：
 *   node <skill>/scripts/machine-gates.mjs --base <dev-branch> [--tier lite|pro]
 *     [--only unit-default,changeset,test-hygiene,quality-gates,...] [--qg-only typecheck,test,...]
 *     [--allow-dirty]
 *
 * 终态文件：`<repoRoot>/.review/machine-gates.json`（原子写，schemaVersion=1）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const GATE_IDS = ['unit-default', 'changeset', 'test-hygiene', 'stale-ctx', 'smoke', 'pi-upgrade', 'quality-gates', 'test-budget']
const LITE_QG_GROUPS = 'typecheck,test,test-growth'
const TIER_IDS = ['lite', 'pro']
const MAX_STDOUT_BUFFER = 8 * 1024 * 1024

function parseArgs(argv) {
  const out = { base: null, tier: 'lite', only: null, qgOnly: null, allowDirty: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') out.base = argv[++i]
    else if (a === '--tier') {
      out.tier = argv[++i] ?? ''
      if (!TIER_IDS.includes(out.tier)) throw new Error(`--tier 只接受 ${TIER_IDS.join(' / ')}，收到: ${out.tier}`)
    }
    else if (a === '--only') {
      out.only = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      const bad = out.only.filter((g) => !GATE_IDS.includes(g))
      if (out.only.length === 0 || bad.length > 0) throw new Error(`--only 值须为 ${GATE_IDS.join(',')} 的非空子集（非法: ${bad.join(',')}）`)
    } else if (a === '--qg-only') out.qgOnly = argv[++i]
    else if (a === '--allow-dirty') out.allowDirty = true
    else throw new Error(`未知参数: ${a}`)
  }
  if (!out.base) throw new Error('缺少必填参数 --base <目标 dev 分支>')
  return out
}

function runCommand(cmd, args, cwd, logPath) {
  return new Promise((res) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const stream = createWriteStream(logPath)
    const chunks = []
    let size = 0
    const onData = (d) => {
      stream.write(d)
      chunks.push(d)
      size += d.length
      while (size > MAX_STDOUT_BUFFER && chunks.length > 1) {
        size -= chunks[0].length
        chunks.shift()
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    const forward = (sig) => () => { try { child.kill(sig) } catch { /* 子进程已退 */ } }
    const onInt = forward('SIGINT')
    const onTerm = forward('SIGTERM')
    process.once('SIGINT', onInt)
    process.once('SIGTERM', onTerm)
    child.on('error', (err) => {
      stream.write(Buffer.from(`\n[runner spawn error] ${err.message}\n`))
    })
    child.on('close', (code, signal) => {
      process.removeListener('SIGINT', onInt)
      process.removeListener('SIGTERM', onTerm)
      stream.end(() => {
        res({ status: code, signal, output: Buffer.concat(chunks).toString('utf8') })
      })
    })
  })
}

function extractJson(stdout) {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* 多行前后带日志 */ }
  const lastBrace = trimmed.lastIndexOf('\n{')
  if (lastBrace >= 0) {
    try { return JSON.parse(trimmed.slice(lastBrace + 1)) } catch { /* 继续 */ }
  }
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)) } catch { return null }
  }
  return null
}

function tail(s, lines) {
  const arr = (s ?? '').trim().split('\n')
  return arr.slice(Math.max(0, arr.length - lines)).join('\n')
}

function runPrecheck(cwd, allowDirty) {
  const branch = gitTrim(cwd, ['branch', '--show-current'])
  if (!branch) return { ok: false, detail: '当前 worktree 处于 detached HEAD，先 checkout 到 feat/fix 分支' }
  if (branch === 'main' || branch.startsWith('dev-')) {
    return { ok: false, detail: `当前分支 ${branch} 是集成分支——dev-merge 须在待合并 feat/fix worktree 内运行` }
  }
  const mergeHeadPath = gitTrim(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD'])
  if (mergeHeadPath && existsSync(resolve(cwd, mergeHeadPath))) {
    return { ok: false, detail: '源 worktree 存在进行中的 MERGE_HEAD，先完成或 git merge --abort' }
  }
  if (!allowDirty) {
    const porcelain = gitTrim(cwd, ['status', '--porcelain'])
    if (porcelain) {
      return {
        ok: false,
        detail: `工作区有未提交/未跟踪改动（tracked + untracked 预检须全干净；.review/ 已 gitignore 不计）：\n${tail(porcelain, 30)}\n处置：本次会话改动按提交策略 commit；非本次会话产生的改动先问用户，禁 git add -A 盲提交或 git clean。`,
      }
    }
  }
  return { ok: true, branch }
}

function gitTrim(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
  } catch {
    return ''
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[machine-gates] 参数错误: ${err.message}\n用法: node machine-gates.mjs --base <dev-branch> [--tier ${TIER_IDS.join('|')}] [--only ${GATE_IDS.join(',')}] [--qg-only <groups>] [--allow-dirty]`)
    process.exit(2)
  }

  const cwd = gitTrim(process.cwd(), ['rev-parse', '--show-toplevel']) || process.cwd()
  const startedAt = Date.now()
  const logDir = join(cwd, '.review', 'machine-gates-logs')
  mkdirSync(logDir, { recursive: true })
  const resultFile = join(cwd, '.review', 'machine-gates.json')
  const headCommit = gitTrim(cwd, ['rev-parse', 'HEAD'])
  // --only 定向复跑时：同 base + 同 headCommit + 同 tier 下保留此前其它门记录（防 lite 并走 pro 的 coverage 门缓存）；
  // 旧产物无 tier 字段来自全量含 coverage 的运行，视同 pro 档处理，绝不并入 lite 结果。
  const priorGates = new Map()
  try {
    const prior = JSON.parse(readFileSync(resultFile, 'utf8'))
    if (prior.base === opts.base && prior.headCommit === headCommit && (prior.tier ?? 'pro') === opts.tier) {
      for (const g of prior.gates ?? []) priorGates.set(g.id, g)
    }
  } catch { /* 首次运行或旧文件不可读：不合并历史 */ }
  const results = []
  const orderedResults = () => {
    const byId = new Map(priorGates)
    for (const r of results) byId.set(r.id, r)
    const order = ['precheck', ...GATE_IDS]
    return [...byId.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  }
  const warnings = []
  const disclosures = []
  const selected = (id) => opts.only === null || opts.only.includes(id)

  const record = (id, status, durationMs, detail, extra = {}) => {
    const entry = { id, status, durationSeconds: +(durationMs / 1000).toFixed(1), detail, logFile: join(logDir, `${id}.log`), ...extra }
    results.push(entry)
    priorGates.delete(id)
    const merged = orderedResults()
    const allWarnings = warningsFor(merged, warnings)
    const allDisclosures = disclosuresFor(merged, disclosures)
    const colorMark = status === 'PASS' ? 'OK' : status === 'FAIL' ? 'FAIL' : status
    console.log(`[machine-gates] ${colorMark} ${id} (${entry.durationSeconds}s)${detail ? ' — ' + firstLine(detail) : ''}`)
    writeJsonAtomic(resultFile, {
      schemaVersion: 1,
      tier: opts.tier,
      verdict: merged.some((r) => r.status === 'FAIL') ? 'fail' : (allWarnings.length > 0 ? 'pass-with-warn' : 'pass'),
      base: opts.base,
      headCommit,
      startedAt,
      updatedAt: Date.now(),
      gates: merged,
      warnings: allWarnings,
      disclosures: allDisclosures,
    })
  }

  function firstLine(s) { return String(s).split('\n')[0].slice(0, 200) }

  // 1. precheck（恒跑，除非 --allow-dirty 跳过脏检查——分支合法性仍检查）
  const pre = runPrecheck(cwd, opts.allowDirty)
  record('precheck', pre.ok ? 'PASS' : 'FAIL', 0, pre.ok ? `branch=${pre.branch} clean` : pre.detail)
  if (!pre.ok) {
    finalize(cwd, startedAt, results, warnings, disclosures, opts.base, headCommit, opts.tier)
    process.exit(1)
  }

  const runLog = async (id, cmd, args) => {
    const r = await runCommand(cmd, args, cwd, join(logDir, `${id}.log`))
    return r
  }

  // 2. unit-default（测试主门：全仓默认档 pnpm test，纯 mock 单测 + 内建 CPU 预算，两档恒跑）
  if (selected('unit-default')) {
    const t0 = Date.now()
    const r = await runLog('unit-default', 'pnpm', ['test'])
    const cpuLine = (r.output.match(/\[unit\][^\n]*CPU 核算[^\n]*/g) ?? []).pop() ?? ''
    if (r.status === 0) {
      record('unit-default', 'PASS', Date.now() - t0,
        `全仓默认档单测通过（pnpm test，纯 mock 单测，默认档已排除 fs 池与 @real-impl 真测）${cpuLine ? `；${cpuLine}` : ''}`)
    } else {
      record('unit-default', 'FAIL', Date.now() - t0,
        `全仓默认档单测失败（pnpm test，exit=${r.status}）${cpuLine ? `\n${cpuLine}` : ''}：\n${tail(r.output, 40)}\n处置：正面修失败测试或代码，禁改 scripts/run-unit-tests.mjs 的 CPU_BUDGET_SECONDS 抬预算（调预算须用户裁决）。`)
    }
  }

  // 3. changeset（--base = 目标 dev 分支，与 PR Gate-1a.5 同口径）
  if (selected('changeset')) {
    const t0 = Date.now()
    if (!existsSync(join(cwd, 'scripts/changeset-check.mjs'))) {
      record('changeset', 'SKIP', 0, 'scripts/changeset-check.mjs 不存在（分支未含该脚本）——已在 disclosures 披露')
    } else {
      const r = await runLog('changeset', 'node', ['scripts/changeset-check.mjs', '--base', opts.base, '--json'])
      const j = extractJson(r.output) ?? readLogJson(join(logDir, 'changeset.log'))
      const statusField = j?.status
      if (r.status === 0 && statusField === 'warn') {
        record('changeset', 'WARN', Date.now() - t0, `WARN（不阻塞）：${(j.lines ?? []).join(' | ') || '触及可版本化包缺 changeset——主 agent 按实质/非发布改动分类处置'}`)
      } else if (r.status === 0) {
        record('changeset', 'PASS', Date.now() - t0, `status=${statusField ?? 'pass'}（base=${opts.base}）`)
      } else {
        record('changeset', 'FAIL', Date.now() - t0, tail(j ? (j.lines ?? []).join('\n') : r.output, 30))
      }
    }
  }

  // 4. test-hygiene（skill 内置增量测试质量检查）
  if (selected('test-hygiene')) {
    const t0 = Date.now()
    const script = join(SKILL_DIR, 'scripts', 'diff-test-hygiene.mjs')
    const r = await runLog('test-hygiene', 'node', [script, '--repo', cwd, '--base', opts.base, '--json'])
    const j = extractJson(r.output) ?? readLogJson(join(logDir, 'test-hygiene.log'))
    if (!j) {
      record('test-hygiene', 'FAIL', Date.now() - t0, `输出不可解析（exit ${r.status}）：${tail(r.output, 20)}`)
    } else if (j.verdict === 'pass') {
      for (const w of j.warnings ?? []) warnings.push(`test-seam-export ${w.file}:${w.line} ${w.detail}`)
      record('test-hygiene', (j.warnings ?? []).length > 0 ? 'WARN' : 'PASS', Date.now() - t0,
        (j.warnings ?? []).length > 0 ? `${j.warnings.length} 条 WARN（测试专用导出缝隙提醒，见 warnings[]）` : `分支增量测试检查通过（扫描文件 ${j.filesChecked}）`)
    } else {
      const detail = (j.findings ?? []).map((f) => `${f.file}:${f.line} [${f.rule}] ${f.detail}`).join('\n')
      record('test-hygiene', 'FAIL', Date.now() - t0, detail)
    }
  }

  // 5. stale-ctx 包清单普查（原孤儿守卫，防新扩展绕过 stale 语义审计）
  if (selected('stale-ctx')) {
    const t0 = Date.now()
    if (!existsSync(join(cwd, 'scripts/check-stale-ctx-audit-coverage.mjs'))) {
      record('stale-ctx', 'SKIP', 0, 'scripts/check-stale-ctx-audit-coverage.mjs 不存在，跳过')
    } else {
      const r = await runLog('stale-ctx', 'node', ['scripts/check-stale-ctx-audit-coverage.mjs'])
      record('stale-ctx', r.status === 0 ? 'PASS' : 'FAIL', Date.now() - t0, r.status === 0 ? 'ext-guards 普查包清单一致' : tail(r.output, 25))
    }
  }

  // 6. pi-extension-smoke（真实 pi 加载扩展入口，零 LLM）
  if (selected('smoke')) {
    const t0 = Date.now()
    const script = join(SKILL_DIR, 'scripts', 'pi-extension-smoke.mjs')
    const outJson = join(logDir, 'smoke-result.json')
    if (!existsSync(script)) {
      record('smoke', 'FAIL', Date.now() - t0, `skill 内脚本缺失: ${script}（skill 实体损坏，请检查 .agents symlink）`)
    } else {
      const r = await runLog('smoke', 'node', [script, '--json', '--out', outJson])
      const j = existsSync(outJson) ? readLogJson(outJson) : null
      if (r.status === 0 && j?.status === 'skip') {
        record('smoke', 'SKIP', Date.now() - t0, j.reason ?? 'pi 未安装或无可加载入口，skip 已披露')
      } else if (r.status === 0 && (j?.status === 'pass' || !j)) {
        record('smoke', 'PASS', Date.now() - t0, j ? `${j.entryCount} 个扩展入口真实 pi 加载通过` : 'smoke exit 0')
      } else {
        record('smoke', 'FAIL', Date.now() - t0, j ? `${j.reason ?? ''}\n${JSON.stringify(j.failures ?? [], null, 2)}` : tail(r.output, 25))
      }
    }
  }

  // 6.5 pi-upgrade（pi 新版本发现 + 已用 API 兼容性，纯机器规则、离线可用；新版本兼容风险 WARN 不阻塞）
  if (selected('pi-upgrade')) {
    const t0 = Date.now()
    const script = join(SKILL_DIR, 'scripts', 'pi-upgrade-gate.mjs')
    if (!existsSync(script)) {
      record('pi-upgrade', 'SKIP', 0, `skill 内脚本缺失: ${script}（skill 实体损坏，请检查 .agents symlink）`)
    } else {
      const outJson = join(logDir, 'pi-upgrade-result.json')
      const r = await runLog('pi-upgrade', 'node', [script, '--json', '--out', outJson])
      const j = existsSync(outJson) ? readLogJson(outJson) : extractJson(r.output)
      if (r.status !== 0 || !j?.verdict) {
        record('pi-upgrade', 'FAIL', Date.now() - t0, `pi-upgrade-gate 输出不可解析（exit=${r.status}）：${tail(r.output, 20)}\n处置：检查 --repo/PI_UPGRADE_REPO 指向的 pi git 仓库是否有效；或先单跑 node ${script} --self-test 排查脚本本身`, { kind: 'tool-error' })
      } else if (j.verdict === 'skip-no-repo') {
        const reason = '本机未找到可用 pi git 仓库（--repo / PI_UPGRADE_REPO 未指定，动态候选均未命中），跳过新版本兼容检查——skip 已披露，非静默绿'
        disclosures.push(`pi-upgrade ${reason}`)
        record('pi-upgrade', 'SKIP', Date.now() - t0, `${reason}；恢复：export PI_UPGRADE_REPO=<pi 仓库 git-dir 或工作树> 后 node machine-gates.mjs --base ${opts.base} --tier ${opts.tier} --only pi-upgrade 复跑`)
      } else if (j.verdict === 'no-update') {
        record('pi-upgrade', 'PASS', Date.now() - t0, `pi 已是最新：本地最新稳定 tag = 声明版本 ${j.currentVersion}，无升级面`)
      } else if (j.verdict === 'compatible') {
        record('pi-upgrade', 'PASS', Date.now() - t0, `pi 新版 ${j.currentVersion} → ${j.latestVersion}：已用 API 机械比对零缺失/零变更、Breaking 与 piAnchor 零命中——dev-merge 阶段可直接按 SKILL.md「pi 机械升级应用」执行升级（独立 commit，不夹带业务改动；不执行则 WARN 缺席，升级与否由本次合并负责人决定）`)
      } else {
        const miss = j.missingUsedExports?.length ?? 0
        const chg = j.changedUsedDeclarations?.length ?? 0
        const brk = j.breakingHits?.length ?? 0
        const anc = j.anchorMissing?.length ?? 0
        warnings.push(`pi-upgrade: pi ${j.currentVersion} → ${j.latestVersion} 兼容风险：缺失导出 ${miss} / 声明变更 ${chg} / Breaking 命中已用 API ${brk} / piAnchor 失效 ${anc}——升级前需人工复核（完整清单见 .review/machine-gates-logs/pi-upgrade-result.json）`)
        record('pi-upgrade', 'WARN', Date.now() - t0, `WARN（不阻塞合并）：pi ${j.currentVersion} → ${j.latestVersion} 存在兼容风险——缺失导出 ${miss}、声明变更 ${chg}、Breaking 命中已用 API ${brk}、piAnchor 失效 ${anc}。处置：逐条复核明细后决定升级方案或显式跳过升级（记入汇报）；若仍要升级，按 SKILL.md「pi 机械升级应用」执行并先修列出的漂移项。明细字段：missingUsedExports / changedUsedDeclarations / breakingHits / anchorMissing`)
      }
    }
  }

  // 7. quality-gates（lite 只传 --only typecheck,test,test-growth；pro 跑全套五组含插桩 coverage/metrics）
  if (selected('quality-gates')) {
    const t0 = Date.now()
    if (!existsSync(join(cwd, 'scripts/quality-gates.mjs'))) {
      record('quality-gates', 'SKIP', 0, 'quality-gates 脚本不存在（该分支未含 U1 commit）——本轮跳过并在 disclosures 显式披露，非静默绿')
    } else {
      const args = ['scripts/quality-gates.mjs', '--side', 'dev-merge', '--base', opts.base, '--json']
      const effectiveQGOnly = opts.qgOnly ?? (opts.tier === 'lite' ? LITE_QG_GROUPS : null)
      if (effectiveQGOnly) args.push('--only', effectiveQGOnly)
      console.log(`[machine-gates] RUN quality-gates（tier=${opts.tier}，子组=${effectiveQGOnly ?? 'all'}，日志实时落 ${join(logDir, 'quality-gates.log')}）`)
      const r = await runLog('quality-gates', 'node', args)
      const j = extractJson(r.output)
      const subGates = j?.gates ?? []
      const fails = subGates.filter((g) => g.status === 'FAIL')
      const skips = subGates.filter((g) => g.status === 'SKIP').map((g) => g.name)
      if (r.status === 0 || (j && j.verdict === 'pass')) {
        record('quality-gates', 'PASS', Date.now() - t0, `${subGates.length || 'all'} 组通过（tier=${opts.tier}，子组=${effectiveQGOnly ?? '全量含 coverage/metrics'}${opts.qgOnly ? '，显式 --qg-only 覆盖档位默认子组' : ''}）${skips.length ? `（SKIP: ${skips.join(',')}）` : ''}`)
      } else if (j && fails.length === 1 && fails[0].name === 'test-growth' && String(fails[0].detail ?? '').includes('needs-human:')) {
        const needsLines = String(fails[0].detail).split('\n').filter((l) => l.includes('needs-human:')).join('\n')
        record('quality-gates', 'FAIL', Date.now() - t0,
          `test-growth 首见包需按 standing policy（2026-12-22）直接登记基线（主 agent 执行，禁派 fixer 改快照）：\n${needsLines}\n步骤：确认该包测试耗时已正面收敛后，由主 agent 运行 node scripts/test-growth-gate.mjs --base ${opts.base} --accept --reason "<正面收敛说明>" --accept-keys "<包目录逗号，如 packages/runtime>" → 显式路径单独 commit scripts/test-growth-snapshot.json → 重跑 machine-gates.mjs --base ${opts.base} --tier ${opts.tier} --only quality-gates。`,
          { kind: 'needs-baseline', needsBaseline: true })
      } else if (j) {
        const detail = fails.map((g) => `FAIL ${g.name}: ${tail(g.detail ?? '', 60)}`).join('\n') || `exit=${r.status} verdict=${j.verdict}（详见 log）`
        record('quality-gates', 'FAIL', Date.now() - t0, detail, r.status === 2 ? { kind: 'tool-error' } : {})
      } else {
        record('quality-gates', 'FAIL', Date.now() - t0, `exit=${r.status} 未产出可解析 JSON：${tail(r.output, 40)}`)
      }
    }
  }

  // 8. test-budget（pro 档复用 coverage.json timing 与 junit 按 --tier coverage 对账；lite 档 coverage 未跑固定 SKIP 披露）
  if (selected('test-budget')) {
    const t0 = Date.now()
    if (opts.tier === 'lite' && !String(opts.qgOnly ?? '').split(',').map((s) => s.trim()).includes('coverage')) {
      const reason = 'lite 档不跑 coverage 插桩，跳过 coverage 口径预算对账（非阻塞 SKIP）；默认档全量 CPU 预算已由 unit-default（pnpm test 内建 CPU_BUDGET_SECONDS）承担，coverage 预算对账归 pro 档与 CI'
      disclosures.push(`test-budget ${reason}`)
      record('test-budget', 'SKIP', 0, reason)
    } else if (opts.only && !selected('quality-gates')) {
      record('test-budget', 'SKIP', 0, '--only 未含 quality-gates，预算证据未刷新，跳过')
    } else if (!existsSync(join(cwd, 'scripts/check-slow-tests.mjs')) || !existsSync(join(cwd, 'scripts/test-budgets.json'))) {
      record('test-budget', 'SKIP', 0, 'check-slow-tests.mjs 或 test-budgets.json 不存在（预算未登记），跳过')
    } else {
      const reviewDirRaw = await runCommand('node', ['scripts/skill-data-dir.mjs', 'pr-review'], cwd, join(logDir, 'pr-review-dir.log'))
      const reviewDir = reviewDirRaw.output.trim().split('\n').pop()
      const covJson = reviewDir ? readLogJson(join(reviewDir, 'coverage.json')) : null
      const metJson = reviewDir ? readLogJson(join(reviewDir, 'metrics.json')) : null
      const ranPackages = Object.keys(covJson?.timing?.packages ?? {}).sort()
      const covWall = covJson?.timing?.total_wall_seconds ?? null
      const metWall = metJson?.timing?.total_wall_seconds ?? null
      if (covWall === null && metWall === null) {
        record('test-budget', 'SKIP', 0, 'coverage.json / metrics.json 缺 timing 节（coverage 门未跑或未落产物），无预算对账证据——skip 不阻塞')
      } else {
        const args = ['scripts/check-slow-tests.mjs', '--budgets', 'scripts/test-budgets.json', '--tier', 'coverage', '--json']
        for (const p of ranPackages) args.push('--junit', `${p}/test-results/vitest-junit.xml`)
        if (covWall !== null) {
          args.push('--gate', 'coverage-gate', '--wall-seconds', String(covWall))
          for (const p of ranPackages) args.push('--ran-package', p)
        }
        if (metWall !== null) args.push('--gate', 'metrics-gate', '--wall-seconds', String(metWall))
        const r = await runLog('test-budget', 'node', args)
        const j = extractJson(r.output)
        if (!j || (j.verdict !== 'pass' && j.verdict !== 'fail' && j.verdict !== 'skip')) {
          record('test-budget', 'FAIL', Date.now() - t0, `检查器输出不可解析/工具错误 exit=${r.status}：${tail(r.output, 15)}`, { kind: 'tool-error' })
        } else if (j.verdict === 'pass') {
          record('test-budget', 'PASS', Date.now() - t0, j.reason ?? '预算内')
        } else if (j.verdict === 'skip') {
          record('test-budget', 'SKIP', Date.now() - t0, `SKIP（无满足标定前提的判定项，非 PASS）：${j.reason}`)
        } else {
          record('test-budget', 'FAIL', Date.now() - t0, `${j.reason}\n禁止抬高预算数字（改预算须用户裁决）；正面修法：mock 重组件/拆套件/消除 setup 泄漏`)
        }
      }
    }
  }

  const finalGates = orderedResults()
  const failed = finalGates.filter((r) => r.status === 'FAIL')
  finalize(cwd, startedAt, finalGates, warningsFor(finalGates, warnings), disclosuresFor(finalGates, disclosures), opts.base, headCommit, opts.tier)
  process.exit(failed.length > 0 ? 1 : 0)
}

function warningsFor(gates, currentWarnings) {
  const out = currentWarnings.filter((w) => gates.some((g) => g.id === w.split(':')[0] && g.status === 'WARN'))
  return [...new Set(out)]
}

function disclosuresFor(gates, currentDisclosures) {
  const out = currentDisclosures.filter((d) => gates.some((g) => g.id === d.split(' ')[0] && g.status === 'SKIP'))
  return [...new Set(out)]
}

function readLogJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function finalize(cwd, startedAt, gates, warnings, disclosures, base, headCommit, tier) {
  const hasFail = gates.some((r) => r.status === 'FAIL')
  const verdict = hasFail ? 'fail' : (warnings.length > 0 || gates.some((g) => g.status === 'WARN') ? 'pass-with-warn' : 'pass')
  const finalObj = {
    schemaVersion: 1,
    tier,
    verdict,
    base,
    headCommit,
    durationSeconds: +((Date.now() - startedAt) / 1000).toFixed(1),
    finishedAt: Date.now(),
    gates,
    warnings,
    disclosures,
  }
  writeJsonAtomic(join(cwd, '.review', 'machine-gates.json'), finalObj)
  console.log(`[machine-gates] 终态=${verdict} 总耗时=${finalObj.durationSeconds}s 结果=${join(cwd, '.review', 'machine-gates.json')}`)
  for (const d of disclosures) console.log(`  DISCLOSURE: ${d}`)
  for (const w of warnings) console.log(`  WARN: ${firstLineOf(w)}`)
}

function firstLineOf(s) { return String(s).split('\n')[0].slice(0, 220) }

main().catch((err) => {
  console.error(`[machine-gates] 未捕获异常: ${err instanceof Error ? err.stack : err}`)
  process.exit(2)
})
