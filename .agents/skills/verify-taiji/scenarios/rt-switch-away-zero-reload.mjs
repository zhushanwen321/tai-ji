/**
 * rt-switch-away-zero-reload —— realtime-file-refresh C2（compensate 枝）：两个 session（两个
 * 临时仓库）A / B —— 切到 B 后在 A 的仓库外部改文件 → A 分区零重拉 RPC；切回 A 后一次重拉、
 * 树行新鲜。
 *
 * 场景（acceptance.md C2）：A 展开 docs；切到 B（A 的 FileView 卸载 = 无可见消费者）；在 A 的
 * 仓库外部新建 docs/new-a.md + 改写 docs/a.md；协议客户端收到 A 的 file:changed 帧（runtime
 * 广播发生）并在 B 侧做一次交互后，统计 renderer 发出的 A 分区（payload.sessionId = sidA）
 * file.* / git.status 请求 = 0（F8：非可见分区不订阅不后台刷新）；再切回 A（会话 tab 选 A →
 * 文件 tab 挂载 FileView）→ 断言 A 分区各面恰一次重拉（git.status 1、file.tree 1、
 * file.tree.expand(docs) 1）且树行 docs/new-a.md 出现（与磁盘对照一致）、docs 仍展开。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, openSessionsTabAndSelect, openFileTabOnly, expandDir,
  watchWsFrames, waitFileChanged, writeFile, waitForWsFrames,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-switch-away-zero-reload',
  priority: 'P1',
  title: 'realtime-file-refresh C2：切走 A 分区零重拉 RPC → 切回 A 一次重拉且树行新鲜',
  covers: ['workspace.filetree', 'session.switch', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'B：切到 B 期间在 A 仓库外部改文件（runtime file:changed 帧已广播）→ renderer 发出的 A 分区 file.tree / file.tree.expand / file.read / git.status 请求数 = 0（F8）',
    'A/C：切回 A 后树行 docs/new-a.md 出现、docs 仍 aria-expanded=true（树行新鲜，与磁盘对照）',
    'B：切回 A 后 A 分区各面恰一次重拉：git.status 1 / file.tree 1 / file.tree.expand(docs) 1',
  ],
  notProvable: [
    '切回 A 时若窗口处于隐藏态（document hidden）统一入口主动跳过重拉（本 case 前台可见态运行）',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repoA = makeTempRepo('rt-c2-a', {
    files: { 'README.md': '# repo A\n', 'docs/a.md': '# a\nold a\n', 'docs/old-a.md': 'old a\n' },
  })
  const repoB = makeTempRepo('rt-c2-b', {
    files: { 'README.md': '# repo B\n', 'docs/b.md': '# b\nbody b\n' },
  })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const st = Date.now().toString(36)
    const labelA = `rt-c2-a-${st}`
    const labelB = `rt-c2-b-${st}`
    const { sid: sidA } = await createSession(protocol, { cwd: repoA.cwd, label: labelA })
    const { sid: sidB } = await createSession(protocol, { cwd: repoB.cwd, label: labelB })
    ev.step({ step: 'c2.sessions', channel: 'B', exitCode: 0, stats: { sidA, sidB, cwdA: repoA.cwd, cwdB: repoB.cwd } })

    const ui = ctx.ui
    const page = await instance.page()

    // ── A：打开文件 tab、展开 docs ──
    await openFileTab(ui, labelA)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/a.md')
    await ui.expectText('testid=panel-session-label', labelA, { timeoutMs: 15_000 })

    // ── 切到 B（点击会话 tab 卸载 A 的 FileView → 选 B → 回到文件 tab） ──
    await openSessionsTabAndSelect(ui, labelB)
    await openFileTabOnly(ui)
    await ui.expectVisible('testid=file-tree-file-README.md', { timeoutMs: 30_000 })
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await ui.expectText('testid=panel-session-label', labelB, { timeoutMs: 15_000 })

    const ws = await watchWsFrames(page)
    const evtCursor = protocol.events.length
    const awayCursor = ws.cursor()

    // ── 在 A 的仓库外部改文件（B 可见期间） ──
    writeFile(repoA.cwd, 'docs/new-a.md', 'export const newA = 1\n')
    writeFile(repoA.cwd, 'docs/a.md', '# a\nold a\nC2-A-MARKER\n')
    ev.step({
      step: 'c2.a-external-write', channel: 'C', exitCode: 0,
      stats: {
        newOnDisk: fs.existsSync(path.join(repoA.cwd, 'docs/new-a.md')),
        markerOnDisk: fs.readFileSync(path.join(repoA.cwd, 'docs/a.md'), 'utf8').includes('C2-A-MARKER'),
      },
    })
    await waitFileChanged(protocol, sidA, (p) => p.changes?.some((c) => c.path === 'docs/new-a.md'), evtCursor)
    ev.step({ step: 'c2.a-frame-seen', channel: 'B', exitCode: 0, stats: { sidA } })

    // B 侧一次交互（展开 B 的 docs）：给出 renderer 事件循环处理轮次；随后统计 A 分区零重拉
    await expandDir(ui, 'docs', 'file-tree-file-docs/b.md')
    // 反向断言：A 的新行不得出现在 B 树
    const aPathsOnBTree = await page.locator('[data-testid="file-tree-file-docs/new-a.md"]').count()
    ev.assert('A: B 可见期间树中不出现 A 的 new-a.md（分区隔离）', aPathsOnBTree === 0, {
      channel: 'A', expected: '0', actual: String(aPathsOnBTree),
    })
    await ui.expectVisible('testid=file-tree-file-docs/b.md', { timeoutMs: 15_000 })

    const awayView = ws.since(awayCursor)
    const aTypes = ['file.tree', 'file.tree.expand', 'file.read', 'git.status']
    const aReloadsAway = aTypes.flatMap((type) => awayView.sentFrames(type).filter((f) => f.payload?.sessionId === sidA))
    ev.assert('B: 切走后 B 可见期间 A 分区零重拉 RPC（file.tree / file.tree.expand / file.read / git.status 均 0）', aReloadsAway.length === 0, {
      channel: 'B', expected: '0 次', actual: `${aReloadsAway.length} 次: ${aReloadsAway.map((f) => f.type).join(',')}`,
    })
    ev.step({ step: 'c2.away-zero', channel: 'B', exitCode: 0, stats: { aPartitionReloads: aReloadsAway.length } })
    await ev.shot(page, 'c2-on-b')

    // ── 切回 A：会话 tab 选 A → 文件 tab 挂载 FileView（树缓存命中 → 挂载边沿补拉一次） ──
    const backCursor = ws.cursor()
    await openSessionsTabAndSelect(ui, labelA)
    await openFileTabOnly(ui)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    // 树行新鲜（自动等待）
    await ui.expectVisible('testid=file-tree-file-docs/new-a.md', { timeoutMs: 30_000 })
    const expandedAfter = await ui.attr('testid=file-tree-dir-docs', 'aria-expanded')
    ev.assert('A: 切回 A 后树行 docs/new-a.md 出现（树行新鲜）且 docs 仍展开', expandedAfter === 'true', {
      channel: 'A', expected: 'aria-expanded=true', actual: String(expandedAfter),
    })
    const onDiskA = fs.readdirSync(path.join(repoA.cwd, 'docs')).sort()
    ev.assert('C: 磁盘 docs 含 new-a.md（树行 = 磁盘真值）', onDiskA.includes('new-a.md'), {
      channel: 'C', expected: '含 new-a.md', actual: onDiskA.join(', '),
    })
    await ev.shot(page, 'c2-back-a')

    // B：切回 A 后各面恰一次重拉
    await waitForWsFrames(
      ws, backCursor,
      (v) => {
        const git = v.sentFrames('git.status').filter((f) => f.payload?.sessionId === sidA)
        const tree = v.sentFrames('file.tree').filter((f) => f.payload?.sessionId === sidA)
        const expand = v.sentFrames('file.tree.expand').filter((f) => f.payload?.sessionId === sidA && f.payload?.path === 'docs')
        return (
          git.length >= 1 && tree.length >= 1 && expand.length >= 1 &&
          v.receivedFrames('git.status:result').length >= 1 &&
          v.receivedFrames('file.tree:result').length >= 1 &&
          v.receivedFrames('file.tree.expand:result').length >= 1
        )
      },
      30_000, '切回 A 的重拉请求与回执',
    )
    await new Promise((r) => setTimeout(r, 150))
    const after = ws.since(backCursor)
    const gitSends = after.sentFrames('git.status').filter((f) => f.payload?.sessionId === sidA)
    const treeSends = after.sentFrames('file.tree').filter((f) => f.payload?.sessionId === sidA)
    const expandSends = after.sentFrames('file.tree.expand').filter((f) => f.payload?.sessionId === sidA && f.payload?.path === 'docs')
    ev.assert('B: 切回 A 后 git.status 恰 1 次', gitSends.length === 1, {
      channel: 'B', expected: '1 次', actual: `${gitSends.length} 次`,
    })
    ev.assert('B: 切回 A 后树面 file.tree 恰 1 次、file.tree.expand(docs) 恰 1 次（一次重拉）', treeSends.length === 1 && expandSends.length === 1, {
      channel: 'B', expected: 'file.tree=1 ∧ expand(docs)=1', actual: `file.tree=${treeSends.length} expand=${expandSends.length}`,
    })
    ev.step({
      step: 'c2.back-once', channel: 'B', exitCode: 0,
      stats: { git: gitSends.length, tree: treeSends.length, expand: expandSends.length, totalBackFrames: ws.frames.length - backCursor },
    })
    await ws.stop()
  } finally {
    repoA.cleanup()
    repoB.cleanup()
  }
  log('c2: 全部断言通过')
  return { uncovered, gotchas }
}
