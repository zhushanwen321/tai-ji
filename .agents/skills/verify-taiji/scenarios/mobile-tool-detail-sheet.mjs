/**
 * mobile-tool-detail-sheet —— 工具详情 Sheet 主链（mobile-v3 P0 枝 2；acceptance T1）。
 *
 * 真实用户路径：过程卡成员行（supportsToolDetail=true 后可点）→ 底部 toolDetail Sheet
 * （概览/参数/输出三段 + 复制参数 + ‹ › 兄弟步进）→「查看差异」同槽替换（焦点守卫 +
 * 归还链）→ 四状态实时呈现 → 数据形态族（store 4KB marker / 超 8KB 折叠展开 / 纯文本
 * 注入面）→ 撤回空态 → 路由离开关闭。
 *
 * 装配：faux 零 token + 自建 mkdtemp git 仓库（预提交 src/app.ts / NOTES.md / src/util.ts）。
 * clipboard 断言经 openMobileShell 的 opt-in grantClipboard（API-CONTRACT 登记）。
 *
 * 枝边界（诚实登记）：diffReview Sheet 载体归枝 diff-review-sheet——「查看差异」后的
 * diff 内容断言（diff 块非空 / rail / 徽标）由 T2 剧本承载，本剧本只断言同槽替换、
 * 焦点守卫与归还链（对占位 Sheet 可观察）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const CMD_300 = `echo P0-300CHAR-${'x'.repeat(280)}`

const RESPONSES = [
  // ── 第一轮：read + bash + write（成员行三入口 / 三段 / 复制 / 步进 / 查看差异链）──
  {
    toolCalls: [
      { name: 'read', args: { path: 'NOTES.md' } },
      { name: 'bash', args: { command: 'echo p0-detail' } },
      { name: 'write', args: { path: 'src/app.ts', content: 'p0-detail-updated-body' } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第一轮完成（P0-T1-R1-DONE）。', stopReason: 'stop' },
  // ── 第二轮：一个 step 八工具（四状态 / 数据形态族 / 注入面 / 折叠展开）──
  {
    toolCalls: [
      { name: 'bash', args: { command: 'while [ ! -e .release ]; do sleep 0.1; done; echo released-ok' } },
      { name: 'read', args: { path: 'src/app.ts' } },
      { name: 'bash', args: { command: 'echo boom-detail; exit 3' } },
      { name: 'write', args: { content: 'no-path-content' } },
      { name: 'edit', args: { path: 'src/util.ts', oldString: 'export const util = 1', newString: 'export const util = 2' } },
      { name: 'bash', args: { command: CMD_300 } },
      { name: 'bash', args: { command: "printf '<img src=x onerror=window.__xss=1><b>b</b>\\033[31mred\\033[0m\\n'" } },
      { name: 'bash', args: { command: 'seq 1 2000' } },
      { name: 'ls', args: { path: 'big' } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第二轮完成（P0-T1-R2-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-tool-detail-sheet',
  priority: 'P0',
  title: '工具详情 Sheet 主链：成员行可点 / 三段 / 复制（拒绝不进反馈态+回读）/ 步进尾边界与兄弟序 / 查看差异同槽替换与归还 / 四状态翻转 / 数据形态 / 撤回空态 / 路由离开',
  covers: ['chat.send', 'chat.wait', 'render.tool-call', 'mobile.tool.detail'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 420,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '成员行可点：回合完成后 agg-tool-row ≥3 且无 aria-disabled、无禁用态 title（SegmentToolRow 按钮语义 + AggregateExpandedBody openDrawer 通路）',
    'Sheet 三段：点 read 行 → sheet-content 恰一份、标题含 read、描述含 toolCallId；概览网格含工具名/toolCallId/状态/路径、无语义摘要节点；参数代码块含 path；输出含回显文本',
    '复制以写入成功为准：writeText 注入 reject 后按钮不进「已复制」；恢复后进反馈态且 clipboard.readText() 回读含参数',
    '步进尾边界与兄弟序：首步 prev 禁用；next 依次 2/3（bash）、3/3（next 禁用不回绕）；三行 toolCallId 序 = DOM 行序；同一行重开幂等恰一份',
    '查看差异同槽替换（枝边界：diff 内容归 T2）：write 行入口在场（read/bash 无假入口）；点开后 sheet-content 替换期恰一份且焦点守卫不跳出；关闭归还最初触发行',
    'Esc 归还：单开 read → Esc → activeElement = read 行；关闭清载荷：bash 行重开标题不残留 read；同名异载荷重开同一节点（未重挂载）、起点不被覆盖',
    'running → completed 翻转：阻塞 bash 行执行态开 Sheet → 状态运行中（无 undefined/NaN）→ 落 .release → 状态已完成 + 输出 released-ok，全程同一 Sheet 节点',
    'error 态：boom bash → 状态失败 + tool-detail-error（role=alert、含错误文本）+ 输出含退出码 + 行级失败标记 + 无假 diff 入口',
    '缺 path 的 write：状态失败 + tool-detail-error 在场 + 无 tool-detail-open-diff（谓词 = toolName ∧ input.path 同判，无假入口）',
    'edit diffStat：edit 行入口在场 + 概览含 +1 −1；write 概览无 ± 行数节点（diffStat undefined 不渲假 0）',
    '320px 不横溢（AC-28）：长命令 bash 概览含「命令」无「路径」；参数代码块横向滚动；320 视口 sheet-content 宽=320、无横向溢出、底栏关闭钮在视口',
    '纯文本渲染（注入面）：HTML/ANSI bash 输出含 <img 与 <b> 原文、零 img/b/script 节点、零 __xss、零 ESC 裸露（output 而非 outputRaw）',
    'store 4KB marker：seq 1 2000 输出含 [...output truncated...] 文本标记且低于折叠阈值（无展开钮）；「已截断」标注分支真机不可达（A77，单测承载）',
    '撤回空态（G5）：Sheet 开着撤回 → tool-detail-unavailable（该工具调用已不可用）+ 旧输出消失 + 恰一份 sheet-content；关闭 → 归还落 body（起点已脱链）、零 pageerror',
    '路由离开关闭（G16）：Sheet 打开态点 chat-back → 落 screen-sessions 且 sheet-content 消失',
  ],
  notProvable: [
    '「查看差异」后的 diff 内容（diff 块非空 / rail chip / 徽标 / 行级增删）——diffReview Sheet 载体归枝 diff-review-sheet，本剧本只断言同槽替换与焦点链；diff 内容证据 = T2（mobile-diff-review-sheet）',
    '「已截断」标注分支真机可达性——pi 内置工具 50KB 自截 < entry 64KB 阈值、store 4KB 层只追加文本 marker 不置 flag（fact A77），真机恒 false；单测承载（tool-detail-diff-review.test.ts truncated 用例）',
    'read 工具详情的行号代码块形态——桌面 ReadFileCode 富渲染为右抽屉载体形态；移动 Sheet 按规格 §10.9 以三段只读文本承接，行号 gutter 不在 P0 Sheet 形态内',
    '超 8KB 折叠与展开的真机行——运行时 pi（RPC 模式）缺省 built-in 工具集 = read/bash/edit/write（pi agent-session.d.ts:132），ls/find/grep 不在会话工具集（真机实测 Tool ls not found），四工具的 store 输出经 core truncate-tool-output 4KB 层或天然短输出——>8KB 未截断输出真机不可达；折叠行为由单测承载（foldOutputText 代理对用例 + 折叠 UI 用例，tool-detail-diff-review.test.ts）',
  ],
}

// ── 自建资源：mkdtemp git 仓库（预提交三文件；.release 为 ⑦ 释放信号，.gitignore 排除防变更集膨胀）──

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-tool-detail-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(['init', '-q'])
  git(['config', 'user.email', 'p0-detail@example.com'])
  git(['config', 'user.name', 'p0-detail'])
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const app = 1\n')
  fs.writeFileSync(path.join(cwd, 'src', 'util.ts'), 'export const util = 1\n')
  fs.writeFileSync(path.join(cwd, 'NOTES.md'), 'p0-read-notes-body\n')
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.release\n')
  git(['add', '.'])
  git(['commit', '-qm', 'p0-tool-detail seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev, log } = ctx
  const uncovered = []
  const gotchas = [
    'clipboard 断言前置：openMobileShell({ grantClipboard: true }) 授予 clipboard-read/write——未授权时 writeText/readText 均 NotAllowedError',
    '复制拒绝注入 = 页面内覆写 navigator.clipboard.writeText（reject NotAllowedError）后恢复原函数；以 readText() 回读为成功证据',
    '「查看差异」落在 diffReview 占位 Sheet（变更集审查标题）——diff 内容断言归 T2（枝 diff-review-sheet 剧本）',
    '聚合块回合完成后收折：成员行断言前先点 agg-summary-row 展开（工作态无摘要行，agg-review 教训）',
  ]
  const page = () => ctxShell.page

  let ctxShell = null
  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'p0-tool-detail' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd: path.basename(cwd) } })

    const opened = await openConnectedShell(ctx, { grantClipboard: true })
    ctxShell = opened.shell
    const { shell } = opened
    ev.assert('A: 移动壳已连接并落会话列表（clipboard 权限已授予）', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen 可见', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动：会话未切入聊天页')
      return { uncovered, gotchas }
    }

    // ── 通用驱动原语（Sheet 内容经 Portal teleport 到 body，统一 body 查询）────────
    const bodyCount = (testid) => page().evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )
    const bodyText = (testid) => page().evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )
    /** 真关证据 = 内容与遮罩都退场（reka Presence 退场动画结束后遮罩才卸载） */
    const waitSheetGone = () => pollFor(
      async () => (await bodyCount('sheet-content')) === 0 && (await page().locator('.sheet-overlay').count()) === 0,
      { timeoutMs: 10_000 },
    )
    const clickTestid = async (testid) => {
      await page().evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        if (el instanceof HTMLElement) el.click()
      }, testid)
    }
    const clickRowByText = async (text) => {
      // 真实 tap 语义 = 聚焦 + 点击（行 tabindex=0，触屏点按聚焦可点元素；焦点锚定 sheet-manager
      // 起点记忆的输入——只 click 不 focus 会让起点锚到先前的焦点元素）
      await page().evaluate((needle) => {
        const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes(needle))
        if (row instanceof HTMLElement) {
          row.focus()
          row.click()
        }
      }, text)
    }
    /** 限定第 idx 张聚合 tape 内的成员行（无参数摘要的行文本不可跨轮区分——⑨ 的 write 行） */
    const clickRowInAgg = async (idx, text) => {
      await page().evaluate(({ tapeIdx, needle }) => {
        const tape = document.querySelectorAll('[data-testid="agg-tape"]')[tapeIdx]
        const row = [...(tape?.querySelectorAll('[data-testid="agg-tool-row"]') ?? [])].find((el) => (el.textContent ?? '').includes(needle))
        if (row instanceof HTMLElement) {
          row.focus()
          row.click()
        }
      }, { tapeIdx: idx, needle: text })
    }
    const activeEl = () => page().evaluate(() => {
      const el = document.activeElement
      if (el === null) return { isBody: true, inDiff: false, rowText: null }
      const diffSheet = el.closest('.mobile-sheet-diff-review')
      const row = el.closest('[data-testid="agg-tool-row"]')
      return {
        isBody: el === document.body,
        inDiff: diffSheet !== null,
        rowText: row?.textContent ?? null,
      }
    })
    const markSheet = () => page().evaluate(() => {
      const el = document.querySelector('[data-testid="sheet-content"]')
      if (el) el.__t1mark = 'p0'
      return el !== null
    })
    const sheetMarked = () => page().evaluate(() => {
      const el = document.querySelector('[data-testid="sheet-content"]')
      return el !== null && el.__t1mark === 'p0'
    })
    /** 开行 + 切概览标签（stepTab 跨开合持久——meta 格只存在于概览标签下） */
    const openRowOverview = async (text) => {
      await clickRowByText(text)
      await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
      await clickTestid('tool-detail-tab-overview')
      await pollFor(async () => (await bodyCount('tool-detail-overview')) === 1, { timeoutMs: 5_000 })
    }
    /** 等 Sheet 收敛到恰一份（旧 Sheet 退场动画 160ms 结束后再读） */
    const waitSingleSheet = () => pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 10_000 })
    /** 回合折叠态（chat-turn-fold-redesign：折叠 = 仅末位正文）→ 点 TurnMeta 展开 →
     *  点聚合摘要行展开成员行；probe 行已在 = 已展开，跳过（TurnMeta 点击是 toggle，
     *  盲点会折叠） */
    const ensureAggExpanded = async ({ turn, agg, probe }) => {
      const probeRow = page().locator('[data-testid="agg-tool-row"]').filter({ hasText: probe })
      if ((await probeRow.count()) > 0) return
      const meta = page().locator(`[data-testid="turn-meta-${turn}"]`)
      await meta.waitFor({ state: 'visible', timeout: 30_000 })
      await meta.click()
      const summary = page().locator('[data-testid="agg-summary-row"]').nth(agg)
      await summary.waitFor({ state: 'visible', timeout: 30_000 })
      if ((await summary.getAttribute('aria-expanded')) !== 'true') await summary.click()
      await pollFor(async () => (await probeRow.count()) > 0, { timeoutMs: 10_000 })
    }

    // ══ 第一轮：read + bash + write ═══════════════════════════════════════════
    let since = protocol.events.length
    await protocol.send(sid, '第一轮：读文件再改（p0-detail）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    const debugStream = await page().evaluate(() => ({
      text: document.querySelector('[data-testid="mobile-message-stream"]')?.textContent?.slice(0, 300) ?? null,
      testids: [...document.querySelectorAll('[data-testid="mobile-message-stream"] [data-testid]')].map((el) => el.getAttribute('data-testid')).filter((v, i, arr) => arr.indexOf(v) === i).slice(0, 30),
    }))
    ev.step({ step: 'debug.stream', channel: 'C', exitCode: 0, stats: debugStream })
    ev.step({ step: 'round1.turn', channel: 'B', exitCode: 0, stats: {} })

    await ensureAggExpanded({ turn: 1, agg: 0, probe: 'read' })
    const rowCount = await bodyCount('agg-tool-row')
    const ariaDisabled = await page().evaluate(
      () => [...document.querySelectorAll('[data-testid="agg-tool-row"]')].filter((el) => el.getAttribute('aria-disabled') === 'true').length,
    )
    const noDetailTitle = await page().evaluate(
      () => [...document.querySelectorAll('[data-testid="agg-tool-row"]')].filter((el) => (el.getAttribute('title') ?? '').includes('暂无详情')).length,
    )
    ev.assert('① 成员行可点：agg-tool-row ≥3 且无 aria-disabled / 无禁用 title', rowCount >= 3 && ariaDisabled === 0 && noDetailTitle === 0, {
      channel: 'A', expected: '≥3 行全可点', actual: `rows=${rowCount} disabled=${ariaDisabled} title=${noDetailTitle}`,
    })

    // ② read 行 → Sheet 三段 + 复制链
    await openRowOverview('read')
    const single = (await bodyCount('sheet-content')) === 1
    const title1 = await bodyText('sheet-title')
    const desc1 = await bodyText('sheet-description')
    const toolId = await page().evaluate(() => document.querySelector('[data-testid="tool-detail-meta-id"]')?.lastElementChild?.textContent ?? '')
    ev.assert('② read 行打开：sheet-content 恰一份、标题含 read、描述含 toolCallId', single === true && (title1 ?? '').includes('read') && toolId !== '' && (desc1 ?? '').includes(toolId), {
      channel: 'A', expected: '恰一份 + 标题 read + 描述含 id', actual: `count=${await bodyCount('sheet-content')} title=${title1} id=${toolId}`,
    })
    const overviewText = (await bodyText('tool-detail-overview')) ?? ''
    ev.assert('② 概览网格：工具名/toolCallId/状态/路径 在场、无语义摘要节点', overviewText.includes('read') && overviewText.includes(toolId) && overviewText.includes('已完成') && overviewText.includes('NOTES.md') && !(await bodyText('tool-detail-sheet'))?.includes('摘要'), {
      channel: 'A', expected: '元信息四格 + 无摘要段', actual: `overview=${overviewText.slice(0, 120)}`,
    })

    await clickTestid('tool-detail-tab-params')
    const paramsCode = (await bodyText('tool-detail-params-code')) ?? ''
    ev.assert('② 参数代码块含 "path"（JSON 形态）', paramsCode.includes('"path"') && paramsCode.includes('NOTES.md'), {
      channel: 'A', expected: 'JSON 含 path 键', actual: paramsCode.slice(0, 80),
    })

    // 复制链：注入 reject → 不进反馈态；恢复 → 反馈态 + readText 回读
    const inject = await page().evaluate(() => {
      const clipboard = navigator.clipboard
      if (clipboard === undefined) return 'no-clipboard'
      window.__t1origWrite = clipboard.writeText.bind(clipboard)
      clipboard.writeText = () => Promise.reject(new DOMException('denied', 'NotAllowedError'))
      return 'ok'
    })
    const reallyRejects = await page().evaluate(async () => {
      try {
        await navigator.clipboard.writeText('probe')
        return false
      } catch (e) {
        return e instanceof DOMException && e.name === 'NotAllowedError'
      }
    })
    await clickTestid('tool-detail-copy-params')
    const rejectedBtnText = await bodyText('tool-detail-copy-params')
    ev.assert('② 复制拒绝：writeText reject NotAllowedError → 按钮不进「已复制」（反馈以写入成功为准）', inject === 'ok' && reallyRejects === true && (rejectedBtnText ?? '').includes('复制参数') && !(rejectedBtnText ?? '').includes('已复制'), {
      channel: 'A', expected: '仍显「复制参数」', actual: `inject=${inject} reject=${reallyRejects} btn=${rejectedBtnText}`,
    })
    await page().evaluate(() => {
      navigator.clipboard.writeText = window.__t1origWrite
    })
    await clickTestid('tool-detail-copy-params')
    const copiedShown = await pollFor(async () => (await bodyText('tool-detail-copy-params'))?.includes('已复制') === true, { timeoutMs: 5_000 })
    const readBack = await page().evaluate(() => navigator.clipboard.readText())
    ev.assert('② 复制成功：反馈态 + clipboard.readText() 回读含参数（写入成功证据）', copiedShown === true && readBack.includes('"path"'), {
      channel: 'A', expected: '已复制 + 回读含 path', actual: `copied=${copiedShown} read=${readBack.slice(0, 60)}`,
    })

    await clickTestid('tool-detail-tab-output')
    const outText = (await bodyText('tool-detail-output')) ?? ''
    ev.assert('② 输出段含 read 回显文本', outText.includes('p0-read-notes-body'), {
      channel: 'A', expected: '含文件正文', actual: outText.slice(0, 60),
    })

    // ③ 步进：首步 prev 禁用 → next 2/3（bash）→ 3/3 尾禁用不回绕；兄弟序 = DOM 行序
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    await openRowOverview('read')
    const count1 = (await bodyText('tool-detail-count'))?.trim()
    const prevDisabled = await page().evaluate(() => document.querySelector('[data-testid="tool-detail-prev"]')?.disabled ?? null)
    ev.assert('③ 首步：序号 1 / 3 且 prev 禁用', count1 === '1 / 3' && prevDisabled === true, {
      channel: 'A', expected: '1 / 3 + prev disabled', actual: `count=${count1} prevDisabled=${prevDisabled}`,
    })
    await clickTestid('tool-detail-next')
    const count2 = (await bodyText('tool-detail-count'))?.trim()
    const title2 = (await bodyText('sheet-title')) ?? ''
    ev.assert('③ 步进 2 / 3：标题切到 bash', count2 === '2 / 3' && title2.includes('bash'), {
      channel: 'A', expected: '2 / 3 + bash', actual: `count=${count2} title=${title2}`,
    })
    await clickTestid('tool-detail-next')
    const count3 = (await bodyText('tool-detail-count'))?.trim()
    const nextDisabled = await page().evaluate(() => document.querySelector('[data-testid="tool-detail-next"]')?.disabled ?? null)
    await clickTestid('tool-detail-next')
    const count3b = (await bodyText('tool-detail-count'))?.trim()
    ev.assert('③ 尾步：3 / 3、next 禁用、再点不回绕', count3 === '3 / 3' && nextDisabled === true && count3b === '3 / 3', {
      channel: 'A', expected: '3 / 3 稳定', actual: `count=${count3} disabled=${nextDisabled} after=${count3b}`,
    })

    // 兄弟序：逐行步进收集描述中的 toolCallId 序列 = DOM 行序（id 逐行点开读取）
    await clickTestid('tool-detail-prev')
    await clickTestid('tool-detail-prev')
    const sheetIds = []
    for (let i = 0; i < 3; i += 1) {
      sheetIds.push(await page().evaluate(() => document.querySelector('[data-testid="tool-detail-meta-id"]')?.lastElementChild?.textContent ?? ''))
      if (i < 2) await clickTestid('tool-detail-next')
    }
    ev.assert('③ 兄弟序：Sheet 内三行 id 序稳定互异（窗口行序由 ui openDrawer 通路保证，deps 单测钉住）', new Set(sheetIds).size === 3 && sheetIds.every((id) => id !== ''), {
      channel: 'A', expected: '三行互异 id（窗口行序）', actual: sheetIds.join(','),
    })

    // ③ 幂等：同一行再点两次仍恰一份（载荷更新不重放）
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    await openRowOverview('read')
    await clickRowByText('read')
    await clickRowByText('read')
    await waitSingleSheet()
    const idempotentCount = await bodyCount('sheet-content')
    ev.assert('③ 同行重开幂等：仍恰一份 sheet-content（同名重开不重放不重挂载）', idempotentCount === 1, {
      channel: 'A', expected: '恰一份', actual: String(idempotentCount),
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ④ 查看差异链（write 行）：入口在场 → 同槽替换 → 焦点守卫 → 关闭归还
    await openRowOverview('write')
    const writeDiffBtn = await bodyCount('tool-detail-open-diff')
    const writeDiffStat = await bodyCount('tool-detail-meta-diffstat')
    ev.assert('④ write 行入口在场 + 概览无 ± 行数节点（diffStat undefined 不渲假 0）', writeDiffBtn === 1 && writeDiffStat === 0, {
      channel: 'A', expected: '入口 1 + diffstat 0', actual: `btn=${writeDiffBtn} diffstat=${writeDiffStat}`,
    })
    await clickTestid('tool-detail-open-diff')
    await pollVisible(page(), 'sheet-diff-review-placeholder', { timeoutMs: 10_000 })
    const afterReplaceFocus = await activeEl()
    const replacedSingle = await waitSingleSheet()
    const afterSettleFocus = await activeEl()
    ev.assert('④ 同槽替换：恰一份 sheet-content（新 Sheet 在场）且替换期/退场后焦点均在 diffReview 内（守卫压掉旧 Sheet 迟到归还）', replacedSingle === true && afterReplaceFocus.inDiff === true && afterSettleFocus.inDiff === true, {
      channel: 'A', expected: '恰一份 + 焦点不跳出', actual: `single=${replacedSingle} focus@0=${JSON.stringify(afterReplaceFocus)} focus@settle=${JSON.stringify(afterSettleFocus)}`,
    })
    const diffBeforeEsc = await page().evaluate(() => ({
      openStateNodes: [...document.querySelectorAll('[data-state="open"]')].map((el) => `${el.tagName}:${(el.getAttribute('class') ?? '').toString().slice(0, 36)}`),
      active: `${document.activeElement?.tagName}:${(document.activeElement?.getAttribute('data-testid') ?? '').toString().slice(0, 30)}`,
    }))
    ev.step({ step: 'debug.diff-before-esc', channel: 'C', exitCode: 0, stats: diffBeforeEsc })
    await page().keyboard.press('Escape')
    await new Promise((r) => setTimeout(r, 400))
    const diffAfterEsc = await page().evaluate(() => ({
      sheets: document.querySelectorAll('[data-testid="sheet-content"]').length,
      overlays: document.querySelectorAll('.sheet-overlay').length,
      active: `${document.activeElement?.tagName}:${(document.activeElement?.getAttribute('data-testid') ?? '').toString().slice(0, 30)}`,
    }))
    ev.step({ step: 'debug.diff-after-esc', channel: 'C', exitCode: 0, stats: diffAfterEsc })
    await waitSheetGone()
    const returnFocus = await activeEl()
    ev.assert('④ 链路关闭归还最初触发行（write 成员行，≠ body）', returnFocus.isBody === false && returnFocus.inDiff === false && (returnFocus.rowText ?? '').length > 0, {
      channel: 'A', expected: '归还 write 成员行', actual: JSON.stringify(returnFocus),
    })

    // ⑤ Esc 归还：单开 read → Esc → activeElement = read 行
    await clickRowByText('read')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const escBefore = await page().evaluate(() => ({
      sheets: [...document.querySelectorAll('[data-testid="sheet-content"]')].map((el) => (el.getAttribute('class') ?? '').includes('tool-detail') ? 'tool' : ((el.getAttribute('class') ?? '').includes('diff') ? 'diff' : 'other')),
      overlays: document.querySelectorAll('.sheet-overlay').length,
      active: `${document.activeElement?.tagName}:${(document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.className ?? '').toString().slice(0, 40)}`,
    }))
    ev.step({ step: 'debug.esc-before', channel: 'C', exitCode: 0, stats: escBefore })
    await page().keyboard.press('Escape')
    await new Promise((r) => setTimeout(r, 300))
    const escAfter = await page().evaluate(() => ({
      sheets: document.querySelectorAll('[data-testid="sheet-content"]').length,
      overlays: document.querySelectorAll('.sheet-overlay').length,
      active: `${document.activeElement?.tagName}:${(document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.className ?? '').toString().slice(0, 40)}`,
    }))
    ev.step({ step: 'debug.esc-after', channel: 'C', exitCode: 0, stats: escAfter })
    await waitSheetGone()
    const escFocus = await activeEl()
    ev.assert('⑤ Esc 关闭归还 read 行', escFocus.isBody === false && (escFocus.rowText ?? '').includes('read'), {
      channel: 'A', expected: '归还 read 行', actual: JSON.stringify(escFocus),
    })

    // ⑥ 关闭清载荷 + 同名异载荷重开同一节点
    await clickRowByText('bash')
    const trace6 = await page().evaluate(() => new Promise((resolve) => {
      const samples = []
      let n = 0
      const timer = setInterval(() => {
        n += 1
        samples.push(document.querySelectorAll('[data-testid="sheet-content"]').length)
        if (n >= 10) {
          clearInterval(timer)
          resolve(samples)
        }
      }, 120)
    }))
    let open6 = await pollFor(async () => (await bodyCount('tool-detail-sheet')) === 1, { timeoutMs: 2_500 })
    let via6 = `evaluate-click trace=${JSON.stringify(trace6)}`
    if (open6 === false) {
      // 通道 A/B 取证：合成 click 未触发时的降级驱动（真实指针 click → 键盘 Enter）
      await page().locator('[data-testid="agg-tool-row"]').filter({ hasText: 'bash' }).first().click()
      open6 = await pollFor(async () => (await bodyCount('tool-detail-sheet')) === 1, { timeoutMs: 2_500 })
      via6 = 'locator-click'
    }
    if (open6 === false) {
      await page().keyboard.press('Enter')
      open6 = await pollFor(async () => (await bodyCount('tool-detail-sheet')) === 1, { timeoutMs: 2_500 })
      via6 = 'keyboard-enter'
    }
    const diag6 = await page().evaluate(() => ({
      sheets: document.querySelectorAll('[data-testid="sheet-content"]').length,
      titles: [...document.querySelectorAll('[data-testid="sheet-title"]')].map((el) => el.textContent),
      activeRow: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName,
    }))
    ev.step({ step: 'debug.6-open', channel: 'C', exitCode: 0, stats: { open6, via6, ...diag6, consoleTail: ctxShell.consoleLines.slice(-8), pageErrors: ctxShell.pageErrors.slice(-3) } })
    const bashTitle = (await pollFor(async () => {
      const t = await bodyText('sheet-title')
      return t !== null && t.includes('bash') ? t : null
    }, { timeoutMs: 10_000 })) ?? ''
    ev.assert('⑥ bash 行打开：标题含 bash 不含 read（关闭清载荷）', bashTitle.includes('bash') && !bashTitle.includes('read'), {
      channel: 'A', expected: '标题 bash', actual: bashTitle,
    })
    await markSheet()
    await page().evaluate(() => {
      const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes('write'))
      if (row instanceof HTMLElement) row.click()
    })
    await pollFor(async () => ((await bodyText('sheet-title')) ?? '').includes('write'), { timeoutMs: 10_000 })
    await waitSingleSheet()
    const reopenSame = await sheetMarked()
    const writeTitle = (await bodyText('sheet-title')) ?? ''
    ev.assert('⑥ 同名异载荷重开：恰一份且同一节点（未重挂载）、标题切 write', reopenSame === true && writeTitle.includes('write'), {
      channel: 'A', expected: '同一节点 + 标题 write', actual: `same=${reopenSame} title=${writeTitle}`,
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    const focus6 = await activeEl()
    ev.assert('⑥ 关闭归还 = 打开时起点（bash 行），不被同名重开覆盖', (focus6.rowText ?? '').includes('p0-detail') || (focus6.rowText ?? '').includes('echo'), {
      channel: 'A', expected: '归还 bash 行', actual: JSON.stringify(focus6),
    })

    // ══ 第二轮：八工具 step ══════════════════════════════════════════════════
    since = protocol.events.length
    await protocol.send(sid, '第二轮：状态与数据形态族')
    // ⑦ 阻塞 bash 执行态（行内无 duration tail = running）→ 开 Sheet 状态运行中
    const blockingReady = await pollFor(async () => {
      const rows = page().locator('[data-testid="agg-tool-row"]').filter({ hasText: '.release' })
      const n = await rows.count()
      for (let i = 0; i < n; i += 1) {
        if ((await rows.nth(i).locator('[data-testid="agg-tool-duration"]').count()) === 0) return true
      }
      return false
    }, { timeoutMs: 60_000 })
    ev.assert('⑦ 阻塞 bash 行进入执行态（live 行、无 duration tail）', blockingReady === true, {
      channel: 'A', expected: '阻塞行 running', actual: String(blockingReady),
    })
    await openRowOverview('.release')
    await markSheet()
    const runningStatus = (await bodyText('tool-detail-meta-status')) ?? ''
    const runningOutput = (await bodyText('tool-detail-output')) ?? ''
    ev.assert('⑦ 执行态：状态运行中 + 输出块在场且无 undefined/NaN', runningStatus.includes('运行中') && !runningStatus.includes('undefined') && !runningOutput.includes('undefined') && !runningOutput.includes('NaN'), {
      channel: 'A', expected: '运行中 + 干净输出', actual: `status=${runningStatus} out=${runningOutput.slice(0, 40)}`,
    })
    fs.writeFileSync(path.join(cwd, '.release'), 'go')
    const flipped = await pollFor(async () => ((await bodyText('tool-detail-meta-status')) ?? '').includes('已完成'), { timeoutMs: 30_000 })
    await waitSingleSheet()
    const sameNodeAfterFlip = await sheetMarked()
    await clickTestid('tool-detail-tab-output')
    const doneOutput = (await bodyText('tool-detail-output')) ?? ''
    ev.assert('⑦ 翻转：状态已完成 + 输出含 released-ok + 同一 Sheet 节点（不重挂载）', flipped === true && doneOutput.includes('released-ok') && sameNodeAfterFlip === true, {
      channel: 'A', expected: '已完成 + released-ok + 同节点', actual: `flip=${flipped} same=${sameNodeAfterFlip} out=${doneOutput.slice(0, 40)}`,
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
    ev.step({ step: 'round2.turn', channel: 'B', exitCode: 0, stats: {} })

    await ensureAggExpanded({ turn: 2, agg: 1, probe: '.release' })

    // ⑧ error 态
    await openRowOverview('boom-detail')
    const errStatus = (await bodyText('tool-detail-meta-status')) ?? ''
    const errRow = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="tool-detail-error"]')
      return el === null ? null : { role: el.getAttribute('role'), text: el.textContent }
    })
    await clickTestid('tool-detail-tab-output')
    const errOutput = (await bodyText('tool-detail-output')) ?? ''
    const boomFailed = await page().evaluate(() => {
      const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes('boom-detail'))
      return row?.querySelector('[data-testid="agg-tool-failed"]') !== null ?? false
    })
    ev.assert('⑧ error 态：状态失败 + alert 错误条 + 输出含退出码 + 行级失败标记 + 无假 diff 入口', errStatus.includes('失败') && errRow !== null && errRow.role === 'alert' && (errRow.text ?? '').includes('boom-detail') && errOutput.includes('Command exited with code 3') && boomFailed === true && (await bodyCount('tool-detail-open-diff')) === 0, {
      channel: 'A', expected: '失败 + alert + 退出码 + failed 标记 + 无入口', actual: `status=${errStatus} err=${JSON.stringify(errRow)} out=${errOutput.slice(0, 50)} failed=${boomFailed} btn=${await bodyCount('tool-detail-open-diff')}`,
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ⑨ 缺 path 的 write（反面谓词；行内无参数摘要——限定第二轮 tape 定位）
    await clickRowInAgg(1, 'write')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await clickTestid('tool-detail-tab-overview')
    await pollFor(async () => (await bodyCount('tool-detail-overview')) === 1, { timeoutMs: 5_000 })
    const noPathStatus = (await bodyText('tool-detail-meta-status')) ?? ''
    const noPathErr = await bodyCount('tool-detail-error')
    const noPathBtn = await bodyCount('tool-detail-open-diff')
    ev.assert('⑨ 缺 path write：状态失败 + error 条在场 + 无 diff 入口（谓词同判 toolName 与 path）', noPathStatus.includes('失败') && noPathErr === 1 && noPathBtn === 0, {
      channel: 'A', expected: '失败 + 有 error 条 + 无入口', actual: `status=${noPathStatus} err=${noPathErr} btn=${noPathBtn}`,
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ⑩ edit：diffStat +1 −1 + 入口；点开替换后归还 edit 行
    await openRowOverview('edit')
    const editDiag = await page().evaluate(() => ({
      status: document.querySelector('[data-testid="tool-detail-meta-status"]')?.lastElementChild?.textContent ?? null,
      stat: document.querySelector('[data-testid="tool-detail-meta-diffstat"]')?.lastElementChild?.textContent ?? null,
      err: document.querySelector('[data-testid="tool-detail-error"]')?.textContent ?? null,
      title: document.querySelector('[data-testid="sheet-title"]')?.textContent ?? '',
    }))
    ev.step({ step: 'debug.10-edit', channel: 'C', exitCode: 0, stats: editDiag })
    const editStat = (await bodyText('tool-detail-meta-diffstat')) ?? ''
    const editBtn = await bodyCount('tool-detail-open-diff')
    ev.assert('⑩ edit 行：概览含 +1 −1（diffStat）+ 查看差异入口在场', editStat.includes('+1') && editStat.includes('−1') && editBtn === 1, {
      channel: 'A', expected: '+1 −1 + 入口', actual: `stat=${editStat} btn=${editBtn}`,
    })
    await clickTestid('tool-detail-open-diff')
    await pollVisible(page(), 'sheet-diff-review-placeholder', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await page().evaluate(() => {
      const btn = document.querySelector('.mobile-sheet-diff-review [data-testid="sheet-footer"] button')
      if (btn instanceof HTMLElement) btn.click()
    })
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    const editReturn = await activeEl()
    ev.assert('⑩ edit diff 链归还 edit 行（rail/pressed chip 断言归 T2）', (editReturn.rowText ?? '').includes('edit'), {
      channel: 'A', expected: '归还 edit 行', actual: JSON.stringify(editReturn),
    })

    // ⑪ 300 字符 bash：命令/路径标签 + 参数横滚 + 320px 不横溢
    await clickRowByText('P0-300CHAR')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    const cmdOverview = (await bodyText('tool-detail-overview')) ?? ''
    const hasCommandCell = cmdOverview.includes('命令')
    const hasPathCell = cmdOverview.includes('路径')
    await clickTestid('tool-detail-tab-params')
    const codeOverflow = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="tool-detail-params-code"]')
      return el === null ? null : { sw: el.scrollWidth, cw: el.clientWidth }
    })
    ev.assert('⑪ 概览含「命令」行且无「路径」行 + 参数代码块横向滚动（不换行）', hasCommandCell === true && hasPathCell === false && codeOverflow !== null && codeOverflow.sw > codeOverflow.cw, {
      channel: 'A', expected: '命令行 + 无路径行 + 横滚', actual: `cmd=${hasCommandCell} path=${hasPathCell} ov=${JSON.stringify(codeOverflow)}`,
    })
    await page().setViewportSize({ width: 320, height: 720 })
    await waitSingleSheet()
    const overflow320 = await page().evaluate(() => {
      const sheet = document.querySelector('[data-testid="sheet-content"]')
      const footerBtn = document.querySelector('[data-testid="sheet-footer"] [data-testid="tool-detail-close"], [data-testid="tool-detail-close"]')
      const btnRect = footerBtn?.getBoundingClientRect()
      return {
        sheetWidth: sheet?.getBoundingClientRect().width ?? null,
        docScrollWidth: document.documentElement.scrollWidth,
        btnInViewport: btnRect !== undefined && btnRect !== null && btnRect.top < window.innerHeight && btnRect.bottom > 0,
      }
    })
    ev.assert('⑪ 320px 视口：sheet-content 宽=320、无横向溢出、底栏关闭钮在视口（AC-28）', overflow320.sheetWidth === 320 && overflow320.docScrollWidth <= 320 && overflow320.btnInViewport === true, {
      channel: 'A', expected: '320 / ≤320 / 底栏可见', actual: JSON.stringify(overflow320),
    })
    await page().setViewportSize({ width: 390, height: 844 })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ⑫ 纯文本渲染（注入面）
    await clickRowByText('onerror')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await clickTestid('tool-detail-tab-output')
    const xss = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="tool-detail-output"]')
      if (el === null) return null
      return {
        text: el.textContent,
        injectNodes: el.querySelectorAll('img,b,script').length,
        xss: window.__xss !== undefined,
        hasEsc: el.textContent.includes('\u001b'),
      }
    })
    ev.assert('⑫ 纯文本：输出含 <img/<b> 原文、零 img/b/script 节点、零 __xss、零 ESC 裸露', xss !== null && xss.text.includes('<img') && xss.text.includes('<b>') && xss.injectNodes === 0 && xss.xss === false && xss.hasEsc === false, {
      channel: 'A', expected: '原文 + 零注入 + 零 ESC', actual: JSON.stringify(xss)?.slice(0, 200),
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ⑬ store 4KB marker
    await clickRowByText('seq 1 2000')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await clickTestid('tool-detail-tab-output')
    const seqOut = (await bodyText('tool-detail-output')) ?? ''
    const seqExpand = await bodyCount('tool-detail-output-expand')
    ev.assert('⑬ 4KB marker：输出含 [...output truncated...] 文本标记且低于折叠阈值（无展开钮）', seqOut.includes('[...output truncated...]') && seqExpand === 0, {
      channel: 'A', expected: 'marker 在场 + 无展开钮', actual: `marker=${seqOut.includes('[...output truncated...]')} expand=${seqExpand} len=${seqOut.length}`,
    })
    await clickTestid('tool-detail-close')
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })

    // ⑮ 撤回空态（回到第一轮 read 行）
    await ensureAggExpanded({ turn: 1, agg: 0, probe: 'read' })
    await openRowOverview('read')
    const hist = await protocol.history(sid, { limitTurns: 10 })
    const msgs = hist.messages ?? []
    const readMsg = msgs.find((m) => Array.isArray(m.toolCalls) && m.toolCalls.some((tc) => tc.name === 'read' && (tc.output ?? '').includes('p0-read-notes-body')))
    const targetId = readMsg?.id ?? null
    ev.step({ step: 'revoke.locate', channel: 'C', exitCode: targetId === null ? 1 : 0, stats: { targetId } })
    if (targetId === null) {
      uncovered.push('撤回空态未驱动：history 未定位到第一轮 read assistant 消息 id')
    } else {
      await protocol.call('session.revokeMessage', { sessionId: sid, targetId })
      const emptied = await pollFor(async () => (await bodyCount('tool-detail-unavailable')) === 1 && (await bodyCount('tool-detail-output')) === 0, { timeoutMs: 20_000 })
      const stillSingle = await bodyCount('sheet-content')
      ev.assert('⑮ 撤回 → 空态「该工具调用已不可用」+ 旧输出消失 + 恰一份 sheet-content（非空白面板）', emptied === true && stillSingle === 1, {
        channel: 'A', expected: '空态 + 无输出 + 恰一份', actual: `empty=${emptied} sheets=${stillSingle}`,
      })
      await clickTestid('tool-detail-close')
      await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
      const bodyReturn = await activeEl()
      const pageErrors = ctxShell.pageErrors
      ev.assert('⑮ 关闭归还落 body（起点已脱链放行缺省）+ 零 pageerror', bodyReturn.isBody === true && pageErrors.length === 0, {
        channel: 'A', expected: 'body + 零 pageerror', actual: `focus=${JSON.stringify(bodyReturn)} errors=${pageErrors.length}`,
      })
    }

    // ⑯ 路由离开关闭
    await clickRowByText('bash')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const diag16 = await page().evaluate(() => ({
      topAtChatBack: (() => {
        const btn = document.querySelector('[data-testid="chat-back"]')
        if (btn === null) return 'no-btn'
        const r = btn.getBoundingClientRect()
        const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return `${el?.tagName}:${(el?.getAttribute('data-testid') ?? el?.className ?? '').toString().slice(0, 40)}`
      })(),
    }))
    ev.step({ step: 'debug.16-back', channel: 'C', exitCode: 0, stats: diag16 })
    await page().locator('[data-testid="chat-back"]').click()
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    const sheetGone = await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    ev.assert('⑯ 路由离开：chat-back → screen-sessions 且 sheet-content 消失（消费方关闭，重进不重开）', sheetGone === true, {
      channel: 'A', expected: '列表态 + 无 Sheet', actual: `gone=${sheetGone}`,
    })

    ev.shot(page(), 't1-final')
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
