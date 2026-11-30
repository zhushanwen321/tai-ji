#!/usr/bin/env node
/**
 * check-slow-tests.mjs —— CI 慢用例门禁（结果性防线，判据权威 = docs/TEST-STRATEGY.md
 * 「新写测试判据」节）。
 *
 * 解析各包 `test-results/vitest-junit.xml`（vitest config 每次运行自动落盘的用例级
 * 耗时，见 AGENTS.md「用例级耗时报告」），默认组任一用例超阈值即红。e2e-map
 * `E2E-INTEG-*` 规则登记的门控资产文件豁免——它们的耗时属集成组语义（真进程 / 真 IO
 * 用例在 CI 经 TAIJI_TEST_INTEGRATION=1 真跑，本就不受单测层 ≤1s 判据约束）。
 *
 * 用法：node scripts/check-slow-tests.mjs [--max-ms 2000] [--if-fresh]
 *   - CI：各 test job 的 Test 步骤后运行（cwd = 仓库根，扫全部已落盘 junit——每个
 *     job 的工作区只有自己包的 junit，天然按 job 范围判定）
 *   - 本地对账：任意时点跑当前已落盘套件（junit 每次运行覆盖式重写）
 *   - pre-commit（--if-fresh）：只查「本次 staged 测试文件所属包」且 junit 新鲜
 *     （mtime ≥ staged 文件 mtime，即改完真跑过）的包；junit 缺失或陈旧的包黄字
 *     跳过不拦（防陈旧数据误拦与「未跑测试不许提交」的过度强制）；无测试文件
 *     staged 时静默通过
 *
 * 耗时预算对账（第二判定模式，与慢用例门禁同属本脚本这一个机制）：
 *   用法：node scripts/check-slow-tests.mjs --budgets scripts/test-budgets.json
 *            [--root <仓库根>] [--tier plain|coverage] [--junit <junit 路径>]...
 *            [--gate <gate id> --wall-seconds <秒> [--ran-package <包>...]...] [--json]
 *   - 登记处 = scripts/test-budgets.json（独立登记 SSOT）：每包单测总耗时预算（非插桩 /
 *     coverage 插桩两档）+ 各 gate 脚本自身墙钟预算。登记存在 = 门禁启用；登记文件不存在
 *     = 跳过并以 verdict=skip 披露（不阻塞）；登记文件结构非法 = exit 2（工具错误）
 *   - 判定量：包总耗时 = 该包 junit 全部 <testsuite time> 之和（套件时间总和）；gate 墙钟
 *     由调用方传入（coverage-gate.py / metrics-gate.py 写进各自产物 JSON 的 timing 节）
 *   - 判定形态 = 跑完后的事后对账（读 junit / 读墙钟记录后比较），不做中途终止的计时器。
 *     超预算 = exit 1（按失败处理，不是警告）；未登记的包 / gate 不判定、逐项披露
 *   - --junit 省略时取当前已落盘的全部 junit；登记键按 --root（缺省 = 仓库根）解析；--json 输出单一 JSON 对象（供 workflow
 *     结构化消费，调用方不在自由文本上搜证据）
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { relative, join, resolve, dirname, sep } from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const maxIdx = args.indexOf('--max-ms')
const MAX_MS = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 2000
if (!Number.isFinite(MAX_MS) || MAX_MS <= 0) {
  console.error('[check-slow-tests] --max-ms 需为正数')
  process.exit(2)
}
const IF_FRESH = args.includes('--if-fresh')

/** 与 domain-slices 登记的四种测试文件后缀保持一致。 */
export const STAGED_TEST_RE = /(?:\.test\.(?:ts|tsx|mjs)|\.spec\.ts)$/

