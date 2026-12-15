/**
 * rt-git-status-fail-degraded —— realtime-file-refresh G5（gitpanel 枝）：变更集可见时把临时仓库的
 * `.git` 目录改名（cwd 变非仓库）后外部改文件 → 面板显示 git-unavailable 提示，树仍显示并随外部
 * 新建刷新，无白屏。
 *
 * 通道：A = drawer git tab 错误态（git-unavailable testid）+ 文件树仍可见且出新行；B = file:changed
 * 帧；C = 磁盘事实（.git 已改名 / 新文件落盘）。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, openDrawerGitTab, waitGitPill, GIT_PILL, waitFileChanged,
  frameShapeViolations, writeFile,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-git-status-fail-degraded',
  priority: 'P1',
  title: 'realtime-file-refresh G5：cwd 变非仓库 → 面板显式 git-unavailable 提示，树仍显示并随外部新建刷新',
  covers: ['workspace.drawer', 'workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '变更集可见时 .git 改名（cwd 变非仓库）+ 外部改文件 → 面板显示 git-unavailable（A），无白屏（file-view-root / drawer-panel 仍在）',
    '同帧外部新建文件 → 文件树仍刷新出新行（A/C）；file:changed 帧到达且形状合法（B）',
  ],
  notProvable: ['负缓存内部状态（由 git-unavailable 出现与树照常刷新反证）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-g5', { files: { 'tracked.txt': 'v1\n' } })
  try {
    const protocol = ctx.protocol
    const label = `rt-g5-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'g5.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await openDrawerGitTab(ui, page)
    await waitGitPill(page, GIT_PILL.clean, 30_000)
    await ui.expectVisible('testid=file-tree-file-tracked.txt', { timeoutMs: 30_000 })
    await ev.shot(page, 'g5-before')

    // 把临时仓库的 .git 目录改名（cwd 变非仓库）
    const dotGit = path.join(repo.cwd, '.git')
    const dotGitMoved = path.join(repo.cwd, '.git-renamed')
    fs.renameSync(dotGit, dotGitMoved)
    ev.step({ step: 'g5.dotgit-renamed', channel: 'C', exitCode: 0, stats: { dotGitGone: !fs.existsSync(dotGit), moved: fs.existsSync(dotGitMoved) } })

    // 后外部改文件 + 新建文件（非仓库 cwd 内的普通文件写）
    const evtCursor = protocol.events.length
    writeFile(repo.cwd, 'tracked.txt', 'v2\n')
    writeFile(repo.cwd, 'after-git-gone.txt', 'still-alive\n')
    const frame = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'after-git-gone.txt'), evtCursor)
    ev.assert('B: 非仓库 cwd 内外部写入仍产出 file:changed 帧且形状合法', frameShapeViolations(frame.payload).length === 0, {
      channel: 'B', expected: 'sessionId 在场 / 无 content', actual: { violations: frameShapeViolations(frame.payload), changes: frame.payload.changes },
    })

    // A：面板显示错误 / 不可用提示（git-unavailable），无白屏
    await ui.expectVisible('testid=git-unavailable', { timeoutMs: 30_000 })
    const unavailableText = await ui.text('testid=git-unavailable')
    ev.assert('A: git 面板显示 git-unavailable 错误 / 不可用提示', unavailableText.length > 0, {
      channel: 'A', expected: 'git-unavailable 可见且含文案', actual: unavailableText.slice(0, 120),
    })

    // A/C：树仍显示并随外部新建刷新
    await ui.expectVisible('testid=file-tree-file-after-git-gone.txt', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-file-tracked.txt', { timeoutMs: 10_000 })
    await ui.expectVisible('testid=file-view-root', { timeoutMs: 10_000 })
    await ui.expectVisible('testid=drawer-panel', { timeoutMs: 10_000 })
    ev.assert('A: 白屏防护——文件树根与 drawer 面板仍在场，tree 已刷新出新行 after-git-gone.txt', true, {
      channel: 'A', expected: 'file-view-root + drawer-panel + 新行可见', actual: '可见',
    })
    await ev.shot(page, 'g5-after')

    // C：磁盘事实
    ev.assert('C: .git 已改名（.git 不存在、.git-renamed 在场）且新文件已落盘', !fs.existsSync(dotGit) && fs.existsSync(dotGitMoved) && fs.existsSync(path.join(repo.cwd, 'after-git-gone.txt')), {
      channel: 'C', expected: '.git gone / .git-renamed exists / after-git-gone.txt exists', actual: fs.readdirSync(repo.cwd).sort(),
    })
  } finally {
    repo.cleanup()
  }
  log('g5: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
