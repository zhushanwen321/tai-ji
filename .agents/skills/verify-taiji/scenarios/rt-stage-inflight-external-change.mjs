/**
 * rt-stage-inflight-external-change —— realtime-file-refresh G3（gitpanel 枝，并发风险枝）：
 * 点击 stage 后、git.stage reply 未返回前（renderer pending 期间）外部修改另一文件 →
 * 操作完成后变更集包含该外部修改（尾随刷新一次，B 通道 git.status 计数 = 操作收尾 + ≤ 1）。
 *
 * 拦截形态：Playwright `page.routeWebSocket` 只对路由登记后新建的 WS 生效——先登记路由，再
 * `page.reload()` 让 renderer 重连 runtime。路由内：客户端→服务端透传并记录 `git.status` 请求
 * 与 `git.stage` 请求 id；服务端→客户端对 `git.stage` 的回执扣留（renderer 侧 `await gitApi.stage`
 * 不返回 = B 通道 pending 期间）。协议客户端（第二条 WS）不经路由，照常收 file:changed 帧。
 */
import {
  makeTempRepo, createSession, openFileTab, openDrawerGitTab, clickGitPanelButton, waitGitPill, waitGitPanelRows,
  porcelainEntries, panelBadgeForXy, GIT_PILL, waitFileChanged, writeFile, git,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-stage-inflight-external-change',
  priority: 'P1',
  title: 'realtime-file-refresh G3：stage 在途期间外部修改 → 操作完成后变更集包含外部修改（尾部刷新 ≤1）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 420,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'git.stage 回执被扣留（renderer pending）期间外部修改另一文件 → 变更集不发起竞争 git.status 请求（0）',
    '放行回执后操作收尾重拉使变更集包含外部修改，且与 git status --porcelain 逐条一致（A/C）',
    'B 通道 git.status 请求计数（放行后）= 操作收尾 1 + 尾随 ≤ 1（1..2）',
  ],
  notProvable: ['runtime 侧 git add 子进程的真实起止时刻（route 拦的是 renderer 可见的 reply）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-g3', { files: { 'base.txt': 'b1\n', 'other.txt': 'o1\n' } })
  try {
    const protocol = ctx.protocol
    const label = `rt-g3-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'g3.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    const runtimePort = instance.info().runtimePort

    const gitStatusRequests = []
    let stageReqId = null
    let stageSentResolve = null
    const stageSentPromise = new Promise((r) => { stageSentResolve = r })
    let holdArmed = false
    let held = null
    let heldWs = null
    let heldResolve = null
    const heldPromise = new Promise((r) => { heldResolve = r })

    await page.routeWebSocket(new RegExp(`^ws://(localhost|127\\.0\\.0\\.1):${runtimePort}/?$`), (ws) => {
      const server = ws.connectToServer()
      ws.onMessage((message) => {
        let m = null
        try { m = JSON.parse(String(message)) } catch { server.send(message); return }
        if (m?.type === 'git.status') gitStatusRequests.push({ id: m.id, at: Date.now() })
        if (m?.type === 'git.stage') {
          stageReqId = m.id
          stageSentResolve?.()
        }
        server.send(message)
      })
      server.onMessage((message) => {
        let m = null
        try { m = JSON.parse(String(message)) } catch { ws.send(message); return }
        if (holdArmed && stageReqId !== null && m?.id === stageReqId) {
          holdArmed = false
          held = message
          heldWs = ws
          heldResolve?.()
          return // 扣留 git.stage 回执：renderer pending 期间
        }
        ws.send(message)
      })
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    ev.step({ step: 'g3.reload-routed', channel: 'C', exitCode: 0, stats: { runtimePort } })

    await openFileTab(ui, label)
    await openDrawerGitTab(ui, page)
    await waitGitPill(page, GIT_PILL.clean, 30_000)

    // 先制造一个未暂存改动（stage 按钮在 unstagedCount=0 时禁用；也给面板一次自动刷新基线）
    const evtCursor0 = protocol.events.length
    writeFile(repo.cwd, 'base.txt', 'b2\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'base.txt'), evtCursor0)
    await waitGitPanelRows(page, [{ path: 'base.txt', badge: 'M' }], 30_000)
    await ev.shot(page, 'g3-before')

    // 点击「暂存」→ 扣留 git.stage 回执（renderer pending）
    holdArmed = true
    await clickGitPanelButton(page, 'stage')
    await stageSentPromise
    await heldPromise
    const heldAt = gitStatusRequests.length
    ev.assert('B: git.stage 回执被扣留（renderer pending 期间，stage 请求已发出）', held !== null, {
      channel: 'B', expected: 'held reply 在场', actual: { stageReqId, gitStatusCount: heldAt },
    })

    // 在途期间外部修改另一文件（file:changed 帧到达）
    const evtCursor1 = protocol.events.length
    writeFile(repo.cwd, 'other.txt', 'o2\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'other.txt'), evtCursor1)
    // 让 renderer 事件循环消费掉该帧（仍处于 stage 在途/pending 期间）
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))

    const noCompeting = gitStatusRequests.length === heldAt
    ev.assert('B: 在途扣留期间外部失效到达 → 不发起竞争 git.status 请求（失效登记延后，不丢失）', noCompeting, {
      channel: 'B', expected: `count=${heldAt}（0 新请求）`, actual: `count=${gitStatusRequests.length}`,
    })

    // 放行被扣留的 stage 回执 → 操作收尾（renderer 收到 ack → 操作收尾重拉 + ≤1 尾随）
    heldWs.send(held)
    held = null

    // C：磁盘真值（base.txt 已暂存 + other.txt 未暂存）
    const porcelain = porcelainEntries(repo.cwd)
    const expected = porcelain.map((e) => ({ path: e.path, badge: panelBadgeForXy(e.xy) }))
    ev.assert('C: porcelain 含 M  base.txt（已暂存）与  M other.txt（未暂存）', porcelain.some((e) => e.xy === 'M ' && e.path === 'base.txt') && porcelain.some((e) => e.xy === ' M' && e.path === 'other.txt'), {
      channel: 'C', expected: 'M  base.txt /  M other.txt', actual: porcelain,
    })
    const stagedFiles = git(repo.cwd, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean)

    // A：操作完成后变更集包含外部修改（无需手动刷新）
    const rows = await waitGitPanelRows(page, expected, 30_000)
    ev.assert('A: 操作完成后变更集包含外部修改 other.txt，与 porcelain 逐条一致', rows.some((r) => r.path === 'other.txt' && r.badge === 'M') && rows.some((r) => r.path === 'base.txt'), {
      channel: 'A', expected, actual: rows,
    })
    ev.assert('C: git diff --cached 含 base.txt（stage 生效）且不含 other.txt（外部改动未被 stage 吞并）', stagedFiles.includes('base.txt') && !stagedFiles.includes('other.txt'), {
      channel: 'C', expected: 'staged=[base.txt]', actual: stagedFiles,
    })
    await ev.shot(page, 'g3-after')

    const sentAfterRelease = gitStatusRequests.length - heldAt
    ev.assert('B: 放行后 git.status 请求计数 = 操作收尾 1 + 尾随 ≤ 1（1..2）', sentAfterRelease >= 1 && sentAfterRelease <= 2, {
      channel: 'B', expected: '1..2', actual: String(sentAfterRelease),
    })
    ev.step({ step: 'g3.counts', channel: 'B', exitCode: 0, stats: { heldAt, total: gitStatusRequests.length, sentAfterRelease } })
  } finally {
    repo.cleanup()
  }
  log('g3: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
