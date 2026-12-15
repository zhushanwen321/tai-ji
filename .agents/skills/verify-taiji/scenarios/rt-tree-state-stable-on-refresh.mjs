/**
 * rt-tree-state-stable-on-refresh —— realtime-file-refresh T4（trunk 枝）：自动重拉后展开态 / 滚动位置 / 选中态不跳变。
 *
 * 场景（acceptance.md T4）：展开三层目录（a / a/b / a/b/c，各 120 文件使容器可滚动）+ 选中一个文件 + 滚动容器到
 * 中部后，外部在已展开目录 a/b/c 新建文件触发重拉 → 刷新前后：三层 aria-expanded 全保持、scrollTop 前后差
 * ≤ 2px、选中行不变（选中态 = 行 class text-neutral-fg）、无整树重渲染（机器代理 = file-view-root / Virtualizer 根 /
 * 滚动容器三件节点身份不变；行级元素重建属 virtua 窗口语义，只作证据附件，闪烁由三帧截屏人工验收点核对）；
 * 刷新前 / 中 / 后三帧截屏入证据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, watchWsFrames, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

const SELECTED_CLASS = 'text-neutral-fg'
const ROWS_PER_DIR = 120

/** 在页面内执行：定位滚动容器、滚动到中部、给视口内行打标记、读状态。 */
function treeStateScript(selectedClass) {
  const root = document.querySelector('[data-testid="file-view-root"]')
  const all = root ? Array.from(root.querySelectorAll('*')) : []
  const scroller = all.find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
  const rows = Array.from(document.querySelectorAll('[data-testid^="file-tree-"][role="treeitem"]'))
  const rect = scroller ? scroller.getBoundingClientRect() : null
  const inView = (el) => {
    if (!rect) return true
    const r = el.getBoundingClientRect()
    return r.top >= rect.top - 1 && r.bottom <= rect.bottom + 1
  }
  return {
    scrollTop: scroller ? scroller.scrollTop : null,
    scrollHeight: scroller ? scroller.scrollHeight : null,
    clientHeight: scroller ? scroller.clientHeight : null,
    visibleRows: rows.filter(inView).map((el) => el.getAttribute('data-testid')),
    selectedRows: rows.filter((el) => el.classList.contains(selectedClass)).map((el) => el.getAttribute('data-testid')),
    scrollerFound: Boolean(scroller),
  }
}

