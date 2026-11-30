import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STAGED_TEST_RE,
  findJunitFiles,
  packageForTestFile,
  TEST_BUDGETS_REL,
  junitOwnerKey,
  readJunitTimes,
  validateTestBudgets,
  loadTestBudgets,
  judgeTestBudgets,
  runTestBudgetCheck,
} from '../check-slow-tests.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-slow-tests.mjs')

let tmpRoots = []

afterEach(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  tmpRoots = []
})

describe('staged 测试文件识别', () => {
  it('覆盖注册表约定的四种后缀', () => {
    for (const file of ['a.test.ts', 'a.test.tsx', 'a.spec.ts', 'a.test.mjs']) {
      expect(STAGED_TEST_RE.test(file), file).toBe(true)
    }
    for (const file of ['a.ts', 'a.spec.tsx', 'a.test.js']) {
      expect(STAGED_TEST_RE.test(file), file).toBe(false)
    }
  })

  it('映射到实际 junit 落点所属包', () => {
    expect(packageForTestFile('packages/core/src/a.test.ts')).toBe('packages/core')
    expect(packageForTestFile('apps/desktop/src/a.spec.ts')).toBe('apps/desktop')
    expect(packageForTestFile('apps/electron/main/src/a.test.ts')).toBe('apps/electron/main')
    expect(packageForTestFile('extensions/universal/todo/src/a.test.mjs')).toBe('extensions/universal/todo')
    expect(packageForTestFile('scripts/__tests__/guard.test.mjs')).toBeNull()
  })
})

describe('junit 收集', () => {
  it('不把 .tmp 中的修改前基线当成当前结果', () => {
    const root = mkdtempSync(join(tmpdir(), 'slow-tests-'))
    tmpRoots.push(root)
    const current = join(root, 'packages/core/test-results/vitest-junit.xml')
    const baseline = join(root, '.tmp/baseline/test-results/vitest-junit.xml')
    for (const file of [current, baseline]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '<testsuite/>')
    }
    expect(findJunitFiles(root, [])).toEqual([current])
  })
})

// ── 耗时预算对账（登记 = scripts/test-budgets.json）──

/** 依据四字段齐备的最小 evidence。 */
function evidenceOf(maxObservedSeconds) {
  return { measuredAt: '2026-11-30', load: 'fixture 负载', source: 'fixture 来源', maxObservedSeconds }
}

/** 最小合法登记：一个包（两档预算）+ 一个公式形态 gate；各用例在其上覆写。 */
function validBudgets() {
  return {
    _meta: { schemaVersion: 1, semantics: { 'packages.<key>': 'fixture 语义' } },
    packages: {
      'packages/a': {
        testSeconds: { plain: 10, coverage: 20 },
        coverageWallSeconds: 30,
        evidence: { plain: evidenceOf(8), coverage: evidenceOf(16), coverageWall: evidenceOf(24) },
      },
    },
    gates: { 'coverage-gate': { overheadWallSeconds: 5, evidence: evidenceOf(4) } },
  }
}

/** 写一份 junit：suites = [[套件名, 秒数], ...]，每套件带 1 条同秒数用例。 */
function writeJunit(root, owner, suites) {
  const file = join(root, owner, 'test-results', 'vitest-junit.xml')
  mkdirSync(dirname(file), { recursive: true })
  const body = suites
    .map(([name, time]) => `<testsuite name="${name}" timestamp="2026-11-30T12:00:00.000Z" hostname="h" tests="1" failures="0" errors="0" skipped="0" time="${time}"><testcase classname="${name}" name="case &gt; a" time="${time}" /></testsuite>`)
    .join('')
  writeFileSync(file, `<?xml version="1.0" encoding="UTF-8" ?><testsuites name="vitest tests" tests="${suites.length}" failures="0" errors="0" time="0">${body}</testsuites>`)
  return file
}

function tmpRepo() {
  const root = mkdtempSync(join(tmpdir(), 'test-budgets-'))
  tmpRoots.push(root)
  return root
}

