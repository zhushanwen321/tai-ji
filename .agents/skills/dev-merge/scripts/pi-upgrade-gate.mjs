#!/usr/bin/env node
/**
 * pi-upgrade-gate.mjs —— pi 新版本发现 + taiji 已用 pi API 兼容性纯机器门（dev-merge skill 自包含）。
 *
 * 职责（与 scripts/check-pi-sync.mjs / scripts/check-pi-semantics.mjs 分工）：
 * - check-pi-semantics：实装四包一致 + docs/pi-semantics.json schema/探针/verifiedWith 门禁（升级后跑）。
 * - check-pi-sync：构建期派生锚点跟随（升级提交期跑）。
 * - 本脚本（升级前跑）：发现本地 pi git 仓库是否有更新 tag，若有，机械比对 taiji 已用
 *   @earendil-works/* 包与符号在新 tag 的导出面是否缺失/变更、两版本间 CHANGELOG Breaking
 *   Changes 与已用 API 的交集、docs/pi-semantics.json 的 piAnchor 在新 tag 是否仍可机械定位。
 *   零 LLM、默认离线（不 fetch，用本地已有 tags）；显式 --fetch 才联网。
 *
 * 判定（verdict）：
 *   no-update      本地最新稳定 tag == 当前声明版本（或更旧）
 *   compatible     有新版且：缺失导出 0 + 声明变更 0 + Breaking 命中已用 API 0 + piAnchor 失效 0
 *   review-required 有新版且上述任一项非零（WARN 不阻塞合并，升级前人工复核）
 *   skip-no-repo   未找到可用 pi git 仓库（自动候选全落空；显式 --repo/PI_UPGRADE_REPO
 *                  指向无效路径则报工具错误 exit 2）
 *
 * 用法（cwd 任意，--root 指定 taiji 仓库根）：
 *   node pi-upgrade-gate.mjs [--json] [--out <file>] [--root <taiji-root>] [--repo <pi-git-repo>]
 *        [--from <x.y.z>] [--to <tag>] [--fetch] [--self-test]
 *
 * 仓库解析优先级：--repo 参数 > 环境变量 PI_UPGRADE_REPO > 动态候选（taiji root 的
 * .. / ../.. 下探测 pi-mono-workspace 工作树或 .bare；不写死任何绝对路径）。
 * 候选形态：普通工作树（含 .git 文件/目录）或 bare git dir（含 HEAD/objects/refs）均可。
 *
 * 退出码：0 = 完成分析（任何 verdict）；2 = 用法/工具错误。
 * 自包含：仅 node: 内建模块 + 系统 git；无全局 skill 依赖。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const PI_SCOPE = '@earendil-works/'
// 根 package.json 声明权威 = pi-coding-agent；一致性对账面 = taiji 直接声明/安装的 pi 包全集。
const PI_DECLARED_PACKAGES = ['pi-coding-agent', 'pi-ai', 'pi-agent-core', 'pi-tui']
const RUNTIME_PKG_REL = ['packages', 'runtime', 'package.json']
const SEMANTICS_REL = ['docs', 'pi-semantics.json']
const SCAN_ROOTS = ['packages', 'extensions', 'apps']
const SCAN_SKIP_DIR_NAMES = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'test-results', '.git', '.review',
  '.turbo', '.vite', '__pycache__', '.pnpm-store', 'engines',
])
const SCAN_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx', '.vue'])

// ── 基础工具 ───────────────────────────────────────────────────────────

function parseSemver(v) {
  const m = String(v).trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] ?? null }
}

/** a<b → -1；a=b → 0；a>b → 1。预发布段只用于同版本比较，跨版本按主次补丁定序。 */
function cmpSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1
  }
  return 0
}