/** staged 测试文件 → junit 落点所属包；扩展包与 Electron 主进程不是一级目录。 */
export function packageForTestFile(file) {
  return file.match(/^(packages\/[^/]+|apps\/electron\/main|apps\/[^/]+|extensions\/[^/]+\/[^/]+)\//)?.[1] ?? null
}

/** 递归收集 <root>/…​/test-results/vitest-junit.xml（剪枝依赖、构建产物与临时基线） */
export function findJunitFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', '.tmp'].includes(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'test-results') {
        const junit = join(full, 'vitest-junit.xml')
        if (existsSync(junit)) out.push(junit)
        continue
      }
      findJunitFiles(full, out)
    }
  }
  return out
}

/** 门控资产文件集合（仓库相对路径）——e2e-map E2E-INTEG-* 规则的全部 assets */
function gatedAssetSet() {
  const mapPath = join(ROOT, 'docs/testing/e2e-map.json')
  if (!existsSync(mapPath)) return new Set()
  const map = JSON.parse(readFileSync(mapPath, 'utf8'))
  const set = new Set()
  for (const rule of map.rules ?? []) {
    if (!String(rule.id ?? '').startsWith('E2E-INTEG-')) continue
    for (const asset of rule.assets ?? []) {
      if (typeof asset.ref === 'string') set.add(asset.ref)
    }
  }
  return set
}

/** --if-fresh：按 staged 测试文件过滤出「该查」的 junit（新鲜 = 改完真跑过）。
 *  返回 null 表示静默通过（无测试文件 staged / 非 git 上下文）。 */
function freshJunitFilter(junitFiles) {
  let staged = []
  try {
    staged = execSync('git diff --cached --name-only --diff-filter=ACMR', { cwd: ROOT, encoding: 'utf-8' })
      .split('\n')
      .filter((f) => STAGED_TEST_RE.test(f))
  } catch {
    return { pass: true, files: [] }
  }
  if (staged.length === 0) return { pass: true, files: [] }
  const pkgCutoff = new Map() // junit 落点所属包 → staged 文件最新 mtime
  for (const f of staged) {
    const pkgRel = packageForTestFile(f)
    if (!pkgRel || !existsSync(join(ROOT, f))) continue
    const t = statSync(join(ROOT, f)).mtimeMs
    pkgCutoff.set(pkgRel, Math.max(pkgCutoff.get(pkgRel) ?? 0, t))
  }
  if (pkgCutoff.size === 0) return { pass: true, files: [] }
  const files = []
  const stale = []
  const junitPkgs = new Set()
  for (const junit of junitFiles) {
    const pkgRel = relative(ROOT, dirname(dirname(junit)))
    const cutoff = pkgCutoff.get(pkgRel)
    if (cutoff === undefined) continue // 该包本次无测试改动，不查
    junitPkgs.add(pkgRel)
    if (statSync(junit).mtimeMs >= cutoff) files.push(junit)
    else stale.push(pkgRel)
  }
  for (const pkgRel of pkgCutoff.keys()) {
    if (!junitPkgs.has(pkgRel)) stale.push(pkgRel) // 有 staged 改动但 junit 缺失
  }
  return { pass: false, files, stale }
}

