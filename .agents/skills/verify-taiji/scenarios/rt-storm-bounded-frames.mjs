/**
 * rt-storm-bounded-frames —— realtime-file-refresh T6（trunk 枝）：批量改写的 file:changed 帧数有界。
 *
 * 场景（acceptance.md T6，2026-12-16 修订）：两个分支各 200 文件（内容不同），git checkout 来回切换一次 → 帧流有限且逐帧有界
 * （合计 ≤ 40 仅作防失控哨兵，非时序精度断言——帧数取决于 runtime 事件循环忙闲，实测 13-26 帧全有界；硬断言 = 单帧 ≤ 1000 或 all:true + 终态与磁盘一致）
 * （IO 轮次合帧有界；D2 实测单次 checkout 200 文件 = 6–7 帧）且单帧路径数 ≤ 1000 或带 all:true；重拉后树 / git 面与
 * `git status --porcelain` 对照一致（切换后工作树干净 → 变更集为空；树展开 src 仍显示文件行）。
 *
 * 同步点（事件驱动，无等待窗）：风暴结束的判据 = 帧内路径并集覆盖全部 200 个被 checkout 改写的文件（每个文件
 * 必产生一事件、必进某帧）；若出现 all:true 折叠帧则跳过覆盖等待。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, git, waitFileChanged, frameShapeViolations } from './lib/rt-lib.mjs'

const N = 200
const FILES = Array.from({ length: N }, (_, i) => `src/f${String(i).padStart(3, '0')}.txt`)
/** 两次 checkout 合计帧数防失控哨兵（acceptance 2026-12-16 修订：实测 13-26 帧，≤40 仅防失控，非时序精度断言） */
const TOTAL_FRAME_LIMIT = 40