describe('耗时预算登记校验（validateTestBudgets / loadTestBudgets）', () => {
  it('仓库内登记文件结构合法（登记与校验器同步）', () => {
    const data = JSON.parse(readFileSync(join(REPO_ROOT, TEST_BUDGETS_REL), 'utf8'))
    expect(validateTestBudgets(data)).toEqual([])
    expect(loadTestBudgets(join(REPO_ROOT, TEST_BUDGETS_REL)).status).toBe('ok')
  })

  it('缺 _meta / schemaVersion 不受支持 / 语义说明为空 / 未知顶层键 逐项报错', () => {
    expect(validateTestBudgets({ packages: {} })).toContain('_meta 缺失（schemaVersion 与字段语义说明必须登记）')
    const noVersion = validBudgets()
    noVersion._meta.schemaVersion = 2
    expect(validateTestBudgets(noVersion)[0]).toContain('_meta.schemaVersion 不受支持')
    const noSemantics = validBudgets()
    noSemantics._meta.semantics = {}
    expect(validateTestBudgets(noSemantics)).toContain('_meta.semantics 为空（每个登记字段的语义必须写明）')
    const extra = validBudgets()
    extra.budgets = {}
    expect(validateTestBudgets(extra)).toContain('未知顶层键：budgets')
  })

  it('预算低于观测包络 → 报错（预算须覆盖观测值）', () => {
    const data = validBudgets()
    data.packages['packages/a'].testSeconds.plain = 4
    expect(validateTestBudgets(data)).toContain('packages["packages/a"].evidence.plain: 预算 4s 低于观测包络 8s（预算须覆盖观测值）')
  })

  it('依据四字段缺任一 → 报错', () => {
    for (const field of ['measuredAt', 'load', 'source', 'maxObservedSeconds']) {
      const data = validBudgets()
      delete data.packages['packages/a'].evidence.plain[field]
      const errors = validateTestBudgets(data)
      expect(errors.some((e) => e.includes(`packages["packages/a"].evidence.plain`) && e.includes(field)), field).toBe(true)
    }
    const data = validBudgets()
    data.packages['packages/a'].evidence.plain = undefined
    expect(validateTestBudgets(data)).toContain('packages["packages/a"].evidence.plain: 缺失（每条预算必须带依据：measuredAt / load / source / maxObservedSeconds）')
  })

  it('testSeconds 未知口径 / 包未登记任何预算 / 包与 gate 的未知键 → 报错', () => {
    const data = validBudgets()
    data.packages['packages/a'].testSeconds.slow = 3
    data.packages['packages/b'] = { note: '只有说明没有预算' }
    data.packages['packages/a'].wall = 1
    data.gates['coverage-gate'].budget = 1
    const errors = validateTestBudgets(data)
    expect(errors).toContain('packages["packages/a"].testSeconds: 未知口径 "slow"（合法值 plain | coverage）')
    expect(errors).toContain('packages["packages/b"]: 未登记任何预算（testSeconds 或 coverageWallSeconds 至少一项）')
    expect(errors).toContain('packages["packages/a"]: 未知键 wall')
    expect(errors).toContain('gates["coverage-gate"]: 未知键 budget')
  })

  it('gate 的 wallSeconds 与 overheadWallSeconds 必须且只能登记一个', () => {
    const both = validBudgets()
    both.gates['coverage-gate'].wallSeconds = 9
    expect(validateTestBudgets(both)).toContain('gates["coverage-gate"]: wallSeconds 与 overheadWallSeconds 必须且只能登记一个')
    const neither = validBudgets()
    delete neither.gates['coverage-gate'].overheadWallSeconds
    expect(validateTestBudgets(neither)).toContain('gates["coverage-gate"]: wallSeconds 与 overheadWallSeconds 必须且只能登记一个')
  })

  it('loadTestBudgets：文件不存在 = missing；JSON 损坏 = invalid', () => {
    const root = tmpRepo()
    expect(loadTestBudgets(join(root, 'absent.json'))).toEqual({ status: 'missing' })
    const broken = join(root, 'broken.json')
    writeFileSync(broken, '{ not json')
    const r = loadTestBudgets(broken)
    expect(r.status).toBe('invalid')
    expect(r.errors[0]).toContain('JSON 解析失败')
  })
})