function isStableTag(tag) {
  const s = parseSemver(tag)
  return s !== null && s.prerelease === null
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function wordPresent(text, token) {
  if (!token) return false
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(token)}(?![\\w$])`)
  return re.test(text)
}

function stripComments(text) {
  // 行注释要求注释符前是行首或空白，放过字符串里的 https://；块注释整体摘除。
  // 摘除误差只会造成「漏报已用符号」（降级为信息项），不会造成假缺失。
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1')
}

function gitRun(gitDir, args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  // stderr 显式接管（execFileSync 缺省会把子进程 stderr 直通终端，失败探针会污染门禁输出）
  return execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] })
}

// ── pi 仓库发现与解析 ──────────────────────────────────────────────────

/** 把候选路径解析成 git-dir：工作树（.git 文件/目录）或 bare（HEAD+objects+refs）。 */
function resolveGitDir(candidate) {
  const dir = resolve(candidate)
  if (!existsSync(dir)) return null
  const dotGit = join(dir, '.git')
  if (existsSync(dotGit)) {
    const st = statSync(dotGit)
    if (st.isDirectory()) return { gitDir: dotGit, source: dir }
    const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/m)
    if (m) {
      const gd = resolve(dir, m[1])
      if (existsSync(gd)) return { gitDir: gd, source: dir }
    }
    return null
  }
  const isBare = existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects')) && existsSync(join(dir, 'refs'))
  if (isBare) return { gitDir: dir, source: dir }
  return null
}

function probeGitDir(gitDir) {
  try {
    gitRun(gitDir, ['rev-parse', '--verify', 'HEAD'])
    return true
  } catch {
    return false
  }
}

/** 参数 > env > 动态候选。显式指定（参数/env）无效 → 抛错；自动候选全落空 → null（skip-no-repo）。 */
export function resolvePiRepo({ repoArg, repoEnv, root }) {
  if (repoArg || repoEnv) {
    const explicit = resolveGitDir(repoArg ?? repoEnv)
    if (!explicit || !probeGitDir(explicit.gitDir)) {
      throw new Error(`--repo/PI_UPGRADE_REPO 指向无效 git 仓库: ${repoArg ?? repoEnv}（支持工作树或 bare git dir）`)
    }
    return { ...explicit, discovered: false }
  }
  for (const up of ['..', '../..']) {
    const bases = [join(root, up, 'pi-mono-workspace'), join(root, up, 'git-fork', 'pi-mono-workspace')]
    for (const base of bases) {
      for (const cand of [base, join(base, '.bare')]) {
        const r = resolveGitDir(cand)
        if (r && probeGitDir(r.gitDir)) return { ...r, discovered: true }
      }
    }
  }
  return null
}

/** tag 列表（stable + 全量），返回 semver 可解析的稳定 tag，按版本升序。 */
export function listStableTags(gitDir, { fetch = false } = {}) {
  let fetchError = null
  if (fetch) {
    try {
      gitRun(gitDir, ['fetch', '--tags', '--quiet'])
    } catch (e) {
      fetchError = String(e?.message ?? e).split('\n').slice(-3).join('; ')
    }
  }
  const out = gitRun(gitDir, ['tag', '--list', 'v*'])
  const stable = out.split('\n').map((s) => s.trim()).filter((t) => t && isStableTag(t))
  stable.sort((a, b) => cmpSemver(a, b))
  return { stable, fetchError }
}

// ── 当前版本（声明 + 实装一致性）────────────────────────────────────────

/** 根 package.json 声明（devDependencies 优先，pnpm.overrides 兜底）+ node_modules 实装。 */
export function readCurrentVersions(root) {
  const pkgJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const overrides = pkgJson?.pnpm?.overrides ?? {}
  const declared = {}
  const declaredRaw = {}
  for (const pkg of PI_DECLARED_PACKAGES) {
    const name = PI_SCOPE + pkg
    const raw = pkgJson?.devDependencies?.[name] ?? pkgJson?.dependencies?.[name] ?? overrides[name] ?? null
    declaredRaw[pkg] = raw
    const m = raw ? String(raw).match(/(\d+\.\d+\.\d+)/) : null
    declared[pkg] = m ? m[1] : null
  }
  const installed = {}
  const installGaps = []
  for (const pkg of PI_DECLARED_PACKAGES) {
    const file = join(root, 'node_modules', PI_SCOPE, pkg, 'package.json')
    if (!existsSync(file)) {
      if (declared[pkg]) installGaps.push(pkg)
      continue
    }
    try {
      installed[pkg] = JSON.parse(readFileSync(file, 'utf8')).version
    } catch {
      installed[pkg] = null
    }
  }
  const currentVersion = declared['pi-coding-agent']
  const mismatch = PI_DECLARED_PACKAGES
    .filter((p) => declared[p] && installed[p] && declared[p] !== installed[p])
    .map((p) => ({ pkg: p, declared: declared[p], installed: installed[p] }))
  let runtimePin = null
  const runtimePkgFile = join(root, ...RUNTIME_PKG_REL)
  if (existsSync(runtimePkgFile)) {
    try {
      const rp = JSON.parse(readFileSync(runtimePkgFile, 'utf8'))
      runtimePin = (rp.dependencies?.[PI_SCOPE + 'pi-ai'] ?? rp.devDependencies?.[PI_SCOPE + 'pi-ai'] ?? null)?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null
    } catch { /* runtime 包缺失不阻塞版本判定 */ }
  }
  return { currentVersion, declared, declaredRaw, installed, installGaps, mismatch, runtimePin }
}

// ── 已用 API 扫描 ──────────────────────────────────────────────────────

function shouldSkipDir(relDir) {
  const parts = relDir.split(sep)
  if (parts.some((p) => SCAN_SKIP_DIR_NAMES.has(p))) return true
  // apps/ 下的 resources 是构建产物（扩展 bundle、pi 二进制资源），非 taiji 源码
  if (parts[0] === 'apps' && parts.includes('resources')) return true
  return false
}

function collectSourceFiles(root) {
  const files = []
  const walk = (absDir, relDir) => {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name
      const abs = join(absDir, e.name)
      if (e.isDirectory()) {
        if (!shouldSkipDir(rel)) walk(abs, rel)
      } else if (e.isFile() && SCAN_EXTS.has(e.name.match(/\.[^.]+$/)?.[0] ?? '')) {
        files.push(rel)
      }
    }
  }
  for (const r of SCAN_ROOTS) {
    const abs = join(root, r)
    if (existsSync(abs)) walk(abs, r)
  }
  return files
}

/** 拆花括号导入/导出名单：`type X` / `X as Y` / 裸名。返回 [{name, typeOnly, alias}]。 */
export function parseBraceList(inner) {
  const out = []
  for (const partRaw of inner.split(',')) {
    const part = partRaw.trim()
    if (!part) continue
    const m = part.match(/^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/)
    if (!m) continue
    out.push({ name: m[1], alias: m[2] ?? null, typeOnly: /^type\s/.test(part) })
  }
  return out
}

const RE_NAMED_IMPORT = /(?:^|[^\w$.])(?:import|export)\s+(?:type\s+)?(?:(?:default|[\w$]+(?:\s+as\s+[\w$]+)?)\s*,\s*)?(?:type\s+)?\{([^}]*)\}\s*(?:from\s*)?['"]([^'"]+)['"]/g
const RE_BARE_DEFAULT = /(?:^|[^\w$.])import\s+(?:type\s+)?(?:default\s+as\s+[\w$]+|[\w$]+|\*\s+as\s+[\w$]+)\s+from\s*['"]([^'"]+)['"]/g
const RE_DYNAMIC = /(?:import|require)\(\s*['"]([^'"]+)['"]\s*(?:,[^)]*)?\)/g
const RE_SIDE_EFFECT = /(?:^|[^\w$.])import\s*['"]([^'"]+)['"]/g

/** spec → {pkg, subpath}；非 @earendil-works 返回 null。 */
export function splitPiSpec(spec) {
  if (!spec.startsWith(PI_SCOPE)) return null
  const rest = spec.slice(PI_SCOPE.length)
  if (!rest || rest.startsWith('/')) return null
  const slash = rest.indexOf('/')
  if (slash === -1) return { pkg: rest, subpath: '.' }
  return { pkg: rest.slice(0, slash), subpath: rest.slice(slash + 1) }
}

/** 扫描源码 import 面 → [{pkg, subpath, symbols:Set, kindBySymbol:Map, files:Set}]。 */
export function scanUsedApis(root) {
  const files = collectSourceFiles(root)
  const modules = new Map() // key = pkg + '\u0000' + subpath
  const record = (spec, symbols, defaultOnly, file) => {
    const pi = splitPiSpec(spec)
    if (!pi) return
    const key = `${pi.pkg}\u0000${pi.subpath}`
    let rec = modules.get(key)
    if (!rec) {
      rec = { pkg: pi.pkg, subpath: pi.subpath, symbols: new Set(), kindBySymbol: new Map(), files: new Set() }
      modules.set(key, rec)
    }
    rec.files.add(file)
    if (symbols) {
      for (const s of symbols) {
        rec.symbols.add(s.name)
        const prev = rec.kindBySymbol.get(s.name)
        const next = s.typeOnly ? 'type' : 'value'
        rec.kindBySymbol.set(s.name, prev === 'type' && next === 'type' ? 'type' : prev === undefined ? next : 'mixed')
      }
    }
    if (defaultOnly) rec.symbols.add('default')
  }
  for (const rel of files) {
    let text
    try {
      text = readFileSync(join(root, rel), 'utf8')
    } catch {
      continue
    }
    text = stripComments(text)
    for (const m of text.matchAll(RE_NAMED_IMPORT)) {
      const stmt = m[0]
      const isTypeStmt = /(?:^|[^\w$.])(?:import|export)\s+type\s/.test(stmt)
      const syms = parseBraceList(m[1]).map((s) => ({ ...s, typeOnly: s.typeOnly || isTypeStmt }))
      record(m[2], syms, false, rel)
    }
    for (const m of text.matchAll(RE_BARE_DEFAULT)) record(m[1], null, true, rel)
    for (const m of text.matchAll(RE_DYNAMIC)) record(m[1], null, false, rel)
    for (const m of text.matchAll(RE_SIDE_EFFECT)) record(m[1], null, false, rel)
  }
  return [...modules.values()].map((r) => ({ ...r, symbols: [...r.symbols].sort(), files: [...r.files].sort(), kindBySymbol: Object.fromEntries(r.kindBySymbol) }))
}

// ── tag 导出面提取（git show + TS export 解析）─────────────────────────

/** 每 tag 缓存读取器：文件内容缓存 key = tag + '\u0000' + path；reader.gitDir 供 ls-tree 类调用复用。 */
function createTagReader(gitDir, tag) {
  const fileCache = new Map()
  const existsCache = new Map()
  const reader = {
    gitDir,
    tag,
    show(path) {
      const key = `${tag}\u0000${path}`
      if (fileCache.has(key)) return fileCache.get(key)
      let val
      try {
        val = gitRun(gitDir, ['show', `${tag}:${path}`])
      } catch {
        val = null
      }
      fileCache.set(key, val)
      return val
    },
    exists(path) {
      const key = `${tag}\u0000${path}`
      if (existsCache.has(key)) return existsCache.get(key)
      let val
      try {
        execFileSync('git', ['--git-dir', gitDir, 'cat-file', '-e', `${tag}:${path}`], { stdio: 'ignore' })
        val = true
      } catch {
        val = false
      }
      existsCache.set(key, val)
      return val
    },
  }
  return reader
}

/** 解析 tag 的 packages 目录各 package.json → {包名: 包目录}。 */
function pkgDirMap(reader) {
  const map = {}
  let dirs
  try {
    dirs = gitRun(reader.gitDir, ['ls-tree', '--name-only', `${reader.tag}:packages`])
  } catch {
    return map
  }
  for (const d of dirs.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const text = reader.show(`packages/${d}/package.json`)
    if (!text) continue
    try {
      const name = JSON.parse(text).name
      if (typeof name === 'string' && name.startsWith(PI_SCOPE)) map[name.slice(PI_SCOPE.length)] = `packages/${d}`
    } catch { /* 坏 package.json 跳过 */ }
  }
  return map
}

const RE_EXPORT_BRACE = /(?:^|[^\w$.])export\s+(type\s+)?\{([^}]*)\}(?:\s*(?:from|;))/g
const RE_EXPORT_STAR = /(?:^|[^\w$.])export\s*\*\s*(?:as\s+([\w$]+)\s*)?from\s*['"]([^'"]+)['"]/g
const RE_EXPORT_DECL = /(?:^|[^\w$.])export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|const|let|var|class|enum|interface|type)\s+([\w$]+)/g
const RE_EXPORT_DEFAULT = /(?:^|[^\w$.])export\s+default\b/g
const RE_EXPORT_DESTRUCTURE = /(?:^|[^\w$.])export\s+(?:const|let|var)\s*\{([^}]*)\}/g

/**
 * 解析一个 TS 源文件（包内相对路径 srcRel）的导出面。
 * 返回 {exports: Map<name, kind>, stars: [相对目标]}。
 * export * 的递归解析由 collectExportSurface 驱动（visited 防环）。
 */
export function parseExportDeclarations(text) {
  const exports = new Map()
  const stars = []
  const put = (name, kind) => {
    if (!name) return
    const prev = exports.get(name)
    if (!prev) exports.set(name, { kind })
    else if (prev.kind !== kind) exports.set(name, { kind: 'mixed' })
  }
  for (const m of text.matchAll(RE_EXPORT_STAR)) {
    if (m[1]) put(m[1], 'value') // export * as NS
    else stars.push(m[2])
  }
  for (const m of text.matchAll(RE_EXPORT_BRACE)) {
    const stmtType = Boolean(m[1])
    for (const part of parseBraceList(m[2])) {
      const exportedName = part.alias ?? part.name
      put(exportedName, stmtType || part.typeOnly ? 'type' : 'mixed')
    }
  }
  for (const m of text.matchAll(RE_EXPORT_DECL)) put(m[2], m[1] === 'interface' || m[1] === 'type' ? 'type' : 'value')
  for (const m of text.matchAll(RE_EXPORT_DESTRUCTURE)) for (const p of parseBraceList(m[1])) put(p.name, 'value')
  for (const m of text.matchAll(RE_EXPORT_DEFAULT)) put('default', 'value')
  return { exports, stars }
}

/**
 * 把 exports 子路径映射到 src 内 TS 文件：dist/X.js → src/X.ts；支持通配键（./providers/*）。
 * 无 exports 字段的包回退 main/types（pi-tui 形态）。返回 { src, wildcardValue? } 或 null。
 */
export function resolveSubpathSource(pkgJson, subpath) {
  if (!pkgJson || typeof pkgJson !== 'object') return null
  const exportsMap = pkgJson.exports
  const key = subpath === '.' ? '.' : `./${subpath}`
  let target = null
  let wildcardValue = null
  if (exportsMap && typeof exportsMap === 'object') {
    const entry = exportsMap[key] ?? exportsMap[subpath]
    if (entry !== undefined) {
      target = typeof entry === 'string' ? entry : entry?.import ?? entry?.default ?? entry?.types
    } else {
      for (const [k, v] of Object.entries(exportsMap)) {
        if (!k.includes('*')) continue
        const re = new RegExp(`^${escapeRegExp(k).replace(/\\\*/g, '([^/]+)')}$`)
        const m = key.match(re)
        if (m) {
          wildcardValue = m[1]
          target = typeof v === 'string' ? v : v?.import ?? v?.default ?? v?.types
          break
        }
      }
    }
  }
  if (!target) target = pkgJson.main ?? (typeof pkgJson.types === 'string' ? pkgJson.types : null)
  if (typeof target !== 'string') return null
  let rel = target.replace(/^\.\//, '')
  if (rel.includes('*')) rel = rel.replace(/\*/g, wildcardValue ?? subpath)
  const src = rel.startsWith('dist/') ? `src/${rel.slice(5)}` : rel
  const mapped = src.replace(/\.(js|mjs|cjs)$/, (ext) => ({ '.js': '.ts', '.mjs': '.mts', '.cjs': '.cts' })[ext] ?? ext)
  return { src: mapped }
}

/** 在 src 树内解析相对导入目标（./a.ts / ./a.js / ./a / ./a/index）。返回包内相对路径或 null。 */
function resolveRelSrc(fromSrcRel, relSpec) {
  const baseDir = dirname(fromSrcRel)
  const joined = relSpec.startsWith('.') ? `${baseDir}/${relSpec}`.replace(/\\/g, '/') : null
  if (!joined) return null
  const norm = normalizeRel(joined)
  const candidates = [
    norm.endsWith('.ts') ? norm : `${norm}.ts`,
    norm.endsWith('.tsx') ? norm : `${norm}.tsx`,
    `${norm}/index.ts`,
    norm.replace(/\.(js|mjs)$/, '.mts'),
    norm.replace(/\.js$/, '.ts'),
  ]
  return candidates // 依次由调用方按 exists 挑选
}

function normalizeRel(p) {
  const parts = []
  for (const seg of p.split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

/**
 * 收集 (pkgDir, srcEntry) 在某 tag 的完整导出面（递归 export *，visited 防环）。
 * 返回 {surface: Map<name, kind>, unmappedStars: [...]}。
 */
function collectExportSurface(reader, pkgDir, srcEntry) {
  const surface = new Map()
  const unmappedStars = []
  const visited = new Set()
  const visit = (srcRel, depth) => {
    const key = `${reader.tag}\u0000${srcRel}`
    if (visited.has(key)) return
    visited.add(key)
    const text = reader.show(`${pkgDir}/${srcRel}`)
    if (text === null) return
    const { exports, stars } = parseExportDeclarations(text)
    for (const [name, meta] of exports) {
      const prev = surface.get(name)
      if (!prev) surface.set(name, meta.kind)
      else if (prev !== meta.kind) surface.set(name, 'mixed')
    }
    if (depth > 64) return // 防御病态深链；visited 已防环，此上限仅兜底
    for (const star of stars) {
      const cands = resolveRelSrc(srcRel, star)
      let target = null
      for (const c of cands ?? []) {
        if (reader.exists(`${pkgDir}/${c}`)) { target = c; break }
      }
      if (target) visit(target, depth + 1)
      else unmappedStars.push({ from: srcRel, spec: star })
    }
  }
  visit(srcEntry, 0)
  return { surface, unmappedStars }
}

/** 组装：usedModules → 每 (pkg, subpath) 在 from/to 两 tag 的导出面。 */
function buildSurfaces(readerFrom, readerTo, usedModules, dirMapFrom, dirMapTo) {
  const out = new Map() // key pkg\u0000subpath → {pkgDir, srcRel, from:{surface,missing}, to:{...}}
  for (const mod of usedModules) {
    const key = `${mod.pkg}\u0000${mod.subpath}`
    if (out.has(key)) continue
    const pkgDirFrom = dirMapFrom[mod.pkg]
    const pkgDirTo = dirMapTo[mod.pkg]
    if (!pkgDirFrom && !pkgDirTo) {
      out.set(key, { pkg: mod.pkg, subpath: mod.subpath, error: 'tag 中不存在该 pi 包' })
      continue
    }
    const pkgDir = pkgDirTo ?? pkgDirFrom
    const pkgJson = (() => {
      const text = readerTo.show(`${pkgDir}/package.json`) ?? readerFrom.show(`${pkgDir}/package.json`)
      try {
        return text ? JSON.parse(text) : null
      } catch {
        return null
      }
    })()
    const resolved = resolveSubpathSource(pkgJson, mod.subpath)
    if (!resolved) {
      out.set(key, { pkg: mod.pkg, subpath: mod.subpath, error: `exports/main 均映射不到源文件（subpath=${mod.subpath}）` })
      continue
    }
    const srcRel = resolved.src
    const fromExists = readerFrom.exists(`${pkgDir}/${srcRel}`)
    const toExists = readerTo.exists(`${pkgDir}/${srcRel}`)
    const from = fromExists ? collectExportSurface(readerFrom, pkgDir, srcRel) : { surface: new Map(), unmappedStars: [] }
    const to = toExists ? collectExportSurface(readerTo, pkgDir, srcRel) : { surface: new Map(), unmappedStars: [] }
    out.set(key, { pkg: mod.pkg, subpath: mod.subpath, pkgDir, srcRel, moduleMissingAtTo: !toExists, moduleMissingAtFrom: !fromExists, from, to })
  }
  return out
}

// ── CHANGELOG Breaking Changes 解析 ────────────────────────────────────

/**
 * 解析 CHANGELOG 文本中 (fromExclusive, toInclusive] 区间的 Breaking Changes。
 * 返回 [{version, bullets:[...]}]；找不到 Breaking 节的版本不产生条目。
 */
export function parseChangelogBreaking(text, fromExclusive, toInclusive) {
  const out = []
  if (!text) return out
  const lines = text.split('\n')
  let currentVersion = null
  let inBreaking = false
  let current = null
  const flush = () => {
    if (current && current.bullets.length > 0) out.push(current)
    current = null
    inBreaking = false
  }
  for (const line of lines) {
    const h2 = line.match(/^#{1,4}\s*\[?v?(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?\]?\s*[-—]/)
    if (h2 && /^#{1,2}\s/.test(line)) {
      flush()
      currentVersion = h2[1]
      continue
    }
    if (!currentVersion) continue
    if (/^#{2,6}\s/.test(line)) {
      // 任意小节标题：进入/退出 Breaking 节
      inBreaking = /^\s*#{3,}\s*breaking/i.test(line)
      continue
    }
    if (inBreaking && /^[-*]\s+/.test(line.trim()) && current) {
      current.bullets.push(line.trim().replace(/^[-*]\s+/, ''))
    }
    if (!current && inBreaking && /^[-*]\s+/.test(line.trim())) {
      current = { version: currentVersion, bullets: [line.trim().replace(/^[-*]\s+/, '')] }
    }
  }
  flush()
  return out.filter((b) => cmpSemver(b.version, fromExclusive) > 0 && cmpSemver(b.version, toInclusive) <= 0)
}

// ── pi-semantics.json piAnchor 机械定位检查 ────────────────────────────

/** distPath → src 路径（dist/X.js → src/X.ts；dist/X.d.ts → src/X.ts）；非 dist 形态原样返回。 */
function anchorDistToSrc(distPath) {
  if (typeof distPath !== 'string' || !distPath) return null
  if (distPath.startsWith('dist/')) {
    return 'src/' + distPath.slice(5).replace(/\.(d\.mts|d\.cts|d\.ts|mjs|cjs|js)$/, (e) => ({ '.d.ts': '.ts', '.d.mts': '.mts', '.d.cts': '.cts', '.js': '.ts', '.mjs': '.mts', '.cjs': '.cts' })[e] ?? e)
  }
  return distPath
}

/** symbol 描述里的标识符 token（长度 ≥2；中文/短横线选项名只留其中的标识符词）。 */
export function anchorSymbolTokens(symbol) {
  const raw = String(symbol ?? '').match(/[A-Za-z_$][A-Za-z0-9_$]+/g) ?? []
  return [...new Set(raw.filter((t) => t.length >= 2))]
}

/**
 * 逐条检查 piAnchor 在 toTag 的存活。返回 {missing:[], unmapped:[], weak:[], checked:N}。
 * - 文件在新 tag 被删（旧 tag 有）→ missing（reason: src-file-removed）
 * - 文件在新旧 tag 都无 src 对应（build-only 路径）→ unmapped（如实披露，不计缺失）
 * - token 全部不在映射文件 & 全不在该包 src 任意文件 → missing（symbols-not-found）
 * - 部分存活 → missing（symbols-partially-found，列缺失 token）
 * - 不在映射文件但在包内其他文件存活 → weak（登记不判缺失）
 */
function checkAnchors(semantics, readerFrom, readerTo, dirMapFrom, dirMapTo) {
  const missing = []
  const unmapped = []
  const weak = []
  let checked = 0
  if (!Array.isArray(semantics)) return { missing, unmapped, weak, checked }
  const pkgGrepCache = new Map() // tag\u0000pkgDir → 全 src 文本拼接
  const pkgText = (reader, pkgDir) => {
    const key = `${reader.tag}\u0000${pkgDir}`
    if (pkgGrepCache.has(key)) return pkgGrepCache.get(key)
    // 用 git ls-tree 拉该包 src 下全部 .ts 文本拼接（一次调用，避免逐符号 grep）
    let text = ''
    try {
      const files = gitRun(reader.gitDir, ['ls-tree', '-r', '--name-only', `${reader.tag}:${pkgDir}/src`])
      for (const f of files.split('\n').map((s) => s.trim()).filter((s) => s.endsWith('.ts') || s.endsWith('.tsx'))) {
        // ls-tree 子树输出的路径相对该子树，需拼回包内全路径
        const c = reader.show(`${pkgDir}/src/${f}`)
        if (c) text += `\n// ${f}\n${c}`
      }
    } catch { /* src 目录不存在 → 空文本 */ }
    pkgGrepCache.set(key, text)
    return text
  }
  for (const entry of semantics) {
    const id = entry?.id ?? '(缺 id)'
    const anchors = Array.isArray(entry?.piAnchor) ? entry.piAnchor : []
    for (const anchor of anchors) {
      const pkg = anchor?.pkg
      const srcRel = anchorDistToSrc(anchor?.distPath)
      const pkgDir = dirMapTo[pkg] ?? dirMapFrom[pkg]
      if (!pkgDir || !srcRel) {
        unmapped.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: 'pkg 不在 pi mono-repo 或 distPath 无法映射 src' })
        continue
      }
      const atTo = readerTo.exists(`${pkgDir}/${srcRel}`)
      const atFrom = readerFrom.exists(`${pkgDir}/${srcRel}`)
      if (!atTo && !atFrom) {
        unmapped.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: 'src 对应文件在两个 tag 都不存在（build-only 路径，无法机械映射）' })
        continue
      }
      if (!atTo && atFrom) {
        missing.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: 'src-file-removed' })
        continue
      }
      checked++
      const tokens = anchorSymbolTokens(anchor?.symbol)
      if (tokens.length === 0) {
        unmapped.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: 'symbol 无可机械比对的标识符 token' })
        continue
      }
      const fileTextNew = stripComments(readerTo.show(`${pkgDir}/${srcRel}`) ?? '')
      // 基线过滤：只判「旧 tag 映射文件内确实存在的 token」——描述性英文词（setter/falsy/F6 等）
      // 在旧版基线不出现，不参与失效判定，避免中文注记里的普通词造成假阳性
      if (!readerFrom.exists(`${pkgDir}/${srcRel}`)) {
        unmapped.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: '旧 tag 无基线文件，无法机械比对（文件为新增）' })
        continue
      }
      const fileTextOld = stripComments(readerFrom.show(`${pkgDir}/${srcRel}`) ?? '')
      const baselineTokens = tokens.filter((t) => wordPresent(fileTextOld, t))
      if (baselineTokens.length === 0) {
        unmapped.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, reason: 'token 在旧 tag 基线文件均不出现（描述性文本，无法机械比对）', tokens: tokens })
        continue
      }
      const inFile = baselineTokens.filter((t) => wordPresent(fileTextNew, t))
      if (inFile.length === baselineTokens.length) continue // 基线 token 全部存活
      const pkgAllText = stripComments(pkgText(readerTo, pkgDir))
      const inPkg = baselineTokens.filter((t) => wordPresent(pkgAllText, t))
      const gone = baselineTokens.filter((t) => !inPkg.includes(t))
      if (gone.length === 0 && inPkg.length > 0) {
        weak.push({ id, pkg, distPath: anchor?.distPath, symbol: anchor?.symbol, foundElsewhereTokens: inPkg })
        continue
      }
      missing.push({
        id,
        pkg,
        distPath: anchor?.distPath,
        symbol: anchor?.symbol,
        reason: gone.length === baselineTokens.length ? 'symbols-not-found' : 'symbols-partially-found',
        missingTokens: gone,
      })
    }
  }
  return { missing, unmapped, weak, checked }
}

