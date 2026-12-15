/**
 * rt-preview-file-deleted-error —— realtime-file-refresh P3（preview 枝）：打开中的预览文件
 * 被外部删除 → 显式错误态；重新创建后重读恢复内容态。
 *
 * 场景（acceptance.md P3）：`detail-error` 出现、`detail-content` 不再显示旧内容；重建文件后
 * 下一失效边沿重读恢复 `detail-content`（内容 = 重建后的磁盘内容）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-preview-file-deleted-error',
  priority: 'P1',
  title: 'realtime-file-refresh P3：预览文件被外部删除 → 显式错误态；重建后重读恢复',
  covers: ['workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '删除后 detail-error 出现且 detail-content 消失（旧内容不保留）（A）',
    '重建后 detail-content 恢复且文本 = 重建内容（A/C）',
  ],
  notProvable: ['删除与父目录失效同帧到达时的重读先后（树面的父目录重拉与本面重读互不依赖）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-p3', { files: { 'README.md': '# rt\n', 'docs/gone.md': '# soon gone\n\noriginal body\n' } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p3-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/gone.md')
    await openPreviewByTreeClick(ui, 'docs/gone.md')
    await ui.expectText('testid=detail-content', 'original body', { timeoutMs: 30_000 })
    await ev.shot(page, 'p3-before')

    // 外部删除（游标先于外部操作取，防帧早于游标丢失）
    const evtCursor = protocol.events.length
    fs.rmSync(path.join(repo.cwd, 'docs/gone.md'))
    ev.step({ step: 'p3.external-rm', channel: 'C', exitCode: 0, stats: { onDisk: fs.existsSync(path.join(repo.cwd, 'docs/gone.md')) } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'docs/gone.md'), evtCursor)

    // A：显式错误态，旧内容不保留
    await ui.expectVisible('testid=detail-error', { timeoutMs: 30_000 })
    ev.assert('A: detail-error 出现（删除态显式错误）', true, { channel: 'A', expected: '可见', actual: '可见' })
    const contentCount = await page.locator('[data-testid="detail-content"]').count()
    ev.assert('A: detail-content 消失（旧内容不保留）', contentCount === 0, { channel: 'A', expected: '0', actual: String(contentCount) })
    await ev.shot(page, 'p3-error')

    // 重建（新内容）→ 下一失效边沿重读恢复
    const marker = 'rebuilt body NEW-MARKER'
    writeFile(repo.cwd, 'docs/gone.md', `# gone again\n\n${marker}\n`)
    const cur = protocol.events.length
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'docs/gone.md'), cur)

    await ui.expectVisible('testid=detail-content', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', marker, { timeoutMs: 30_000 })
    ev.assert('A: 重建后 detail-content 恢复且文本 = 重建内容', true, { channel: 'A', expected: marker, actual: '可见' })
    await ev.shot(page, 'p3-restored')
  } finally {
    repo.cleanup()
  }
  log('p3: 全部断言通过')
  return { uncovered, gotchas }
}
