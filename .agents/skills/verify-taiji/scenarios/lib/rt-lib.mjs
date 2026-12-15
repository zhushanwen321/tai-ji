/**
 * rt-lib —— realtime-file-refresh 真机剧本（scenarios/rt-*.mjs）共享装配库。
 *
 * 只提供机制原语，不定义业务断言：
 * - 临时 git 仓库（mkdtemp 自建自删；外部写文件 / git 操作全部发生在该仓库，不写工作区）
 * - session 创建 + 侧栏选中 + 文件 tab 打开 + 目录逐级展开（A 通道）
 * - B 通道：协议客户端 file:changed 帧等待与形状读取；renderer ↔ runtime WS 帧计数
 *   （CDP Network.webSocketFrameSent / Received——对已建立的连接同样上报，计数只读不改写）
 *
 * 事实锚（源码核对）：文件 tab 按钮 `button[title="文件"]`（SegmentedTab，无独立 testid，
 * e2e/file-tree.spec.ts 同款）；树行 testid 权威 = docs/testing/02-panels-sidebar.md §3
 * （file-tree-dir-{path} / file-tree-file-{path} / file-tree-error-{path}）；`file.tree.expand`
 * 请求 payload {sessionId, path}、reply `file.tree.expand:result`；`file:changed` 帧 payload
 * {sessionId, changes:[{type,path}], all?, reason?}（shared/file-changed.ts）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { readRegistry, findRegistryEntry, pollUntil } from './fg-bg-lib.mjs'

export class RtLibError extends Error {
  constructor(message, { hint, evidence } = {}) {
    super(message)
    this.name = 'RtLibError'
    this.hint = hint
    this.evidence = evidence
  }
}

/** 在 cwd 跑 git（数组参数，不经 shell；本地操作无墙钟）。 */
export function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim()
}

/**
 * 建临时 git 仓库。
 * @param spec { files: { [relPath]: string }, dirs?: string[] }
 * @returns {{ cwd: string, cleanup(): void }}
 */
export function makeTempRepo(prefix, spec = {}, opts = {}) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  // realpath=false（P7 图片预览）：local-file:// 协议白名单前缀取自 os.tmpdir() 词法形态
  // （macOS /var → /private/var），realpath 后的 cwd 词法不命中前缀；保留词法临时路径
  // 使图片走白名单通道（runtime file.read 侧经 canonicalizePath 归一不受影响）
  const cwd = opts.realpath === false ? raw : fs.realpathSync(raw)
  for (const d of spec.dirs ?? []) fs.mkdirSync(path.join(cwd, d), { recursive: true })
  for (const [rel, content] of Object.entries(spec.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true })
    fs.writeFileSync(path.join(cwd, rel), content)
  }
  git(cwd, ['init', '-q', '-b', 'main'])
  git(cwd, ['add', '-A'])
  git(cwd, ['-c', 'user.name=rt-verify', '-c', 'user.email=rt-verify@local', 'commit', '-qm', 'init'])
  return { cwd, cleanup: () => fs.rmSync(cwd, { recursive: true, force: true }) }
}

/** fs 事件到达 runtime 的实测延迟 11-13ms（fact-check I-01 ⑤）；协议帧等待预算放宽到 30s 是 CDP/WS 调度余量，不是等待窗。 */
export const FRAME_WAIT_MS = 30_000

/**
 * 建 session（协议 RPC）并订阅，返回 { sid, label, created }。
 */
export async function createSession(protocol, { cwd, label }) {
  const created = await protocol.call('session.create', { cwd, label }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new RtLibError('session.create 未返回 session.id', { evidence: { created } })
  await protocol.subscribe(sid)
  return { sid, label, created }
}

/**
 * 侧栏选中 session → 切「文件」tab → 等 file-view-root。
 * @returns { Promise<void> }
 */
export async function openFileTab(ui, label) {
  // 分组模式下项目区可能折叠（agg-error-presentation 实测形态）：先展开默认项目区；行仍不可见
  // （临时 cwd 不落默认项目组）则切平铺模式再找
  const rowSel = `.session-item[aria-label="${label}"]`
  const expanded = await ui.attr('testid=default-project-anchor', 'aria-expanded').catch(() => null)
  if (expanded !== null && expanded !== 'true') await ui.click('testid=default-project-anchor')
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 8_000 })
  } catch {
    await ui.click('testid=session-mode-flat', { timeoutMs: 5_000 })
    await ui.expectVisible(rowSel, { timeoutMs: 20_000 })
  }
  await ui.click(rowSel, { timeoutMs: 30_000 })
  await ui.expectVisible('testid=panel-session-label', { timeoutMs: 30_000 })
  await ui.click('button[title="文件"]', { timeoutMs: 30_000 })
  await ui.expectVisible('testid=file-view-root', { timeoutMs: 30_000 })
}