function main() {
  let junitFiles = findJunitFiles(ROOT, [])
  if (IF_FRESH) {
    const filter = freshJunitFilter(junitFiles)
    if (filter.pass) return // 无测试文件 staged：静默通过
    if (filter.stale.length > 0) {
      console.warn(`⚠ [check-slow-tests] junit 缺失或早于 staged 测试文件，跳过这些包的本地慢用例检查（建议提交前重跑对应包测试）：${filter.stale.join('、')}`)
    }
    if (filter.files.length === 0) return // 相关包全部陈旧：提示已给，不拦
    junitFiles = filter.files
  }
  if (junitFiles.length === 0) {
    console.error('[check-slow-tests] 未找到任何 test-results/vitest-junit.xml——先跑测试（junit 由 vitest config 自动落盘）再执行本门禁。')
    process.exit(2)
  }
  const exempt = gatedAssetSet()
  const offenders = []
  let cases = 0
  let exemptedCases = 0
  for (const junit of junitFiles) {
    const pkgDir = dirname(dirname(junit)) // …/<pkg>/test-results → <pkg>
    const pkgRel = relative(ROOT, pkgDir)
    const xml = readFileSync(junit, 'utf8')
    for (const m of xml.matchAll(/<testcase\s+classname="([^"]*)"\s+name="([^"]*)"\s+time="([0-9.]+)"/g)) {
      const [, classname, name, time] = m
      const secs = Number(time)
      if (!Number.isFinite(secs) || secs * 1000 <= MAX_MS) continue
      cases += 1
      const cls = classname.replace(/\\/g, '/').replace(/^\.\//, '')
      const repoRel = cls.startsWith(`${pkgRel}/`) ? cls : `${pkgRel}/${cls}`
      if (exempt.has(repoRel)) {
        exemptedCases += 1
        continue
      }
      offenders.push(`  ${repoRel}  「${name}」  ${secs.toFixed(2)}s`)
    }
  }
  if (offenders.length > 0) {
    console.error(`[check-slow-tests] 默认组存在超 ${MAX_MS}ms 的用例（判据 = docs/TEST-STRATEGY.md「新写测试判据」）：`)
    console.error(offenders.join('\n'))
    console.error('  [恢复动作] 按判据处置：确定性同步化 / 缩数据量 / 挂 TAIJI_TEST_INTEGRATION 门控（并在 e2e-map 登记 E2E-INTEG 规则）；')
    console.error('            真进程或性能水位语义确需保留时挂门控，不留在默认组。')
    process.exit(1)
  }
  const exemptFiles = exempt.size
  console.log(`[check-slow-tests] OK（${junitFiles.length} 份 junit，超阈值 ${cases} 条中 ${exemptedCases} 条为门控资产豁免、默认组零慢用例；豁免清单 = e2e-map E2E-INTEG-* ${exemptFiles} 个文件）`)
}

// ── 耗时预算对账（第二判定模式；登记 = scripts/test-budgets.json，登记存在 = 门禁启用）──

/** 登记文件的仓库相对路径（quality-gates 与 pr-lifecycle gate-suite 两个消费入口同此一处）。 */
export const TEST_BUDGETS_REL = 'scripts/test-budgets.json'
/** 两档口径：plain = `vitest run`（不带 --coverage）；coverage = `vitest run --coverage`。 */
export const BUDGET_TIERS = ['plain', 'coverage']

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isPositiveNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
const toSeconds = (raw) => {
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}
// 秒数展示：≥1s 保留 1 位小数；<1s 保留 3 位（小包的套件时间总和在毫秒级，1 位小数会显示成 0）
const fmtSeconds = (n) => String(Number(n < 1 ? n.toFixed(3) : n.toFixed(1)))

/** junit 落点 → 登记键：含 `test-results/` 的目录（仓库相对路径）；仓库根兜底 config 记 "."。 */
export function junitOwnerKey(root, junitPath) {
  const owner = relative(resolve(root), dirname(dirname(resolve(junitPath))))
  return owner === '' ? '.' : owner.split(sep).join('/')
}

function xmlAttrs(tag) {
  const out = {}
  for (const m of tag.matchAll(/([A-Za-z_:-]+)="([^"]*)"/g)) out[m[1]] = m[2]
  return out
}

/** junit 属性值里的 XML 预定义实体还原（套件名 / 用例名含 `>` 等字符时以实体形态落盘）。 */
function xmlUnescape(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

/** junit → 套件清单与用例清单（各带秒数）。包总耗时判定量 = 套件 seconds 之和。 */
export function readJunitTimes(path) {
  const xml = readFileSync(path, 'utf8')
  const suites = []
  const cases = []
  for (const m of xml.matchAll(/<testsuite\s[^>]*>|<testcase\s[^>]*>/g)) {
    const attrs = xmlAttrs(m[0])
    if (m[0].startsWith('<testsuite')) {
      suites.push({ name: xmlUnescape(attrs.name ?? ''), seconds: toSeconds(attrs.time), tests: Number(attrs.tests ?? 0) })
    } else {
      cases.push({ classname: xmlUnescape(attrs.classname ?? ''), name: xmlUnescape(attrs.name ?? ''), seconds: toSeconds(attrs.time) })
    }
  }
  return { suites, cases }
}

function topSlow(suites, cases, nSuites = 5, nCases = 10) {
  const byTime = (a, b) => b.seconds - a.seconds
  return {
    suites: [...suites].sort(byTime).slice(0, nSuites).map(({ name, seconds }) => ({ name, seconds })),
    cases: [...cases].sort(byTime).slice(0, nCases).map(({ classname, name, seconds }) => ({ classname, name, seconds })),
  }
}

function validateEvidence(evidence, at, budget, errors) {
  if (!isPlainObject(evidence)) {
    errors.push(`${at}: 缺失（每条预算必须带依据：measuredAt / load / source / maxObservedSeconds）`)
    return
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(evidence.measuredAt))) errors.push(`${at}.measuredAt 须为 YYYY-MM-DD`)
  if (typeof evidence.load !== 'string' || evidence.load.trim() === '') errors.push(`${at}.load 缺失（测量窗口的背景负载条件）`)
  if (typeof evidence.source !== 'string' || evidence.source.trim() === '') errors.push(`${at}.source 缺失（原始数据位置）`)
  if (!isPositiveNumber(evidence.maxObservedSeconds)) {
    errors.push(`${at}.maxObservedSeconds 须为正数（观测包络最大值，单位秒）`)
  } else if (budget < evidence.maxObservedSeconds) {
    errors.push(`${at}: 预算 ${budget}s 低于观测包络 ${evidence.maxObservedSeconds}s（预算须覆盖观测值）`)
  }
}

function checkUnknownKeys(record, allowed, at, errors) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) errors.push(`${at}: 未知键 ${key}`)
  }
}

