/**
 * rt-tree-delete-rename-reflects —— realtime-file-refresh T2（trunk 枝）：外部删除 / 重命名在已展开目录中反映。
 *
 * 场景（acceptance.md T2）：展开目录后外部删除一个文件（src/gone.ts）、重命名一个目录（mv src/lib/old
 * src/lib/renamed）→ 旧路径行消失、新路径行出现、被删文件行消失；B 通道：对应父目录（src / src/lib）各重拉一次。
 * 外部 rename 不配对（裸 DEL+ADD 语义，VS Code 同款）：新目录以折叠态出现，展开后显示子项。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, watchWsFrames, waitFileChanged, frameShapeViolations } from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-tree-delete-rename-reflects',
  priority: 'P1',
  title: 'realtime-file-refresh T2：外部删除 / 重命名在已展开目录中反映',
  covers: ['workspace.filetree', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '删除文件 → 行消失（A）+ 父目录 src 重拉一次（B）',
    'mv 目录 → 旧目录行消失、新目录行出现（折叠态，展开后显示子项）（A）+ 父目录 src/lib 重拉一次（B）',
    'file:changed 帧形状合法（B）',
  ],
  notProvable: ['rename 的事件配对（外部 rename 不配对是设计取舍，新目录以折叠态出现）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t2', {
    files: {
      'README.md': '# rt\n',
      'src/index.ts': 'export const a = 1\n',
      'src/gone.ts': 'export const g = 1\n',
      'src/lib/util.ts': 'export const u = 1\n',
      'src/lib/old/keep.ts': 'export const k = 1\n',
    },
  })
  try {
    const protocol = ctx.protocol
    const label = `rt-t2-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-file-src/gone.ts')
    await expandDir(ui, 'src/lib', 'file-tree-dir-src/lib/old')
    await expandDir(ui, 'src/lib/old', 'file-tree-file-src/lib/old/keep.ts')
    await ev.shot(page, 't2-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length
    fs.unlinkSync(path.join(repo.cwd, 'src/gone.ts'))
    fs.renameSync(path.join(repo.cwd, 'src/lib/old'), path.join(repo.cwd, 'src/lib/renamed'))
    ev.step({ step: 't2.external-ops', channel: 'C', exitCode: 0, stats: { deleted: 'src/gone.ts', renamed: 'src/lib/old -> src/lib/renamed' } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/gone.ts'), evtCursor)
    const renameFrame = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/lib/renamed'), evtCursor)
    const shape = frameShapeViolations(renameFrame.payload)
    ev.assert('B: file:changed 帧到达（含重命名新路径）且形状合法', shape.length === 0, { channel: 'B', expected: '无违规', actual: { violations: shape, changes: renameFrame.payload.changes } })

    await ui.expectGone('testid=file-tree-file-src/gone.ts', { timeoutMs: 30_000 })
    ev.assert('A: 被删文件行 file-tree-file-src/gone.ts 消失', true, { channel: 'A', expected: '行消失', actual: '行消失' })
    await ui.expectGone('testid=file-tree-dir-src/lib/old', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-dir-src/lib/renamed', { timeoutMs: 30_000 })
    ev.assert('A: 旧目录行消失、新目录行 file-tree-dir-src/lib/renamed 出现', true, { channel: 'A', expected: 'old 消失 / renamed 出现', actual: 'old 消失 / renamed 出现' })
    await expandDir(ui, 'src/lib/renamed', 'file-tree-file-src/lib/renamed/keep.ts')
    ev.assert('A: 重命名后的目录展开显示子项（keep.ts）', true, { channel: 'A', expected: '子项可见', actual: '子项可见' })
    await ev.shot(page, 't2-after')

    const since = ws.since(wsCursor)
    const srcReloads = since.sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src')
    const libReloads = since.sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'src/lib')
    ev.assert('B: 父目录 src 自动重拉恰一次（gone.ts 的父）', srcReloads.length === 1, { channel: 'B', expected: '1', actual: String(srcReloads.length) })
    ev.assert('B: 父目录 src/lib 自动重拉恰一次（old / renamed 的父）', libReloads.length === 1, { channel: 'B', expected: '1', actual: String(libReloads.length) })
    ev.step({ step: 't2.ws-counts', channel: 'B', exitCode: 0, stats: { src: srcReloads.length, lib: libReloads.length, total: ws.cursor() - wsCursor } })
    await ws.stop()

    const srcEntries = fs.readdirSync(path.join(repo.cwd, 'src')).sort()
    const libEntries = fs.readdirSync(path.join(repo.cwd, 'src/lib')).sort()
    ev.assert('C: 磁盘 src 无 gone.ts、src/lib 有 renamed 无 old', !srcEntries.includes('gone.ts') && libEntries.includes('renamed') && !libEntries.includes('old'), { channel: 'C', expected: 'gone 删 / renamed 在 / old 不在', actual: { src: srcEntries, lib: libEntries } })
  } finally {
    repo.cleanup()
  }
  log('t2: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
