/**
 * rt-tree-overlay-refresh —— realtime-file-refresh G2（gitpanel 枝）：文件树行 git 角标随外部改动
 * 自动刷新（外部修改已跟踪文件 + 新建未跟踪文件 → 两行角标 / 颜色与 git status --porcelain 一致，
 * 无需 turn 边界）。
 *
 * 通道：A = 文件树行角标 DOM（字母 + 语义色类）；B = file:changed 帧；C = git status --porcelain。
 */
import {
  makeTempRepo, createSession, openFileTab, writeFile, waitFileChanged, frameShapeViolations,
  porcelainEntries, treeBadgeForXy, readTreeBadge,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-tree-overlay-refresh',
  priority: 'P1',
  title: 'realtime-file-refresh G2：文件树行 git 角标随外部改动自动刷新（角标 / 颜色与 porcelain 一致）',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '外部修改已跟踪文件 + 新建未跟踪文件 → 两行角标字母 / 颜色与 git status --porcelain 一致（无需 turn 边界，A/C）',
    'file:changed 帧到达且形状合法（B）；新文件行出现在树中（顶层根重拉）',
  ],
  notProvable: ['overlay 刷新走哪条 RPC 内部路径（由角标值与 porcelain 对照反证）'],
}

async function waitTreeBadge(page, relPath, expectedBadge, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    last = await readTreeBadge(page, relPath)
    if (last?.badge === expectedBadge) return last
    if (Date.now() >= deadline) {
      throw new Error(`文件树角标未在 ${timeoutMs}ms 内出现（path=${relPath} expected=${expectedBadge} last=${JSON.stringify(last)}）`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-g2', { files: { 'tracked.txt': 'v1\n', 'keep.txt': 'keep\n' } })
  try {
    const protocol = ctx.protocol
    const label = `rt-g2-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'g2.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-file-tracked.txt', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-file-keep.txt', { timeoutMs: 30_000 })
    const beforeBadge = await readTreeBadge(page, 'tracked.txt')
    ev.assert('A: 前态——仓库干净，tracked.txt 行无 git 角标', beforeBadge === null, {
      channel: 'A', expected: 'null', actual: beforeBadge,
    })
    await ev.shot(page, 'g2-before')

    // 外部进程：修改已跟踪文件 + 新建未跟踪文件（无任何对话 turn / session 切换）
    const evtCursor = protocol.events.length
    writeFile(repo.cwd, 'tracked.txt', 'v2\n')
    writeFile(repo.cwd, 'brand-new.txt', 'new\n')
    const frame = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'tracked.txt'), evtCursor)
    ev.assert('B: 外部改动 → file:changed 帧到达且形状合法', frameShapeViolations(frame.payload).length === 0, {
      channel: 'B', expected: 'sessionId 在场 / 无 content', actual: { violations: frameShapeViolations(frame.payload), changes: frame.payload.changes },
    })

    // C：porcelain 真值 → 期望角标（treeBadgeForXy 与 FileTreeRow gitBadge 同口径）
    const porcelain = porcelainEntries(repo.cwd)
    const trackedXy = porcelain.find((e) => e.path === 'tracked.txt')?.xy
    const newXy = porcelain.find((e) => e.path === 'brand-new.txt')?.xy
    const expTracked = treeBadgeForXy(trackedXy ?? '  ')
    const expNew = treeBadgeForXy(newXy ?? '  ')
    ev.assert('C: porcelain 含 M tracked.txt 与 ?? brand-new.txt', trackedXy === ' M' && newXy === '??', {
      channel: 'C', expected: ' M tracked.txt / ?? brand-new.txt', actual: porcelain,
    })

    // A：树行自动出现新文件 + 两行角标/颜色刷新
    await ui.expectVisible('testid=file-tree-file-brand-new.txt', { timeoutMs: 30_000 })
    const gotTracked = await waitTreeBadge(page, 'tracked.txt', expTracked.badge, 30_000)
    const gotNew = await waitTreeBadge(page, 'brand-new.txt', expNew.badge, 30_000)
    const classMatches = (got, exp) => exp.className.split(' ').every((c) => got.className.includes(c))
    ev.assert('A: tracked.txt 行角标 M + warn 色（与 porcelain modified 一致）', gotTracked.badge === expTracked.badge && classMatches(gotTracked, expTracked), {
      channel: 'A', expected: expTracked, actual: gotTracked,
    })
    ev.assert('A: brand-new.txt 行角标 A + success 色（与 porcelain untracked 一致，无需 turn 边界）', gotNew.badge === expNew.badge && classMatches(gotNew, expNew), {
      channel: 'A', expected: expNew, actual: gotNew,
    })
    await ev.shot(page, 'g2-after')
  } finally {
    repo.cleanup()
  }
  log('g2: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
