/**
 * rt-renamed-preview-error-state —— realtime-file-refresh P5（preview 枝）：打开中的预览文件
 * 被外部 mv 改名 → 旧路径 tab 在重读后显示 detail-error（F4 合并代价的可见结果）；不自动新建 tab。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, waitFileChanged } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-renamed-preview-error-state',
  priority: 'P1',
  title: 'realtime-file-refresh P5：预览文件被外部 mv 改名 → 旧路径 tab 重读后显式错误态',
  covers: ['workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'mv 后旧路径 tab 在重读后显示 detail-error（A）',
    '不自动新建 tab：detail-tab count 恒 1 且 data-path 仍为旧路径（A；外部 rename 不配对是 F4 既定取舍）',
  ],
  notProvable: ['新路径文件在文件树中出现（树消费面，trunk 枝 T2 已覆盖，不在本 case 断言范围）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-p5', { files: { 'README.md': '# rt\n', 'docs/moved.md': '# moved later\n\nbody here\n' } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p5-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/moved.md')
    await openPreviewByTreeClick(ui, 'docs/moved.md')
    await ui.expectText('testid=detail-content', 'body here', { timeoutMs: 30_000 })
    const tabCountBefore = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathBefore = await ui.attr('testid=detail-tab', 'data-path')
    await ev.shot(page, 'p5-before')

    // 外部 mv 改名（旧路径消失；darwin 上该路径报 rename 事件）；游标先于外部操作取
    const evtCursor = protocol.events.length
    fs.renameSync(path.join(repo.cwd, 'docs/moved.md'), path.join(repo.cwd, 'docs/renamed.md'))
    ev.step({ step: 'p5.external-mv', channel: 'C', exitCode: 0, stats: { oldOnDisk: fs.existsSync(path.join(repo.cwd, 'docs/moved.md')), newOnDisk: fs.existsSync(path.join(repo.cwd, 'docs/renamed.md')) } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'docs/moved.md'), evtCursor)

    // A：旧路径 tab 重读失败 → 显式错误态
    await ui.expectVisible('testid=detail-error', { timeoutMs: 30_000 })
    ev.assert('A: 旧路径 tab 在重读后显示 detail-error', true, { channel: 'A', expected: '可见', actual: '可见' })
    const tabCountAfter = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathAfter = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: 不自动新建 tab（count 恒 1、data-path 仍旧路径）', tabCountAfter === 1 && tabPathAfter === tabPathBefore, {
      channel: 'A', expected: `1 / ${tabPathBefore}`, actual: `${tabCountAfter} / ${tabPathAfter}`,
    })
    await ev.shot(page, 'p5-error')
    void sid
  } finally {
    repo.cleanup()
  }
  log('p5: 全部断言通过')
  return { uncovered, gotchas }
}
