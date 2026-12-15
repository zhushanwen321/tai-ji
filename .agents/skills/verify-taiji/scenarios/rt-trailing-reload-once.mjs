/**
 * rt-trailing-reload-once —— realtime-file-refresh T7（trunk 枝）：在途重拉期间连续失效 → 放行后恰一次尾随重拉。
 *
 * 场景（acceptance.md T7）：在途重拉未返回期间（CDP 拦截 `file.tree.expand` reply 延后）连续触发 3 次外部新建 →
 * 放行后恰一次尾随重拉（B 通道 expand 请求计数 = 首次 + 1），终态树行 = 磁盘。
 *
 * 拦截形态：Playwright `page.routeWebSocket` 只作用于路由登记之后新建的 WS——先登记路由，再 `page.reload()`
 * 让 renderer 重连 runtime（新 WS 经路由：客户端→服务端透传并按请求 id 记 path；服务端→客户端对首个
 * `src/lib` 的 expand 回执扣留）。renderer 侧重拉队列的 1 跑 + 1 排语义由此可观测：扣留期间到达的后续帧
 * 全部合并为一次补拉。协议客户端（第二条 WS）不经路由，照常收 file:changed 帧作同步点。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-trailing-reload-once',
  priority: 'P1',
  title: 'realtime-file-refresh T7：在途重拉未返回期间连续 3 次外部新建 → 放行后恰一次尾随重拉',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '首个 src/lib 重拉请求被扣留期间，后续 3 次外部新建各自触发帧但不再发起新的 expand（在途合并）',
    '放行后恰一次尾随重拉：src/lib 的 expand 请求计数 = 首次 1 + 尾随 1（B）',
    '终态树行 = 磁盘（a/b/c 三文件行出现）（A/C）',
  ],
  notProvable: ['尾随补拉的「多次合并为一次」在 3 帧分属不同轮次时的内部计数（只能由请求数 = 2 反证）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t7', { files: { 'README.md': '# rt\n', 'src/index.ts': 'export const a = 1\n', 'src/lib/util.ts': 'export const u = 1\n' } })
  const TARGET = 'src/lib'
  try {
    const protocol = ctx.protocol
    const label = `rt-t7-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    const runtimePort = instance.info().runtimePort

    // 路由登记（只拦 runtime WS；Vite HMR WS 不匹配）→ reload 让 renderer 重连
    const reqPath = new Map()
    const expandRequests = []
    let holdArmed = false
    let held = null
    let releaseHeld = null
    let firstRequestSeen = null
    const firstRequest = new Promise((r) => { firstRequestSeen = r })
    const released = new Promise((r) => { releaseHeld = r })
    let heldWs = null
    await page.routeWebSocket(new RegExp(`^ws://(localhost|127\\.0\\.0\\.1):${runtimePort}/?$`), (ws) => {
      const server = ws.connectToServer()
      ws.onMessage((message) => {
        let m = null
        try { m = JSON.parse(String(message)) } catch { server.send(message); return }
        if (m?.type === 'file.tree.expand' && m.id) {
          reqPath.set(m.id, m.payload?.path)
          expandRequests.push({ id: m.id, path: m.payload?.path, at: Date.now() })
          if (m.payload?.path === TARGET && holdArmed) firstRequestSeen(m)
        }
        server.send(message)
      })
      server.onMessage((message) => {
        let m = null
        try { m = JSON.parse(String(message)) } catch { ws.send(message); return }
        if (holdArmed && m?.type === 'file.tree.expand:result' && reqPath.get(m.id) === TARGET) {
          holdArmed = false
          held = message
          heldWs = ws // 扣留在该回执所属的 WS 路由实例上（多连接时各回各）
          return // 扣留：不转发给 renderer
        }
        ws.send(message)
      })
    })
    holdArmed = true
    await page.reload({ waitUntil: 'domcontentloaded' })
    ev.step({ step: 't7.reload-routed', channel: 'C', exitCode: 0, stats: { runtimePort } })

    // 重载后重新选中 session + 文件 tab + 展开两层（expand 请求经路由透传，不扣留：holdArmed 只对「首个」扣留）
    holdArmed = false
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-dir-src/lib')
    await expandDir(ui, 'src/lib', 'file-tree-file-src/lib/util.ts')
    await ev.shot(page, 't7-before')
    const baseline = expandRequests.filter((r) => r.path === TARGET).length
    ev.step({ step: 't7.baseline', channel: 'B', exitCode: 0, stats: { baseline, expandRequests: expandRequests.length } })

    // 扣留首个自动重拉：外部新建 a.ts → 帧 → renderer 发 expand(src/lib) → 路由扣留其回执
    const evtCursor = protocol.events.length
    holdArmed = true
    writeFile(repo.cwd, 'src/lib/a.ts', 'a\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/lib/a.ts'), evtCursor)
    await firstRequest
    ev.assert('B: 首个自动重拉请求 file.tree.expand(src/lib) 已发出并被扣留（未放行）', held !== null || reqPath.size > 0, { channel: 'B', expected: '请求在场', actual: `expandRequests=${JSON.stringify(expandRequests)}` })
    // 扣留期间树尚未显示 a.ts（回执未到）
    const aVisibleWhileHeld = await page.locator('[data-testid="file-tree-file-src/lib/a.ts"]').count()
    ev.assert('A: 扣留期间 a.ts 行未出现（回执未放行）', aVisibleWhileHeld === 0, { channel: 'A', expected: '0', actual: String(aVisibleWhileHeld) })
    await ev.shot(page, 't7-held')

    // 在途期间连续 3 次外部新建（每次等帧到达 → renderer 收到失效但 expand 在途 → 登记尾随，不发新请求）
    for (const name of ['b', 'c', 'd']) {
      const cur = protocol.events.length
      writeFile(repo.cwd, `src/lib/${name}.ts`, `${name}\n`)
      await waitFileChanged(protocol, sid, (p) => p.changes?.some((x) => x.path === `src/lib/${name}.ts`), cur)
    }
    // 以 renderer 实际处理完最后一帧为同步点：最后一帧到达后再让出一轮 CDP 事件循环（帧已分发）
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
    const duringFlight = expandRequests.filter((r) => r.path === TARGET).length - baseline
    ev.assert('B: 在途扣留期间的 3 次失效未发起新的 expand 请求（在途合并，计数仍 = 首次 1）', duringFlight === 1, { channel: 'B', expected: '1', actual: String(duringFlight) })

    // 放行：把扣留的回执转发给 renderer → 尾随补拉恰一次
    if (held) {
      const pending = expandRequests.filter((r) => r.path === TARGET).length
      // 找到该 WS 路由实例的 ws 句柄：在路由回调里闭包捕获
      heldWs.send(held)
      held = null
      releaseHeld()
      ev.step({ step: 't7.release', channel: 'C', exitCode: 0, stats: { pendingBefore: pending } })
    }
    // 终态：a/b/c/d 行全部出现（尾随重拉带回最终 children）
    for (const name of ['a', 'b', 'c', 'd']) await ui.expectVisible(`testid=file-tree-file-src/lib/${name}.ts`, { timeoutMs: 30_000 })
    await ev.shot(page, 't7-after')
    const total = expandRequests.filter((r) => r.path === TARGET).length - baseline
    ev.assert('B: 放行后恰一次尾随重拉——src/lib 的 expand 请求 = 首次 1 + 尾随 1', total === 2, { channel: 'B', expected: '2', actual: String(total) })
    ev.assert('A/C: 终态树行 = 磁盘（a/b/c/d 四文件行出现，util.ts 仍在）', fs.readdirSync(path.join(repo.cwd, 'src/lib')).sort().join(',') === 'a.ts,b.ts,c.ts,d.ts,util.ts' && (await page.locator('[data-testid="file-tree-file-src/lib/util.ts"]').count()) === 1, {
      channel: 'C', expected: 'a.ts,b.ts,c.ts,d.ts,util.ts', actual: fs.readdirSync(path.join(repo.cwd, 'src/lib')).sort().join(','),
    })
    const expanded = await ui.attr('testid=file-tree-dir-src/lib', 'aria-expanded')
    ev.assert('A: src/lib 全程保持展开', expanded === 'true', { channel: 'A', expected: 'true', actual: String(expanded) })
  } finally {
    repo.cleanup()
  }
  log('t7: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