describe('耗时预算对账（judgeTestBudgets / runTestBudgetCheck）', () => {
  it('套件时间总和在预算内 → pass；超预算 → fail 且带最慢套件与用例清单', () => {
    const root = tmpRepo()
    const ok = writeJunit(root, 'packages/a', [['s1', 2], ['s2', 3]])
    const over = writeJunit(root, 'packages/b', [['s1', 4], ['s2', 7]])
    const budgets = validBudgets()
    budgets.packages['packages/b'] = { testSeconds: { plain: 8 }, evidence: { plain: evidenceOf(6) } }
    const r = judgeTestBudgets({ budgets, root, tier: 'plain', junitFiles: [ok, over] })
    const byKey = Object.fromEntries(r.packages.map((p) => [p.key, p]))
    expect(byKey['packages/a']).toMatchObject({ status: 'pass', seconds: 5, budget: 10 })
    expect(byKey['packages/b']).toMatchObject({ status: 'fail', seconds: 11, budget: 8 })
    expect(byKey['packages/b'].top.suites.map((s) => s.name)).toEqual(['s2', 's1'])
    expect(byKey['packages/b'].top.cases[0]).toMatchObject({ classname: 's2', seconds: 7 })
    expect(r.verdict).toBe('fail')
    expect(r.lines.join('\n')).toContain('FAIL  packages/b  11s / 预算 8s')
  })

  it('判定量 = 全部 testsuite time 之和（单条都不慢的包也会超预算）', () => {
    const root = tmpRepo()
    const file = writeJunit(root, 'packages/a', [['s1', 3], ['s2', 3], ['s3', 3], ['s4', 3]])
    const budgets = validBudgets()
    budgets.packages['packages/a'].testSeconds.plain = 11
    budgets.packages['packages/a'].evidence.plain = evidenceOf(9)
    expect(judgeTestBudgets({ budgets, root, tier: 'plain', junitFiles: [file] }).verdict).toBe('fail')
  })

  it('判定量随口径取预算：同一份 junit 在 plain 超预算、在 coverage 预算内', () => {
    const root = tmpRepo()
    const file = writeJunit(root, 'packages/a', [['s1', 15]])
    const budgets = validBudgets()
    expect(judgeTestBudgets({ budgets, root, tier: 'plain', junitFiles: [file] }).verdict).toBe('fail')
    expect(judgeTestBudgets({ budgets, root, tier: 'coverage', junitFiles: [file] }).verdict).toBe('pass')
  })

  it('未登记的包不判定并披露；一项都没判上 → verdict=skip', () => {
    const root = tmpRepo()
    const file = writeJunit(root, 'packages/zzz', [['s1', 99]])
    const r = judgeTestBudgets({ budgets: validBudgets(), root, tier: 'plain', junitFiles: [file] })
    expect(r.packages[0].status).toBe('unregistered')
    expect(r.verdict).toBe('skip')
    expect(r.lines).toEqual(['  未登记 packages/zzz（plain 口径无预算，未判定）'])
  })

  it('freshSinceMs：早于本次运行的 junit 判陈旧，不采信为本次结果', () => {
    const root = tmpRepo()
    const file = writeJunit(root, 'packages/a', [['s1', 99]])
    const stale = judgeTestBudgets({ budgets: validBudgets(), root, tier: 'plain', junitFiles: [file], freshSinceMs: Date.now() + 10_000 })
    expect(stale.packages[0].status).toBe('stale')
    expect(stale.verdict).toBe('skip')
    expect(judgeTestBudgets({ budgets: validBudgets(), root, tier: 'plain', junitFiles: [file], freshSinceMs: 0 }).verdict).toBe('fail')
  })

  it('本次运行未产出 junit → missing；仓库根兜底 config 的登记键为 "."', () => {
    const root = tmpRepo()
    const rootJunit = writeJunit(root, '', [['src/a.test.ts', 1]])
    expect(junitOwnerKey(root, rootJunit)).toBe('.')
    const r = judgeTestBudgets({ budgets: validBudgets(), root, tier: 'plain', junitFiles: [join(root, 'packages/a/test-results/vitest-junit.xml'), rootJunit] })
    expect(r.packages.map((p) => [p.key, p.status])).toEqual([['packages/a', 'missing'], ['.', 'unregistered']])
    expect(r.lines[0]).toContain('缺失   packages/a')
  })

  it('readJunitTimes：套件与用例各带秒数，属性顺序无关', () => {
    const root = tmpRepo()
    const file = join(root, 'x.xml')
    writeFileSync(file, '<testsuites time="9"><testsuite time="2.5" name="s" tests="2"><testcase time="0.5" name="c1"/><testcase name="c2" time="2"/></testsuite></testsuites>')
    expect(readJunitTimes(file)).toEqual({
      suites: [{ name: 's', seconds: 2.5, tests: 2 }],
      cases: [{ classname: '', name: 'c1', seconds: 0.5 }, { classname: '', name: 'c2', seconds: 2 }],
    })
  })

  it('gate 固定预算按墙钟判定；未登记的 gate 披露不判定；缺墙钟不判定', () => {
    const budgets = validBudgets()
    budgets.gates['metrics-gate'] = { wallSeconds: 60, evidence: evidenceOf(40) }
    const r = judgeTestBudgets({ budgets, tier: 'plain', gates: [
      { gate: 'metrics-gate', wallSeconds: 60 },
      { gate: 'pr-pre-merge', wallSeconds: 61 },
      { gate: 'quality-gates' },
      { gate: 'quality-gates', wallSeconds: 500 },
      { gate: 'metrics-gate', wallSeconds: 61 },
      { gate: 'metrics-gate' },
    ] })
    expect(r.gates.slice(4).map((g) => [g.gate, g.status])).toEqual([
      ['metrics-gate', 'fail'],
      ['metrics-gate', 'skip'],
    ])
    expect(r.gates.slice(0, 4).map((g) => [g.gate, g.status])).toEqual([
      ['metrics-gate', 'pass'],
      ['pr-pre-merge', 'unregistered'],
      ['quality-gates', 'unregistered'],
      ['quality-gates', 'unregistered'],
    ])
    expect(r.lines).toContain('  未登记 gate pr-pre-merge（无墙钟预算，未判定）')
    expect(r.verdict).toBe('fail')
  })

  it('gate 公式预算：所跑包未全部登记 → 跳过并给原因；全部登记 → 固定开销 + 各包墙钟预算之和', () => {
    const budgets = validBudgets()
    budgets.packages['packages/b'] = { coverageWallSeconds: 50, evidence: { coverageWall: evidenceOf(40) } }
    const partial = judgeTestBudgets({ budgets, tier: 'coverage', gates: [{ gate: 'coverage-gate', wallSeconds: 999, ranPackages: ['packages/a', 'packages/zzz'] }] })
    expect(partial.gates[0]).toMatchObject({ status: 'skip', reason: '所跑包未全部登记 coverageWallSeconds（缺 packages/zzz），公式形态预算不完整，不判定' })
    expect(partial.verdict).toBe('skip')
    const noPackages = judgeTestBudgets({ budgets, tier: 'coverage', gates: [{ gate: 'coverage-gate', wallSeconds: 999 }] })
    expect(noPackages.gates[0].status).toBe('skip')
    const full = judgeTestBudgets({ budgets, tier: 'coverage', gates: [{ gate: 'coverage-gate', wallSeconds: 85, ranPackages: ['packages/a', 'packages/b'] }] })
    expect(full.gates[0]).toMatchObject({ status: 'pass', budget: 85, shape: 'formula' })
    expect(full.verdict).toBe('pass')
    const over = judgeTestBudgets({ budgets, tier: 'coverage', gates: [{ gate: 'coverage-gate', wallSeconds: 86, ranPackages: ['packages/a', 'packages/b'] }] })
    expect(over.gates[0].status).toBe('fail')
  })

  it('runTestBudgetCheck：登记文件不存在 → skip 带原因；结构非法 → 抛 exitCode 2 的错；未知口径 → 抛错', () => {
    const root = tmpRepo()
    const missing = runTestBudgetCheck({ root, budgetsPath: join(root, 'absent.json') })
    expect(missing).toMatchObject({ verdict: 'skip', packages: [], gates: [] })
    expect(missing.reason).toContain('absent.json 不存在：耗时预算未登记，跳过对账')
    const broken = join(root, 'broken.json')
    writeFileSync(broken, JSON.stringify({ _meta: { schemaVersion: 1, semantics: { a: 'b' } }, packages: { 'packages/a': { testSeconds: { plain: 3 } } } }))
    expect(() => runTestBudgetCheck({ root, budgetsPath: broken })).toThrow(expect.objectContaining({ exitCode: 2 }))
    const good = join(root, 'good.json')
    writeFileSync(good, JSON.stringify(validBudgets()))
    expect(() => runTestBudgetCheck({ root, budgetsPath: good, tier: 'slow' })).toThrow('未知口径 "slow"')
  })
})