function validateBudgetsMeta(meta, errors) {
  if (!isPlainObject(meta)) {
    errors.push('_meta 缺失（schemaVersion 与字段语义说明必须登记）')
    return
  }
  if (meta.schemaVersion !== 1) errors.push(`_meta.schemaVersion 不受支持：${JSON.stringify(meta.schemaVersion)}（本检查器只认 1）`)
  if (!isPlainObject(meta.semantics) || Object.keys(meta.semantics).length === 0) errors.push('_meta.semantics 为空（每个登记字段的语义必须写明）')
}

/** testSeconds 形态校验（键 = 口径，值 = 正数秒），返回合法口径清单。 */
function validateTierBudgets(testSeconds, at, errors) {
  if (testSeconds === undefined) return []
  if (!isPlainObject(testSeconds)) {
    errors.push(`${at}.testSeconds 须为对象（键 = plain | coverage）`)
    return []
  }
  const tiers = []
  for (const [tier, value] of Object.entries(testSeconds)) {
    if (!BUDGET_TIERS.includes(tier)) errors.push(`${at}.testSeconds: 未知口径 "${tier}"（合法值 ${BUDGET_TIERS.join(' | ')}）`)
    else if (!isPositiveNumber(value)) errors.push(`${at}.testSeconds.${tier} 须为正数`)
    else tiers.push(tier)
  }
  return tiers
}