// ── 已用 API × 两版导出面比对 ──────────────────────────────────────────

function diffUsedApis(usedModules, surfaces) {
  const missingUsedExports = []
  const changedUsedDeclarations = []
  const preExistingUnknown = []
  let checkedSymbols = 0
  for (const mod of usedModules) {
    const key = `${mod.pkg}\u0000${mod.subpath}`
    const s = surfaces.get(key)
    if (!s) continue
    if (s.error) {
      preExistingUnknown.push({ pkg: mod.pkg, subpath: mod.subpath, symbols: mod.symbols, reason: s.error, files: mod.files })
      continue
    }
    if (s.moduleMissingAtTo) {
      // 整模块在新 tag 消失：单条模块级缺失，不逐符号展开重复计数
      missingUsedExports.push({ pkg: mod.pkg, subpath: mod.subpath, symbols: mod.symbols, reason: 'module-missing-at-new-tag', files: mod.files })
      continue
    }
    for (const sym of mod.symbols) {
      checkedSymbols++
      const oldKind = s.from.surface.get(sym)
      const newKind = s.to.surface.get(sym)
      if (oldKind === undefined) {
        preExistingUnknown.push({ pkg: mod.pkg, subpath: mod.subpath, symbol: sym, usedKind: mod.kindBySymbol[sym] ?? 'unknown', note: '旧 tag 导出面未见该符号（可能本 gate 解析盲区或历史遗留），只登记不判缺失' })
        continue
      }
      if (newKind === undefined) {
        missingUsedExports.push({ pkg: mod.pkg, subpath: mod.subpath, symbol: sym, usedKind: mod.kindBySymbol[sym] ?? 'unknown', oldKind, reason: 'export-removed' })
        continue
      }
      const definitelyChanged =
        (oldKind === 'value' && newKind === 'type') ||
        (oldKind === 'type' && newKind === 'value' && (mod.kindBySymbol[sym] ?? 'mixed') !== 'type')
      if (definitelyChanged) {
        changedUsedDeclarations.push({ pkg: mod.pkg, subpath: mod.subpath, symbol: sym, oldKind, newKind, usedKind: mod.kindBySymbol[sym] ?? 'unknown' })
      }
    }
  }
  return { missingUsedExports, changedUsedDeclarations, preExistingUnknown, checkedSymbols }
}

