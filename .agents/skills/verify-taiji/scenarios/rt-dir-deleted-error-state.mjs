/**
 * rt-dir-deleted-error-state —— realtime-file-refresh T8（trunk 枝）：树消费面重拉失败的错误占位与重试。
 *
 * 场景（acceptance.md T8，既有交互、不新增 testid）：
 * ① 展开中目录 src/A 被外部 rm -rf → A 自身重拉失败（not_found → error 态），其父目录 src 重拉成功后 A 行从树中消失
 *    （A 的 error 占位是否短暂出现取决于与父目录重拉的先后，不作断言）。
 * 目录取二层（src/A、src/B、src/C）而非顶层：runtime file.tree 对每个顶层目录都读一级子项，顶层目录 chmod 000
 * 会让整树根重拉失败（既有 listTree 无 per-dir 容错，file-error 整树错误态——与本 case「其他面照常」的断言对象不同）。
 * ② 持久错误态用权限形态：另一展开中目录 B 先 touch 子项（供恢复后核对）再同刻 chmod 000 → 目录级 rename B
 *    事件 → B 重拉失败（EACCES）→
 *    `file-tree-error-B` 占位行持久出现；点击占位行 = 折叠 B；再点击 B 目录行 = 重发 file.tree.expand（error → 重试
 *    分支，仍 000 → 失败保持折叠）；chmod 755 后再点击 B 目录行 → loaded 态显示子项（含 touch 的 trigger 文件）。
 * ③ 同帧内另一个目录 C 的新建文件照常出现（其他面照常）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, watchWsFrames, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-dir-deleted-error-state',
  priority: 'P1',
  title: 'realtime-file-refresh T8：展开中目录被删 / chmod 000 → 既有错误占位行 + 折叠 / 再展开重试；同帧其他目录照常',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'rm -rf 展开中目录 A → 根重拉后 A 行消失（A/C）',
    'chmod 000 的展开中目录 B 重拉失败 → file-tree-error-B 持久占位；点击占位行折叠 B；再点目录行重发 expand（B）',
    'chmod 755 后再点 B 目录行 → loaded 态显示子项（A/B）',
    '同帧内目录 C 的新建文件照常出现（A）',
  ],
  notProvable: ['A 的 error 占位是否短暂出现（与根重拉先后有关，acceptance 明示不作断言）', '子文件 B/trigger.ts 的独立事件（darwin 与 chmod 合并只报目录，acceptance 的「重拉失败」由目录级事件触发）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t8', {
    files: {
      'README.md': '# rt\n',
      'src/A/a1.txt': 'a1\n',
      'src/B/b1.txt': 'b1\n',
      'src/C/c1.txt': 'c1\n',
    },
  })
  try {
    const protocol = ctx.protocol
    const label = `rt-t8-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-dir-src/A')
    await expandDir(ui, 'src/A', 'file-tree-file-src/A/a1.txt')
    await expandDir(ui, 'src/B', 'file-tree-file-src/B/b1.txt')
    await expandDir(ui, 'src/C', 'file-tree-file-src/C/c1.txt')
    const ws = await watchWsFrames(page)
    await ev.shot(page, 't8-before')

    // ① rm -rf A
    const evtCursor1 = protocol.events.length
    fs.rmSync(path.join(repo.cwd, 'src/A'), { recursive: true, force: true })
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/A/a1.txt' || c.path === 'src/A'), evtCursor1)
    await ui.expectGone('testid=file-tree-dir-src/A', { timeoutMs: 30_000 })
    ev.assert('A/C: 展开中目录 src/A 被外部 rm -rf → 父目录 src 重拉后 A 行消失（磁盘已无 src/A）', !fs.existsSync(path.join(repo.cwd, 'src/A')), { channel: 'A', expected: '行消失 / 磁盘无 src/A', actual: '行消失' })
    await ev.shot(page, 't8-after-rm-A')

    // ② + ③ 同帧：touch B/trigger.ts → 同刻 chmod 000 B；C 新建文件
    const wsCursor = ws.cursor()
    const evtCursor2 = protocol.events.length
    writeFile(repo.cwd, 'src/B/trigger.ts', 'trigger\n')
    fs.chmodSync(path.join(repo.cwd, 'src/B'), 0o000)
    writeFile(repo.cwd, 'src/C/new.txt', 'new\n')
    ev.step({ step: 't8.external-ops', channel: 'C', exitCode: 0, stats: { bMode: (fs.statSync(path.join(repo.cwd, 'src/B')).mode & 0o777).toString(8), cNew: fs.existsSync(path.join(repo.cwd, 'src/C/new.txt')) } })
    // darwin 实测：「建子文件 + 同刻 chmod 000」只报 rename src/B（子文件事件合并到目录）——等待目录级事件帧；
    // 该帧经 E8「展开中目录自身也重拉」触发 src/B 的重拉（失败 → error 占位）
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/B' || c.path === 'src/B/trigger.ts'), evtCursor2)
    ev.attach('t8-frames', JSON.stringify(protocol.events.slice(evtCursor2).filter((e) => e.type === 'file:changed').map((e) => ({ at: e.receivedAt, changes: e.payload.changes, all: e.payload.all })), null, 1))
    // C 照常出现（其他面不受影响）
    await ui.expectVisible('testid=file-tree-file-src/C/new.txt', { timeoutMs: 30_000 })
    ev.assert('A: 同帧内目录 src/C 的新建文件照常出现（其他面照常）', true, { channel: 'A', expected: 'file-tree-file-src/C/new.txt 可见', actual: '可见' })
    // B 重拉失败 → 既有错误占位行持久出现
    await ui.expectVisible('testid=file-tree-error-src/B', { timeoutMs: 30_000 })
    const bExpandedErr = await ui.attr('testid=file-tree-dir-src/B', 'aria-expanded')
    ev.assert('A: chmod 000 的展开中目录 src/B 重拉失败 → file-tree-error-src/B 占位行出现且 B 仍展开', bExpandedErr === 'true', { channel: 'A', expected: 'error 行可见 / aria-expanded=true', actual: `aria-expanded=${bExpandedErr}` })
    await ev.shot(page, 't8-b-error')

    // 重试走既有交互：点击占位行 = 折叠 B
    await ui.click('testid=file-tree-error-src/B', { timeoutMs: 15_000 })
    await ui.expectGone('testid=file-tree-error-src/B', { timeoutMs: 15_000 })
    ev.assert('A: 点击占位行 = 折叠 B（错误行消失）', (await ui.attr('testid=file-tree-dir-src/B', 'aria-expanded')) === 'false', { channel: 'A', expected: 'aria-expanded=false', actual: String(await ui.attr('testid=file-tree-dir-src/B', 'aria-expanded')) })
    // 再点击 B 目录行 = 重新展开并重发 file.tree.expand（仍 000 → 失败，保持折叠）
    const wsCursorRetry = ws.cursor()
    await ui.click('testid=file-tree-dir-src/B', { timeoutMs: 15_000 })
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="file-tree-dir-src/B"]')
      return el?.getAttribute('aria-expanded') !== 'true'
    }, null, { timeout: 30_000 })
    const retryReqs = ws.since(wsCursorRetry).sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src/B')
    ev.assert('B: 再点击 B 目录行重发 file.tree.expand（error → 重试分支）；仍 000 → 失败保持折叠', retryReqs.length === 1, { channel: 'B', expected: '1 次重试请求', actual: String(retryReqs.length) })
    ev.assert('A: 重试失败后 B 保持折叠（无错误行）', !(await page.locator('[data-testid="file-tree-error-src/B"]').first().isVisible().catch(() => false)), { channel: 'A', expected: '无错误行', actual: '无' })

    // chmod 755 后再点 B → loaded 显示子项
    fs.chmodSync(path.join(repo.cwd, 'src/B'), 0o755)
    await ui.click('testid=file-tree-dir-src/B', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=file-tree-file-src/B/trigger.ts', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-file-src/B/b1.txt', { timeoutMs: 15_000 })
    ev.assert('A/B: chmod 755 后再点击 B → loaded 态显示子项（含 trigger.ts、b1.txt）', (await page.locator('[data-testid="file-tree-error-src/B"]').count()) === 0, { channel: 'A', expected: 'loaded / 无错误行', actual: 'loaded' })
    await ev.shot(page, 't8-b-recovered')
    ev.step({ step: 't8.ws-counts', channel: 'B', exitCode: 0, stats: { bExpandRequestsTotal: ws.frames.filter((f) => f.dir === 'sent' && f.type === 'file.tree.expand' && f.payload?.path === 'src/B').length } })
    await ws.stop()
    ev.assert('C: 磁盘 src/B 可读且含 trigger.ts；src/A 不存在；src/C 含 new.txt', fs.readdirSync(path.join(repo.cwd, 'src/B')).includes('trigger.ts') && !fs.existsSync(path.join(repo.cwd, 'src/A')) && fs.readdirSync(path.join(repo.cwd, 'src/C')).includes('new.txt'), { channel: 'C', expected: '一致', actual: '一致' })
  } finally {
    // 恢复权限以便 cleanup 能删
    try { fs.chmodSync(path.join(repo.cwd, 'src/B'), 0o755) } catch { /* 已删或已恢复 */ }
    repo.cleanup()
  }
  log('t8: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
