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
export function makeTempRepo(prefix, spec = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)))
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