function validatePackageBudget(key, entry, errors) {
  const at = `packages[${JSON.stringify(key)}]`
  if (key === '' || key.startsWith('/') || key.endsWith('/')) errors.push(`${at}: 登记键须为仓库相对目录路径（仓库根记 "."）`)
  if (!isPlainObject(entry)) {
    errors.push(`${at}: 须为对象`)
    return
  }
  checkUnknownKeys(entry, ['testSeconds', 'coverageWallSeconds', 'evidence', 'note'], at, errors)
  const hasWall = entry.coverageWallSeconds !== undefined
  if (hasWall && !isPositiveNumber(entry.coverageWallSeconds)) errors.push(`${at}.coverageWallSeconds 须为正数`)
  const tiers = validateTierBudgets(entry.testSeconds, at, errors)
  if (tiers.length === 0 && !hasWall) errors.push(`${at}: 未登记任何预算（testSeconds 或 coverageWallSeconds 至少一项）`)
  const evidence = isPlainObject(entry.evidence) ? entry.evidence : {}
  for (const tier of tiers) validateEvidence(evidence[tier], `${at}.evidence.${tier}`, entry.testSeconds[tier], errors)
  if (hasWall) validateEvidence(evidence.coverageWall, `${at}.evidence.coverageWall`, entry.coverageWallSeconds, errors)
}

function validateGateBudget(id, entry, errors) {
  const at = `gates[${JSON.stringify(id)}]`
  if (!isPlainObject(entry)) {
    errors.push(`${at}: 须为对象`)
    return
  }
  checkUnknownKeys(entry, ['wallSeconds', 'overheadWallSeconds', 'evidence', 'note'], at, errors)
  const fixed = entry.wallSeconds !== undefined
  const formula = entry.overheadWallSeconds !== undefined
  if (fixed === formula) errors.push(`${at}: wallSeconds 与 overheadWallSeconds 必须且只能登记一个`)
  const budget = fixed ? entry.wallSeconds : entry.overheadWallSeconds
  if (!isPositiveNumber(budget)) errors.push(`${at}: 预算须为正数`)
  else validateEvidence(entry.evidence, `${at}.evidence`, budget, errors)
}

/** 登记文件结构校验，返回错误清单（空数组 = 通过）。字段语义以文件内 `_meta.semantics` 为准。 */
export function validateTestBudgets(data) {
  const errors = []
  if (!isPlainObject(data)) return ['登记文件须为 JSON 对象']
  for (const key of Object.keys(data)) {
    if (!['_meta', 'packages', 'gates'].includes(key)) errors.push(`未知顶层键：${key}`)
  }
  validateBudgetsMeta(data._meta, errors)
  const packages = data.packages ?? {}
  if (!isPlainObject(packages)) errors.push('packages 须为对象')
  else for (const [key, entry] of Object.entries(packages)) validatePackageBudget(key, entry, errors)
  const gates = data.gates ?? {}
  if (!isPlainObject(gates)) errors.push('gates 须为对象')
  else for (const [id, entry] of Object.entries(gates)) validateGateBudget(id, entry, errors)
  return errors
}

/** 读登记文件：missing = 文件不存在（门禁未启用，调用方跳过并披露）；invalid = 结构非法。 */
export function loadTestBudgets(path) {
  if (!existsSync(path)) return { status: 'missing' }
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return { status: 'invalid', errors: [`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`] }
  }
  const errors = validateTestBudgets(data)
  return errors.length === 0 ? { status: 'ok', data } : { status: 'invalid', errors }
}

/** gate 墙钟预算取值：固定值形态直接取；公式形态 = 固定开销 + 所跑各包 coverageWallSeconds 之和（所跑包须全部登记）。 */
function resolveGateBudget(budgets, gate, ranPackages) {
  const entry = isPlainObject(budgets.gates) ? budgets.gates[gate] : undefined
  if (!isPlainObject(entry)) return { status: 'unregistered' }
  if (entry.wallSeconds !== undefined) return { status: 'ok', budget: entry.wallSeconds, shape: 'fixed' }
  if (ranPackages.length === 0) return { status: 'skip', reason: '公式形态预算需要所跑包清单（--ran-package），本次未提供' }
  const missing = ranPackages.filter((p) => !isPositiveNumber(budgets.packages?.[p]?.coverageWallSeconds))
  if (missing.length > 0) {
    return { status: 'skip', reason: `所跑包未全部登记 coverageWallSeconds（缺 ${missing.join('、')}），公式形态预算不完整，不判定` }
  }
  const sum = ranPackages.reduce((acc, p) => acc + budgets.packages[p].coverageWallSeconds, 0)
  return { status: 'ok', budget: entry.overheadWallSeconds + sum, shape: 'formula' }
}

