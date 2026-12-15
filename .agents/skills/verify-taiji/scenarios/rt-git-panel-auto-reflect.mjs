/**
 * rt-git-panel-auto-reflect —— realtime-file-refresh G1（gitpanel 枝）：外部修改 + 新建 + 删除 →
 * git 面板变更集自动反映（与 git status --porcelain 逐条一致，无手动刷新点击）。
 *
 * 通道三角：A = drawer git tab 变更集行（path / badge）；B = 协议客户端 file:changed 帧 +
 * 形状校验；C = 临时仓库 git status --porcelain 逐条对照。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, openDrawerGitTab, readGitPill, waitGitPill, waitGitPanelRows,
  readGitPanelRows, porcelainEntries, panelBadgeForXy, GIT_PILL, waitFileChanged, frameShapeViolations, writeFile,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-git-panel-auto-reflect',
  priority: 'P1',
  title: 'realtime-file-refresh G1：外部修改 + 新建 + 删除 → git 面板变更集自动反映（与 porcelain 逐条一致）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'drawer git tab 可见（前态干净、无变更集行）；外部修改 + 新建 + 删除各一个文件 → 变更集三行自动出现，与 git status --porcelain 逐条一致（A/C）',
    'file:changed 帧到达且形状合法（B）；全程无手动刷新点击（git 面板行由失效边沿自动更新）',
  ],
  notProvable: ['renderer 内部尾随队列的合并轮次（只能由终态行与 porcelain 一致反证）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-g1', {
    files: { 'tracked.txt': 'v1\n', 'to-delete.txt': 'bye\n', 'keep.txt': 'keep\n' },
  })
  try {
    const protocol = ctx.protocol
    const label = `rt-g1-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'g1.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await openDrawerGitTab(ui, page)
    await waitGitPill(page, GIT_PILL.clean, 30_000)
    const initialRows = await readGitPanelRows(page)
    ev.assert('A: 前态——仓库干净，git 面板无变更集行', initialRows.length === 0 && GIT_PILL.clean.includes(await readGitPill(page)), {
      channel: 'A', expected: 'rows=0 / 干净', actual: { rows: initialRows, pill: await readGitPill(page) },
    })
    await ev.shot(page, 'g1-before')

    // 外部进程写 cwd：修改 + 新建 + 删除各一个文件（不点击任何刷新控件）
    const evtCursor = protocol.events.length
    writeFile(repo.cwd, 'tracked.txt', 'v2\n')
    writeFile(repo.cwd, 'created.txt', 'new\n')
    fs.unlinkSync(path.join(repo.cwd, 'to-delete.txt'))
    const frame = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'tracked.txt'), evtCursor)
    ev.assert('B: 外部写入后 file:changed 帧到达且形状合法（必带 sessionId、只带 type / path）', frameShapeViolations(frame.payload).length === 0, {
      channel: 'B', expected: 'sessionId 在场 / 无 content', actual: { violations: frameShapeViolations(frame.payload), changes: frame.payload.changes },
    })

    // C：磁盘真值（porcelain → 面板徽标口径）
    const porcelain = porcelainEntries(repo.cwd)
    const expected = porcelain.map((e) => ({ path: e.path, badge: panelBadgeForXy(e.xy) }))
    ev.assert('C: porcelain 含三处变化（修改 / 新建未跟踪 / 删除）', expected.length === 3
      && expected.some((r) => r.path === 'tracked.txt' && r.badge === 'M')
      && expected.some((r) => r.path === 'created.txt' && r.badge === '?')
      && expected.some((r) => r.path === 'to-delete.txt' && r.badge === 'D'), {
      channel: 'C', expected: '3 行 (M tracked / ? created / D to-delete)', actual: { porcelain, expected },
    })

    // A：变更集自动反映且逐条一致（无手动刷新点击）
    const rows = await waitGitPanelRows(page, expected, 30_000)
    ev.assert('A: git 面板变更集自动反映三处变化且与 porcelain 逐条一致（无手动刷新点击）', rows.length === 3, {
      channel: 'A', expected, actual: rows,
    })
    await ev.shot(page, 'g1-after')
  } finally {
    repo.cleanup()
  }
  log('g1: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
