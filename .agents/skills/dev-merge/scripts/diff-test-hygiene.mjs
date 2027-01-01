#!/usr/bin/env node
/**
 * diff-test-hygiene.mjs —— dev-merge 机器门内的「分支增量测试质量静态检查」。
 *
 * 为什么独立于 pre-commit：
 * - pre-commit 按 staged  diff 扫（提交后工作区干净时 git diff HEAD 为空），本检查按
 *   `<merge-base>...HEAD` 分支三点 diff 扫已提交代码，合并前最后一道对账。
 * - 只查确定性高、误报近零的增量形态，不堆弱断言比例门（存量弱断言多，全量硬门必误伤）：
 *     1. weak-assertions：被 diff 触及的 it()/test() 块内，expect 终态 matcher 全部命中
 *        弱断言黑名单（toBeDefined/toBeTruthy/toBeFalsy/无参 toHaveBeenCalled/length>0 比较
 *        /裸 expect 无 matcher）。DOM .exists()、具体值 toBe/toEqual、断言抛错 rejects 等
 *        任一强断言在场即放行；零 expect 块不硬判（可能是共享断言 helper）。
 *     2. duplicate-it-title：同一 describe 路径下同名字符串标题的 it()/test() 重复
 *        （机械合并最常见残留，vitest 不报错；至少一侧被本次 diff 触及才判红）。
 *     3. child-process-ungated：新增 diff 行在测试文件中调用 exec()/execSync()（现有
 *        .githooks/check-test-extremes.mjs X1 未覆盖 exec/execSync），且文件无集成门控
 *        信号与 @real-impl 注解。
 *   WARN（不阻塞）：test-seam-export —— 非测试 src 文件新增 `*ForTest` / `__*` 导出符号
 *   （test-quality 写前四问#4 测试专用缝隙提醒，交主 agent / pro reviewer 复核必要性）。
 *
 * 用法：
 *   node diff-test-hygiene.mjs --repo <worktree 根> --base <目标 dev 分支> [--json]
 *   node diff-test-hygiene.mjs --selftest --repo <worktree 根>
 * 退出码：0 = pass（warnings 允许）/ selftest 通过；1 = 有 fail 级 findings；2 = 工具/用法错误。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const WEAK_SIMPLE_MATCHERS = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy'])
const TEST_PATH_RE = /(^|\/)(__tests__|tests)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/
const TS_FILE_RE = /\.[cm]?tsx?$/

function parseArgs(argv) {
  const out = { repo: process.cwd(), base: null, json: false, selftest: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--repo') out.repo = argv[++i]
    else if (a === '--base') out.base = argv[++i]
    else if (a === '--json') out.json = true
    else if (a === '--selftest') out.selftest = true
    else throw new Error(`未知参数: ${a}`)
  }
  if (!out.selftest && !out.base) throw new Error('缺少必填参数 --base <目标 dev 分支/ref>')
  return out
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/** 从 git diff -U0 文本解析新增行号集合（1-based）。 */
export function parseAddedLines(diffText) {
  const added = new Set()
  for (const line of diffText.split('\n')) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!m) continue
    const start = Number(m[1])
    const count = m[2] === undefined ? 1 : Number(m[2])
    for (let l = start; l < start + count; l++) added.add(l)
  }
  return added
}

function isWeakMatcher(m) {
  if (m === null) return true
  // [HISTORICAL] 2027-01-01：带 .not 的否定 matcher（如 expect(spy).not.toHaveBeenCalled()）
  // 是对「未调用 / 不存在」的精确契约断言（等价 toHaveBeenCalledTimes(0)），不判弱断言；
  // 原规则 outermostMatcher 跳过 .not 未记标志，把负向 spy 断言误伤为无参弱断言。
  if (m.negated) return false
  if (WEAK_SIMPLE_MATCHERS.has(m.name)) return true
  if (m.name === 'toHaveBeenCalled' && m.argCount === 0) return true
  if (m.name === 'toBeGreaterThan' && m.argCount === 1 && m.argText === '0' && m.receiverText.includes('.length')) return true
  return false
}