function renderBudgetLines(packages, gates) {
  const lines = []
  for (const p of packages) {
    if (p.status === 'pass') {
      lines.push(`  PASS  ${p.key}  ${fmtSeconds(p.seconds)}s / 预算 ${fmtSeconds(p.budget)}s`)
    } else if (p.status === 'fail') {
      const over = Math.round((p.seconds / p.budget - 1) * 100)
      lines.push(`  FAIL  ${p.key}  ${fmtSeconds(p.seconds)}s / 预算 ${fmtSeconds(p.budget)}s（超出 ${over}%；判定量 = junit 套件时间总和）`)
      if (p.top.suites.length > 0) lines.push(`        最慢套件：${p.top.suites.map((s) => `${s.name} ${fmtSeconds(s.seconds)}s`).join('；')}`)
      if (p.top.cases.length > 0) lines.push(`        最慢用例：${p.top.cases.map((c) => `${c.classname} > ${c.name} ${fmtSeconds(c.seconds)}s`).join('；')}`)
    } else if (p.status === 'unregistered') {
      lines.push(`  未登记 ${p.key}（${p.tier} 口径无预算，未判定）`)
    } else if (p.status === 'stale') {
      lines.push(`  陈旧   ${p.key}（junit 早于本次运行，未判定）`)
    } else {
      lines.push(`  缺失   ${p.key}（本次运行未产出 junit，未判定）`)
    }
  }
  for (const g of gates) {
    if (g.status === 'pass') {
      lines.push(`  PASS  gate ${g.gate} 墙钟 ${fmtSeconds(g.wallSeconds)}s / 预算 ${fmtSeconds(g.budget)}s${g.shape === 'formula' ? '（固定开销 + 所跑包墙钟预算之和）' : ''}`)
    } else if (g.status === 'fail') {
      lines.push(`  FAIL  gate ${g.gate} 墙钟 ${fmtSeconds(g.wallSeconds)}s / 预算 ${fmtSeconds(g.budget)}s（超出 ${Math.round((g.wallSeconds / g.budget - 1) * 100)}%）`)
    } else if (g.status === 'unregistered') {
      lines.push(`  未登记 gate ${g.gate}（无墙钟预算，未判定）`)
    } else {
      lines.push(`  跳过   gate ${g.gate}：${g.reason}`)
    }
  }
  return lines
}

/**
 * 对账主函数（纯判定，不读登记文件）。
 * - junitFiles：本次运行产出的 junit（junitFiles 省略 = 不判包）；freshSinceMs 给定时只采信
 *   mtime ≥ 它的 junit（防把上一次运行的陈旧 junit 当本次结果）
 * - gates：[{ gate, wallSeconds, ranPackages }]——墙钟由调用方从 gate 产物 timing 节读出
 * 返回 { verdict: pass|fail|skip, packages, gates, lines }：有任一超预算 = fail；一项都没判上
 * （全部未登记 / 陈旧 / 缺失）= skip。
 */
/** 单个 junit 落点的对账条目：{ key, tier, status: pass|fail|unregistered|stale|missing, … }。 */
function judgePackageJunit(budgets, root, tier, file, freshSinceMs, mtimeMs) {
  const key = junitOwnerKey(root, file)
  if (!existsSync(file)) return { key, tier, status: 'missing' }
  const mtime = mtimeMs(file)
  if (freshSinceMs !== null && mtime < freshSinceMs) return { key, tier, status: 'stale', mtimeMs: mtime }
  const { suites, cases } = readJunitTimes(file)
  const seconds = suites.reduce((acc, s) => acc + s.seconds, 0)
  const budget = budgets.packages?.[key]?.testSeconds?.[tier]
  if (!isPositiveNumber(budget)) return { key, tier, status: 'unregistered', seconds, suites: suites.length }
  const status = seconds <= budget ? 'pass' : 'fail'
  return {
    key, tier, status, seconds, budget, suites: suites.length,
    ...(status === 'fail' ? { top: topSlow(suites, cases) } : {}),
  }
}