/** Breaking bullets 与已用符号求交。 */
function intersectBreaking(usedModules, readerTo, dirMapTo, fromVer, toVer) {
  const out = []
  const byPkg = new Map()
  for (const mod of usedModules) {
    if (!byPkg.has(mod.pkg)) byPkg.set(mod.pkg, new Set())
    for (const s of mod.symbols) byPkg.get(mod.pkg).add(s)
  }
  for (const [pkg, symbols] of byPkg) {
    const pkgDir = dirMapTo[pkg]
    if (!pkgDir) continue
    const text = readerTo.show(`${pkgDir}/CHANGELOG.md`)
    for (const b of parseChangelogBreaking(text, fromVer, toVer)) {
      const matched = [...symbols].filter((s) => b.bullets.some((bullet) => wordPresent(bullet, s)))
      out.push({ pkg, version: b.version, bullets: b.bullets, hitsUsedApi: matched.length > 0, matchedSymbols: matched })
    }
  }
  out.sort((a, b) => cmpSemver(b.version, a.version))
  return out
}

// ── 机械升级命令清单（verdict=compatible 时按序执行）───────────────────

function buildUpgradeChecklist(targetVer) {
  return [
    { step: 1, title: '版本声明 bump', commands: [
      `# 根 package.json devDependencies：@earendil-works/pi-coding-agent / pi-ai / pi-tui → "${targetVer}"（精确版本，禁 caret）`,
      `# packages/runtime/package.json：pi-ai 与 pi-coding-agent 两个 pin → "${targetVer}"`,
      `# extensions/*/*/package.json：pi 依赖 ^ 或精确版本 → 跟随（check-pi-sync S5 对账）`,
    ] },
    { step: 2, title: '构建期派生锚点', commands: [
      `# .github/workflows/build.yml PI_VERSION env → '${targetVer}'`,
      `# scripts/prepare-pi-resources.sh 默认值 PI_VERSION="\${1:-${targetVer}}"`,
      `# packages/shared/src/pi-distribution.ts export const PI_VERSION = '${targetVer}'`,
      `# packages/shared/src/constants.ts KNOWN_PI_API_TYPES（check-pi-sync S6 红时报错会打印期望值）`,
    ] },
    { step: 3, title: '安装与快照再生', commands: [
      'ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install',
      'pnpm gen:builtin-providers',
      'bash scripts/prepare-pi-resources.sh   # 下载新 pi 二进制并自动缓存',
    ] },
    { step: 4, title: '机器门复验', commands: [
      'node scripts/check-pi-sync.mjs',
      'node scripts/check-pi-semantics.mjs   # verifiedWith 过期时按报错输出的探针族重验命令跑探针',
      '# 探针全绿后把 docs/pi-semantics.json 各条目 verifiedWith 批量更新为 "' + targetVer + '"，再复跑上条命令',
    ] },
    { step: 5, title: '回归与提交', commands: [
      'pnpm test   # 全仓默认档单测（unit-default 同口径）',
      `git add -A && git commit -m "chore: upgrade pi to ${targetVer}"   # 独立升级 commit，不夹带业务改动`,
    ] },
  ]
}