export const meta = {
  id: 'rt-storm-bounded-frames',
  priority: 'P1',
  title: 'realtime-file-refresh T6：批量改写（git checkout 来回）帧流有界（哨兵 ≤40）且单帧路径 ≤ 1000 或 all:true、终态与磁盘一致',
  covers: ['workspace.filetree', 'workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 420,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '两次 checkout 各改写 200 文件 → file:changed 帧数合计有限且 ≤ 40（防失控哨兵）（B）',
    '单帧路径数 ≤ 1000 或带 all:true；帧形状合法（B）',
    '切换后树展开 src 仍显示文件行、git 面变更为空（与 git status --porcelain 一致）（A/C）',
  ],
  notProvable: ['帧数与平台 / 负载的精确关系（只断言上界；fact-check I-02 darwin 实测 6–7 帧 / 次）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const files = Object.fromEntries(FILES.map((f) => [f, 'main\n']))
  const repo = makeTempRepo('rt-t6', { files: { ...files, 'README.md': '# rt\n' } })
  try {
    // 分支 other：同名 200 文件内容不同（checkout 即改写工作树）
    git(repo.cwd, ['checkout', '-q', '-b', 'other'])
    for (const f of FILES) fs.writeFileSync(path.join(repo.cwd, f), 'other\n')
    git(repo.cwd, ['add', '-A'])
    git(repo.cwd, ['-c', 'user.name=rt-verify', '-c', 'user.email=rt-verify@local', 'commit', '-qm', 'other'])
    git(repo.cwd, ['checkout', '-q', 'main'])

    const protocol = ctx.protocol
    const label = `rt-t6-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-file-src/f199.txt')
    await ui.click('testid=drawer-toggle', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=drawer-panel', { timeoutMs: 15_000 })

    /** 自 events 索引 sinceIdx 起的本 session file:changed 帧（只读切片） */
    const framesSince = (sinceIdx) => protocol.events.slice(sinceIdx).filter((e) => e.type === 'file:changed' && e.payload?.sessionId === sid)
    /**
     * 风暴结束同步点（事件驱动）：本轮帧内路径并集覆盖全部 200 个被改写文件（每文件必产事件、必进某帧）
     * 或出现 all:true 折叠帧。每来一帧重判；60s 是断言挂死兜底（测试基建预算，非运行时机制）。
     */
    const stormWait = async (sinceIdx, tag) => {
      const deadline = Date.now() + 60_000
      for (;;) {
        const fs_ = framesSince(sinceIdx)
        if (fs_.some((f) => f.payload.all === true)) return fs_
        const union = new Set(fs_.flatMap((f) => f.payload.changes?.map((c) => c.path) ?? []))
        if (FILES.every((f) => union.has(f))) return fs_
        if (Date.now() > deadline) {
          ev.attach(`storm-wait-${tag}-timeout`, `frames=${fs_.length} covered=${FILES.filter((f) => union.has(f)).length}/${N}`)
          return fs_
        }
        await protocol.waitFor((e) => e.type === 'file:changed', { sessionId: sid, since: protocol.events.length, timeoutMs: 10_000 }).catch(() => null)
      }
    }

    let t0 = Date.now()
    git(repo.cwd, ['checkout', '-q', 'other'])
    const checkout1Ms = Date.now() - t0
    const since = protocol.events.length
    const frames1 = await stormWait(since, 'checkout-1')
    t0 = Date.now()
    const since2 = protocol.events.length
    git(repo.cwd, ['checkout', '-q', 'main'])
    const checkout2Ms = Date.now() - t0
    const frames2 = await stormWait(since2, 'checkout-2')
    const frames = [...frames1, ...frames2]
    const framesAfter1 = frames1.length
    const total = frames.length
    const maxPaths = Math.max(0, ...frames.map((f) => f.payload.changes?.length ?? 0))
    const hasAll = frames.some((f) => f.payload.all === true)
    const shape = frames.flatMap((f) => frameShapeViolations(f.payload))
    ev.step({ step: 't6.storm', channel: 'B', exitCode: 0, stats: { framesAfter1, total, maxPaths, hasAll, checkout1Ms, checkout2Ms, sizes: frames.map((f) => f.payload.changes?.length ?? -1) } })
    ev.assert('B: 两次 checkout（各 200 文件）file:changed 帧数合计有限且 ≤ 40（防失控哨兵）', total <= TOTAL_FRAME_LIMIT && total > 0, { channel: 'B', expected: `1..${TOTAL_FRAME_LIMIT}`, actual: String(total) })
    ev.assert('B: 单帧路径数 ≤ 1000 或带 all:true', hasAll || maxPaths <= 1000, { channel: 'B', expected: '≤1000 或 all:true', actual: `max=${maxPaths} all=${hasAll}` })
    ev.assert('B: 全部帧形状合法（sessionId / 无 content）', shape.length === 0, { channel: 'B', expected: '无违规', actual: shape.slice(0, 5) })

    // A：树展开 src 仍有文件行（virtua 只挂视口行——滚动到 src 子区开头后断言行在场）
    await page.evaluate(() => {
      const root = document.querySelector('[data-testid="file-view-root"]')
      const scroller = Array.from(root.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      if (scroller) scroller.scrollTop = 0
    })
    await ui.expectVisible('testid=file-tree-file-src/f199.txt', { timeoutMs: 15_000 })
    const expanded = await ui.attr('testid=file-tree-dir-src', 'aria-expanded')
    ev.assert('A: 风暴后 src 仍展开且文件行在场', expanded === 'true', { channel: 'A', expected: 'true', actual: String(expanded) })
    // git 面与 porcelain 对照：切换后工作树干净 → 变更集为空
    const porcelain = git(repo.cwd, ['status', '--porcelain'])
    await page.waitForFunction(() => !document.querySelector('[data-testid="git-file-scroll"]'), null, { timeout: 30_000 })
    ev.assert('A/C: git 面变更为空，与 git status --porcelain（空）一致', porcelain === '', { channel: 'C', expected: '', actual: porcelain })
    await ev.shot(page, 't6-after')
  } finally {
    repo.cleanup()
  }
  log('t6: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