/** gate 墙钟对账条目：{ gate, status: pass|fail|unregistered|skip, wallSeconds, budget?, shape?, reason? }。 */
function judgeGateWalls(budgets, gates) {
  return gates.map((g) => {
    const wallSeconds = isPositiveNumber(g.wallSeconds) ? g.wallSeconds : null
    const resolved = resolveGateBudget(budgets, g.gate, g.ranPackages ?? [])
    if (resolved.status !== 'ok') return { gate: g.gate, status: resolved.status, wallSeconds, ...(resolved.reason ? { reason: resolved.reason } : {}) }
    if (wallSeconds === null) return { gate: g.gate, status: 'skip', wallSeconds, reason: '未提供墙钟（gate 产物缺 timing 节），不判定' }
    return { gate: g.gate, status: wallSeconds <= resolved.budget ? 'pass' : 'fail', wallSeconds, budget: resolved.budget, shape: resolved.shape }
  })
}

/**
 * 对账主函数（纯判定，不读登记文件）。
 * - junitFiles：本次运行产出的 junit（junitFiles 省略 = 不判包）；freshSinceMs 给定时只采信
 *   mtime ≥ 它的 junit（防把上一次运行的陈旧 junit 当本次结果）
 * - gates：[{ gate, wallSeconds, ranPackages }]——墙钟由调用方从 gate 产物 timing 节读出
 * 返回 { verdict: pass|fail|skip, packages, gates, lines }：有任一超预算 = fail；一项都没判上
 * （全部未登记 / 陈旧 / 缺失）= skip。
 */
export function judgeTestBudgets({ budgets, root = ROOT, tier = 'plain', junitFiles = [], gates = [], freshSinceMs = null, mtimeMs = defaultMtimeMs }) {
  if (!BUDGET_TIERS.includes(tier)) throw new Error(`未知口径 "${tier}"（合法值：${BUDGET_TIERS.join(' | ')}）`)
  const packages = junitFiles.map((file) => judgePackageJunit(budgets, root, tier, file, freshSinceMs, mtimeMs))
  const gateResults = judgeGateWalls(budgets, gates)
  const judged = [...packages, ...gateResults].filter((x) => x.status === 'pass' || x.status === 'fail')
  const verdict = judged.some((x) => x.status === 'fail') ? 'fail' : judged.length === 0 ? 'skip' : 'pass'
  return { verdict, tier, packages, gates: gateResults, lines: renderBudgetLines(packages, gateResults) }
}

const defaultMtimeMs = (file) => statSync(file).mtimeMs

/**
 * 消费入口：读登记文件 + 对账。登记文件不存在 → verdict=skip（调用方披露，不阻塞）；
 * 结构非法 → 抛错（err.exitCode = 2，工具错误）。
 */
export function runTestBudgetCheck({ root = ROOT, budgetsPath = join(root, TEST_BUDGETS_REL), ...rest }) {
  const loaded = loadTestBudgets(budgetsPath)
  const rel = relative(root, budgetsPath)
  if (loaded.status === 'missing') {
    const reason = `${rel} 不存在：耗时预算未登记，跳过对账（WARN，不阻塞；登记后自动启用）`
    return { verdict: 'skip', reason, packages: [], gates: [], lines: [`  ${reason}`] }
  }
  if (loaded.status === 'invalid') {
    const err = new Error(`耗时预算登记文件结构非法（${rel}）：\n${loaded.errors.map((e) => `  - ${e}`).join('\n')}\n恢复：按文件内 _meta.semantics 修正后重跑`)
    err.exitCode = 2
    throw err
  }
  return judgeTestBudgets({ budgets: loaded.data, root, ...rest })
}

