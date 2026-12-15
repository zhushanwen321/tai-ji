/**
 * rt-tree-top-level-reflects —— realtime-file-refresh T3（trunk 枝）：顶层根目录外部新建 / 删除反映在首层列表。
 *
 * 场景（acceptance.md T3）：顶层根目录外部新建 / 删除文件 → 首层列表出现 / 消失（父链失效：事件父为
 * 空串时重拉 file.tree）；已展开目录的 children 经 mergeRootTree 保留（展开态不丢）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, watchWsFrames, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-tree-top-level-reflects',
  priority: 'P1',
  title: 'realtime-file-refresh T3：顶层根目录外部新建 / 删除反映在首层列表',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '顶层新建 → 首层出现新行；顶层删除 → 旧行消失（A）',
    '根重拉（file.tree）后已展开目录 src 的 children 保留、仍展开（A）',
    'file.tree 根重拉请求 ≥ 1、file.tree.expand 对 src 零次（B）',
  ],
  notProvable: ['根重拉与子目录重拉的轮次归属（单事件不成批）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t3', { files: { 'README.md': '# rt\n', 'src/index.ts': 'export const a = 1\n', 'src/lib/util.ts': 'export const u = 1\n' } })
  try {
    const protocol = ctx.protocol
    const label = `rt-t3-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-file-README.md', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-file-src/index.ts')
    await expandDir(ui, 'src/lib', 'file-tree-file-src/lib/util.ts')
    const expandedBefore = await ui.attr('testid=file-tree-dir-src', 'aria-expanded')
    await ev.shot(page, 't3-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length
    writeFile(repo.cwd, 'top-new.md', '# new\n')
    fs.unlinkSync(path.join(repo.cwd, 'README.md'))
    ev.step({ step: 't3.external-ops', channel: 'C', exitCode: 0, stats: { created: 'top-new.md', deleted: 'README.md' } })
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'top-new.md'), evtCursor)

    await ui.expectVisible('testid=file-tree-file-top-new.md', { timeoutMs: 30_000 })
    ev.assert('A: 顶层新建文件行 file-tree-file-top-new.md 出现在首层', true, { channel: 'A', expected: '出现', actual: '出现' })
    await ui.expectGone('testid=file-tree-file-README.md', { timeoutMs: 30_000 })
    ev.assert('A: 顶层被删文件行 file-tree-file-README.md 消失', true, { channel: 'A', expected: '消失', actual: '消失' })
    await ui.expectVisible('testid=file-tree-file-src/lib/util.ts', { timeoutMs: 30_000 })
    const expandedAfter = await ui.attr('testid=file-tree-dir-src', 'aria-expanded')
    ev.assert('A: 根重拉后已展开目录 src 的懒加载 children 保留且仍展开（mergeRootTree）', expandedBefore === 'true' && expandedAfter === 'true', { channel: 'A', expected: 'true / true', actual: `${expandedBefore} / ${expandedAfter}` })
    await ev.shot(page, 't3-after')

    const since = ws.since(wsCursor)
    const rootReloads = since.sentFrames('file.tree')
    const srcReloads = since.sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src')
    ev.assert('B: 顶层变更触发 file.tree 根重拉（≥1）', rootReloads.length >= 1, { channel: 'B', expected: '≥1', actual: String(rootReloads.length) })
    ev.assert('B: src 不是受影响目录，无 expand 重拉', srcReloads.length === 0, { channel: 'B', expected: '0', actual: String(srcReloads.length) })
    ev.step({ step: 't3.ws-counts', channel: 'B', exitCode: 0, stats: { root: rootReloads.length, src: srcReloads.length, total: ws.cursor() - wsCursor } })
    await ws.stop()

    const top = fs.readdirSync(repo.cwd).sort()
    ev.assert('C: 磁盘顶层含 top-new.md 不含 README.md', top.includes('top-new.md') && !top.includes('README.md'), { channel: 'C', expected: '含 top-new.md / 无 README.md', actual: top.join(', ') })
  } finally {
    repo.cleanup()
  }
  log('t3: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