/** 逐级点击目录行展开（每次点击等该目录的直接子行出现——调用方给一个必出现的子项 testid）。 */
export async function expandDir(ui, dirPath, expectChildTestid) {
  await ui.click(`testid=file-tree-dir-${dirPath}`, { timeoutMs: 15_000 })
  if (expectChildTestid) await ui.expectVisible(`testid=${expectChildTestid}`, { timeoutMs: 15_000 })
}

/**
 * B 通道 WS 帧计数（renderer ↔ runtime 的 WS）：CDP Network 域对页面内已建立的 WS 连接同样上报
 * 帧事件；只读（不改写 / 不延迟——延迟用 routeWebSocket 的剧本另行处理）。
 * @returns {{ cursor(): number, since(i): { sent(type): number, received(type): number, frames: Array }, stop(): void }}
 */
export async function watchWsFrames(page, runtimePort) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const frames = []
  const onSent = (e) => push('sent', e)
  const onReceived = (e) => push('received', e)
  const push = (dir, e) => {
    let msg = null
    try {
      msg = JSON.parse(e.response?.payloadData ?? '')
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
    frames.push({ dir, type: msg.type, id: msg.id, payload: msg.payload ?? {}, at: Date.now() })
  }
  cdp.on('Network.webSocketFrameSent', onSent)
  cdp.on('Network.webSocketFrameReceived', onReceived)
  return {
    cursor: () => frames.length,
    since(i) {
      const slice = frames.slice(i)
      const count = (dir, type) => slice.filter((f) => f.dir === dir && f.type === type)
      return {
        sent: (type) => count('sent', type).length,
        received: (type) => count('received', type).length,
        sentFrames: (type) => count('sent', type),
        receivedFrames: (type) => count('received', type),
      }
    },
    frames,
    stop: async () => {
      cdp.off('Network.webSocketFrameSent', onSent)
      cdp.off('Network.webSocketFrameReceived', onReceived)
      await cdp.detach().catch(() => {})
    },
  }
}

/** 等一帧 file:changed（按 sid 过滤 + 谓词）；返回帧。 */
export function waitFileChanged(protocol, sid, predicate = () => true, since = protocol.events.length) {
  return protocol.waitFor(
    (e) => e.type === 'file:changed' && e.payload?.sessionId === sid && predicate(e.payload),
    { sessionId: sid, since, timeoutMs: FRAME_WAIT_MS },
  )
}

/** 帧 X2 形状检查（trunk 枝借用：每帧必带 sessionId、无 content / text 字段）。 */
export function frameShapeViolations(payload) {
  const bad = []
  if (typeof payload?.sessionId !== 'string' || !payload.sessionId) bad.push('sessionId 缺失')
  if ('content' in (payload ?? {})) bad.push('携带 content 字段')
  if ('text' in (payload ?? {})) bad.push('携带 text 字段')
  if (Array.isArray(payload?.changes)) {
    for (const c of payload.changes) {
      if (typeof c?.path !== 'string') bad.push(`change.path 非字符串: ${JSON.stringify(c)}`)
      if (c && 'content' in c) bad.push(`change 携带 content: ${c.path}`)
    }
  }
  return bad
}

/** 写文件（外部进程语义：node fs 直写 cwd 内）。 */
export function writeFile(cwd, rel, content = `rt ${Date.now()}\n`) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true })
  fs.writeFileSync(path.join(cwd, rel), content)
}

// ── preview 枝（realtime-file-refresh P 系）共用原语 ──

/** 只改 mtime 不改内容（touch 语义；P4② 全量重读触发源）。 */
export function touchFile(cwd, rel) {
  const abs = path.join(cwd, rel)
  const { atime, mtime } = fs.statSync(abs)
  const future = new Date(Math.max(mtime.getTime() + 5_000, Date.now() + 5_000))
  fs.utimesSync(abs, atime, future)
}

