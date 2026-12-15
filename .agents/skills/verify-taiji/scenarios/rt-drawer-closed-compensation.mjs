/**
 * rt-drawer-closed-compensation —— realtime-file-refresh C3（compensate 枝）：drawer 关闭期间
 * 外部修改预览文件 → 重新打开 drawer（同 tab）后内容 = 磁盘（打开边沿补偿一次），tab 身份不变。
 *
 * 场景（acceptance.md C3）：preview tab 打开后关闭 drawer（DetailPane 卸载 → 预览面无可见消费者，
 * 期间外部改文件不产生预览重读）→ 重新打开 drawer（同 tab）→ A：detail-content 文本 = 磁盘新内容、
 * detail-tab data-path 不变 count=1；B：关闭期间该文件零 file.read，重开边沿恰一次 file.read
 * 且带 ifNoneMatch（上次 etag）、回执全量新内容 + 新 etag（notModified 非真）；C：磁盘对照。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, watchWsFrames,
  waitFileChanged, writeFile, closeDrawer, waitForWsFrames,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-drawer-closed-compensation',
  priority: 'P1',
  title: 'realtime-file-refresh C3：drawer 关闭期间外部改动 → 重开 drawer 打开边沿补偿一次',
  covers: ['workspace.drawer', 'workspace.filetree', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'A：重开 drawer 后 detail-content 文本含新标记行（= 磁盘），detail-tab data-path 不变、count=1',
    'B：drawer 关闭期间该文件零 file.read；重开边沿恰一次 file.read 且带 ifNoneMatch，回执全量新内容 + 新 etag（notModified 非真）',
    'C：回执 content 与磁盘文件逐字一致',
  ],
  notProvable: [
    'OS 级真实窗口焦点 / 视角（本 case 只覆盖 drawer 打开边沿；focus 补偿归 C1，session 切换归 C2）',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const oldBody = '# rt c3 notes\n\nold line alpha\n'
  const newBody = '# rt c3 notes\n\nold line alpha\nC3-NEW-MARKER line\n'
  const repo = makeTempRepo('rt-c3', { files: { 'README.md': '# rt\n', 'docs/notes.md': oldBody } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-c3-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'c3.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/notes.md')

    // B 通道 ws 监听须在初始预览打开前建立（取初始 file.read 回执 etag = ifNoneMatch 基准）
    const ws = await watchWsFrames(page)
    await openPreviewByTreeClick(ui, 'docs/notes.md')
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', 'old line alpha', { timeoutMs: 10_000 })

    const initialEtags = ws.frames
      .filter((f) => f.dir === 'received' && f.type === 'file.read:result' && f.payload?.path === 'docs/notes.md' && f.payload?.etag)
      .map((f) => f.payload.etag)
    const etagBefore = initialEtags[initialEtags.length - 1]
    ev.assert('B: 初始 file.read 回执带 etag（ifNoneMatch 基准）', typeof etagBefore === 'string' && etagBefore.length > 0, {
      channel: 'B', expected: '非空 etag', actual: String(etagBefore),
    })

    const tabCountBefore = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathBefore = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: 初始预览 tab 单实例（count=1, data-path=docs/notes.md）', tabCountBefore === 1 && tabPathBefore === 'docs/notes.md', {
      channel: 'A', expected: '1 / docs/notes.md', actual: `${tabCountBefore} / ${tabPathBefore}`,
    })
    await ev.shot(page, 'c3-before-close')

    // 关闭 drawer（DetailPane 卸载 → 预览面无非可见消费者）
    await closeDrawer(ui)
    await ui.expectGone('testid=detail-pane', { timeoutMs: 15_000 })
    const evtCursor = protocol.events.length
    const closedCursor = ws.cursor()

    // 关闭期间外部修改文件
    writeFile(repo.cwd, 'docs/notes.md', newBody)
    ev.step({ step: 'c3.external-write', channel: 'C', exitCode: 0, stats: { onDisk: fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8').includes('C3-NEW-MARKER') } })
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'docs/notes.md'), evtCursor)
    // 同步点：等树面（可见）消费该帧完成（docs 展开目录重拉回执）；预览面不应有 file.read
    await waitForWsFrames(ws, closedCursor, (v) => v.receivedFrames('file.tree.expand:result').length >= 1, 30_000, '树面 file:changed 重拉回执')
    const readWhileClosed = ws.since(closedCursor).sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md')
    ev.assert('B: drawer 关闭期间该文件零 file.read（预览面无非可见消费者，F8）', readWhileClosed.length === 0, {
      channel: 'B', expected: '0 次', actual: `${readWhileClosed.length} 次`,
    })
    ev.assert('A: drawer 关闭期间 detail-pane 不在场', (await page.locator('[data-testid="detail-pane"]').count()) === 0, {
      channel: 'A', expected: '0', actual: String(await page.locator('[data-testid="detail-pane"]').count()),
    })
    await ev.shot(page, 'c3-closed')

    // 重新打开 drawer（同 tab）：打开边沿补偿一次
    const reopenCursor = ws.cursor()
    await ui.click('testid=drawer-toggle', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=drawer-panel', { timeoutMs: 15_000 })
    await ui.expectText('testid=detail-content', 'C3-NEW-MARKER', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 15_000 })

    const tabCountAfter = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathAfter = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: 重开后 detail-content = 磁盘新内容（新标记行可见）', true, { channel: 'A', expected: 'C3-NEW-MARKER', actual: '可见' })
    ev.assert('A: tab 身份不变（data-path 不变、count=1 = 不新增不重挂）', tabPathAfter === tabPathBefore && tabCountAfter === 1, {
      channel: 'A', expected: `${tabPathBefore} / 1`, actual: `${tabPathAfter} / ${tabCountAfter}`,
    })
    await ev.shot(page, 'c3-reopened')

    // B：打开边沿恰一次 file.read（带 ifNoneMatch → 全量新回执）
    const view = await waitForWsFrames(ws, reopenCursor, (v) => {
      const sends = v.sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md')
      const recvs = v.receivedFrames('file.read:result').filter((f) => f.payload?.path === 'docs/notes.md')
      return sends.length >= 1 && recvs.length >= 1
    }, 30_000, '重开边沿 file.read 请求/回执')
    const sends = view.sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md')
    const recvs = view.receivedFrames('file.read:result').filter((f) => f.payload?.path === 'docs/notes.md')
    ev.assert('B: 重开边沿 file.read 恰一次且带 ifNoneMatch = 初始 etag', sends.length === 1 && sends[0].payload?.ifNoneMatch === etagBefore, {
      channel: 'B', expected: `1 次 / ifNoneMatch=${etagBefore}`, actual: `${sends.length} 次 / ${sends[0]?.payload?.ifNoneMatch}`,
    })
    const reply = recvs[recvs.length - 1]?.payload
    ev.assert('B: 回执全量新内容 + 新 etag（≠ 初始 etag，notModified 非真）', reply?.notModified !== true && reply?.content === newBody && typeof reply?.etag === 'string' && reply.etag !== etagBefore, {
      channel: 'B',
      expected: `notModified≠true 且 content=newBody 且 etag≠${etagBefore}`,
      actual: `notModified=${String(reply?.notModified)} etag=${String(reply?.etag)} contentLen=${reply?.content?.length}`,
    })
    ev.assert('C: 回执 content 与磁盘逐字一致', reply?.content === fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8'), {
      channel: 'C', expected: '与磁盘逐字一致', actual: `len=${reply?.content?.length}`,
    })
    ev.step({ step: 'c3.ws-counts', channel: 'B', exitCode: 0, stats: { reopenReads: sends.length, reopenEtag: reply?.etag } })
    await ws.stop()
  } finally {
    repo.cleanup()
  }
  log('c3: 全部断言通过')
  return { uncovered, gotchas }
}