/** --wall-seconds / --ran-package 的写入目标：最近一个 --gate。 */
function currentBudgetGate(out) {
  const gate = out.gates[out.gates.length - 1]
  if (!gate) throw new Error('该参数须紧跟在 --gate <id> 之后')
  return gate
}

/** 预算模式参数规格：value = 取值方式（required 必跟 / optional 可省 / none 无值），apply 写入解析结果。 */
const BUDGET_FLAG_SPECS = {
  '--budgets': {
    value: 'optional',
    apply: (out, value) => {
      if (value !== null) out.budgetsPath = resolve(value)
    },
  },
  '--root': { value: 'required', apply: (out, value) => { out.root = resolve(value) } },
  '--tier': { value: 'required', apply: (out, value) => { out.tier = value } },
  '--junit': { value: 'required', apply: (out, value) => { out.junit.push(resolve(value)) } },
  '--gate': { value: 'required', apply: (out, value) => { out.gates.push({ gate: value, wallSeconds: null, ranPackages: [] }) } },
  '--wall-seconds': { value: 'required', apply: (out, value) => { currentBudgetGate(out).wallSeconds = Number(value) } },
  '--ran-package': { value: 'required', apply: (out, value) => { currentBudgetGate(out).ranPackages.push(value) } },
  '--json': { value: 'none', apply: (out) => { out.json = true } },
}

function parseBudgetArgs(argv) {
  const out = { root: ROOT, budgetsPath: join(ROOT, TEST_BUDGETS_REL), tier: 'plain', junit: [], gates: [], json: false }
  for (let i = 0; i < argv.length; i++) {
    const spec = BUDGET_FLAG_SPECS[argv[i]]
    if (!spec) throw new Error(`未知参数：${argv[i]}`)
    const next = argv[i + 1]
    if (spec.value === 'none') {
      spec.apply(out)
    } else if (spec.value === 'optional') {
      // 值可省略（省略 = 默认登记位置）；跟值时消费掉，不留给下一轮当未知参数
      const hasValue = next !== undefined && !next.startsWith('--')
      spec.apply(out, hasValue ? argv[++i] : null)
    } else {
      if (next === undefined) throw new Error(`${argv[i]} 缺少参数值`)
      spec.apply(out, argv[++i])
    }
  }
  for (const g of out.gates) {
    if (g.wallSeconds !== null && !Number.isFinite(g.wallSeconds)) throw new Error(`gate ${g.gate} 的 --wall-seconds 非数字`)
  }
  return out
}

function mainBudget() {
  let opts
  try {
    opts = parseBudgetArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[test-budgets] 用法错误：${e.message}`)
    console.error('  用法：node scripts/check-slow-tests.mjs --budgets [登记文件] [--root <仓库根>] [--tier plain|coverage] [--junit <路径>]... [--gate <id> --wall-seconds <秒> [--ran-package <包>]...] [--json]')
    process.exit(2)
  }
  let result
  try {
    const junitFiles = opts.junit.length > 0 ? opts.junit : findJunitFiles(ROOT, [])
    result = runTestBudgetCheck({ root: opts.root, budgetsPath: opts.budgetsPath, tier: opts.tier, junitFiles, gates: opts.gates })
  } catch (e) {
    console.error(`[test-budgets] ${e.message}`)
    process.exit(e.exitCode ?? 2)
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    console.log(`[test-budgets] ${result.tier ?? ''} 口径对账：verdict=${result.verdict}`)
    for (const line of result.lines) console.log(line)
    if (result.verdict === 'fail') {
      console.error('[test-budgets] FAIL：超预算按失败处理。处置：先核对背景负载（uptime）；负载正常则做正面修复（mock 重组件 / 拆套件 / 消除 setup 泄漏），禁止抬高 scripts/test-budgets.json 的预算数字。')
    }
  }
  process.exit(result.verdict === 'fail' ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--budgets')) mainBudget()
  else main()
}