/** 分析单个测试源文件，返回 { findings, weakBlocks, its }（导出供 --selftest 直接驱动）。 */
export function analyzeTestSource(ts, relPath, text, addedSet) {
  const kind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind)
  const findings = []
  const its = []

  function calleeNameOfExpect(call) {
    return ts.isIdentifier(call.expression) && call.expression.text === 'expect'
  }

  function outermostMatcher(expectCall) {
    let cur = expectCall
    let matcher = null
    let negated = false
    for (;;) {
      const p = cur.parent
      if (!p || !ts.isPropertyAccessExpression(p) || p.expression !== cur) break
      const propName = p.name.text
      const next = p.parent
      if (propName === 'not') {
        negated = true
        cur = p
        continue
      }
      if (next && ts.isCallExpression(next) && next.expression === p) {
        const args = next.arguments
        matcher = {
          name: propName,
          argCount: args.length,
          argText: args.length === 1 ? args[0].getText(sf).trim() : '',
          receiverText: cur.getText(sf),
          negated,
        }
        cur = next
      } else {
        cur = p
      }
    }
    return matcher
  }

  function describeChain(node) {
    const chain = []
    let cur = node.parent
    while (cur) {
      if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression)) {
        const fn = cur.expression.text
        if ((fn === 'describe' || fn === 'context') && cur.arguments[0] && ts.isStringLiteralLike(cur.arguments[0])) {
          chain.unshift(cur.arguments[0].text)
        }
      }
      cur = cur.parent
    }
    return chain.join(' > ')
  }

  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === 'it' || node.expression.text === 'test')) {
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1
      let touched = false
      for (const ln of addedSet) {
        if (ln >= startLine && ln <= endLine) { touched = true; break }
      }
      const arg0 = node.arguments[0]
      const title = arg0 && ts.isStringLiteralLike(arg0) ? arg0.text : null
      const itInfo = { title, chain: describeChain(node), startLine, touched }
      its.push(itInfo)

      if (touched) {
        const expects = []
        const walkInner = (n) => {
          if (ts.isCallExpression(n) && calleeNameOfExpect(n)) expects.push(n)
          ts.forEachChild(n, walkInner)
        }
        node.arguments.slice(1).forEach(walkInner)
        if (expects.length > 0) {
          const allWeak = expects.every((e) => isWeakMatcher(outermostMatcher(e)))
          if (allWeak) {
            findings.push({
              rule: 'weak-assertions',
              file: relPath,
              line: startLine,
              detail: `it('${title ?? '<dynamic>'}') 内 ${expects.length} 个 expect 全为弱断言（toBeDefined/toBeTruthy/toBeFalsy/无参 toHaveBeenCalled 等）——换成具体值/结构断言`,
            })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  // 同 describe 路径同名 it 标题查重（至少一侧被 diff 触及）
  const groups = new Map()
  for (const item of its) {
    if (item.title === null) continue
    const key = `${item.chain} >> ${item.title}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  for (const group of groups.values()) {
    if (group.length < 2 || !group.some((g) => g.touched)) continue
    const touchedLine = group.find((g) => g.touched)?.startLine ?? group[0].startLine
    findings.push({
      rule: 'duplicate-it-title',
      file: relPath,
      line: touchedLine,
      detail: `同名测试标题重复（同一 describe 路径下共 ${group.length} 个「${group[0].title}」）——合并时须合并或区分标题，避免旧标题带新断言假绿`,
    })
  }

  return findings
}

function checkChildProcessExec(relPath, text, addedSet) {
  const lines = text.split('\n')
  const addedText = [...addedSet]
    .filter((ln) => ln >= 1 && ln <= lines.length)
    .map((ln) => lines[ln - 1])
    .join('\n')
  if (!/(?<![\w$.])(execSync|exec)\s*\(/.test(addedText)) return null
  if (!/from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)/.test(text)) return null
  const head = text.slice(0, 800)
  if (head.includes('@real-impl') || text.includes('INTEGRATION_TESTS_ENABLED') || text.includes('.skipIf(')) return null
  return {
    rule: 'child-process-ungated',
    file: relPath,
    line: 1,
    detail: '测试新增 exec()/execSync() 调用但未挂集成门控（@real-impl 或 INTEGRATION_TESTS_ENABLED）——挂 TAIJI_TEST_INTEGRATION 门控，勿让真子进程进默认单测池',
  }
}

export function runHygiene({ ts, repo, base }) {
  const mergeBase = git(repo, ['merge-base', base, 'HEAD']).trim()
  if (!mergeBase) throw new Error(`无法解析 merge-base(${base}, HEAD)`)
  const namesOut = git(repo, ['diff', '--name-only', '--diff-filter=ACMR', `${mergeBase}..HEAD`])
  const files = namesOut.split('\n').map((s) => s.trim()).filter(Boolean)
  const findings = []
  const warnings = []

  for (const rel of files) {
    const abs = join(repo, rel)
    if (!existsSync(abs)) continue
    const text = readFileSync(abs, 'utf8')
    const addedSet = parseAddedLines(git(repo, ['diff', '-U0', '--no-color', `${mergeBase}..HEAD`, '--', rel]))
    if (addedSet.size === 0) continue

    const isTest = TEST_PATH_RE.test(rel) && !rel.startsWith('e2e/')
    if (isTest && TS_FILE_RE.test(rel)) {
      findings.push(...analyzeTestSource(ts, rel, text, addedSet))
      const cp = checkChildProcessExec(rel, text, addedSet)
      if (cp) findings.push(cp)
    }

    const isProdSrc = !isTest && /(^|\/)src\//.test(rel) && TS_FILE_RE.test(rel)
    if (isProdSrc) {
      const lines = text.split('\n')
      for (const ln of addedSet) {
        const line = lines[ln - 1] ?? ''
        const m = /^export\s+(?:async\s+)?(?:function|const|let)\s+([A-Za-z0-9_]+)/.exec(line)
        if (!m) continue
        const name = m[1]
        if (/ForTest$/.test(name) || /^__/.test(name)) {
          warnings.push({
            rule: 'test-seam-export',
            file: rel,
            line: ln,
            detail: `新增疑似测试专用导出 ${name}（test-quality 写前四问#4：确无生产调用方时才需保留，否则优先在真实边界测）`,
          })
        }
      }
    }
  }

  return {
    verdict: findings.length > 0 ? 'fail' : 'pass',
    mergeBase,
    filesChecked: files.length,
    findings,
    warnings,
  }
}