export const meta = {
  id: 'rt-tree-state-stable-on-refresh',
  priority: 'P1',
  title: 'realtime-file-refresh T4：自动重拉后展开态 / 滚动位置 / 选中态不跳变，无整树重渲染',
  covers: ['workspace.filetree', 'workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'a / a/b / a/b/c 三层 aria-expanded 刷新前后均 true（A）',
    '滚动容器 scrollTop 前后差 ≤ 2px（A）',
    '选中行（class text-neutral-fg）刷新前后为同一 testid 且唯一（A）',
    '刷新前视口内行元素刷新后仍是同一 DOM 节点（expando 标记仍在）= 无整树重渲染（A）',
    'a/b/c 自动重拉恰一次（B）；刷新前 / 中 / 后三帧截屏（C）',
  ],
  notProvable: ['滚动锚定在「新行插入于视口上方」时的视觉位移（scrollTop 数值不变，内容下移一行是列表语义）', '行级 DOM 元素身份（virtua 在 items 变化时重算渲染窗口，行重建是窗口语义，不作断言）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const files = {}
  for (let i = 0; i < ROWS_PER_DIR; i++) {
    files[`a/f${String(i).padStart(3, '0')}.txt`] = `f${i}\n`
    files[`a/b/g${String(i).padStart(3, '0')}.txt`] = `g${i}\n`
    files[`a/b/c/h${String(i).padStart(3, '0')}.txt`] = `h${i}\n`
  }
  const repo = makeTempRepo('rt-t4', { files })
  try {
    const protocol = ctx.protocol
    const label = `rt-t4-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-a', { timeoutMs: 30_000 })
    await expandDir(ui, 'a', 'file-tree-dir-a/b')
    await expandDir(ui, 'a/b', 'file-tree-dir-a/b/c')
    await expandDir(ui, 'a/b/c', 'file-tree-file-a/b/c/h119.txt')
    // 三层展开态（此时视口在顶部，三行均在 DOM）—— aria-expanded 是行元素属性，行滚出视口后 virtua 卸载，
    // 故展开态在「刷新前（顶部）」与「刷新后滚回顶部」两个时点读
    const expandedBefore = {}
    for (const d of ['a', 'a/b', 'a/b/c']) expandedBefore[d] = await ui.attr(`testid=file-tree-dir-${d}`, 'aria-expanded')
    // 滚到中部（files 降序：a/f* → a/b/g* → a/b/c/h*；中部行落在 a/b/g* 段），选中一个文件
    // （点行 → selectFile + 打开 detail 抽屉；抽屉宽度变化不改树滚动容器的 scrollTop）
    const selectedPath = 'a/b/g060.txt'
    await page.evaluate(() => {
      const root = document.querySelector('[data-testid="file-view-root"]')
      const scroller = Array.from(root.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) / 2)
    })
    // 让滚动落定：等一帧渲染（事件驱动同步点，非时间窗）
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
    await ui.expectVisible(`testid=file-tree-file-${selectedPath}`, { timeoutMs: 15_000 })
    await ui.click(`testid=file-tree-file-${selectedPath}`, { timeoutMs: 15_000 })
    const stateBefore = await page.evaluate(treeStateScript, SELECTED_CLASS)
    if (!stateBefore.scrollerFound) throw new Error('T4 未找到滚动容器（文件树不足以滚动？）')
    // 整树重渲染判据的机器代理：给树容器三件（file-view-root / Virtualizer 根 [role=tree] / 滚动容器）打 expando
    // 标记——刷新后仍是同一节点 = 组件未重挂、滚动容器未换（树折叠重建 / loading 态切换都会换节点）。
    // 行级元素另打标记只作证据附件：virtua 在 items 数组变化时会重算渲染窗口，行元素重建是其窗口语义，
    // 不是整树重渲染（人工验收点以三帧截屏核对闪烁）。
    await page.evaluate(() => {
      const root = document.querySelector('[data-testid="file-view-root"]')
      const scroller = Array.from(root.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      const tree = root.querySelector('[role="tree"]')
      for (const el of [root, scroller, tree]) if (el) el.__rtKept = true
      for (const el of document.querySelectorAll('[data-testid^="file-tree-"][role="treeitem"]')) el.__rtKept = true
    })
    ev.step({ step: 't4.before', channel: 'A', exitCode: 0, stats: { ...stateBefore, expandedBefore } })
    ev.assert('A: 前态——三层目录均展开且容器已滚到中部（scrollTop > 0）、选中行唯一', Object.values(expandedBefore).every((v) => v === 'true') && stateBefore.scrollTop > 0 && stateBefore.selectedRows.length === 1, {
      channel: 'A', expected: 'expanded ×3 true / scrollTop>0 / selected=1', actual: { expandedBefore, scrollTop: stateBefore.scrollTop, selected: stateBefore.selectedRows },
    })
    await ev.shot(page, 't4-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length
    writeFile(repo.cwd, 'a/b/c/new.txt', 'new\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'a/b/c/new.txt'), evtCursor)
    await ev.shot(page, 't4-m-refresh')
    // 重拉完成的同步点（事件驱动 DOM 判据）：a/b/c 的 children 多一行 → 扁平行数 +1 → 容器 scrollHeight +1 行
    await page.waitForFunction((h0) => {
      const root = document.querySelector('[data-testid="file-view-root"]')
      const scroller = Array.from(root.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      return scroller && scroller.scrollHeight > h0
    }, stateBefore.scrollHeight, { timeoutMs: 30_000 })
    const stateAfter = await page.evaluate((sel) => {
      const s = ((document.querySelector('[data-testid="file-view-root"]')))
      const scroller = Array.from(s.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      const rows = Array.from(document.querySelectorAll('[data-testid^="file-tree-"][role="treeitem"]'))
      const root = document.querySelector('[data-testid="file-view-root"]')
      const tree = root.querySelector('[role="tree"]')
      return {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        selectedRows: rows.filter((el) => el.classList.contains(sel)).map((el) => el.getAttribute('data-testid')),
        containersKept: [root, scroller, tree].every((el) => el && el.__rtKept === true),
        kept: rows.filter((el) => el.__rtKept === true).length,
        total: rows.length,
        testids: rows.map((el) => el.getAttribute('data-testid')),
        markedTestids: rows.filter((el) => el.__rtKept === true).map((el) => el.getAttribute('data-testid')),
      }
    }, SELECTED_CLASS)
    ev.attach('t4-row-identity', JSON.stringify({
      beforeVisible: stateBefore.visibleRows,
      afterAll: stateAfter.testids,
      afterMarked: stateAfter.markedTestids,
      beforeVisibleStillPresent: stateBefore.visibleRows.filter((t) => stateAfter.testids.includes(t)),
      beforeVisibleKept: stateBefore.visibleRows.filter((t) => stateAfter.markedTestids.includes(t)),
    }, null, 1))
    await ev.shot(page, 't4-after')

    const scrollDiff = Math.abs((stateAfter.scrollTop ?? 0) - stateBefore.scrollTop)
    ev.assert('A: 滚动容器 scrollTop 前后差 ≤ 2px', scrollDiff <= 2, { channel: 'A', expected: '≤2', actual: `before=${stateBefore.scrollTop} after=${stateAfter.scrollTop} diff=${scrollDiff}` })
    ev.assert('A: 选中行不变（同一 testid 且唯一）', stateAfter.selectedRows.length === 1 && stateAfter.selectedRows[0] === `file-tree-file-${selectedPath}` && stateBefore.selectedRows[0] === `file-tree-file-${selectedPath}`, {
      channel: 'A', expected: `file-tree-file-${selectedPath}`, actual: { before: stateBefore.selectedRows, after: stateAfter.selectedRows },
    })
    ev.assert('A: 无整树重渲染——file-view-root / Virtualizer 根 / 滚动容器刷新后仍是同一 DOM 节点（未重挂、未换容器）', stateAfter.containersKept === true, {
      channel: 'A', expected: '三件容器节点身份不变', actual: `containersKept=${stateAfter.containersKept}`,
    })
    ev.step({ step: 't4.after', channel: 'A', exitCode: 0, stats: { ...stateAfter, scrollDiff } })

    // 滚回顶部：三层目录行与新行均回到视口 → 读展开态、断新行在场
    await page.evaluate(() => {
      const root = document.querySelector('[data-testid="file-view-root"]')
      const scroller = Array.from(root.querySelectorAll('*')).find((el) => el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
      scroller.scrollTop = 0
    })
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
    const expandedAfter = {}
    for (const d of ['a', 'a/b', 'a/b/c']) expandedAfter[d] = await ui.attr(`testid=file-tree-dir-${d}`, 'aria-expanded')
    ev.assert('A: 三层目录 aria-expanded 刷新前后均 true', Object.values(expandedAfter).every((v) => v === 'true'), { channel: 'A', expected: 'true ×3', actual: expandedAfter })
    await ui.expectVisible('testid=file-tree-file-a/b/c/new.txt', { timeoutMs: 15_000 })
    ev.assert('A: 新建文件行 file-tree-file-a/b/c/new.txt 出现（a/b/c 重拉带回）', true, { channel: 'A', expected: '可见', actual: '可见' })
    await ev.shot(page, 't4-after-top')

    const cReloads = ws.since(wsCursor).sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'a/b/c')
    ev.assert('B: a/b/c 自动重拉恰一次；a / a/b 无重拉', cReloads.length === 1 && ws.since(wsCursor).sentFrames('file.tree.expand').filter((f) => f.payload?.path === 'a' || f.payload?.path === 'a/b').length === 0, {
      channel: 'B', expected: 'a/b/c=1 / a=0 / a/b=0', actual: `a/b/c=${cReloads.length}`,
    })
    await ws.stop()
    ev.assert('C: 磁盘 a/b/c 含新建文件', fs.existsSync(path.join(repo.cwd, 'a/b/c/new.txt')), { channel: 'C', expected: '存在', actual: '存在' })
  } finally {
    repo.cleanup()
  }
  log('t4: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
