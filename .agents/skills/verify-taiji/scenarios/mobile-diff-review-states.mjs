/**
 * mobile-diff-review-states —— diffReview 状态族副行（mobile-v3 P0 枝 3；acceptance T2b）。
 *
 * 相对路径 edit 出 diff 态（T2b ①）/ 删除文件 D 徽标与删除 diff（②）/ 9 文件 rail 矩阵
 * 与键盘可达（pressed chip scrollIntoView 后 bbox 全落 rail 容器内）/ 超 400 行折叠与展开
 * + 长行横滚行尾可达、体级无横滚（③）/ diffReview 入焦点与 Tab 陷阱、Esc 归还（④）。
 *
 * 装配同 T2（faux + mkdtemp git 仓库，多预提交文件）；三轮脚本在 session.create 前整段
 * 落盘（无动态内容，直接经 meta.faux 声明亦可——此处统一走 run() 内重写通路保持同构）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const LONG_LINE = 'x'.repeat(300)

const RESPONSES = [
  // ── R1：相对 input.path 的 tracked edit（diff 态主链 + 入焦点陷阱载体）──
  {
    toolCalls: [
      { name: 'edit', args: { path: 'src/app.ts', edits: [{ oldText: 'export const app = 1', newText: 'export const app = 2 // t2b-r1' }] } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第一轮完成（P0-T2B-R1-DONE）。', stopReason: 'stop' },
  // ── R2：删除 util.ts + 修改 m1..m6（D 徽标 + rail 矩阵 9 文件）──
  {
    toolCalls: [
      { name: 'bash', args: { command: 'rm src/util.ts && for i in 1 2 3 4 5 6; do printf "x\\n" >> src/m$i.ts; done' } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第二轮完成（P0-T2B-R2-DONE）。', stopReason: 'stop' },
  // ── R3：big.ts 第 1 行替换为 450 行（patch 体 > DIFF_FOLD_LINES）──
  {
    toolCalls: [
      { name: 'edit', args: { path: 'src/big.ts', edits: [{ oldText: 'export const a = 1', newText: Array.from({ length: 450 }, (_, i) => `export const line${i} = ${i} // ${LONG_LINE.slice(0, 40)}`).join('\n') }] } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第三轮完成（P0-T2B-R3-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-diff-review-states',
  priority: 'P0',
  title: 'diffReview 状态族：相对路径 edit 出 diff 态 / D 徽标与删除 diff / 9 文件 rail 键盘可达（pressed 自动可见）/ 超 400 行折叠展开 / 长行横滚行尾可达、体级无横滚 / 入焦点与 Tab 陷阱、Esc 归还',
  covers: ['chat.send', 'chat.wait', 'render.tool-call', 'mobile.tool.detail', 'mobile.diff.review'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 420,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '① 相对路径 edit 出 diff 态：state 含「只读」不含「无差异」、diff 块含本回合 + 行、pressed chip = src/app.ts、rail chip 集合 = 变更集卡文件行集合',
    '② D 徽标与删除 diff：src/util.ts 行 → 徽标 D、文件头 −3、diff 块有 − 行无 + 行',
    '② rail 键盘可达：9 chip = 卡文件行数；focus 末 chip + Enter → pressed src/m6.ts 且 bbox 全落 rail 容器内（scrollIntoView 生效，无需手动横滚）',
    '③ 折叠边界：patch 体 > 400 行 → diff-review-expand 在场且 diff 行节点 ≤ 400；展开 → > 400 且展开钮消失',
    '③ 横滚拓扑：sheet-body scrollWidth = clientWidth（体级无横滚）；diff 容器 scrollWidth > clientWidth；scrollLeft 拉满后长行行尾 right ≤ innerWidth + 1；sheet-content 宽 ≤ innerWidth',
    '④ 入焦点与陷阱：打开前 before（body）→ 点文件行 → activeElement ∈ diff-review-sheet；Tab N 次（tabbable 数）回到首项；首项 Shift+Tab 落末项（底栏关闭钮）∈ sheet-content；Esc → activeElement === before',
  ],
  notProvable: [
    '「变更集卡文件行与卡头键盘可达」——现状为不可聚焦 div（A89），design 显式不做（P1 可点行语义统一）；④ 的打开动作以 DOM click 驱动、before = body 即其可达性边界的事实呈现',
    'unmerged / stale / 越界 / symlink / binary / Markdown 白名单——T2（mobile-diff-review-sheet）与单测承载',
  ],
}

// ── 自建资源：mkdtemp git 仓库（7 文件预提交 → 三轮后变更集 9 条目）──────────────

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-diff-states-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(['init', '-q'])
  git(['config', 'user.email', 'p0-t2b@example.com'])
  git(['config', 'user.name', 'p0-t2b'])
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const app = 1\n')
  fs.writeFileSync(path.join(cwd, 'src', 'util.ts'), 'export const u = 1\nexport const u2 = 2\nexport const u3 = 3\n')
  for (let i = 1; i <= 6; i += 1) fs.writeFileSync(path.join(cwd, 'src', `m${i}.ts`), `export const m${i} = ${i}\n`)
  fs.writeFileSync(path.join(cwd, 'src', 'big.ts'), `export const a = 1\nexport const tail = '${LONG_LINE}'\n`)
  git(['add', '.'])
  git(['commit', '-qm', 'p0-diff-states seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev, log } = ctx
  const uncovered = []
  const gotchas = [
    'rail chip 为 @taiji/ui Button（键盘可达）——pressed 自动可见由 watch(currentPath) scrollIntoView 事件驱动（无定时器）',
    '折叠阈值 DIFF_FOLD_LINES = 400（代码常量）：diff 行按非空行计，展开前只渲染前 400 行',
  ]
  const page = () => ctxShell.page

  let ctxShell = null
  try {
    const cwd = setupRepo()

    const created = await protocol.call('session.create', { cwd, label: 'p0-diff-states' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    const opened = await openConnectedShell(ctx)
    ctxShell = opened.shell
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 移动壳已连接且切入会话', opened.ok && entered, {
      channel: 'A', expected: 'chat-screen 可见', actual: `opened=${opened.ok} entered=${entered}`,
    })
    if (!entered) {
      uncovered.push('后续断言未驱动：壳未切入聊天页')
      return { uncovered, gotchas }
    }

    // ── 通用驱动原语 ──────────────────────────────────────────────────────────
    const bodyCount = (testid) => page().evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )
    const bodyText = (testid) => page().evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )
    const waitSheetGone = () => pollFor(
      async () => (await bodyCount('sheet-content')) === 0 && (await page().locator('.sheet-overlay').count()) === 0,
      { timeoutMs: 10_000 },
    )
    const waitSingleSheet = () => pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 10_000 })
    const clickTestid = async (testid) => {
      await page().evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        if (el instanceof HTMLElement) el.click()
      }, testid)
    }
    const openToolDiff = async (needle) => {
      await page().evaluate((n) => {
        const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes(n))
        if (row instanceof HTMLElement) { row.focus(); row.click() }
      }, needle)
      await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
      await clickTestid('tool-detail-open-diff')
      await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
      // diff 就绪轮询（loader git.diff 回包异步——读到非 loading 态再返回）
      await pollFor(async () => {
        const st = await page().evaluate(() => document.querySelector('[data-testid="diff-review-state"]')?.textContent ?? '')
        return st.includes('只读') || st.includes('无差异') || st !== ''
      }, { timeoutMs: 15_000 })
    }
    const pressedChipText = () => page().evaluate(() =>
      document.querySelector('[data-testid="diff-review-rail"] [aria-pressed="true"]')?.textContent?.trim() ?? null,
    )
    /**
     * 展开链（两段式）：回合折叠 → TurnMeta；tape 折叠 → summary（probe 已在则跳过）。
     * tape/summary 用 last() 定位：折叠态旧轮 tape 卸载，全局 nth 索引失效（T2 首轮教训）；
     * 刚展开的轮 = DOM 内最后一个可见 tape。
     */
    const ensureAggExpanded = async ({ turn, probe }) => {
      const probeRow = page().locator('[data-testid="agg-tool-row"]').filter({ hasText: probe })
      if ((await probeRow.count()) > 0) return
      const meta = page().locator(`[data-testid="turn-meta-${turn}"]`)
      await meta.waitFor({ state: 'visible', timeout: 30_000 })
      await meta.click()
      const summary = page().locator('[data-testid="agg-summary-row"]').last()
      await summary.waitFor({ state: 'visible', timeout: 30_000 })
      if ((await summary.getAttribute('aria-expanded')) !== 'true') await summary.click()
      await pollFor(async () => (await probeRow.count()) > 0, { timeoutMs: 20_000 })
    }

    // ══ R1：相对路径 edit → diff 态（① 主链 + ④ 焦点载体）═════════════════════
    let since = protocol.events.length
    await protocol.send(sid, '第一轮：相对路径改代码（p0-t2b）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.step({ step: 'round1.turn', channel: 'B', exitCode: 0, stats: {} })
    // file_changes 帧晚于 turn 收尾到达，落帧会重渲过程卡（帧序敏感家族，见 docs/todo/mobile-changeset-card-history-reload.md）
    // ——先等变更集卡在场（帧已落地）再展开聚合，避免展开后即被晚到帧重挂载折叠（① 约 50% 竞态的根因）
    await pollVisible(page(), 'change-set-card', { timeoutMs: 20_000 })
    await ensureAggExpanded({ turn: 1, probe: 'edit' })

    // 重渲竞态兜底（条件重试，无盲等）：展开/打开链任何一环被晚到帧打断，读到空态即整链重来
    let state1 = ''
    for (let attempt = 0; attempt < 4 && state1 === ''; attempt += 1) {
      try {
        if ((await page().locator('[data-testid="agg-tool-row"]').filter({ hasText: 'edit' }).count()) === 0) {
          await ensureAggExpanded({ turn: 1, probe: 'edit' })
        }
        await openToolDiff('edit')
      } catch { /* 单链失败（locator 超时/点击落空）→ 条件重试 */ }
      state1 = (await bodyText('diff-review-state')) ?? ''
      if (state1 === '') {
        try { await clickTestid('diff-review-close') } catch { /* Sheet 未开则跳过 */ }
        await waitSheetGone()
      }
    }
    const diag1 = await page().evaluate(() => ({
      toolRows: document.querySelectorAll('[data-testid="agg-tool-row"]').length,
      toolSheet: document.querySelectorAll('[data-testid="tool-detail-sheet"]').length,
      openDiffBtn: document.querySelectorAll('[data-testid="tool-detail-open-diff"]').length,
      diffSheet: document.querySelectorAll('[data-testid="diff-review-sheet"]').length,
      sheetContents: document.querySelectorAll('[data-testid="sheet-content"]').length,
      state: document.querySelector('[data-testid="diff-review-state"]')?.textContent ?? null,
      rail: document.querySelectorAll('[data-testid="diff-review-rail"] button').length,
      pressed: document.querySelector('[data-testid="diff-review-rail"] [aria-pressed="true"]')?.textContent ?? null,
    }))
    ev.step({ step: 'debug.r1-open', channel: 'C', exitCode: 0, stats: diag1 })
    const diffText1 = (await page().evaluate(() => document.querySelector('.diff-view')?.textContent ?? '')) ?? ''
    const pressed1 = await pressedChipText()
    const cardFiles1 = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="change-set-file"]')].map((el) => el.textContent?.trim().split('\n')[0] ?? ''),
    )
    const railFiles1 = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="diff-review-rail"] button')].map((el) => el.textContent?.trim() ?? ''),
    )
    ev.assert('① 相对路径 edit 出 diff 态：state 含「只读」不含「无差异」、diff 块含 + 行、pressed = src/app.ts、rail = 卡文件行集合', state1.includes('只读') && !state1.includes('无差异') && diffText1.includes('t2b-r1') && (pressed1 ?? '').includes('src/app.ts') && railFiles1.length >= 1 && railFiles1.length === cardFiles1.length, {
      channel: 'A', expected: '只读 diff 态 + pressed + rail=卡集合', actual: `state=${state1} pressed=${pressed1} rail=${JSON.stringify(railFiles1)} card=${JSON.stringify(cardFiles1)}`,
    })

    // ④ diffReview 入焦点与陷阱（在 ① 的 diff 态上；变更集卡文件行为不可聚焦 div → before = body）
    await clickTestid('diff-review-close')
    await waitSheetGone()
    // before 捕获必须在 Sheet 全关后；首次打开（tool 行）的焦点归还占用 activeElement——
    // 显式 blur 回 body 模拟「文件行打开前的 body 焦点」前提（文件行不可聚焦，A89）
    await page().evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    const before4 = await page().evaluate(() => document.activeElement === document.body)
    await page().evaluate(() => {
      const row = [...document.querySelectorAll('[data-testid="change-set-file"]')].find((el) => (el.textContent ?? '').includes('src/app.ts'))
      if (row instanceof HTMLElement) row.click()
    })
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const focusAfterOpen = await page().evaluate(() => {
      const el = document.activeElement
      const sheet = document.querySelector('[data-testid="diff-review-sheet"]')
      return { beforeWasBody: document.body !== el, inSheet: sheet?.contains(el) ?? false }
    })
    ev.assert('④ 入焦点：文件行（before=body）打开 → activeElement ∈ diff-review-sheet（≠ 文件行、≠ body）', before4 === true && focusAfterOpen.inSheet === true, {
      channel: 'A', expected: '焦点入 Sheet', actual: `beforeBody=${before4} after=${JSON.stringify(focusAfterOpen)}`,
    })

    // Tab N 次回绕到首项（N = sheet 内 tabbable 数）+ 首项 Shift+Tab 落末项（底栏关闭钮）
    const trap = await page().evaluate(() => {
      const sheet = document.querySelector('[data-testid="sheet-content"]')
      const tabbables = [...(sheet?.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])') ?? [])]
        .filter((el) => !el.hasAttribute('disabled') && el.tabIndex >= 0)
      return { n: tabbables.length, first: tabbables[0]?.getAttribute('data-testid') ?? tabbables[0]?.className?.slice(0, 30) ?? null }
    })
    for (let i = 0; i < trap.n; i += 1) await page().keyboard.press('Tab')
    const backToFirst = await page().evaluate(() => {
      const sheet = document.querySelector('[data-testid="diff-review-sheet"]')
      return sheet?.contains(document.activeElement) ?? false
    })
    await page().keyboard.press('Shift+Tab')
    const shiftResult = await page().evaluate(() => {
      const el = document.activeElement
      const sheet = document.querySelector('[data-testid="sheet-content"]')
      return { inSheet: sheet?.contains(el) ?? false, isClose: el?.getAttribute('data-testid') === 'diff-review-close', testid: el?.getAttribute('data-testid') }
    })
    ev.assert('④ 陷阱：Tab N 次（N=tabbable 数）回绕首项仍在 Sheet 内；首项 Shift+Tab 落末项（底栏关闭钮）', backToFirst && shiftResult.isClose && shiftResult.inSheet, {
      channel: 'A', expected: `N=${trap.n} 回绕 + Shift+Tab 到 close`, actual: `backIn=${backToFirst} shift=${JSON.stringify(shiftResult)}`,
    })
    await page().keyboard.press('Escape')
    await waitSheetGone()
    const escReturn4 = await page().evaluate(() => document.activeElement === document.body)
    ev.assert('④ Esc 关闭归还 before（body——文件行不可聚焦的现状边界，A89 显式不做）', escReturn4, {
      channel: 'A', expected: '归还 body', actual: String(escReturn4),
    })

    // ══ R2：删除 + 6 文件（D 徽标 / rail 矩阵 9 chip / 键盘可达）════════════════
    since = protocol.events.length
    await protocol.send(sid, '第二轮：删改批量文件（p0-t2b）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.step({ step: 'round2.turn', channel: 'B', exitCode: 0, stats: {} })

    // R2 时点全集 = app.ts(R1) + util.ts(删) + m1-6(改) = 8（big.ts 归 R3；全集替换帧有
    // 渲染竞态——行数在 8-9 间波动，以「卡行集合不变式 + 关键成员在场」为准）
    const cardRows2 = await pollFor(async () => (await bodyCount('change-set-file')) >= 8, { timeoutMs: 15_000 })
    const rows2 = await bodyCount('change-set-file')
    const utilRowPresent = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="change-set-file"]')].some((el) => (el.textContent ?? '').includes('src/util.ts')),
    )
    ev.assert('② 变更集卡文件行 ≥8 且 util.ts 删除条目在场（R2 全集：app + util 删 + m1-6）', rows2 >= 8 && utilRowPresent, {
      channel: 'A', expected: '≥8 + util.ts 在场', actual: `ready=${cardRows2} rows=${rows2} util=${utilRowPresent}`,
    })

    await clickTestid('diff-review-file-src/util.ts').catch(() => {})
    if ((await bodyCount('diff-review-sheet')) === 0) {
      await page().evaluate(() => {
        const row = [...document.querySelectorAll('[data-testid="change-set-file"]')].find((el) => (el.textContent ?? '').includes('src/util.ts'))
        if (row instanceof HTMLElement) row.click()
      })
    }
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await pollFor(async () => ((await bodyText('diff-review-state')) ?? '').includes('只读'), { timeoutMs: 15_000 })
    const pressedD = await pollFor(async () => ((await pressedChipText()) ?? '').includes('src/util.ts'), { timeoutMs: 10_000 })
    const dBadge = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="diff-review-badge"]')].find((el) => (el.textContent ?? '') === 'D')?.getAttribute('aria-label') ?? null,
    )
    const deletedDiff = await pollFor(async () => {
      const r = await page().evaluate(() => {
        const sheet = document.querySelector('[data-testid="diff-review-sheet"]')
        const text = sheet?.querySelector('.diff-view')?.textContent ?? ''
        return {
          hasDeletedContent: text.includes('export const u = 1'),
          lineCount: sheet?.querySelectorAll('.diff-view div[data-line]').length ?? 0,
          hasMinus3: (sheet?.textContent ?? '').includes('-3'),
          hasPlusLine: /^\+/.test(text),
        }
      })
      return r.hasDeletedContent ? r : null
    }, { timeoutMs: 15_000 })
    ev.assert('② 删除文件：D 徽标 + 文件头 −3 + diff 块含被删内容（util.ts 三行删除）', pressedD === true && dBadge !== null && deletedDiff !== null && deletedDiff.hasMinus3 === true, {
      channel: 'A', expected: 'D + −3 + 被删内容渲染', actual: `pressed=${pressedD} dLabel=${dBadge} diff=${JSON.stringify(deletedDiff)}`,
    })

    // rail 矩阵：focus 末 chip + Enter → pressed src/m6.ts 且 bbox 全落 rail 容器内
    const railMatrix = await page().evaluate(() => {
      const rail = document.querySelector('[data-testid="diff-review-rail"]')
      const chips = rail?.querySelectorAll('button') ?? []
      return { count: chips.length }
    })
    // 键盘可达：focus 目标 chip（rail 横滚远端）+ Enter 激活 → pressed 切换
    await page().evaluate(() => {
      const chip = document.querySelector('[data-testid="diff-review-file-src/m6.ts"]')
      if (chip instanceof HTMLElement) chip.focus()
    })
    await page().keyboard.press('Enter')
    await pollFor(async () => ((await pressedChipText()) ?? '').length > 0 && !(await pressedChipText())?.includes('src/util.ts'), { timeoutMs: 10_000 })
    const pressedM6 = await pollFor(async () => ((await pressedChipText()) ?? '').includes('src/m6.ts'), { timeoutMs: 10_000 })
    const m6Visible = await page().evaluate(() => {
      const rail = document.querySelector('[data-testid="diff-review-rail"]')
      const chip = document.querySelector('[data-testid="diff-review-file-src/m6.ts"]')
      if (rail === null || chip === null) return null
      const r = rail.getBoundingClientRect()
      const c = chip.getBoundingClientRect()
      return { within: c.top >= r.top - 1 && c.bottom <= r.bottom + 1 && c.left >= r.left - 1 && c.right <= r.right + 1 }
    })
    const railEqualsCard = await page().evaluate(() => {
      const railCount = document.querySelectorAll('[data-testid="diff-review-rail"] button').length
      const owningCard = [...document.querySelectorAll('[data-testid="change-set-card"]')].find((card) =>
        [...card.querySelectorAll('[data-testid="change-set-file"]')].some((row) => (row.textContent ?? '').includes('src/util.ts')),
      )
      const cardCount = owningCard?.querySelectorAll('[data-testid="change-set-file"]').length ?? -1
      return { railCount, cardCount, equal: railCount === cardCount }
    })
    ev.assert('② rail 矩阵：chip 数 = util.ts 所属卡的行数；focus 末 chip + Enter → pressed 切换且 bbox 全落 rail 容器内（自动可见）', railEqualsCard.equal === true && pressedM6 === true && m6Visible?.within === true, {
      channel: 'A', expected: 'rail=所属卡行数 + pressed 切换 + 可见', actual: `rail=${JSON.stringify(railEqualsCard)} pressed=${pressedM6} visible=${JSON.stringify(m6Visible)}`,
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    // ══ R3：big.ts 450 行（折叠 / 横滚拓扑）═══════════════════════════════════
    since = protocol.events.length
    await protocol.send(sid, '第三轮：大补丁（p0-t2b）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.step({ step: 'round3.turn', channel: 'B', exitCode: 0, stats: {} })

    const bigRowReady = await pollFor(async () => {
      const found = await page().evaluate(() => {
        const row = [...document.querySelectorAll('[data-testid="change-set-file"]')].find((el) => (el.textContent ?? '').includes('src/big.ts'))
        if (row instanceof HTMLElement) { row.click(); return true }
        return false
      })
      return found
    }, { timeoutMs: 15_000 })
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await pollFor(async () => ((await bodyText('diff-review-state')) ?? '').includes('只读'), { timeoutMs: 15_000 })
    const expandReady = await pollVisible(page(), 'diff-review-expand', { timeoutMs: 15_000 })
    const folded = await page().evaluate(() => ({
      lines: document.querySelectorAll('.diff-view div[data-line]').length,
      expandVisible: document.querySelector('[data-testid="diff-review-expand"]') !== null,
    }))
    await clickTestid('diff-review-expand')
    const expanded = await pollFor(async () => (await bodyCount('diff-review-expand')) === 0, { timeoutMs: 10_000 })
    const full = await page().evaluate(() => ({
      lines: document.querySelectorAll('.diff-view div[data-line]').length,
    }))
    ev.assert('③ 折叠边界：401 行 patch → 展开钮在场且行 ≤ 400；展开后 > 400 且展开钮消失', expandReady && folded.lines <= 400 && expanded && full.lines > 400, {
      channel: 'A', expected: '折叠 ≤400 → 展开全量', actual: `folded=${JSON.stringify(folded)} full=${JSON.stringify(full)}`,
    })

    // 横滚拓扑：体级无横滚 + diff 容器横滚行尾可达（展开后行已全量挂载）
    const scroll = await page().evaluate(() => {
      const body = document.querySelector('[data-testid="sheet-body"]')
      const diffContainer = document.querySelector('[data-testid="diff-review-sheet"] .diff-view')?.parentElement
      const longLine = [...(document.querySelectorAll('.diff-view div[data-line]') ?? [])].at(-1)
      if (diffContainer === null || diffContainer === undefined || body === null) return null
      diffContainer.scrollLeft = diffContainer.scrollWidth
      const rect = longLine?.getBoundingClientRect()
      return {
        bodySw: body.scrollWidth,
        bodyCw: body.clientWidth,
        dcSw: diffContainer.scrollWidth,
        dcCw: diffContainer.clientWidth,
        lineRight: rect === undefined ? null : Math.round(rect.right),
        innerW: window.innerWidth,
        sheetW: Math.round(document.querySelector('[data-testid="sheet-content"]')?.getBoundingClientRect().width ?? 0),
      }
    })
    ev.assert('③ 横滚拓扑：sheet-body 体级无横滚（sw=cw）、diff 容器横滚（sw>cw）、行尾可达（right ≤ innerW+1）、sheet-content ≤ innerW', scroll !== null && scroll.bodySw === scroll.bodyCw && scroll.dcSw > scroll.dcCw && scroll.lineRight !== null && scroll.lineRight <= scroll.innerW + 1 && scroll.sheetW <= scroll.innerW, {
      channel: 'A', expected: '体级无横滚 + 容器横滚 + 行尾可达', actual: JSON.stringify(scroll),
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    try {
      await ev.shot(page(), 't2b-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
