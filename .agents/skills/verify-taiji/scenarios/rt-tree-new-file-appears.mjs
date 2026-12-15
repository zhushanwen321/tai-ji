/**
 * rt-tree-new-file-appears —— realtime-file-refresh T1（trunk 枝）：外部新建文件出现在已展开目录。
 *
 * 场景（acceptance.md T1）：临时仓库展开 `src/`（含子目录 `src/lib/`）后，外部进程在 `src/lib/` 新建
 * 文件 → 断言 `file-tree-file-src/lib/<name>` 行出现且 `src` / `src/lib` 仍展开（aria-expanded 不变），
 * 全程无折叠 / 展开动作、无 session 切换；B 通道：`file.tree.expand` 对 `src/lib` 重拉恰一次。
 *
 * 通道三角：A = 文件树行 DOM（testid + aria-expanded）；B = 协议客户端 file:changed 帧 + CDP WS 帧计数
 * （renderer 发出的 file.tree.expand 请求）；C = 临时仓库 ls。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, expandDir, watchWsFrames, waitFileChanged, frameShapeViolations, writeFile,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-tree-new-file-appears',
  priority: 'P1',
  title: 'realtime-file-refresh T1：外部新建文件出现在已展开目录（展开态保持）',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'src/lib 内外部新建文件 → file:changed 帧到达（B）且树行 file-tree-file-src/lib/<name> 出现（A）',
    'src 与 src/lib 的 aria-expanded 刷新前后均为 true，期间无折叠 / 展开点击、无 session 切换（A）',
    'file.tree.expand 对 src/lib 的请求计数 = 用户首次展开 1 + 自动重拉 1，对 src 无自动重拉（B）',
  ],
  notProvable: [
    '事件在 runtime 内的合帧轮次归属（单文件单事件不成批，归 X2 / T6）',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t1', {
    files: { 'README.md': '# rt\n', 'src/index.ts': 'export const a = 1\n', 'src/lib/util.ts': 'export const u = 1\n' },
  })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-t1-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 't1.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-dir-src/lib')
    await expandDir(ui, 'src/lib', 'file-tree-file-src/lib/util.ts')
    const expandedBefore = {
      src: await ui.attr('testid=file-tree-dir-src', 'aria-expanded'),
      lib: await ui.attr('testid=file-tree-dir-src/lib', 'aria-expanded'),
    }
    await ev.shot(page, 't1-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length

    // 外部新建文件
    writeFile(repo.cwd, 'src/lib/new-file.ts', 'export const n = 1\n')
    ev.step({ step: 't1.external-write', channel: 'C', exitCode: 0, stats: { path: 'src/lib/new-file.ts', onDisk: fs.existsSync(path.join(repo.cwd, 'src/lib/new-file.ts')) } })

    const frame = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/lib/new-file.ts'), evtCursor)
    const shape = frameShapeViolations(frame.payload)
    ev.assert('B: file:changed 帧到达且形状合法（必带 sessionId、只带 type / path、不含根 basename 合成路径）', shape.length === 0 && !frame.payload.changes.some((c) => c.path === 'rt-t1'), {
      channel: 'B',
      expected: 'sessionId 在场 / 无 content / 无合成根路径',
      actual: { violations: shape, changes: frame.payload.changes },
    })

    // A：新行出现（自动等待）
    await ui.expectVisible('testid=file-tree-file-src/lib/new-file.ts', { timeoutMs: 30_000 })
    ev.assert('A: 新建文件行 file-tree-file-src/lib/new-file.ts 出现（无折叠 / 展开动作、无 session 切换）', true, { channel: 'A', expected: '行可见', actual: '行可见' })
    const expandedAfter = {
      src: await ui.attr('testid=file-tree-dir-src', 'aria-expanded'),
      lib: await ui.attr('testid=file-tree-dir-src/lib', 'aria-expanded'),
    }
    ev.assert('A: src 与 src/lib 刷新前后均 aria-expanded=true', expandedBefore.src === 'true' && expandedBefore.lib === 'true' && expandedAfter.src === 'true' && expandedAfter.lib === 'true', {
      channel: 'A',
      expected: 'before/after 均 true',
      actual: { before: expandedBefore, after: expandedAfter },
    })
    await ev.shot(page, 't1-after')

    // B：expand 请求计数——src/lib 自动重拉恰一次；src 无自动重拉
    await ui.expectText('testid=file-tree-file-src/lib/new-file.ts', 'new-file.ts', { timeoutMs: 10_000 })
    const libReloads = ws.since(wsCursor).sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src/lib')
    const srcReloads = ws.since(wsCursor).sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src')
    ev.assert('B: file.tree.expand 对 src/lib 的自动重拉恰一次（在途期间无二次触发）', libReloads.length === 1, {
      channel: 'B',
      expected: '1 次自动重拉',
      actual: `${libReloads.length} 次（自 ${wsCursor} 起）`,
    })
    ev.assert('B: src 不是受影响目录，无自动重拉', srcReloads.length === 0, { channel: 'B', expected: '0 次', actual: `${srcReloads.length} 次` })
    ev.step({ step: 't1.ws-counts', channel: 'B', exitCode: 0, stats: { total: ws.cursor() - wsCursor, libReloads: libReloads.length, srcReloads: srcReloads.length } })
    await ws.stop()

    // C：磁盘对照
    const onDisk = fs.readdirSync(path.join(repo.cwd, 'src/lib')).sort()
    ev.assert('C: 磁盘 src/lib 含新建文件', onDisk.includes('new-file.ts'), { channel: 'C', expected: '含 new-file.ts', actual: onDisk.join(', ') })
  } finally {
    repo.cleanup()
  }
  log('t1: 全部断言通过')
  return { uncovered, gotchas }
}
