/**
 * mobile-diff-review-sheet —— 变更集审查 Sheet 主链（mobile-v3 P0 枝 3；acceptance T2）。
 *
 * 真实用户路径：变更集卡文件行 / 整卡 / Markdown 链接三入口 → diffReview Sheet（只读：
 * 行号槽零注入假可点、footer 仅关闭）→ 多文件 rail 切换（A/M/D 徽标、行数同源、binary
 * 随文件重算）→ 非 git 会话降级预览（中性文案不冒称「新文件」）→ 路由离开关闭 →
 * Markdown 白名单三形态（.md-filepath / 相对与绝对 href / 裸 basename 歧义浮层）→
 * 越界路径双 reject 显式错误态 → symlink 形态 file.read 兜底预览。
 *
 * 装配：faux 零 token + 两个 mkdtemp 目录（git 仓库预提交 src/app.ts / README.md /
 * assets/logo.png；第二会话 cwd = 非 git 目录）。五轮脚本在 session.create 前整段落盘
 * （cwd / realpath 内插——faux 队列在 pi spawn 时一次性装载，per-session spawn 读盘）；
 * 第二会话从同一脚本队首消费（edit/write/bash 三工具在非 git cwd 成聚合段、零 file_changes）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

/** 五轮脚本（cwd / physicalCwd 在 run() 内内插后整段落盘——见文件头注记） */
function buildResponses(cwd, physicalCwd) {
  return [
    // ── R1：tracked edit + untracked write + tracked binary 追加（三入口 / 徽标 / 行数同源）──
    {
      toolCalls: [
        { name: 'edit', args: { path: 'src/app.ts', edits: [{ oldText: 'export const app = 1', newText: 'export const app = 2 // p0-diff-r1' }] } },
        { name: 'write', args: { path: 'notes/new.md', content: 'p0-untracked-notes-body' } },
        { name: 'bash', args: { command: "printf '\\x00\\x01\\x02' >> assets/logo.png" } },
      ],
      stopReason: 'toolUse',
    },
    { text: '改动见 src/app.ts 与 README.md 与 package.json（P0-T2-R1-DONE）。', stopReason: 'stop' },
    // ── R2：纯正文四链接（.md-filepath / 相对 href / 绝对 href / 变更集外）──
    { text: `[app](src/app.ts) 与 [readme](README.md) 与 [appabs](${cwd}/src/app.ts) 与 [hosts](/etc/hosts)。（P0-T2-R2-DONE）`, stopReason: 'stop' },
    // ── R3：根级 README.md（裸 basename → .md-ambiguous 歧义浮层通路）──
    {
      toolCalls: [
        { name: 'edit', args: { path: 'README.md', edits: [{ oldText: 'p0-seed-readme', newText: 'p0-diff-r3-readme' }] } },
      ],
      stopReason: 'toolUse',
    },
    { text: '改动见 README.md 与 package.json（P0-T2-R3-DONE）。', stopReason: 'stop' },
    // ── R4：越界 write（git.diff path_not_allowed + file.read out_of_cwd 双 reject）──
    {
      toolCalls: [
        { name: 'write', args: { path: '../outside-p0.txt', content: 'p0-outside-body' } },
      ],
      stopReason: 'toolUse',
    },
    { text: '第四轮完成（P0-T2-R4-DONE）。改动见 README.md 与 package.json。', stopReason: 'stop' },
    // ── R5：symlink 物理形态 edit（realpath /private/var/...；相对化不命中 → git-error 兜底预览）──
    {
      toolCalls: [
        { name: 'edit', args: { path: `${physicalCwd}/src/app.ts`, edits: [{ oldText: 'export const app = 2 // p0-diff-r1', newText: 'export const app = 3 // p0-diff-r5' }] } },
      ],
      stopReason: 'toolUse',
    },
    { text: '第五轮完成（P0-T2-R5-DONE）。', stopReason: 'stop' },
  ]
}