/**
 * 点击文件树文件行打开 drawer detail 预览（FileView.onSelectRow：selectFile + drawer.open('detail')）。
 * @param expectContentTestid 内容区出现后的锚点（如 detail-content）
 */
export async function openPreviewByTreeClick(ui, relPath, expectContentTestid = 'detail-content') {
  await ui.click(`testid=file-tree-file-${relPath}`, { timeoutMs: 15_000 })
  await ui.expectVisible(`testid=${expectContentTestid}`, { timeoutMs: 30_000 })
}

/** 等 detail-content 宽度稳定（drawer 开合宽度过渡结束后再量滚动/布局；条件轮询，非产品等待窗）。 */
export async function waitDetailWidthStable(page, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last = -1
  let same = 0
  for (;;) {
    const w = await page.evaluate(() => document.querySelector('[data-testid="detail-content"]')?.getBoundingClientRect().width ?? -1)
    if (w > 0 && Math.abs(w - last) < 0.5) {
      same += 1
      if (same >= 2) return w
    } else {
      same = 0
    }
    last = w
    if (Date.now() >= deadline) throw new Error(`detail-content 宽度未在 ${timeoutMs}ms 内稳定（last=${last}）`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** detail-content 容器滚动到 height 的 fraction 处，返回滚动后 scrollTop。 */
export async function scrollDetailContent(page, fraction) {
  return page.evaluate((f) => {
    const el = document.querySelector('[data-testid="detail-content"]')
    if (!el) throw new Error('detail-content 不在场')
    el.scrollTop = (el.scrollHeight - el.clientHeight) * f
    return el.scrollTop
  }, fraction)
}

/** 读 detail-content 当前 scrollTop。 */
export function readDetailScroll(page) {
  return page.evaluate(() => document.querySelector('[data-testid="detail-content"]')?.scrollTop ?? -1)
}

/** 等 detail-image 内 img 加载完成（naturalWidth > 0），返回当前 src。 */
export async function expectImageLoaded(page, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = await page.evaluate(() => {
      const img = document.querySelector('[data-testid="detail-image"] img')
      if (!img) return null
      return { src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0 }
    })
    if (state?.loaded) return state
    if (Date.now() >= deadline) throw new Error(`detail-image img 未在 ${timeoutMs}ms 内加载完成（state=${JSON.stringify(state)}）`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 触发 renderer 补偿边沿（E17 统一入口的 window focus 监听；事件驱动同步点，非等待窗）。 */
export function dispatchWindowFocus(page) {
  return page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

/** 触发失焦形态（C1：失焦期间外部改动 — 补偿监听只消费 focus / visibility，blur 仅作状态语义标记）。 */
export function dispatchWindowBlur(page) {
  return page.evaluate(() => window.dispatchEvent(new Event('blur')))
}

/** 侧栏切到「会话」tab 并按 label 选中 session（等 panel-session-label 文本 = label 确认切换落定）。 */
export async function openSessionsTabAndSelect(ui, label) {
  await ui.click('button[title="会话"]', { timeoutMs: 15_000 })
  const rowSel = `.session-item[aria-label="${label}"]`
  const expanded = await ui.attr('testid=default-project-anchor', 'aria-expanded').catch(() => null)
  if (expanded !== null && expanded !== 'true') await ui.click('testid=default-project-anchor')
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 8_000 })
  } catch {
    await ui.click('testid=session-mode-flat', { timeoutMs: 5_000 })
    await ui.expectVisible(rowSel, { timeoutMs: 20_000 })
  }
  await ui.click(rowSel, { timeoutMs: 30_000 })
  await ui.expectText('testid=panel-session-label', label, { timeoutMs: 30_000 })
}

/** 侧栏切到「文件」tab 并等文件树根可见（FileView 挂载 = 树面重新可见）。 */
export async function openFileTabOnly(ui) {
  await ui.click('button[title="文件"]', { timeoutMs: 30_000 })
  await ui.expectVisible('testid=file-view-root', { timeoutMs: 30_000 })
}

/** 条件等待 WS 帧视图满足谓词（B 通道计数断言前的事件驱动收敛点；超时抛错带最近帧摘要）。 */
export async function waitForWsFrames(ws, since, predicate, timeoutMs = 30_000, label = 'WS 帧条件') {
  const deadline = Date.now() + timeoutMs
  let view = ws.since(since)
  for (;;) {
    view = ws.since(since)
    if (predicate(view)) return view
    if (Date.now() >= deadline) {
      throw new RtLibError(`${label} 未在 ${timeoutMs}ms 内满足`, {
        evidence: { recent: view.frames.slice(-20).map((f) => `${f.dir}:${f.type}${f.payload?.sessionId ? `(${f.payload.sessionId})` : ''}`) },
      })
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 按 sessionId 过滤 renderer 发出的某类 RPC 帧（B 通道「某分区零重拉」计数）。 */
export function sentFramesForSession(wsView, type, sessionId) {
  return wsView.sentFrames(type).filter((f) => f.payload?.sessionId === sessionId)
}

/** 打开 composer 行首命令浮层并点击指定文本的候选项（slash / skill 路）。 */
export async function pickCommandFromPopover(ui, query, itemText) {
  // 侧栏「文件」tab 的过滤 input 也是 implicit role=textbox；限定 composer 容器内定位
  await ui.type('[data-testid="composer-box"] [role="textbox"]', query, { timeoutMs: 15_000 })
  await ui.click(`.pop-item:has-text("${itemText}")`, { timeoutMs: 15_000 })
}

/** 点击用户气泡里的 skill badge（UserBubble openCommandDoc → drawer doc tab）。 */
export async function clickSkillBadge(ui, skillName) {
  await ui.click(`span[role="button"]:has-text("${skillName}")`, { timeoutMs: 15_000 })
}

/** 等 renderer 发出的 file.read 请求（B 通道，按 payload 过滤）；返回该请求帧。 */
export async function waitFileReadSent(ws, since, predicate, timeoutMs = FRAME_WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hits = ws.since(since).sentFrames('file.read').filter((f) => predicate(f.payload ?? {}))
    if (hits.length > 0) return hits[hits.length - 1]
    if (Date.now() >= deadline) throw new Error(`file.read 请求未在 ${timeoutMs}ms 内出现（since=${since}）`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 收集自 since 起的 file.read:result 回执帧（B 通道；按 path / notModified 过滤由调用方做）。 */
export function fileReadReplies(ws, since) {
  return ws.since(since).receivedFrames('file.read:result')
}

// ── gitpanel 枝（realtime-file-refresh G 系）共用原语 ──

/** git 面板四态 pill 文案（zh / en 双语组；GitPanel pillLabel）。 */
export const GIT_PILL = {
  clean: ['干净', 'Clean'],
  staged: ['已暂存', 'Staged'],
  dirty: ['有改动', 'Dirty'],
  conflict: ['冲突', 'Conflict'],
}

/** 读 git 面板四态 pill 当前文本（无 panel → null）。 */
export function readGitPill(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="drawer-panel"]')
    const span = panel
      ? Array.from(panel.querySelectorAll('span')).find(
          (el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto'),
        )
      : null
    return span ? (span.textContent?.trim() ?? null) : null
  })
}

/** 等 git 面板 pill 落入期望集合（labels: string[]，zh/en 双语组）。 */
export async function waitGitPill(page, labels, timeoutMs = 30_000) {
  await page.waitForFunction(
    (l) => {
      const panel = document.querySelector('[data-testid="drawer-panel"]')
      const span = panel
        ? Array.from(panel.querySelectorAll('span')).find(
            (el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto'),
          )
        : null
      return l.includes(span?.textContent?.trim())
    },
    labels,
    { timeoutMs },
  )
  return readGitPill(page)
}

/**
 * 读 git 面板变更集行（[data-testid="git-file-scroll"] 内 li）：[{ badge, path }]。
 * 行结构：li > span(statusBadge) + span(path) + Button(git-inject-file)；取 li 的直接子 span 前两个。
 */
export function readGitPanelRows(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="git-file-scroll"]')
    if (!scroller) return []
    return Array.from(scroller.querySelectorAll('li')).map((li) => {
      const spans = li.querySelectorAll(':scope > span')
      return { badge: spans[0]?.textContent?.trim() ?? '', path: spans[1]?.textContent?.trim() ?? '' }
    })
  })
}

/** git status --porcelain 逐条解析（不 trim 行首空白，保 XY 双列完整；GIT_OPTIONAL_LOCKS=0 防写 index）。 */
export function porcelainEntries(cwd) {
  const out = execFileSync('git', ['status', '--porcelain'], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => ({ xy: line.slice(0, 2), path: line.slice(3) }))
}

/**
 * porcelain XY → Git 面板徽标字母（runtime git-status-parser xyToGitStatus + GitPanel statusBadge 同口径）。
 * untracked → '?'（面板）/ added → 'A' / deleted → 'D' / renamed → 'R' / unmerged → 'U' / 其余 → 'M'。
 */
export function panelBadgeForXy(xy) {
  const x = xy[0] ?? ' '
  const y = xy[1] ?? ' '
  if (x === 'U' || y === 'U' || (x === 'D' && y === 'D') || (x === 'A' && y === 'A')) return 'U'
  if (x === '?' && y === '?') return '?'
  if (x === 'A') return 'A'
  if (x === 'D' || y === 'D') return 'D'
  if (x === 'R' || x === 'C') return 'R'
  return 'M'
}

/**
 * porcelain XY → 文件树角标 { badge, className }（FileTreeRow gitBadge / gitBadgeClass 同口径；
 * untracked 在树行显示为 A 绿底——与面板的 '?' 不同）。
 */
export function treeBadgeForXy(xy) {
  const x = xy[0] ?? ' '
  const y = xy[1] ?? ' '
  if (x === 'U' || y === 'U' || (x === 'D' && y === 'D') || (x === 'A' && y === 'A')) {
    return { badge: 'U', className: 'bg-danger-soft text-danger' }
  }
  if (x === '?' && y === '?') return { badge: 'A', className: 'bg-success-soft text-success' }
  if (x === 'A') return { badge: 'A', className: 'bg-success-soft text-success' }
  if (x === 'D' || y === 'D') return { badge: 'D', className: 'bg-danger-soft text-danger' }
  if (x === 'R' || x === 'C') return { badge: 'R', className: 'bg-info-soft text-info' }
  return { badge: 'M', className: 'bg-warn-soft text-warn' }
}

/** 等 git 面板行集合与期望一致（[{path, badge}]，顺序无关）。 */
export async function waitGitPanelRows(page, expected, timeoutMs = 30_000) {
  const norm = (rows) => rows.map((r) => `${r.path}:${r.badge}`).sort().join('|')
  const want = norm(expected)
  const deadline = Date.now() + timeoutMs
  let last = []
  for (;;) {
    last = await readGitPanelRows(page)
    if (norm(last) === want) return last
    if (Date.now() >= deadline) {
      throw new RtLibError(`git 面板行未在 ${timeoutMs}ms 内与期望一致`, {
        hint: '核对 git.status reply 与渲染行 badge/path（徽标字母口径 = panelBadgeForXy）',
        evidence: { expected: want, actual: norm(last), rows: last },
      })
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 读文件树某文件行的 git 角标（跳过文件名 span）：{ badge, className } | null。 */
export function readTreeBadge(page, relPath) {
  return page.evaluate((p) => {
    const row = document.querySelector(`[data-testid="file-tree-file-${p}"]`)
    if (!row) return null
    const badge = Array.from(row.querySelectorAll('span')).find(
      (el) => !el.classList.contains('fname') && /^[AMDU]$/.test((el.textContent ?? '').trim()),
    )
    if (!badge) return null
    return { badge: (badge.textContent ?? '').trim(), className: String(badge.className ?? '') }
  }, relPath)
}

/** 打开右抽屉并确保 git tab 激活（抽屉已开则不重复点 toggle；默认 activeTab='git'，显式点 drawer-tab-git 兜底）。 */
export async function openDrawerGitTab(ui, page) {
  const alreadyOpen = await page.locator('[data-testid="drawer-panel"]').isVisible().catch(() => false)
  if (!alreadyOpen) await ui.click('testid=drawer-toggle', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=drawer-panel', { timeoutMs: 15_000 })
  const gitTab = page.locator('[data-testid="drawer-tab-git"]')
  if ((await gitTab.count()) > 0) {
    await gitTab.first().click({ timeout: 5_000 }).catch(() => null)
  }
}

/** 点击 git 面板操作按钮（stage=暂存 / unstage=取消暂存 / commit=提交；zh/en 文本正则）。 */
export async function clickGitPanelButton(page, kind) {
  const map = {
    stage: /^(暂存|Stage)$/,
    unstage: /^(取消暂存|Unstage)$/,
    commit: /^(提交|Commit)$/,
  }
  const btn = page.locator('[data-testid="drawer-panel"] button').filter({ hasText: map[kind] })
  await btn.first().waitFor({ state: 'visible', timeout: 15_000 })
  await btn.first().click({ timeout: 15_000 })
}

/** 填 git 面板 commit message 输入框（[data-testid="drawer-panel"] input）。 */
export async function fillGitCommitMessage(page, text) {
  const input = page.locator('[data-testid="drawer-panel"] input').first()
  await input.waitFor({ state: 'visible', timeout: 15_000 })
  await input.fill(text, { timeout: 15_000 })
}

// ── bashtail 枝（realtime-file-refresh B 系）共用原语 ──

/** 侧栏选中 session（按 label；不切文件 tab —— bashTask 场景只激活 session 渲染 composer 托盘） */
export async function selectSessionByLabel(ui, label) {
  const rowSel = `.session-item[aria-label="${label}"]`
  const expanded = await ui.attr('testid=default-project-anchor', 'aria-expanded').catch(() => null)
  if (expanded !== null && expanded !== 'true') await ui.click('testid=default-project-anchor')
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 8_000 })
  } catch {
    await ui.click('testid=session-mode-flat', { timeoutMs: 5_000 })
    await ui.expectVisible(rowSel, { timeoutMs: 20_000 })
  }
  await ui.click(rowSel, { timeoutMs: 30_000 })
  await ui.expectVisible('testid=panel-session-label', { timeoutMs: 30_000 })
}

/** 打开/展开 composer 托盘 bash 面板（expanded 档 bash 入口优先，fallback aggregated 档聚合入口） */
export async function openTrayBashPanel(ui) {
  try {
    await ui.click('css=[data-testid="tray-builtin-button"][data-kind="bash"]', { timeoutMs: 8_000 })
    return 'builtin'
  } catch {
    await ui.click('testid=tray-aggregate-button', { timeoutMs: 8_000 })
    return 'aggregate'
  }
}

/**
 * 打开运行中任务的 drawer bashTask 详情：托盘面板不在位则先展开 → 点 tray-bash-row →
 * 等 bash-task-detail。命令子串用于选中目标任务行。
 */
export async function openBashTaskDrawer(ui, page, commandIncludes) {
  const detailVisible = await page.locator('[data-testid="bash-task-detail"]').isVisible().catch(() => false)
  if (detailVisible) return
  const panelVisible = await page.locator('[data-testid="tray-native-panel"]').isVisible().catch(() => false)
  if (!panelVisible) await openTrayBashPanel(ui)
  await ui.expectVisible('testid=tray-native-panel', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=tray-bash-row', { timeoutMs: 20_000 })
  if (commandIncludes) await ui.expectText('testid=tray-bash-row', commandIncludes, { timeoutMs: 15_000 })
  await ui.click('testid=tray-bash-row', { timeoutMs: 10_000 })
  await ui.expectVisible('testid=bash-task-detail', { timeoutMs: 15_000 })
}

/** 关闭右抽屉（drawer-close）并等 drawer-panel 消失（aside v-if → 内容组件卸载 → outputUnwatch） */
export async function closeDrawer(ui) {
  await ui.click('testid=drawer-close', { timeoutMs: 10_000 })
  await ui.expectGone('testid=drawer-panel', { timeoutMs: 15_000 })
}

/** 读 bashTask 输出区文本（输出区不在场 → ''） */
export function readBashTaskOutput(page) {
  return page.evaluate(() => document.querySelector('[data-testid="bash-task-output"]')?.innerText ?? '')
}

/** 读 bashTask 时长文本（「已运行 00:37」/「Running for 00:37」） */
export function readBashTaskDuration(page) {
  return page.evaluate(() => document.querySelector('[data-testid="bash-task-meta-duration"]')?.innerText ?? '')
}

/** 时长文本提取 MM:SS / HH:MM:SS → 秒数（无匹配 → null） */
export function parseDurationSeconds(text) {
  const m = /(\d{1,3}):(\d{2})(?::(\d{2}))?/.exec(text ?? '')
  if (!m) return null
  return m[3] !== undefined
    ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    : Number(m[1]) * 60 + Number(m[2])
}

/** 输出文本里出现过的最大 line-N 编号（无匹配 → 0） */
export function maxLineNumber(text) {
  let max = 0
  for (const m of String(text ?? '').matchAll(/line-(\d+)/g)) max = Math.max(max, Number(m[1]))
  return max
}

/** 等 bashTask 输出区文本满足谓词（条件轮询，返回匹配时文本） */
export async function waitBashTaskOutput(page, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  for (;;) {
    last = await readBashTaskOutput(page)
    if (predicate(last)) return last
    if (Date.now() >= deadline) {
      throw new RtLibError(`bash-task-output 未在 ${timeoutMs}ms 内满足谓词`, { evidence: { tail: last.slice(-300) } })
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 协议客户端在 since 之后某类型帧计数（按 sid 过滤） */
export function countSessionFrames(protocol, since, type, sid) {
  return protocol.events
    .slice(since)
    .filter((e) => e.type === type && (sid === undefined || e.payload?.sessionId === sid)).length
}

/** 等 CDP WS 发送方向出现满足谓词的帧（renderer → runtime） */
export async function waitWsSent(ws, since, type, predicate = () => true, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hits = ws.since(since).sentFrames(type).filter((f) => predicate(f.payload ?? {}))
    if (hits.length > 0) return hits[hits.length - 1]
    if (Date.now() >= deadline) {
      throw new RtLibError(`renderer 未在 ${timeoutMs}ms 内发送 ${type}`, { evidence: { recent: ws.since(since).frames.slice(-10).map((f) => `${f.dir}:${f.type}`) } })
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 等特定任务进入终态（读 registry；超时返回 undefined） */
export async function waitTaskTerminal(dataDir, sid, sentinel, timeoutMs = 60_000) {
  return pollUntil(() => {
    const e = findRegistryEntry(readRegistry(dataDir, sid), sentinel)
    return e && e.state !== 'running' && e.state !== 'killing' ? e : undefined
  }, { timeoutMs, intervalMs: 300 })
}

/** 读任务输出文件行数（不存在 → 0） */
export function outputLineCount(entry) {
  try {
    return fs.readFileSync(entry.outputFile, 'utf8').split('\n').filter((l) => l.length > 0).length
  } catch {
    return 0
  }
}

/** 等输出文件行数达到 minLines（条件轮询；文件丢失超时返回 0） */
export async function waitOutputLines(entry, minLines, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const n = outputLineCount(entry)
    if (n >= minLines) return n
    if (Date.now() >= deadline) return n
    await new Promise((r) => setTimeout(r, 100))
  }
}

// ── runtime 日志探针（订阅表生命周期旁证：B3）──

/** 读 <dataDir>/logs/runtime-*.log 尾部（各文件末 512KB，避免长会话整文件读开销） */
export function readRuntimeLogText(dataDir) {
  const logsDir = path.join(dataDir, 'logs')
  if (!fs.existsSync(logsDir)) return ''
  const files = fs.readdirSync(logsDir).filter((f) => /^runtime-.*\.log$/.test(f)).sort()
  const chunks = []
  for (const f of files) {
    const abs = path.join(logsDir, f)
    try {
      const size = fs.statSync(abs).size
      const start = Math.max(0, size - 512 * 1024)
      const fd = fs.openSync(abs, 'r')
      try {
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        chunks.push(buf.toString('utf8'))
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      /* 轮转窗口读失败：跳过 */
    }
  }
  return chunks.join('\n')
}

/** 条件等 runtime 日志满足谓词（predicate 返回真值即返回之） */
export async function waitRuntimeLog(dataDir, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = readRuntimeLogText(dataDir)
    const hit = predicate(text)
    if (hit) return hit
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 200))
  }
}

/** runtime 日志中某 (sid, taskId) 的最后一条输出订阅行（无 → null） */
export function lastOutputWatchLogLine(logText, sid, taskId) {
  const lines = String(logText ?? '')
    .split('\n')
    .filter((l) => l.includes('outputWatch') || l.includes('outputUnwatch'))
    .filter((l) => l.includes(`sid=${sid}`) && l.includes(`taskId=${taskId}`))
  return lines.length > 0 ? lines[lines.length - 1] : null
}