// ── 主流程 ─────────────────────────────────────────────────────────────

function usage() {
  console.error('用法: node pi-upgrade-gate.mjs [--json] [--out <file>] [--root <taiji-root>] [--repo <pi-git-repo>] [--from <x.y.z>] [--to <tag>] [--fetch] [--self-test]')
}

function parseArgs(argv) {
  const out = { json: false, out: null, root: null, repo: null, from: null, to: null, fetch: false, selfTest: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--root') out.root = argv[++i]
    else if (a === '--repo') out.repo = argv[++i]
    else if (a === '--from') out.from = argv[++i]
    else if (a === '--to') out.to = argv[++i]
    else if (a === '--fetch') out.fetch = true
    else if (a === '--self-test') out.selfTest = true
    else if (a === '-h' || a === '--help') { usage(); process.exit(0) }
    else throw new Error(`未知参数: ${a}`)
  }
  return out
}

/** 纯分析入口（self-test 复用）：root=taiji 仓库根，gitDir=pi 仓库 git-dir。 */
export function analyzePiUpgrade({ root, gitDir, fromOverride, toOverride, fetch = false }) {
  const versions = readCurrentVersions(root)
  const currentVersion = fromOverride ?? versions.currentVersion
  if (!currentVersion || !/^\d+\.\d+\.\d+/.test(currentVersion)) {
    throw new Error('无法确定当前 pi 版本（根 package.json 缺 @earendil-works/pi-coding-agent 声明）')
  }
  const { stable, fetchError } = listStableTags(gitDir, { fetch })
  const latestTag = toOverride ?? (stable.length > 0 ? stable[stable.length - 1] : null)
  if (!latestTag) throw new Error('pi 仓库无任何稳定 v* tag 可比对')
  const latestVersion = parseSemver(latestTag) ? `${parseSemver(latestTag).major}.${parseSemver(latestTag).minor}.${parseSemver(latestTag).patch}` : latestTag

  const readerFrom = createTagReader(gitDir, `v${currentVersion}`)
  const readerTo = createTagReader(gitDir, latestTag)
  const dirMapFrom = pkgDirMap(readerFrom)
  const dirMapTo = pkgDirMap(readerTo)

  const usedModules = scanUsedApis(root)
  const surfaces = buildSurfaces(readerFrom, readerTo, usedModules, dirMapFrom, dirMapTo)
  const { missingUsedExports, changedUsedDeclarations, preExistingUnknown, checkedSymbols } = diffUsedApis(usedModules, surfaces)
  const breakingChanges = intersectBreaking(usedModules, readerTo, dirMapTo, currentVersion, latestVersion)

  let anchorResult = null
  let semanticsCount = 0
  const semanticsFile = join(root, ...SEMANTICS_REL)
  if (existsSync(semanticsFile)) {
    try {
      const semantics = JSON.parse(readFileSync(semanticsFile, 'utf8'))
      semanticsCount = Array.isArray(semantics) ? semantics.length : 0
      anchorResult = checkAnchors(semantics, readerFrom, readerTo, dirMapFrom, dirMapTo)
    } catch (e) {
      anchorResult = { missing: [], unmapped: [{ reason: `pi-semantics.json 解析失败: ${e.message}` }], weak: [], checked: 0 }
    }
  }

  const isNewVersion = cmpSemver(latestVersion, currentVersion) > 0
  const breakingHits = breakingChanges.filter((b) => b.hitsUsedApi)
  let verdict
  if (!isNewVersion) verdict = 'no-update'
  else if (
    missingUsedExports.length > 0 ||
    changedUsedDeclarations.length > 0 ||
    breakingHits.length > 0 ||
    (anchorResult && anchorResult.missing.length > 0) ||
    versions.mismatch.length > 0
  ) verdict = 'review-required'
  else verdict = 'compatible'

  const usedApiSummary = {}
  for (const mod of usedModules) {
    if (!usedApiSummary[mod.pkg]) usedApiSummary[mod.pkg] = { modules: [], totalSymbols: 0 }
    usedApiSummary[mod.pkg].modules.push({ subpath: mod.subpath, symbols: mod.symbols.length, files: mod.files.length })
    usedApiSummary[mod.pkg].totalSymbols += mod.symbols.length
  }

  const verifiedWithStale = semanticsCount > 0 && isNewVersion
    ? '升级落地后 docs/pi-semantics.json 全部条目 verifiedWith 需重验更新'
    : null

  return {
    schemaVersion: 1,
    gate: 'pi-upgrade',
    currentVersion,
    latestVersion,
    latestTag,
    verdict,
    isNewVersion,
    usedApiSummary,
    missingUsedExports,
    changedUsedDeclarations,
    breakingChanges,
    breakingHits,
    anchorMissing: anchorResult?.missing ?? null,
    anchorUnmapped: anchorResult?.unmapped ?? null,
    anchorWeak: anchorResult?.weak ?? null,
    anchorsChecked: anchorResult?.checked ?? 0,
    details: {
      taijiRoot: root,
      piGitDir: gitDir,
      stableTagsSeen: stable.length,
      declaredVersions: versions.declared,
      installedVersions: versions.installed,
      versionMismatch: versions.mismatch,
      installGaps: versions.installGaps,
      runtimePiAiPin: versions.runtimePin,
      preExistingUnknown,
      checkedSymbols,
      usedModules,
      semanticsEntries: semanticsCount,
      verifiedWithNote: verifiedWithStale,
      fetchError,
      upgradeChecklist: isNewVersion ? buildUpgradeChecklist(latestVersion) : null,
    },
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.selfTest) {
    process.exit(runSelfTest())
  }
  const root = opts.root ? resolve(opts.root) : (gitToplevel(process.cwd()) ?? process.cwd())
  if (!existsSync(join(root, 'package.json'))) {
    console.error(`--root 不是仓库根（缺 package.json）: ${root}`)
    process.exit(2)
  }
  let repo
  try {
    repo = resolvePiRepo({ repoArg: opts.repo, repoEnv: process.env.PI_UPGRADE_REPO ?? '', root })
  } catch (e) {
    console.error(String(e.message ?? e))
    process.exit(2)
  }
  if (!repo) {
    const report = {
      schemaVersion: 1,
      gate: 'pi-upgrade',
      verdict: 'skip-no-repo',
      currentVersion: null,
      latestVersion: null,
      isNewVersion: false,
      details: { reason: '未找到可用 pi git 仓库：--repo/PI_UPGRADE_REPO 未指定，动态候选（root 的 .. 与 ../.. 下 pi-mono-workspace）均未命中；可用 --repo <pi-git-dir 或工作树> 或 export PI_UPGRADE_REPO=<...> 后复跑' },
    }
    emit(report, opts)
    return
  }
  let report
  try {
    report = analyzePiUpgrade({ root, gitDir: repo.gitDir, fromOverride: opts.from, toOverride: opts.to, fetch: opts.fetch })
  } catch (e) {
    console.error(`pi-upgrade 分析失败: ${String(e.message ?? e)}`)
    process.exit(2)
  }
  report.details.repoDiscovered = repo.discovered
  report.details.repoSourcePath = repo.source
  emit(report, opts)
}

