/**
 * rt-commit-inflight-external-change —— realtime-file-refresh G4（gitpanel 枝，并发风险枝）：
 * 填写 commit message 点提交、git.commit reply 未返回前外部新建文件 → 提交完成后变更集显示该
 * 新文件为未跟踪，且不被误提交（git show --stat 不含）。
 *
 * 拦截形态同 G3：`page.routeWebSocket` 先登记再 reload；扣留 `git.commit` 的回执（renderer
 * pending 期间），外部新建文件后放行。
 */
import {
  makeTempRepo, createSession, openFileTab, openDrawerGitTab, clickGitPanelButton, fillGitCommitMessage,
  waitGitPill, waitGitPanelRows, porcelainEntries, panelBadgeForXy, GIT_PILL, waitFileChanged, writeFile, git,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-commit-inflight-external-change',
  priority: 'P1',
  title: 'realtime-file-refresh G4：commit 在途期间外部新建文件 → 提交后变更集显示未跟踪新文件且未被误提交',
  covers: ['workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 420,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'git.commit 回执被扣留（renderer pending）期间外部新建文件 → 不发起竞争 git.status 请求（0）',
    '放行后提交完成：变更集显示新文件为未跟踪（?），与 porcelain 逐条一致（A/C）',
    'git show --name-only HEAD 不含该新文件（未被误提交），commit 主题 = 填写值（C）',
    'B 通道 git.status 请求计数（放行后）= 操作收尾 1 + 尾随 ≤ 1（1..2）',
  ],
  notProvable: ['runtime 侧 git commit 子进程的真实起止时刻（route 拦的是 renderer 可见的 reply）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-g4', { files: { 'tracked.txt': 'v1\n' } })
  const COMMIT_MSG = 'rt: commit during inflight external change'
  try {
    const protocol = ctx.protocol
    const label = `rt-g4-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'g4.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    const runtimePort = instance.info().runtimePort

    const gitStatusRequests = []
    let commitReqId = null
    let commitSentResolve = null
    const commitSentPromise = new Promise((r) => { commitSentResolve = r })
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
        if (m?.type === 'git.commit') {
          commitReqId = m.id
          commitSentResolve?.()
        }
        server.send(message)
      })
      server.onMessage((message) => {
        let m = null
        try { m = JSON.parse(String(message)) } catch { ws.send(message); return }
        if (holdArmed && commitReqId !== null && m?.id === commitReqId) {
          holdArmed = false
          held = message
          heldWs = ws
          heldResolve?.()
          return // 扣留 git.commit 回执：renderer pending 期间
        }
        ws.send(message)
      })
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    ev.step({ step: 'g4.reload-routed', channel: 'C', exitCode: 0, stats: { runtimePort } })

    await openFileTab(ui, label)
    await openDrawerGitTab(ui, page)
    await waitGitPill(page, GIT_PILL.clean, 30_000)

    // 前置：外部修改已跟踪文件 → 暂存（得到可提交的已暂存改动）
    const evtCursor0 = protocol.events.length
    writeFile(repo.cwd, 'tracked.txt', 'v2\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'tracked.txt'), evtCursor0)
    await waitGitPanelRows(page, [{ path: 'tracked.txt', badge: 'M' }], 30_000)
    await clickGitPanelButton(page, 'stage')
    await waitGitPill(page, GIT_PILL.staged, 30_000)
    await fillGitCommitMessage(page, COMMIT_MSG)
    await ev.shot(page, 'g4-before')

    // 点击提交 → 扣留 git.commit 回执（renderer pending）
    holdArmed = true
    await clickGitPanelButton(page, 'commit')
    await commitSentPromise
    await heldPromise
    const heldAt = gitStatusRequests.length
    ev.assert('B: git.commit 回执被扣留（renderer pending 期间，commit 请求已发出）', held !== null, {
      channel: 'B', expected: 'held reply 在场', actual: { commitReqId, gitStatusCount: heldAt },
    })

    // 在途期间外部新建文件
    const evtCursor1 = protocol.events.length
    writeFile(repo.cwd, 'new-during-commit.txt', 'external\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'new-during-commit.txt'), evtCursor1)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))

    ev.assert('B: 在途扣留期间外部失效到达 → 不发起竞争 git.status 请求（失效登记延后，不丢失）', gitStatusRequests.length === heldAt, {
      channel: 'B', expected: `count=${heldAt}`, actual: `count=${gitStatusRequests.length}`,
    })

    // 放行 commit 回执
    heldWs.send(held)
    held = null

    // C：磁盘真值——commit 成功、新文件未被提交、porcelain 仅剩未跟踪新文件
    const subject = git(repo.cwd, ['log', '-1', '--format=%s'])
    const committedFiles = git(repo.cwd, ['show', '--name-only', '--pretty=format:', 'HEAD']).split('\n').filter(Boolean)
    const porcelain = porcelainEntries(repo.cwd)
    const expected = porcelain.map((e) => ({ path: e.path, badge: panelBadgeForXy(e.xy) }))
    ev.assert('C: commit 成功（主题 = 填写值），git show --name-only HEAD 含 tracked.txt 且不含新文件', subject === COMMIT_MSG && committedFiles.includes('tracked.txt') && !committedFiles.includes('new-during-commit.txt'), {
      channel: 'C', expected: { subject: COMMIT_MSG, committedFiles: ['tracked.txt'] }, actual: { subject, committedFiles },
    })
    ev.assert('C: porcelain 仅含 ?? new-during-commit.txt（新文件为未跟踪）', porcelain.length === 1 && porcelain[0].xy === '??' && porcelain[0].path === 'new-during-commit.txt', {
      channel: 'C', expected: '?? new-during-commit.txt', actual: porcelain,
    })

    // A：提交完成后变更集显示该新文件为未跟踪（?）
    const rows = await waitGitPanelRows(page, expected, 30_000)
    ev.assert('A: 提交完成后变更集显示新文件为未跟踪（?）且与 porcelain 逐条一致', rows.length === 1 && rows[0].path === 'new-during-commit.txt' && rows[0].badge === '?', {
      channel: 'A', expected, actual: rows,
    })
    await ev.shot(page, 'g4-after')

    const sentAfterRelease = gitStatusRequests.length - heldAt
    ev.assert('B: 放行后 git.status 请求计数 = 操作收尾 1 + 尾随 ≤ 1（1..2）', sentAfterRelease >= 1 && sentAfterRelease <= 2, {
      channel: 'B', expected: '1..2', actual: String(sentAfterRelease),
    })
    ev.step({ step: 'g4.counts', channel: 'B', exitCode: 0, stats: { heldAt, total: gitStatusRequests.length, sentAfterRelease } })
  } finally {
    repo.cleanup()
  }
  log('g4: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