describe('耗时预算 CLI（--budgets）', () => {
  it('超预算 exit 1；预算内 exit 0；--json 输出单一 JSON 对象；登记缺失 exit 0 且 verdict=skip', () => {
    const root = tmpRepo()
    const over = writeJunit(root, 'packages/a', [['s1', 40]])
    const reg = join(root, 'budgets.json')
    writeFileSync(reg, JSON.stringify(validBudgets()))
    const run = () => spawnSync(process.execPath, [SCRIPT, '--budgets', reg, '--root', root, '--tier', 'plain', '--junit', over, '--json'], { encoding: 'utf8' })
    const failed = run()
    expect(failed.status).toBe(1)
    expect(JSON.parse(failed.stdout)).toMatchObject({ verdict: 'fail', packages: [{ key: 'packages/a', status: 'fail' }] })
    // 第二次运行落在同一 junit 落点（junit 覆盖式重写）
    writeJunit(root, 'packages/a', [['s1', 2]])
    const passed = run()
    expect(passed.status).toBe(0)
    expect(JSON.parse(passed.stdout).verdict).toBe('pass')
    const absent = spawnSync(process.execPath, [SCRIPT, '--budgets', join(root, 'absent.json')], { encoding: 'utf8' })
    expect(absent.status).toBe(0)
    expect(absent.stdout).toContain('verdict=skip')
    const bad = spawnSync(process.execPath, [SCRIPT, '--budgets', reg, '--wat'], { encoding: 'utf8' })
    expect(bad.status).toBe(2)
  })
})