function gitToplevel(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch {
    return null
  }
}

function emit(report, opts) {
  const json = JSON.stringify(report, null, 2)
  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true })
    writeFileSync(opts.out, json + '\n', 'utf8')
  }
  const oneLine = `${report.verdict}: current=${report.currentVersion} latest=${report.latestVersion}` +
    ` missing=${report.missingUsedExports?.length ?? 0} changed=${report.changedUsedDeclarations?.length ?? 0}` +
    ` breakingHits=${report.breakingHits?.length ?? 0} anchorMissing=${report.anchorMissing?.length ?? '-'}`
  console.error(`[pi-upgrade-gate] ${oneLine}`)
  if (opts.json) console.log(json)
}

// ── self-test（夹具覆盖 no-update / compatible / 缺失导出 / Breaking 命中 / skip-no-repo）──

function sh(cwd, args) {
  return execFileSync(args[0], args.slice(1), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** 构建夹具 pi 仓库：v1.0.0 → v1.1.0（v1.1.0 删除 bar 导出 + Breaking Changes 提及 bar）。 */
function buildFixturePiRepo(baseDir) {
  const repo = join(baseDir, 'pi-mono-fixture')
  mkdirSync(join(repo, 'packages', 'pi-coding-agent', 'src'), { recursive: true })
  const write = (rel, content) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true })
    writeFileSync(join(repo, rel), content)
  }
  write('packages/pi-coding-agent/package.json', JSON.stringify({
    name: '@earendil-works/pi-coding-agent', version: '1.0.0', type: 'module',
    exports: { '.': { import: './dist/index.js' } },
  }, null, 2))
  write('packages/pi-coding-agent/src/index.ts', [
    'export { foo, bar } from "./core.ts";',
    'export const baz = 1;',
    'export type { Cfg } from "./core.ts";',
    '',
  ].join('\n'))
  write('packages/pi-coding-agent/src/core.ts', [
    'export const foo = 1;',
    'export const bar = 2;',
    'export const phantom_sym = 3;',
    'export interface Cfg { a: number }',
    '',
  ].join('\n'))
  write('packages/pi-coding-agent/CHANGELOG.md', [
    '# Changelog', '', '## [1.0.0] - 2026-01-01', '', '### Added', '- init', '',
  ].join('\n'))
  sh(repo, ['git', 'init', '-b', 'main'])
  sh(repo, ['git', 'config', 'user.email', 'gate@example.invalid'])
  sh(repo, ['git', 'config', 'user.name', 'gate'])
  sh(repo, ['git', 'add', '-A'])
  sh(repo, ['git', 'commit', '-m', 'v1.0.0'])
  sh(repo, ['git', 'tag', 'v1.0.0'])
  write('packages/pi-coding-agent/src/index.ts', [
    'export { foo } from "./core.ts";',
    'export const baz = 1;',
    'export type { Cfg } from "./core.ts";',
    '',
  ].join('\n'))
  write('packages/pi-coding-agent/src/core.ts', [
    'export const foo = 1;',
    'export interface Cfg { a: number }',
    '',
  ].join('\n'))
  write('packages/pi-coding-agent/CHANGELOG.md', [
    '# Changelog', '',
    '## [1.1.0] - 2026-02-01', '',
    '### Breaking Changes',
    '- Removed the `bar` export from the root module.', '',
    '### Changed', '- unrelated change', '',
    '## [1.0.0] - 2026-01-01', '', '### Added', '- init', '',
  ].join('\n'))
  sh(repo, ['git', 'add', '-A'])
  sh(repo, ['git', 'commit', '-m', 'v1.1.0'])
  sh(repo, ['git', 'tag', 'v1.1.0'])
  return repo
}

