/**
 * rt-focus-compensation —— realtime-file-refresh C1（compensate 枝）：窗口失焦期间外部改文件 →
 * 重新聚焦后树 / 预览 / git 三面与磁盘对照一致（补偿刷新一次）。
 *
 * 场景（acceptance.md C1）：临时仓库展开 docs 并打开 docs/notes.md 预览；触发失焦（window blur
 * 事件）→ 外部新建 docs/new-c1.md + 顶层 untracked-c1.txt + 改写 docs/notes.md → 等 file:changed
 * 自动路径收敛后，重新聚焦（window focus 事件，E17 统一入口消费监听的确定性同步点）→ 断言三面
 * 各重拉恰一次（B 通道 CDP WS 请求计数：file.tree / file.tree.expand(docs) / file.read(notes) /
 * git.status）且 A 通道呈现 = 磁盘：新行出现、展开态保持、detail-content 含新标记行、git 变更集
 * 与 `git status --porcelain` 一致。
 *
 * 边沿驱动形态：dev 实例为后台 showInactive 窗口，无可靠前台 OS 焦点；按 P4 同款以派发
 * window blur / focus 事件驱动消费监听（事件驱动同步点，非等待窗）。失焦期间到达的
 * file:changed 帧被正常消费（acceptance：零帧或帧被忽略均可）——因此聚焦前先等三面自动路径
 * 收敛，再以聚焦后的 RPC 计数证明补偿边沿本身对三面各重拉一次。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, watchWsFrames,
  writeFile, dispatchWindowBlur, dispatchWindowFocus, waitForWsFrames, readTreeBadge,
  porcelainEntries, panelBadgeForXy, waitGitPanelRows,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-focus-compensation',
  priority: 'P1',
  title: 'realtime-file-refresh C1：失焦期间外部改动 → 重新聚焦三面补偿刷新一次且与磁盘一致',
  covers: ['workspace.filetree', 'workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'A：聚焦后树行 docs/new-c1.md 与顶层 untracked-c1.txt 出现、docs 仍 aria-expanded=true；detail-content 含新标记行；git 面板行集合 = porcelain（路径 + 徽标）',
    'B：聚焦后三面各重拉恰一次（file.tree 1 / file.tree.expand(docs) 1 / file.read(notes) 1 带 ifNoneMatch / git.status 1，均按 sessionId 过滤）',
    'C：detail-content 新标记行 / 树行 / git 行与磁盘与 porcelain 对照一致',
  ],
  notProvable: [
    'OS 级真实窗口焦点事件（后台实例 showInactive 无可靠前台焦点；以 window blur / focus 事件驱动消费监听，同 P4 先例）',
  ],
}

async function waitChangesSeen(protocol, sid, since, paths, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  const pending = new Set(paths)
  for (;;) {
    for (const e of protocol.events.slice(since)) {
      if (e.type === 'file:changed' && e.payload?.sessionId === sid) {
        for (const c of e.payload.changes ?? []) pending.delete(c.path)
      }
    }
    if (pending.size === 0) return
    if (Date.now() >= deadline) throw new Error(`file:changed 帧未覆盖路径: ${[...pending].join(', ')}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() >= deadline) throw new Error(`${label} 未在 ${timeoutMs}ms 内满足`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const oldBody = '# rt c1 notes\n\nold line alpha\n'
  const newBody = '# rt c1 notes\n\nold line alpha\nC1-NEW-MARKER line\n'
  const repo = makeTempRepo('rt-c1', {
    files: { 'README.md': '# rt\n', 'docs/notes.md': oldBody, 'src/index.ts': 'export const a = 1\n' },
  })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-c1-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'c1.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/notes.md')
    await openPreviewByTreeClick(ui, 'docs/notes.md')
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', 'old line alpha', { timeoutMs: 10_000 })

    const ws = await watchWsFrames(page)

    // ── 失焦 ──
    dispatchWindowBlur(page)
    ev.step({ step: 'c1.blur', channel: 'A', exitCode: 0, stats: { simulated: 'window blur event' } })

    // ── 失焦期间外部改文件（树新行 + 预览内容 + 顶层未跟踪 → git 变更集） ──
    const evtCursor = protocol.events.length
    const writeCursor = ws.cursor()
    writeFile(repo.cwd, 'docs/new-c1.md', 'export const c1 = 1\n')
    writeFile(repo.cwd, 'docs/notes.md', newBody)
    writeFile(repo.cwd, 'untracked-c1.txt', 'c1 untracked\n')
    ev.step({
      step: 'c1.external-write', channel: 'C', exitCode: 0,
      stats: {
        notesOnDisk: fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8').includes('C1-NEW-MARKER'),
        newFile: fs.existsSync(path.join(repo.cwd, 'docs/new-c1.md')),
        untracked: fs.existsSync(path.join(repo.cwd, 'untracked-c1.txt')),
      },
    })
    await waitChangesSeen(protocol, sid, evtCursor, ['docs/new-c1.md', 'docs/notes.md', 'untracked-c1.txt'])
    ev.step({ step: 'c1.frame-seen', channel: 'B', exitCode: 0, stats: { frameSeen: true } })

    // 失焦期间到达的帧走既有自动路径（允许被消费）：等三面自动路径收敛，作为聚焦补偿计数的干净基线
    await ui.expectVisible('testid=file-tree-file-docs/new-c1.md', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', 'C1-NEW-MARKER', { timeoutMs: 30_000 })
    await waitUntil(async () => (await readTreeBadge(page, 'untracked-c1.txt'))?.badge === 'A', 30_000, '失焦期间 git 角标 A')
    await waitForWsFrames(
      ws, writeCursor,
      (v) =>
        v.receivedFrames('file.tree:result').length >= 1 &&
        v.receivedFrames('file.tree.expand:result').length >= 1 &&
        v.receivedFrames('file.read:result').length >= 1 &&
        v.receivedFrames('git.status:result').length >= 1,
      30_000, '失焦期间自动路径重拉回执',
    )

    // ── 重新聚焦：E17 统一入口对三面各重拉恰一次 ──
    const focusCursor = ws.cursor()
    dispatchWindowFocus(page)
    ev.step({ step: 'c1.focus', channel: 'A', exitCode: 0, stats: { simulated: 'window focus event' } })

    const focusView = await waitForWsFrames(
      ws, focusCursor,
      (v) => {
        const tree = v.sentFrames('file.tree').filter((f) => f.payload?.sessionId === sid)
        const expand = v.sentFrames('file.tree.expand').filter((f) => f.payload?.sessionId === sid && f.payload?.path === 'docs')
        const read = v.sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md' && f.payload?.sessionId === sid)
        const git = v.sentFrames('git.status').filter((f) => f.payload?.sessionId === sid)
        return (
          tree.length >= 1 && expand.length >= 1 && read.length >= 1 && git.length >= 1 &&
          v.receivedFrames('file.tree:result').length >= 1 &&
          v.receivedFrames('file.tree.expand:result').length >= 1 &&
          v.receivedFrames('file.read:result').length >= 1 &&
          v.receivedFrames('git.status:result').length >= 1
        )
      },
      30_000, 'focus 补偿三面请求与回执',
    )
    // 合帧轮次后再断言「恰一次」（无尾随二次触发）
    await new Promise((r) => setTimeout(r, 150))
    const after = ws.since(focusCursor)
    const treeSends = after.sentFrames('file.tree').filter((f) => f.payload?.sessionId === sid)
    const expandSends = after.sentFrames('file.tree.expand').filter((f) => f.payload?.sessionId === sid && f.payload?.path === 'docs')
    const readSends = after.sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md' && f.payload?.sessionId === sid)
    const gitSends = after.sentFrames('git.status').filter((f) => f.payload?.sessionId === sid)
    ev.assert('B: focus 补偿树面：file.tree 恰 1 次、file.tree.expand(docs) 恰 1 次', treeSends.length === 1 && expandSends.length === 1, {
      channel: 'B', expected: 'file.tree=1 ∧ expand(docs)=1', actual: `file.tree=${treeSends.length} expand=${expandSends.length}`,
    })
    ev.assert('B: focus 补偿预览面：file.read(notes) 恰 1 次且带 ifNoneMatch', readSends.length === 1 && typeof readSends[0]?.payload?.ifNoneMatch === 'string' && readSends[0].payload.ifNoneMatch.length > 0, {
      channel: 'B', expected: '1 次且 ifNoneMatch 非空', actual: `${readSends.length} 次（ifNoneMatch=${readSends[0]?.payload?.ifNoneMatch ?? '无'}）`,
    })
    ev.assert('B: focus 补偿 git 面：git.status 恰 1 次', gitSends.length === 1, {
      channel: 'B', expected: '1 次', actual: `${gitSends.length} 次`,
    })
    await ev.shot(page, 'c1-after-focus')

    // ── A 通道：三面与磁盘对照一致 ──
    await ui.expectVisible('testid=file-tree-file-docs/new-c1.md', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-file-untracked-c1.txt', { timeoutMs: 30_000 })
    const expandedState = await ui.attr('testid=file-tree-dir-docs', 'aria-expanded')
    ev.assert('A: 聚焦后树行 = 磁盘（docs/new-c1.md 与顶层 untracked-c1.txt 可见，docs 仍展开）', expandedState === 'true', {
      channel: 'A', expected: 'aria-expanded=true', actual: String(expandedState),
    })
    const diskNotes = fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8')
    await ui.expectText('testid=detail-content', 'C1-NEW-MARKER', { timeoutMs: 10_000 })
    ev.assert('C: detail-content 含新标记行（预览 = 磁盘真值）', diskNotes.includes('C1-NEW-MARKER'), {
      channel: 'C', expected: '磁盘含 C1-NEW-MARKER', actual: `len=${diskNotes.length}`,
    })

    // git 面：树角标 + git 面板变更集与 porcelain 一致
    const badge = await readTreeBadge(page, 'untracked-c1.txt')
    ev.assert('A: 顶层未跟踪文件树角标 = A（git.status 重拉回写 overlay）', badge?.badge === 'A', {
      channel: 'A', expected: 'A', actual: badge ? `${badge.badge}` : '无角标',
    })
    await ui.click('testid=drawer-tab-git', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=drawer-panel', { timeoutMs: 15_000 })
    const expectedRows = porcelainEntries(repo.cwd)
      .map((e) => ({ path: e.path, badge: panelBadgeForXy(e.xy) }))
      .sort((a, b) => a.path.localeCompare(b.path))
    const panelRows = await waitGitPanelRows(
      page,
      expectedRows.map((r) => ({ path: r.path, badge: r.badge })),
    )
    ev.assert('A/C: git 面板变更集 = git status --porcelain（路径 + 徽标逐条一致）', panelRows.length === expectedRows.length && panelRows.length >= 2, {
      channel: 'A', expected: JSON.stringify(expectedRows), actual: JSON.stringify(panelRows),
    })
    await ev.shot(page, 'c1-git-panel')

    ev.step({
      step: 'c1.ws-counts', channel: 'B', exitCode: 0,
      stats: { tree: treeSends.length, expand: expandSends.length, read: readSends.length, git: gitSends.length },
    })
    await ws.stop()
  } finally {
    repo.cleanup()
  }
  log('c1: 全部断言通过')
  return { uncovered, gotchas }
}