function runSelftest(ts) {
  const results = []
  const assert = (cond, name) => { if (!cond) throw new Error(`selftest FAIL: ${name}`); results.push(name) }

  const srcWeak = `describe('A', () => {
  it('weak', () => { expect(foo).toBeDefined(); expect(bar).toBeTruthy() })
  it('strong-value', () => { expect(foo).toBeDefined(); expect(foo).toBe(42) })
  it('dom-smoke', () => { expect(wrapper.find('.row').exists()).toBe(true) })
  it('count-zero', () => { expect(items.length).toBeGreaterThan(0) })
  it('rejects-strong', () => { await expect(fn()).rejects.toThrow('bad') })
  it('call-strong', () => { expect(fn).toHaveBeenCalledTimes(2) })
  it('bare-call-weak', () => { expect(fn).toHaveBeenCalled() })
  it('neg-call-strong', () => { expect(fn).not.toHaveBeenCalled() })
  it('neg-defined-strong', () => { expect(x).not.toBeDefined() })
})`
  const wFind = analyzeTestSource(ts, 'x.test.ts', srcWeak, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))
  const weakNames = wFind.filter((f) => f.rule === 'weak-assertions').map((f) => f.detail)
  assert(weakNames.length === 3 && weakNames.some((s) => s.includes("it('weak')")) && weakNames.some((s) => s.includes("it('count-zero')")) && weakNames.some((s) => s.includes("it('bare-call-weak')")), '弱断言块精确命中（不误伤强断言/DOM冒烟/调用次数/rejects）')

  // 未触及的存量弱断言不报
  const partial = analyzeTestSource(ts, 'x.test.ts', srcWeak, new Set([4]))
  assert(partial.length === 0, '未触及的存量弱断言不报')

  const srcDup = `describe('A', () => {
  it('same', () => { expect(1).toBe(1) })
  it('same', () => { expect(2).toBe(2) })
})
describe('B', () => {
  it('same', () => { expect(3).toBe(3) })
})`
  const dFind = analyzeTestSource(ts, 'y.test.ts', srcDup, new Set([3]))
  assert(dFind.filter((f) => f.rule === 'duplicate-it-title').length === 1, '同 describe 重名 it 拦、跨 describe 同名放行')

  const cp = checkChildProcessExec('z.test.ts', `import { execSync } from 'node:child_process'\nexecSync('ls')`, new Set([2]))
  assert(cp !== null, 'execSync 未挂门控命中')
  const cpGated = checkChildProcessExec('z.test.ts', `import { execSync } from 'node:child_process'\ndescribe.skipIf(!process.env.INTEGRATION_TESTS_ENABLED)('g', () => { execSync('ls') })`, new Set([3]))
  assert(cpGated === null, 'execSync 挂门控放行')

  const diffLines = parseAddedLines('@@ -10,2 +12,3 @@\n+x\n+y\n+z\n')
  assert(diffLines.has(12) && diffLines.has(14) && diffLines.size === 3, 'diff 新增行号解析')

  console.log(`selftest PASS (${results.length} 项)`)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const requireFromRepo = createRequire(join(resolve(opts.repo), 'package.json'))
  const ts = requireFromRepo('typescript')
  if (opts.selftest) {
    runSelftest(ts)
    return
  }
  let result
  try {
    result = runHygiene({ ts, repo: resolve(opts.repo), base: opts.base })
  } catch (err) {
    console.error(`[diff-test-hygiene] 工具错误: ${err instanceof Error ? err.message : err}`)
    process.exit(2)
  }
  if (opts.json) {
    console.log(JSON.stringify(result))
  } else {
    console.log(`[diff-test-hygiene] verdict=${result.verdict} files=${result.filesChecked} findings=${result.findings.length} warnings=${result.warnings.length}`)
    for (const f of result.findings) console.log(`  FAIL ${f.file}:${f.line} [${f.rule}] ${f.detail}`)
    for (const w of result.warnings) console.log(`  WARN ${w.file}:${w.line} [${w.rule}] ${w.detail}`)
  }
  process.exit(result.verdict === 'fail' ? 1 : 0)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => { console.error(err); process.exit(2) })
}