/** 构建夹具 taiji 根：版本声明、使用代码、可选 pi-semantics.json。 */
function buildFixtureTaijiRoot(baseDir, name, { version, imports, semantics }) {
  const root = join(baseDir, name)
  mkdirSync(join(root, 'packages', 'app', 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'fixture', private: true, devDependencies: { '@earendil-works/pi-coding-agent': version },
  }, null, 2))
  writeFileSync(join(root, 'packages', 'app', 'src', 'index.ts'), imports.join('\n') + '\n')
  if (semantics) {
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'docs', 'pi-semantics.json'), JSON.stringify(semantics, null, 2))
  }
  return root
}

function runSelfTest() {
  const cases = []
  const assert = (cond, label) => cases.push({ ok: Boolean(cond), label })
  const base = mkdtempSync(join(tmpdir(), 'pi-upgrade-gate-selftest-'))
  let exit = 0
  try {
    const repo = buildFixturePiRepo(base)
    const repoGitDir = resolveGitDir(repo)?.gitDir
    assert(repoGitDir !== undefined && repoGitDir !== null, '夹具 repo 可解析 git-dir')

    // 夹具 A：review-required（缺失导出 bar + Breaking 命中 bar + piAnchor 失效）
    const rootA = buildFixtureTaijiRoot(base, 'taijiA', {
      version: '1.0.0',
      imports: [
        "import { foo, bar } from '@earendil-works/pi-coding-agent'",
        "import type { Cfg } from '@earendil-works/pi-coding-agent'",
        'export const use = (c?: Cfg) => [foo, bar, c]',
      ],
      semantics: [
        {
          id: 'PS-01', claim: 'fixture anchor', verifiedWith: '1.0.0',
          piAnchor: [
            { pkg: 'pi-coding-agent', distPath: 'dist/index.js', symbol: 'baz' },
            { pkg: 'pi-coding-agent', distPath: 'dist/core.js', symbol: 'phantom_sym' },
          ],
          guard: { type: 'observe', note: 'fixture' },
        },
      ],
    })
    const a = analyzePiUpgrade({ root: rootA, gitDir: repoGitDir })
    assert(a.verdict === 'review-required', `A verdict=review-required（实际 ${a.verdict}）`)
    assert(a.isNewVersion === true, 'A isNewVersion')
    assert(a.latestVersion === '1.1.0', `A latestVersion=1.1.0（实际 ${a.latestVersion}）`)
    assert(a.missingUsedExports.some((m) => m.symbol === 'bar' && m.reason === 'export-removed'), 'A 缺失导出 bar')
    assert(!a.missingUsedExports.some((m) => m.symbol === 'foo'), 'A foo 未误报缺失')
    assert(a.breakingChanges.some((b) => b.version === '1.1.0' && b.hitsUsedApi && b.matchedSymbols.includes('bar')), 'A Breaking 命中 bar')
    assert(a.breakingChanges.every((b) => b.version !== '1.0.0'), 'A Breaking 不含下界版本（开区间）')
    assert(Array.isArray(a.anchorMissing) && a.anchorMissing.some((m) => m.symbol === 'phantom_sym' && m.id === 'PS-01'), 'A piAnchor phantom_sym 判失效')
    assert(Array.isArray(a.anchorUnmapped) === false || a.anchorUnmapped.length === 0, 'A 无 unmapped 锚')
    assert(a.changedUsedDeclarations.length === 0, 'A 无声明变更误报')

    // 夹具 B：compatible（只用仍存活的 foo/baz/Cfg，无 semantics 文件）
    const rootB = buildFixtureTaijiRoot(base, 'taijiB', {
      version: '1.0.0',
      imports: ["import { foo, baz } from '@earendil-works/pi-coding-agent'"],
    })
    const b = analyzePiUpgrade({ root: rootB, gitDir: repoGitDir })
    assert(b.verdict === 'compatible', `B verdict=compatible（实际 ${b.verdict}）`)
    assert(b.missingUsedExports.length === 0 && b.changedUsedDeclarations.length === 0, 'B 无缺失/变更')
    assert(b.breakingChanges.length > 0 && b.breakingHits.length === 0, 'B Breaking 存在但无命中')
    assert(b.details.upgradeChecklist !== null, 'B 附升级清单')

    // 夹具 C：no-update（声明已等于最新 tag）
    const rootC = buildFixtureTaijiRoot(base, 'taijiC', {
      version: '1.1.0',
      imports: ["import { foo, bar } from '@earendil-works/pi-coding-agent'"],
    })
    const c = analyzePiUpgrade({ root: rootC, gitDir: repoGitDir })
    assert(c.verdict === 'no-update', `C verdict=no-update（实际 ${c.verdict}）`)
    assert(c.isNewVersion === false, 'C isNewVersion=false')

    // 夹具 D：skip-no-repo（repo 指向不存在目录）
    let d = null
    try {
      d = analyzePiUpgrade({ root: rootB, gitDir: join(base, 'no-such-repo') })
    } catch { /* analyzePiUpgrade 直接抛错属预期 */ }
    assert(d === null, 'D 无效 repo 抛错（由 main 映射为工具错误；自动发现落空才 skip-no-repo）')
    const noRepo = resolvePiRepo({ root: base })
    assert(noRepo === null, 'D 自动发现落空返回 null → skip-no-repo')

    // 夹具 E：显式无效 repo → 工具错误
    let eThrew = false
    try {
      resolvePiRepo({ repoArg: join(base, 'not-a-repo'), root: base })
    } catch { eThrew = true }
    assert(eThrew, 'E 显式无效 repo 抛工具错误')

    const failed = cases.filter((c) => !c.ok)
    for (const c of cases) console.error(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.label}`)
    console.error(`[pi-upgrade-gate] self-test: ${cases.length - failed.length}/${cases.length} 通过`)
    if (failed.length > 0) exit = 1
  } catch (err) {
    console.error(`[pi-upgrade-gate] self-test 异常: ${err?.stack ?? err}`)
    exit = 1
  } finally {
    try {
      rmSync(base, { recursive: true, force: true })
    } catch { /* 清理失败不影响判定 */ }
  }
  return exit
}

main().catch((err) => {
  console.error(`[pi-upgrade-gate] 未捕获异常: ${err instanceof Error ? err.stack : err}`)
  process.exit(2)
})