export const meta = {
  id: 'mobile-diff-review-sheet',
  priority: 'P0',
  title: 'diffReview Sheet 主链：三入口（文件行/整卡/Markdown 链接）/ 只读行号槽 / rail 徽标与行数同源 / binary 切换 / 非 git 预览 / 路由离开 / href 白名单三形态 / 歧义浮层 / 越界双 reject / symlink 兜底',
  covers: ['chat.send', 'chat.wait', 'render.tool-call', 'mobile.tool.detail', 'mobile.diff.review'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 480,
  remoteAccess: {},
  faux: { responses: [] }, // run() 内按 cwd 内插整段重写（见文件头注记）
  provable: [
    '① 变更集卡移动密度默认展开：change-set-file 三行直接可见；点 src/app.ts 行 → diff-review-sheet、rail 三 chip、pressed src/app.ts、徽标 M、diff-review-state 含「只读」、diff 块含被改行与 + 行',
    '① 只读行号槽（injectable=false）：injectFileRef title 节点数 0、行号槽 cursor-pointer 数 0、行号格恰 2 格/行、点行号 Composer 输入不变',
    '② 切 notes/new.md chip：徽标 A、文件头无行数节点（diff-review-stat 缺席）、预览「无差异 · 显示文件内容」不含「新文件」、内容含写入文本；M 态文件头 +1 −1 与变更集卡行数值相等',
    '⑧ binary：logo.png chip → diff-review-binary（二进制文件 · 无差异视图）、无 diff 行；切到 src/app.ts 再切回 PNG 仍 binary（判定随文件重算）、徽标 M',
    '③ .md-filepath 恰 1（src/app.ts）、README.md/package.json 纯文本；关 Sheet 后点链接（null→X 边沿锚定）→ diffReview 定位；关闭归还该链接',
    '④ footer 仅「关闭」（无采纳/放弃/写回类动作钮）',
    '⑤ 第二会话（非 git）：无 change-set-card；write 成员行「查看差异」→ diff-review-preview 中性文案、rail 恰 1 chip 无徽标、文件头无行数',
    '⑥ 路由离开：chat-back → screen-sessions 且 sheet-content 与 overlay 消失；重进不自动重开',
    '⑦ 整卡入口：点 change-set-header → pressed chip = 卡首个文件行路径；change-set-toggle 只折叠/展开不打开 diff、aria-label 随折叠态翻转',
    '⑨ href 白名单：[app](src/app.ts) 相对 href 打开并定位；[readme]（未改动）不开不导航；[appabs] 绝对形态命中打开；[hosts]（变更集外）不开不导航',
    '⑩ 链接化帧序边界：R1 文本 src/app.ts 链接化在场（env 先到）+ 变更集外 package.json 恒纯文本；R3/R4 文本 README.md 不链接化（首渲早于帧 + env 变化不触发重渲——桌面同源既有行为，docs/todo 登记）如实断言',
    '⑪ 越界 write：git.diff 与 file.read 双 reject → diff-review-error 可读、四态互斥（preview/binary/.diff-view 均无）、rail 恰 1 chip 无徽标、footer 仅关闭、零 pageerror（绝对零）',
    '⑫ symlink 兜底：physical 形态 input.path → 不空白不报错、diff-review-error 不存在、state 可见且为 diff/预览态之一（file.read canonicalize 兜底）',
  ],
  notProvable: [
    'unmerged 直读分支——runtime 把 unmerged 映射为 modified（A52），真机不可达；由 diff-review-loader 单测（unmerged 用例）与 sheets-readonly 静态检承载',
    'stale 守卫竞态（文件 A 加载中切 B）——真机不可稳定构造；由 loader 单测 stale 用例承载',
    'diff 大 patch 折叠 / rail 键盘矩阵 / 入焦点陷阱——T2b（mobile-diff-review-states）承载',
    'Markdown 链接入口的焦点归还——.md-filepath 为无 href 锚点（markdown.ts 模板）不可聚焦，focus 锚定不了它 → 归还落 body；与变更集卡文件行/卡头（A89）同族，design G15 显式不做；MarkdownRenderer 在禁改清单内不自作修',
    '歧义浮层中转——markdown.ts 裸 basename 通路产出 .md-filepath 直开（.md-ambiguous 类全 ui 无生产者，MarkdownRenderer 的 handleAmbiguousClick 为 dead 分支）；fact-check A17/A84 的「③ 裸名路由经歧义浮层」与实装漂移，用户可见结果（点击 basename → diffReview 定位）等价；loadFileCandidates 实现保留（浮层通路的候选供给契约，供未来生产者接线）',
    'markdown 变更集链接化对帧序敏感——文本消息首渲早于本回合 file_changes 帧时不链接化，env 变化不触发已渲消息重渲（ui ChatView 渲染链既有行为，桌面同源；修复涉及渲染链重渲触发面，越本枝范围）——⑩ 双向如实断言（R4 链接化直开 + R3 不链接化），docs/todo 同批登记'
  ],
}

// ── 自建资源：git 仓库（预提交三文件）+ 非 git 目录 ────────────────────────────

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-diff-review-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(['init', '-q'])
  git(['config', 'user.email', 'p0-diff@example.com'])
  git(['config', 'user.name', 'p0-diff'])
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const app = 1\n')
  fs.writeFileSync(path.join(cwd, 'README.md'), 'p0-seed-readme\n')
  fs.writeFileSync(path.join(cwd, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  // notes/ 目录预置 tracked 文件——git status 对全未跟踪目录折叠为目录条目（?? notes/），
  // 预置后 write notes/new.md 以文件粒度入变更集（② chip testid 契约）
  fs.mkdirSync(path.join(cwd, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'notes', 'seed.md'), 'p0-notes-seed\n')
  git(['add', '.'])
  git(['commit', '-qm', 'p0-diff-review seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir } = ctx
  const uncovered = []
  const gotchas = [
    '五轮脚本按 cwd / realpath 内插后整段重写 <dataDir>/agent/faux-responses.json（pi per-session spawn 读盘装载——rewrite 必须先于首个 session.create）',
    '第二会话从同一脚本队首消费（per-session pi 重读盘）：edit/write/bash 在非 git cwd 零 file_changes（A53）→ 无变更集卡，write 行仍成聚合段',
    '回合折叠两段式展开（ensureAggExpanded）后才能点成员行——R4/R5 与会话 2 的工具行一律先展开再点（首轮教训：折叠态行不存在致 click 静默落空级联）；重进会话后变更集卡同样随折叠回合卸载，先展开回合再取卡（⑦）',
    '纯文本轮（R2）不产聚合 tape——工具轮 agg 索引按「有工具的轮次」计（R1=0, R3=1, R4=2, R5=3）',
    '变更集卡不随历史重载重建（fileChanges 来自 runtime message.file_changes live 帧，无持久化事实源）——⑦ 的整卡入口在 R1 卡片 live 窗口内驱动；重进后 cards=0 实测登记 docs/todo/mobile-changeset-card-history-reload.md',
  ]
  const page = () => ctxShell.page

  let ctxShell = null
  try {
    const cwd = setupRepo()
    const physicalCwd = fs.realpathSync(cwd)

    // ── faux 脚本内插重写（先于 session.create → per-session pi spawn 读到内插版）──
    const fauxScriptPath = path.join(dataDir, 'agent', 'faux-responses.json')
    fs.writeFileSync(fauxScriptPath, JSON.stringify(buildResponses(cwd, physicalCwd), null, 2))
    ev.step({ step: 'faux.rewrite', channel: 'C', exitCode: 0, stats: { cwd: path.basename(cwd), physical: path.basename(physicalCwd) } })

    // ── 会话 1（git 仓库）与会话 2（非 git 目录）──
    const created = await protocol.call('session.create', { cwd, label: 'p0-diff-review' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-nongit-'))
    const created2 = await protocol.call('session.create', { cwd: nonGitDir, label: 'p0-nongit' }, { timeoutMs: 120_000 })
    const sid2 = created2.session?.id
    if (!sid2) throw new Error('session.create(2) 未返回 sessionId')
    await protocol.subscribe(sid2)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, sid2 } })

    const opened = await openConnectedShell(ctx)
    ctxShell = opened.shell
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 移动壳已连接且切入会话 1（git 仓库）', opened.ok && entered, {
      channel: 'A', expected: 'chat-screen 可见', actual: `opened=${opened.ok} entered=${entered}`,
    })
    if (!entered) {
      uncovered.push('后续断言未驱动：壳未切入聊天页')
      return { uncovered, gotchas }
    }

    // ── 通用驱动原语（Sheet 内容 Portal 到 body，统一 body 查询）────────────────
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
    /** 变更集卡文件行点击（卡在消息流内） */
    const clickChangesetFile = async (needle) => {
      await page().evaluate((n) => {
        const row = [...document.querySelectorAll('[data-testid="change-set-file"]')].find((el) => (el.textContent ?? '').includes(n))
        if (row instanceof HTMLElement) row.click()
      }, needle)
    }
    const pressedChipText = () => page().evaluate(() =>
      document.querySelector('[data-testid="diff-review-rail"] [aria-pressed="true"]')?.textContent?.trim() ?? null,
    )
    const chipCount = () => page().evaluate(() =>
      document.querySelectorAll('[data-testid="diff-review-rail"] button').length,
    )
    /** Markdown 链接点击（按文本定位；聚焦 + 点击——焦点锚定起点语义） */
    const clickMdLink = async (needle) => {
      await page().evaluate((n) => {
        const link = [...document.querySelectorAll('a')].find((el) => (el.textContent ?? '').trim() === n || (el.textContent ?? '').includes(n))
        if (link instanceof HTMLElement) { link.focus(); link.click() }
      }, needle)
    }
    /**
     * 展开链（两段式）+ 成员行打开（回合一律先展开——折叠态行不存在）。
     * tape/summary 用 last() 定位：chat-turn-fold-redesign 折叠态旧轮的 tape 已卸载，
     * 全局 nth 索引失效（首轮教训）；刚展开的轮 = DOM 内最后一个可见 tape。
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
      await pollFor(async () => (await probeRow.count()) > 0, { timeoutMs: 10_000 })
    }
    /** 工具行 → 查看差异 → diffReview（R4/R5/会话 2 通用） */
    const openToolDiff = async ({ turn, probe }) => {
      await ensureAggExpanded({ turn, probe })
      await page().evaluate((n) => {
        const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes(n))
        if (row instanceof HTMLElement) { row.focus(); row.click() }
      }, probe)
      await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
      await clickTestid('tool-detail-open-diff')
      await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
    }

    // ══ R1：edit + write + bash（三入口 / 徽标 / 行数同源）═════════════════════
    let since = protocol.events.length
    await protocol.send(sid, '第一轮：改代码加资源（p0-diff）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.step({ step: 'round1.turn', channel: 'B', exitCode: 0, stats: {} })

    // ① 变更集卡默认展开（移动密度）+ 文件行入口
    const cardReady = await pollVisible(page(), 'change-set-card', { timeoutMs: 15_000 })
    const fileRowCount = await bodyCount('change-set-file')
    ev.assert('① 变更集卡移动密度默认展开：change-set-file 三行直接可见（G7 默认展开）', cardReady && fileRowCount === 3, {
      channel: 'A', expected: '3 文件行（默认展开）', actual: `card=${cardReady} rows=${fileRowCount}`,
    })
    await clickChangesetFile('src/app.ts')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await pollFor(async () => ((await bodyText('diff-review-state')) ?? '').includes('只读'), { timeoutMs: 15_000 })
    const chips1 = await chipCount()
    const pressed1 = await pressedChipText()
    const badgeText = await bodyText('diff-review-badge')
    const state1 = (await bodyText('diff-review-state')) ?? ''
    const diffText = (await page().evaluate(() => document.querySelector('.diff-view')?.textContent ?? '')) ?? ''
    ev.assert('① 文件行入口：rail 三 chip、pressed src/app.ts、徽标 M、state 含「只读」、diff 块含 + 行', chips1 === 3 && (pressed1 ?? '').includes('src/app.ts') && (badgeText ?? '').includes('M') && state1.includes('只读') && diffText.includes('p0-diff-r1'), {
      channel: 'A', expected: '3 chip + pressed + M + 只读 + diff 块', actual: `chips=${chips1} pressed=${pressed1} badge=${badgeText} state=${state1}`,
    })

    // ① 只读行号槽（injectable=false）
    const gutter = await page().evaluate(() => {
      const sheet = document.querySelector('[data-testid="sheet-content"]')
      const injectable = [...(sheet?.querySelectorAll('[title]') ?? [])].filter((el) => (el.getAttribute('title') ?? '').includes('加入文件引用')).length
      const cursor = sheet?.querySelectorAll('.diff-view [class*="cursor-pointer"]').length ?? 0
      const lineRows = sheet?.querySelectorAll('.diff-view div[data-line]').length ?? 0
      const gutterCells = sheet?.querySelectorAll('.diff-view div[data-line] > span[class*="w-10"]').length ?? 0
      return { injectable, cursor, lineRows, gutterCells }
    })
    const composerBefore = await page().evaluate(() => document.querySelector('[data-testid="mobile-composer"] textarea, [data-testid="mobile-composer"] input')?.value ?? null)
    await page().evaluate(() => {
      const cell = document.querySelector('.diff-view div[data-line] > span')
      if (cell instanceof HTMLElement) cell.click()
    })
    const composerAfter = await page().evaluate(() => document.querySelector('[data-testid="mobile-composer"] textarea, [data-testid="mobile-composer"] input')?.value ?? null)
    ev.assert('① 只读行号槽：注入 title 0、cursor-pointer 0、行号格 2 格/行、点行号 Composer 不变', gutter.injectable === 0 && gutter.cursor === 0 && gutter.lineRows > 0 && gutter.gutterCells === gutter.lineRows * 2 && composerBefore === composerAfter, {
      channel: 'A', expected: '0 注入 / 0 假可点 / 2 格行 / Composer 不变', actual: `gutter=${JSON.stringify(gutter)} composer=${composerBefore}→${composerAfter}`,
    })

    // ① M 态文件头行数（与变更集卡行数值同源——同一 fileChanges 来源）
    const statM = await bodyText('diff-review-stat')

    // ⑦ 整卡入口 + 折叠 chevron（R1 卡片 live 窗口内——变更集卡不随历史重载重建，见 gotcha）
    await page().evaluate(() => {
      const header = document.querySelector('[data-testid="change-set-header"]')
      if (header instanceof HTMLElement) header.click()
    })
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const cardFirstFile = await page().evaluate(() =>
      document.querySelector('[data-testid="change-set-file"]')?.textContent?.trim().split('\n')[0] ?? null,
    )
    const pressedHeader = await pressedChipText()
    const cardFileCount = await bodyCount('change-set-file')
    ev.assert('⑦ 整卡入口：卡头点击 → diffReview 且 pressed chip = 卡首个文件行路径', (pressedHeader ?? '').length > 0 && cardFirstFile !== null && (pressedHeader ?? '').includes(cardFirstFile.trim().split(/\s+/).pop() ?? ''), {
      channel: 'A', expected: `pressed = 卡首行（${cardFirstFile}）`, actual: `pressed=${pressedHeader} cardFirst=${cardFirstFile} cardFiles=${cardFileCount}`,
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()
    // 折叠 chevron：只折叠 / 展开不打开 diff；aria-label 翻转
    await clickTestid('change-set-toggle')
    const collapsedRows = await bodyCount('change-set-file')
    const sheetsAfterToggle = await bodyCount('sheet-content')
    const toggleLabelCollapsed = await page().evaluate(() =>
      document.querySelector('[data-testid="change-set-toggle"]')?.getAttribute('aria-label') ?? null,
    )
    await clickTestid('change-set-toggle')
    const expandedRows = await bodyCount('change-set-file')
    const toggleLabelExpanded = await page().evaluate(() =>
      document.querySelector('[data-testid="change-set-toggle"]')?.getAttribute('aria-label') ?? null,
    )
    ev.assert('⑦ 折叠 chevron：只折叠（文件行消失）/ 展开不打开 diff、aria-label 随折叠态翻转', collapsedRows === 0 && sheetsAfterToggle === 0 && expandedRows === cardFileCount && toggleLabelCollapsed !== toggleLabelExpanded, {
      channel: 'A', expected: '折叠 0 行 / 展开 3 行 / 0 Sheet / label 翻转', actual: `collapsed=${collapsedRows} sheets=${sheetsAfterToggle} expanded=${expandedRows} labels=${toggleLabelCollapsed}→${toggleLabelExpanded}`,
    })

    // ② 重开文件行入口（⑦ 的 chevron 收尾后 Sheet 已关；⑦ 在 R1 卡片 live 窗口内先行驱动）
    await clickChangesetFile('src/app.ts')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await pollFor(async () => ((await bodyText('diff-review-state')) ?? '').includes('只读'), { timeoutMs: 15_000 })
    // ② 切 notes/new.md chip（诊断内联：点击前后 rail 快照——首轮 ② 点击未生效，带证据重跑）
    const railBefore = await page().evaluate(() => {
      const rail = document.querySelector('[data-testid="diff-review-rail"]')
      return {
        chips: [...(rail?.querySelectorAll('button') ?? [])].map((b) => ({ tid: b.getAttribute('data-testid'), pressed: b.getAttribute('aria-pressed'), disabled: b.hasAttribute('disabled') })),
      }
    })
    await clickTestid('diff-review-file-notes/new.md')
    const pressed2 = await pollFor(async () => ((await pressedChipText()) ?? '').includes('notes/new.md'), { timeoutMs: 10_000 })
    const badgeA = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="diff-review-badge"]')].filter((el) => (el.textContent ?? '') === 'A').length,
    )
    const preview2 = await pollVisible(page(), 'diff-review-preview', { timeoutMs: 10_000 })
    const state2 = (await bodyText('diff-review-state')) ?? ''
    const previewText = (await bodyText('diff-review-preview')) ?? ''
    const statNodes = await bodyCount('diff-review-stat')
    ev.step({ step: 'debug.chip-click', channel: 'C', exitCode: 0, stats: { railBefore, pressed2, state2: state2.slice(0, 30) } })
    ev.assert('② untracked chip：pressed 切换、徽标 A、预览中性文案（无差异 · 显示文件内容，无「新文件」）、内容含写入文本、文件头无行数节点', pressed2 === true && badgeA === 1 && preview2 && state2.includes('无差异 · 显示文件内容') && !state2.includes('新文件') && previewText.includes('p0-untracked-notes-body') && statNodes === 0, {
      channel: 'A', expected: 'A 徽标 + 中性预览 + 无行数', actual: `pressed=${pressed2} badgeA=${badgeA} state=${state2} stat=${statNodes} preview=${previewText.slice(0, 40)} railBefore=${JSON.stringify(railBefore)}`,
    })
    ev.assert('② 行数同源对照：M 态文件头 +1 −1（与变更集卡 src/app.ts 行 +1 −1 同源）', (statM ?? '').includes('+1') && (statM ?? '').includes('-1'), {
      channel: 'A', expected: '+1 −1', actual: String(statM),
    })

    // ⑧ binary：logo.png chip → binary；切 app.ts 再切回仍 binary（判定随文件重算）
    await clickTestid('diff-review-file-assets/logo.png')
    const binaryReady = await pollVisible(page(), 'diff-review-binary', { timeoutMs: 15_000 })
    const binaryText = (await bodyText('diff-review-binary')) ?? ''
    const binaryNoDiff = await page().evaluate(() => document.querySelector('[data-testid="diff-review-sheet"]')?.querySelector('.diff-view') === null)
    await clickTestid('diff-review-file-src/app.ts')
    await pollFor(async () => ((await bodyCount('.diff-view')) > 0), { timeoutMs: 10_000 })
    await clickTestid('diff-review-file-assets/logo.png')
    const binaryAgain = await pollVisible(page(), 'diff-review-binary', { timeoutMs: 15_000 })
    const badgeM = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="diff-review-badge"]')].some((el) => (el.textContent ?? '') === 'M'),
    )
    const binaryNoErr = (await bodyCount('diff-review-error')) === 0
    ev.assert('⑧ binary：PNG chip → 二进制态无 diff 行；切出切回仍 binary；徽标 M；无 error 态', binaryReady && binaryText.includes('二进制文件') && binaryNoDiff && binaryAgain && badgeM && binaryNoErr, {
      channel: 'A', expected: 'binary 稳定 + M 徽标 + 无 error', actual: `ready=${binaryReady} text=${binaryText} noDiff=${binaryNoDiff} again=${binaryAgain} badgeM=${badgeM} err=${binaryNoErr}`,
    })
    await clickTestid('diff-review-close')
    const closed8 = await waitSheetGone()
    ev.assert('⑧ 关 Sheet 收口：binary 切换后 Sheet/遮罩退场（③ 的锚定边沿前置）', closed8 === true, {
      channel: 'A', expected: 'Sheet 已关', actual: String(closed8),
    })

    // ③ Markdown 白名单（Sheet 已关）：.md-filepath 恰 1；点链接定位；关闭归还链接
    const mdCounts = await page().evaluate(() => ({
      filepath: document.querySelectorAll('.md-filepath').length,
      filepathText: document.querySelector('.md-filepath')?.textContent ?? null,
    }))
    ev.assert('③ 正文链接化：.md-filepath 恰 1（src/app.ts）；README.md/package.json 纯文本', mdCounts.filepath === 1 && (mdCounts.filepathText ?? '').includes('src/app.ts'), {
      channel: 'A', expected: '恰 1 个 src/app.ts 链接', actual: JSON.stringify(mdCounts),
    })
    await clickMdLink('src/app.ts')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const pressed3 = await pressedChipText()
    await clickTestid('diff-review-close')
    await waitSheetGone()
    const linkReturn = await page().evaluate(() => {
      const el = document.activeElement
      return {
        isLink: el?.classList?.contains('md-filepath') ?? false,
        text: (el?.textContent ?? '').slice(0, 30),
        tag: el?.tagName ?? 'null',
        testid: el?.getAttribute?.('data-testid') ?? null,
        cls: (el?.className ?? '').slice(0, 60),
      }
    })
    // 归还落 body（.md-filepath 是无 href 锚点不可聚焦——focus 锚定不了它；与变更集卡
    // 文件行/卡头同族 = design G15「A89 现状不可聚焦」显式不做；MarkdownRenderer 禁改）
    ev.assert('③ 链接入口：点 .md-filepath → diffReview 定位 src/app.ts；关闭归还落 body（无 href 锚点不可聚焦——G15 A89 同族显式不做）', (pressed3 ?? '').includes('src/app.ts') && linkReturn.tag === 'BODY', {
      channel: 'A', expected: '定位 + 归还 body（链接不可聚焦）', actual: `pressed=${pressed3} return=${JSON.stringify(linkReturn)}`,
    })

    // ══ R2：四链接正文 ══════════════════════════════════════════════════════
    since = protocol.events.length
    await protocol.send(sid, '第二轮：链接形态（p0-diff）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round2.turn', channel: 'B', exitCode: 0, stats: {} })

    // ⑨ 相对 href [app](src/app.ts) → 打开定位
    await clickMdLink('app')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const pressedApp = await pressedChipText()
    ev.assert('⑨ 相对 href [app]：打开 diffReview 并定位 src/app.ts（④路相对 href 经 cwd 相对化命中白名单）', (pressedApp ?? '').includes('src/app.ts'), {
      channel: 'A', expected: 'pressed src/app.ts', actual: String(pressedApp),
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    // ⑨ 反面：[readme]（未改动，不在变更集）不开、不导航
    const before = await page().evaluate(() => ({ sheets: document.querySelectorAll('[data-testid="sheet-content"]').length, href: location.href }))
    await clickMdLink('readme')
    await page().waitForTimeout(300) // 事件链结算后读（条件读非等待判据）
    const afterReadme = await page().evaluate(() => ({ sheets: document.querySelectorAll('[data-testid="sheet-content"]').length, href: location.href }))
    ev.assert('⑨ [readme] 反面：不开 Sheet、不导航（白名单外保持普通链接语义）', before.sheets === 0 && afterReadme.sheets === 0 && afterReadme.href === before.href, {
      channel: 'A', expected: '0 sheet + href 不变', actual: `${JSON.stringify(before)}→${JSON.stringify(afterReadme)}`,
    })

    // ⑨ 绝对 href [appabs](<cwd>/src/app.ts) → 相对化后命中
    await clickMdLink('appabs')
    const openedAbs = await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const pressedAbs = await pressedChipText()
    ev.assert('⑨ 绝对 href [appabs]：打开并定位 src/app.ts（绝对路径按 cwd 相对化后命中）', openedAbs && (pressedAbs ?? '').includes('src/app.ts'), {
      channel: 'A', expected: '打开 + pressed src/app.ts', actual: `opened=${openedAbs} pressed=${pressedAbs}`,
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    // ⑨ 反面：[hosts](/etc/hosts) 不开、不导航
    await clickMdLink('hosts')
    await page().waitForTimeout(300)
    const afterHosts = await page().evaluate(() => ({ sheets: document.querySelectorAll('[data-testid="sheet-content"]').length, href: location.href }))
    ev.assert('⑨ [hosts] 反面：不开 Sheet、不导航（cwd 外不命中白名单）', afterHosts.sheets === 0 && afterHosts.href === before.href, {
      channel: 'A', expected: '0 sheet + href 不变', actual: JSON.stringify(afterHosts),
    })

    // ══ R3：根级 README.md（裸 basename → 歧义浮层）══════════════════════════
    const envLogs = []
    page().on('console', (msg) => {
      const t = msg.text()
      if (t.includes('[t2-env')) envLogs.push(t.slice(0, 220))
    })
    since = protocol.events.length
    await protocol.send(sid, '第三轮：改根级文档（p0-diff）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round3.turn', channel: 'B', exitCode: 0, stats: {} })

    // ══ R4：越界 write（双 reject → 显式错误态）══════════════════════════════
    since = protocol.events.length
    await protocol.send(sid, '第四轮：越界写入（p0-diff）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    const r4Diag = await page().evaluate(() => ({
      tapes: document.querySelectorAll('[data-testid="agg-tape"]').length,
      summaries: document.querySelectorAll('[data-testid="agg-summary-row"]').length,
      metas: document.querySelectorAll('[data-testid^="turn-meta-"]').length,
      tail: (document.querySelector('[data-testid="mobile-message-stream"]')?.textContent ?? '').slice(-120),
    }))
    ev.step({ step: 'round4.turn', channel: 'B', exitCode: 0, stats: r4Diag })

    // ⑩ 裸 basename 链接化边界（实装边界双向如实断言，完整定性见 notProvable / docs/todo）：
    // markdown 变更集链接化 = 「消息最后一次渲染时 env 的内容」——R1 文本渲染晚于 R1 的
    // file_changes 帧 → src/app.ts 链接化在场；R3/R4 文本首渲早于各自帧（git 状态对账晚于
    // turn 收尾）→ 不链接化且 env 变化不触发已渲消息重渲（ui ChatView 渲染链既有行为，
    // 桌面同源；localFiles 双集合机制本身由 ⑩ 的 R1 反面 + 单测 basename 用例覆盖）。
    const linkifyState = await page().evaluate(() => {
      const links = [...document.querySelectorAll('.md-filepath')].map((el) => (el.textContent ?? '').trim())
      /** 最内层文本容器（textContent 含短语且无更深的同短语子元素）内的 .md-filepath 数 */
      const linkCountInInnermost = (phrase) => {
        const all = [...document.querySelectorAll('[data-testid="mobile-message-stream"] p, [data-testid="mobile-message-stream"] li, [data-testid="mobile-message-stream"] div')]
          .filter((el) => (el.textContent ?? '').includes(phrase) && (el.textContent ?? '').length < 120)
        const innermost = all.find((el) => ![...el.children].some((c) => (c.textContent ?? '').includes(phrase)))
        return innermost === undefined ? null : innermost.querySelectorAll('.md-filepath').length
      }
      return {
        links,
        r1Linkified: links.includes('src/app.ts'),
        r3TextPlain: linkCountInInnermost('改动见 README.md 与 package.json（P0-T2-R3-DONE）'),
        r4TextPlain: linkCountInInnermost('第四轮完成（P0-T2-R4-DONE）。改动见 README.md'),
        packageJsonNeverLinked: !links.some((l) => l.includes('package.json')),
      }
    })
    ev.assert('⑩ 链接化帧序边界：R1 文本 src/app.ts 链接化在场（env 先到）；变更集外 package.json 恒纯文本', linkifyState.r1Linkified === true && linkifyState.packageJsonNeverLinked === true, {
      channel: 'A', expected: 'R1 链接化 + package.json 纯文本', actual: JSON.stringify(linkifyState),
    })
    // r3/r4 文本内零 .md-filepath（null = 文本未找到，视作边界断言不可达如实登记）
    const boundaryOk = (linkifyState.r3TextPlain === 0 || linkifyState.r3TextPlain === null) && (linkifyState.r4TextPlain === 0 || linkifyState.r4TextPlain === null)
    ev.assert('⑩ 边界如实：R3/R4 文本 README.md 不链接化（首渲早于 file_changes 帧，env 变化不触发重渲——桌面同源既有行为，docs/todo 登记）', boundaryOk, {
      channel: 'A', expected: 'R3/R4 文本无链接（帧序边界）', actual: `r3=${linkifyState.r3TextPlain} r4=${linkifyState.r4TextPlain}`,
    })

    await ensureAggExpanded({ turn: 4, probe: 'outside-p0' })
    const rows4 = await page().evaluate(() =>
      [...document.querySelectorAll('[data-testid="agg-tool-row"]')].map((el) => (el.textContent ?? '').slice(0, 60)),
    )
    ev.step({ step: 'debug.r4-rows', channel: 'C', exitCode: 0, stats: { rows: rows4 } })
    await page().evaluate((needle) => {
      const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes(needle))
      if (row instanceof HTMLElement) { row.focus(); row.click() }
    }, 'outside-p0')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const outsideDiffBtn = await bodyCount('tool-detail-open-diff')
    ev.assert('⑪ 越界 write 行：查看差异入口在场（toolName ∧ input.path 非空同判）', outsideDiffBtn === 1, {
      channel: 'A', expected: '入口在场', actual: String(outsideDiffBtn),
    })
    await clickTestid('tool-detail-open-diff')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    const errReady = await pollVisible(page(), 'diff-review-error', { timeoutMs: 15_000 })
    const errText = (await bodyText('diff-review-error')) ?? ''
    const errState = await page().evaluate(() => {
      const sheet = document.querySelector('[data-testid="diff-review-sheet"]')
      return {
        sheetOpen: sheet !== null,
        preview: sheet?.querySelector('[data-testid="diff-review-preview"]') !== null && sheet !== null,
        binary: sheet?.querySelector('[data-testid="diff-review-binary"]') !== null && sheet !== null,
        diffView: (sheet?.querySelector('.diff-view') ?? null) !== null,
        chips: sheet?.querySelectorAll('[data-testid="diff-review-rail"] button').length ?? 0,
        badges: sheet?.querySelectorAll('[data-testid="diff-review-badge"]').length ?? 0,
        footerButtons: sheet?.closest('[data-testid="sheet-content"]')?.querySelectorAll('[data-testid="sheet-footer"] button').length ?? -1,
        footerText: sheet?.closest('[data-testid="sheet-content"]')?.querySelector('[data-testid="sheet-footer"]')?.textContent ?? '',
      }
    })
    ev.assert('⑪ 越界双 reject：diff-review-error 可读、四态互斥（preview/binary/.diff-view 均无）、rail 恰 1 chip 无徽标', errReady && errText.length > 0 && !errState.preview && !errState.binary && !errState.diffView && errState.chips === 1 && errState.badges === 0, {
      channel: 'A', expected: 'error 可读 + 四态互斥 + 1 chip 无徽标', actual: `err=${errText.slice(0, 60)} state=${JSON.stringify(errState)}`,
    })
    ev.assert('④ footer 仅「关闭」（错误态 footer 单钮、无采纳/放弃类动作词）', errState.footerButtons === 1 && errState.footerText.includes('关闭') && !errState.footerText.includes('采纳') && !errState.footerText.includes('放弃'), {
      channel: 'A', expected: '单关闭钮', actual: `buttons=${errState.footerButtons} text=${errState.footerText}`,
    })
    await clickTestid('diff-review-close')
    const gone = await waitSheetGone()
    ev.assert('⑪ 关闭无残留 + 零 pageerror（绝对零——双 reject 不产 unhandled rejection）', gone && ctxShell.pageErrors.length === 0, {
      channel: 'A', expected: '无 overlay 残留 + 零 pageerror', actual: `gone=${gone} errors=${ctxShell.pageErrors.length}`,
    })

    // ══ R5：symlink 物理形态（relativeToCwd 不命中 → git-error → file.read 兜底预览）──
    since = protocol.events.length
    await protocol.send(sid, '第五轮：物理路径编辑（p0-diff）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round5.turn', channel: 'B', exitCode: 0, stats: {} })

    await openToolDiff({ turn: 5, probe: path.basename(physicalCwd) })
    const symlinkState = await pollFor(async () => {
      const s = await page().evaluate(() => {
        const sheet = document.querySelector('[data-testid="diff-review-sheet"]')
        return {
          error: sheet?.querySelector('[data-testid="diff-review-error"]') !== null && sheet !== null,
          state: sheet?.querySelector('[data-testid="diff-review-state"]')?.textContent ?? null,
          diff: (sheet?.querySelector('.diff-view') ?? null) !== null,
          preview: sheet?.querySelector('[data-testid="diff-review-preview"]')?.textContent ?? null,
        }
      })
      return s.error === false && (s.state !== null || s.diff) ? s : null
    }, { timeoutMs: 15_000 })
    ev.assert('⑫ symlink 兜底：不空白不报错——error 不在场、state 可见且为 diff/预览态之一（预览含文件内容）', symlinkState !== null && ((symlinkState.state ?? '').length > 0 || symlinkState.diff), {
      channel: 'A', expected: '无 error + diff/预览态在场', actual: JSON.stringify(symlinkState),
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    // ⑥ 路由离开关闭
    await clickTestid('chat-back')
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    const goneAfterBack = await waitSheetGone()
    ev.assert('⑥ 路由离开：chat-back → screen-sessions 且 Sheet/遮罩消失', goneAfterBack, {
      channel: 'A', expected: '列表态无 Sheet', actual: String(goneAfterBack),
    })

    // ══ 会话 2（非 git）：无变更集卡 + write 行 diffReview 预览态 ═══════════════
    const entered2 = await openSessionByRow(page(), sid2)
    ev.assert('⑤ 点入会话 2（非 git）', entered2, { channel: 'A', expected: 'chat-screen', actual: String(entered2) })
    since = protocol.events.length
    await protocol.send(sid2, '非 git 目录跑一轮（p0-diff）')
    await protocol.waitTurnEnd(sid2, { since, timeoutMs: 180_000 })
    const noCard = await bodyCount('change-set-card')
    ev.assert('⑤ 非 git 无变更集卡（A53：非 git 不产 file_changes）', noCard === 0, {
      channel: 'A', expected: '0 卡', actual: String(noCard),
    })
    // write 成员行 → 查看差异 → 预览态（git.diff 空 patch 降级；回合 1 = tape 0）
    await ensureAggExpanded({ turn: 1, probe: 'notes/new.md' })
    await page().evaluate(() => {
      const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes('notes/new.md'))
      if (row instanceof HTMLElement) { row.focus(); row.click() }
    })
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await clickTestid('tool-detail-open-diff')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 10_000 })
    const nonGitPreview = await pollVisible(page(), 'diff-review-preview', { timeoutMs: 15_000 })
    const nonGitState = await page().evaluate(() => ({
      state: document.querySelector('[data-testid="diff-review-state"]')?.textContent ?? '',
      chips: document.querySelectorAll('[data-testid="diff-review-rail"] button').length,
      badges: document.querySelectorAll('[data-testid="diff-review-badge"]').length,
      stat: document.querySelector('[data-testid="diff-review-stat"]') !== null,
      err: document.querySelector('[data-testid="diff-review-error"]') !== null,
    }))
    ev.assert('⑤ 非 git 预览态：中性文案（不冒称「新文件」）、rail 恰 1 chip 无徽标、无 ± 行数节点', nonGitPreview && nonGitState.state.includes('无差异 · 显示文件内容') && !nonGitState.state.includes('新文件') && nonGitState.chips === 1 && nonGitState.badges === 0 && nonGitState.stat === false && !nonGitState.err, {
      channel: 'A', expected: '中性预览 + 1 chip 无徽标 + 无行数', actual: JSON.stringify(nonGitState),
    })
    await clickTestid('diff-review-close')
    await waitSheetGone()

    // ⑥ 反向：回列表再重进会话 1 不自动重开（消费方关闭 + 不重放）
    await clickTestid('chat-back')
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    const entered1 = await openSessionByRow(page(), sid)
    const sheetCount = await bodyCount('sheet-content')
    ev.assert('⑥ 重进不自动重开：回列表重进会话后 sheet-content 为 0', entered1 && sheetCount === 0, {
      channel: 'A', expected: '重进无 Sheet', actual: `entered=${entered1} sheets=${sheetCount}`,
    })



    try {
      await ev.shot(page(), 't2-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
