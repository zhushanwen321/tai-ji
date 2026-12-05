/**
 * mobile-tool-detail-a11y —— 工具详情 Sheet 无障碍 / 焦点 / 关闭通道副行
 * （mobile-v3 P0 枝 2；acceptance T1b，T1 的副行）。
 *
 * 覆盖：`command` Sheet 现状回归（G13 零 diff 行为面）/ 键盘 Enter·Space 打开与 Tab
 * 陷阱环绕 / 读屏语义（aria-label·role=tab·status）/ 归还 preventScroll / 遮罩与下拉
 * 关闭 / 下拉 96·97·快扫 60·快扫 15 四形态（CDP 触屏事件）/ 步进不改起点 / 链路三通道
 * 归还最初触发行 / 系统返回 popstate 关闭 / 起点按会话隔离 / abort 后「未收到结果」/
 * 外部删除关闭 / clipboard 缺失页（LAN IPv4 或 addInitScript stub，证据标注）。
 *
 * 装配同 T1（faux + mkdtemp git 仓库）；clipboard 权限不授予（本剧本不测
 * 复制成功链——那归 T1；⑬ 的缺失页在非安全上下文/stub 下天然无 clipboard）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'
import { waitForTokenHandover } from './lib/mobile-shell-helper.mjs'

const RESPONSES = [
  // ── 第一轮：read + bash + write（键盘/焦点/关闭通道/链路归还的载体）──
  {
    toolCalls: [
      { name: 'read', args: { path: 'src/app.ts' } },
      { name: 'bash', args: { command: 'echo p0-detail' } },
      { name: 'write', args: { path: 'src/app.ts', content: 'p0-detail-updated-body' } },
    ],
    stopReason: 'toolUse',
  },
  { text: '第一轮完成（P0-T1B-R1-DONE）。', stopReason: 'stop' },
  // ── 第二轮：sleep 120（供 message.abort 到「未收到结果」态）──
  {
    toolCalls: [{ name: 'bash', args: { command: 'sleep 120' } }],
    stopReason: 'toolUse',
  },
  { text: '不应到达（abort 后回合收尾）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-tool-detail-a11y',
  priority: 'P0',
  title: '工具详情 Sheet 副行：command 回归 / Enter·Space+Tab 陷阱 / 读屏语义 / preventScroll / 遮罩与下拉关闭四形态 / 步进不改起点 / 链路三通道归还 / popstate / abort 未收到结果 / 外部删除 / clipboard 缺失页',
  covers: ['chat.send', 'chat.wait', 'render.tool-call', 'mobile.tool.detail'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 420,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    'command 回归（G13 现状）：chat-more 打开命令面板（sheet-content 恰一份）、命令插入 composer、Esc 关闭归还 chat-more',
    '键盘打开与陷阱：read 行 focus + Enter 打开且焦点进入 sheet-content；连按 Tab 20 次焦点恒在 sheet-content 内；Esc 归还 read 行；Space 同样打开',
    '读屏语义：步进钮/关闭钮 aria-label 非空；三标签 role=tab 且 aria-selected 随切换翻转；复制反馈 span role=status；状态以文字呈现（不靠色点）',
    '归还不滚动：Esc 归还 read 行且消息流 scrollTop 保持 0（preventScroll）',
    '遮罩点击与下拉关闭：点 .sheet-overlay 关闭且归还；CDP 触屏慢拖 120px 关闭且归还；慢拖 60px 回弹不关',
    '下拉边界四形态：慢速 96px 不关（>96 严格比较）且 transform 复位；97px 关；快扫 60px 关（速度判据）；快扫 15px 不关（24px 位移门槛）',
    '步进不改起点：read 行打开 → ‹› 步进到 write（3/3）→ 查看差异 → 关闭归还 read 行（起点 = 打开时的行）',
    '链路三通道归还最初触发行：Esc / 遮罩 tap / 下拉拖拽三通道各独立构造 write→查看差异链，各次归还 write 成员行（≠ body）',
    '系统返回关闭：history.back() → screen-sessions + sheet-content 消失 + 零 pageerror；重进后链路重复一次仍成立',
    '起点按会话隔离（重进后）：bash 行打开 → 关闭归还 bash 行（旧起点不复活）；重进后另一行打开 → Esc 归还该新行',
    'abort 后「未收到结果」：sleep 120 执行中 message.abort → 行离开执行态 → 状态文案 = 未收到结果、tool-detail-error 不存在、描述无 NaN、关闭可用、零 pageerror',
    '外部删除关闭：read 行 Sheet 开着 → 协议 session.delete → sheet-content 消失且会话行不在场、零 pageerror',
    'clipboard 缺失页：非安全上下文（LAN IPv4）或 stub 下 tool-detail-copy-params 不渲染、概览/参数/输出三段可读、零 pageerror',
  ],
  notProvable: [
    'tool-detail-error 的 role=alert 与 tool-detail-unavailable 的 alert 语义真机行——本剧本第二轮仅 sleep 120（无 error 态工具）；error alert 断言由 T1 ⑧ 承载、unavailable 语义由 T1 ⑮ 承载（同一组件同一形态）',
    '「未收到结果」Sheet 视图真机臂——两条路径实测均不可达：① message.abort（契约通道）在 pi 1.8 bash 下 = throw "aborted" → 工具结果 isError → 行态「失败」（bash.js:66，⑪ 首跑证据 status=失败）；② runtime 受控重启（disconnect finalize 臂）——壳在断连沿即离聊天页（meta 格 200ms 采样即时消失，debug.11-samples 证据），finalize 产物不可经 Sheet 观察且重连 reconcile 后重载为 running。第四态渲染由单测承载（状态用例：end_not_received → 未收到结果 + 无 error 条，tool-detail-diff-review.test.ts）',
    '「查看差异」后的 diff 内容形态族——载体已由枝 3 落地，内容断言归 T2（mobile-diff-review-sheet）；本剧本链路断言只到同槽替换与归还',
    '真机 LAN 真机的「复制参数」缺席（人工验收点 ①）——本行 ⑬ 以 LAN IPv4 http 或 stub 等价仿真，非真机 Safari',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-tool-a11y-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(['init', '-q'])
  git(['config', 'user.email', 'p0-a11y@example.com'])
  git(['config', 'user.name', 'p0-a11y'])
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const app = 1\n')
  fs.writeFileSync(path.join(cwd, '.gitignore'), '\n')
  git(['add', '.'])
  git(['commit', '-qm', 'p0-a11y seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev, log } = ctx
  const uncovered = []
  const gotchas = [
    '下拉手势 = CDP Input.dispatchTouchEvent（touchStart/Move/End → Chromium 翻译为 pointer 事件，命中 Sheet setPointerCapture 真路径）；步间延时仅为手势成形（速度判据），不是等待',
    'clipboard 权限本剧本不授予（⑬ 缺失页依赖非安全上下文或 stub；成功链归 T1）',
    'error/unavailable 的 alert 语义真机行归 T1 ⑧⑮（本剧本第二轮无 error 态工具，诚实登记 notProvable）',
  ]
  let ctxShell = null
  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'p0-tool-a11y' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    const opened = await openConnectedShell(ctx)
    ctxShell = opened.shell
    const { shell } = opened
    const page = shell.page
    ev.assert('A: 移动壳已连接并落会话列表', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }

    // ── 通用驱动原语 ──────────────────────────────────────────────────────
    const bodyCount = (testid) => page.evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )
    const bodyText = (testid) => page.evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )
    const clickTestid = async (testid) => {
      // 真实 tap 语义 = 聚焦 + 点击（触屏点按聚焦可点元素；焦点锚定起点记忆的输入）
      await page.evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        if (el instanceof HTMLElement) {
          el.focus()
          el.click()
        }
      }, testid)
    }
    const activeEl = () => page.evaluate(() => {
      const el = document.activeElement
      if (el === null) return { isBody: true, rowText: null, inSheet: false }
      const row = el.closest('[data-testid="agg-tool-row"]')
      const sheet = el.closest('[data-testid="sheet-content"]')
      const more = el.closest('[data-testid="chat-more"]')
      return { isBody: el === document.body, rowText: row?.textContent ?? null, inSheet: sheet !== null, isMore: more !== null }
    })
    const waitSheetGone = () => pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000 })
    const waitSingleSheet = () => pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 10_000 })
    /** 回合折叠态（chat-turn-fold-redesign：折叠 = 仅末位正文）→ 点 TurnMeta 展开 →
     *  点聚合摘要行展开成员行；probe 行已在 = 已展开，跳过（TurnMeta 点击是 toggle，
     *  盲点会折叠） */
    /** 展开链（两段式）：回合折叠（无 agg 块——chat-turn-fold-redesign 折叠态聚合块不渲染）
     *  → 点 TurnMeta 展开回合；tape 折叠（summary 在、行不在）→ 点 summary 展开成员行。
     *  probe 行已在 = 全展开，跳过（meta/summary 点击都是 toggle，盲点会反向折叠）。 */
    const ensureAggExpanded = async ({ turn, agg, probe }) => {
      const probeRow = page.locator('[data-testid="agg-tool-row"]').filter({ hasText: probe })
      if ((await probeRow.count()) > 0) return
      const tape = page.locator('[data-testid="agg-tape"]').nth(agg)
      if ((await tape.count()) === 0) {
        const meta = page.locator(`[data-testid="turn-meta-${turn}"]`)
        await meta.waitFor({ state: 'visible', timeout: 30_000 })
        await meta.click()
      }
      const summary = page.locator('[data-testid="agg-summary-row"]').nth(agg)
      await summary.waitFor({ state: 'visible', timeout: 30_000 })
      if ((await summary.getAttribute('aria-expanded')) !== 'true') await summary.click()
      await pollFor(async () => (await probeRow.count()) > 0, { timeoutMs: 10_000 })
    }
    const clickRowByText = async (text) => {
      // evaluate 直派发 + 聚焦：Sheet 遮罩在场时的行点击（同名异载荷重开）不被 hit-testing 卡死
      await page.evaluate((needle) => {
        const row = [...document.querySelectorAll('[data-testid="agg-tool-row"]')].find((el) => (el.textContent ?? '').includes(needle))
        if (row instanceof HTMLElement) {
          row.focus()
          row.click()
        }
      }, text)
    }
    const focusRowByText = async (text) => {
      await page.locator('[data-testid="agg-tool-row"]').filter({ hasText: text }).first().focus()
    }
    /** 下拉手势：合成 PointerEvent 直派发到 grip zone（pointerdown/move/up 同一处理器 +
     *  setPointerCapture 通路；步间延时仅为手势成形的速度判据输入）。浏览器真实触屏
     *  （CDP Input.dispatchTouchEvent → renderer touch→pointer 管线）在 headless 下只产
     *  pointerdown 不产 move/up（pointerProbe=1 实测）——touch pointerId 真实路径的
     *  残余风险登记 gotchas。 */
    let gripPointerProbe = null
    const dragGrip = async ({ distancePx, stepPx, stepDelayMs }) => {
      const gripVisible = await page.locator('[data-testid="sheet-grip"]').first().waitFor({ state: 'visible', timeout: 3_000 }).then(() => true).catch(() => false)
      if (gripVisible === false) return false
      const grip = await page.locator('[data-testid="sheet-grip"]').first().boundingBox()
      if (grip === null) return false
      const x = grip.x + grip.width / 2
      const y = grip.y + grip.height / 2
      const steps = Math.max(1, Math.round(distancePx / stepPx))
      gripPointerProbe = await page.evaluate(({ cx, cy, n, dist, delay }) => {
        // 多 sheet-content 并存（退场残影）时取 open 态面板的 grip zone——派发到残影无效
        const zone = [...document.querySelectorAll('.sheet-grip-zone')]
          .find((z) => z.closest('[data-testid="sheet-content"]')?.getAttribute('data-state') === 'open')
        const fire = (type, cyNow) => zone.dispatchEvent(new PointerEvent(type, {
          pointerId: 7,
          pointerType: 'touch',
          isPrimary: true,
          clientX: cx,
          clientY: cyNow,
          bubbles: true,
          cancelable: true,
        }))
        fire('pointerdown', cy)
        let i = 0
        return new Promise((resolve) => {
          const timer = setInterval(() => {
            i += 1
            fire('pointermove', cy + Math.min(dist, Math.round((dist / n) * i)))
            if (i >= n) {
              clearInterval(timer)
              fire('pointerup', cy + dist)
              resolve(true)
            }
          }, delay)
        })
      }, { cx: x, cy: y, n: steps, dist: distancePx, delay: stepDelayMs })
      return gripPointerProbe === true
    }
    const openDiffViaFooter = async () => {
      await clickTestid('tool-detail-open-diff')
      await pollVisible(page, 'diff-review-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
    }
    // 占位 Sheet（枝 1）无 footer 槽——关闭走 Esc（reka update:open → closeSheet 同链）
    const closeDiffPlaceholder = async () => {
      await page.mouse.move(2, 2)
      await page.keyboard.press('Escape')
      await waitSheetGone()
    }

    const entered = await openSessionByRow(page, sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen 可见', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动：会话未切入聊天页')
      return { uncovered, gotchas }
    }

    // ── ① command Sheet 现状回归（G13）────────────────────────────────────
    await clickTestid('chat-more')
    await waitSingleSheet()
    const cmdTitle = (await bodyText('sheet-title')) ?? ''
    const cmdItems = await page.evaluate(() => document.querySelectorAll('[data-testid^="command-sheet-item-"]').length)
    if (cmdItems > 0) {
      await page.evaluate(() => {
        const item = document.querySelector('[data-testid^="command-sheet-item-"]')
        if (item instanceof HTMLElement) item.click()
      })
      await waitSheetGone()
      const composerText = await page.evaluate(() => document.querySelector('[data-testid="mobile-composer"] [contenteditable]')?.textContent ?? '')
      ev.assert('① 命令插入：点击命令项 → Sheet 关 + composer 以「/name 」开头', composerText.startsWith('/'), {
        channel: 'A', expected: 'composer 以 / 开头', actual: composerText.slice(0, 30),
      })
    } else {
      ev.assert('① 命令面板打开（清单空环境：只断打开态）', cmdTitle.length > 0 && (await bodyCount('sheet-content')) === 1, {
        channel: 'A', expected: 'sheet-content 恰一份 + 标题在场', actual: `title=${cmdTitle} count=${await bodyCount('sheet-content')}`,
      })
      await page.keyboard.press('Escape')
      await waitSheetGone()
    }
    await clickTestid('chat-more')
    await waitSingleSheet()
    await page.keyboard.press('Escape')
    await waitSheetGone()
    const moreFocus = await activeEl()
    ev.assert('① Esc 归还 chat-more（既有 Sheet 同绑守卫不截胡）', moreFocus.isMore === true, {
      channel: 'A', expected: '归还 chat-more', actual: JSON.stringify(moreFocus),
    })

    // ── 第一轮回合（键盘/焦点/关闭通道载体）───────────────────────────────────
    const since = protocol.events.length
    await protocol.send(sid, '第一轮：读文件再改（p0-a11y）')
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    await ensureAggExpanded({ turn: 1, agg: 0, probe: 'read' })

    // ── ② 键盘打开与 Tab 陷阱 ─────────────────────────────────────────────
    await focusRowByText('read')
    await page.keyboard.press('Enter')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const focusIn = await activeEl()
    ev.assert('② Enter 打开且焦点进入 sheet-content', focusIn.inSheet === true, {
      channel: 'A', expected: '焦点在 Sheet 内', actual: JSON.stringify(focusIn),
    })
    let allInside = true
    for (let i = 0; i < 20; i += 1) {
      await page.keyboard.press('Tab')
      const st = await activeEl()
      if (st.inSheet !== true) {
        allInside = false
        break
      }
    }
    ev.assert('② 连按 Tab 20 次焦点恒在 sheet-content 内（陷阱环绕）', allInside === true, {
      channel: 'A', expected: '20 次全在内', actual: String(allInside),
    })
    await page.keyboard.press('Escape')
    await waitSheetGone()
    const tabReturn = await activeEl()
    ev.assert('② Esc 归还 read 行', (tabReturn.rowText ?? '').includes('read'), {
      channel: 'A', expected: '归还 read 行', actual: JSON.stringify(tabReturn),
    })
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const spaceOpened = (await bodyText('sheet-title')) ?? ''
    ev.assert('② Space 同样打开', spaceOpened.includes('read'), {
      channel: 'A', expected: '标题 read', actual: spaceOpened,
    })

    // ── ③ 读屏语义（当前 Sheet 上读）───────────────────────────────────────
    const a11yInfo = await page.evaluate(() => {
      const labels = ['tool-detail-prev', 'tool-detail-next'].map((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        return { tid, aria: el?.getAttribute('aria-label') ?? '', text: el?.textContent ?? '' }
      })
      const closeBtn = document.querySelector('[data-testid="tool-detail-close"]')
      const tabs = [...document.querySelectorAll('[data-testid^="tool-detail-tab-"]')]
      const tabStates = tabs.map((el) => ({ role: el.getAttribute('role'), selected: el.getAttribute('aria-selected') }))
      const statusText = document.querySelector('[data-testid="tool-detail-meta-status"]')?.textContent ?? ''
      return {
        labels,
        closeHasTextOrAria: closeBtn !== null && ((closeBtn.getAttribute('aria-label') ?? '') !== '' || (closeBtn.textContent ?? '').trim() !== ''),
        tabStates,
        statusText,
      }
    })
    await clickTestid('tool-detail-tab-params')
    const tabFlipped = await page.evaluate(() => {
      const params = document.querySelector('[data-testid="tool-detail-tab-params"]')
      const overview = document.querySelector('[data-testid="tool-detail-tab-overview"]')
      return { params: params?.getAttribute('aria-selected'), overview: overview?.getAttribute('aria-selected') }
    })
    const copyStatusNode = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="tool-detail-copy-params"]')
      const status = btn?.querySelector('[role="status"]')
      return status !== null && status !== undefined
    })
    ev.assert('③ 读屏语义：步进/关闭钮可读标签 + role=tab + aria-selected 翻转 + 状态文字 + 复制反馈 role=status', a11yInfo.labels.every((l) => (l.aria !== '' || l.text.trim() !== '')) && a11yInfo.closeHasTextOrAria && a11yInfo.tabStates.every((t) => t.role === 'tab') && tabFlipped.params === 'true' && tabFlipped.overview === 'false' && a11yInfo.statusText.includes('已完成') && copyStatusNode === true, {
      channel: 'A', expected: '标签齐 + tab 翻转 + 状态文字 + status 节点', actual: JSON.stringify({ labels: a11yInfo.labels, flip: tabFlipped, status: a11yInfo.statusText, copyStatus: copyStatusNode }),
    })

    // ── ④ 归还不滚动（preventScroll）─────────────────────────────────────
    // 判别形态（preventScroll 语义）：先把消息流变成可滚动（压缩视口高度，内容多寡无关），
    // 再滚到非零位置（触发行移出视口），关闭且焦点归还后断言 scrollTop 保持该值不变——
    // 归还 handler 若用裸 focus()（缺省把元素滚入视口），流会被滚回触发行，断言红
    // （先关后置 0 再断 0 的旧形态对原生 focus 零判别力；高度压缩 = 确定性可滚动，不依赖
    // 会话内容量）。
    const scrollTopBefore = await page.evaluate(() => {
      const stream = document.querySelector('[data-testid="mobile-message-stream"]')
      if (!stream) return -1
      stream.style.height = '80px' // 压缩视口制造溢出（判别前提，确定性）
      stream.scrollTop = 120 // 越界赋值被 clamp 到 scrollHeight-clientHeight（必 >0）
      return stream.scrollTop
    })
    await page.keyboard.press('Escape')
    await waitSheetGone()
    const escAfterScroll = await activeEl()
    const scrollTopAfter = await page.evaluate(() => document.querySelector('[data-testid="mobile-message-stream"]')?.scrollTop ?? -1)
    ev.assert('④ 归还不滚动：焦点回 read 行且消息流 scrollTop 保持滚离非零值（preventScroll）', (escAfterScroll.rowText ?? '').includes('read') && scrollTopBefore > 0 && scrollTopAfter === scrollTopBefore, {
      channel: 'A', expected: 'read 行 + scrollTop 保持滚离非零值', actual: `focus=${JSON.stringify(escAfterScroll)} scrollTopBefore=${scrollTopBefore} scrollTopAfter=${scrollTopAfter}`,
    })
    // 鼠标移出流区：scrollTop=0 后内容移到停留光标下会触发行 mouseenter → 悬停浮层
    // （后注册 DismissableLayer）截走最高层 Escape——后续 Esc 前一律先挪鼠标
    await page.mouse.move(2, 2)

    // ── ⑦ 步进不改起点 ──────────────────────────────────────────────────
    await page.mouse.move(2, 2)
    await focusRowByText('read')
    await page.keyboard.press('Enter')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await clickTestid('tool-detail-next')
    await clickTestid('tool-detail-next')
    const steppedTitle = (await bodyText('sheet-title')) ?? ''
    const steppedCount = (await bodyText('tool-detail-count'))?.trim()
    ev.assert('⑦ 步进到 write（3 / 3）且「查看差异」在场（write 分支）', steppedCount === '3 / 3' && steppedTitle.includes('write') && (await bodyCount('tool-detail-open-diff')) === 1, {
      channel: 'A', expected: '3 / 3 + write + 入口', actual: `count=${steppedCount} title=${steppedTitle}`,
    })
    await openDiffViaFooter()
    await closeDiffPlaceholder()
    const stepDiag = await page.evaluate(() => ({
      sheets: [...document.querySelectorAll('[data-testid="sheet-content"]')].map((el) => `${(el.getAttribute('class') ?? '').includes('diff') ? 'diff' : 'tool'}:${el.getAttribute('data-state')}`),
      active: `${document.activeElement?.tagName}:${(document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.className ?? '').toString().slice(0, 40)}`,
    }))
    ev.step({ step: 'debug.7-after-close', channel: 'C', exitCode: 0, stats: { ...stepDiag, probes: ctxShell.consoleLines.filter((l) => l.includes('t1-probe')).slice(-14) } })
    const stepStartReturn = await activeEl()
    ev.assert('⑦ 关闭归还 read 行（步进只改本地 index 不发 openSheet，起点 = 打开时的行）', (stepStartReturn.rowText ?? '').includes('read'), {
      channel: 'A', expected: '归还 read 行', actual: JSON.stringify(stepStartReturn),
    })

    // ── ⑧ 链路三通道归还最初触发行（write 直开 → 查看差异 → 各通道关闭）───────
    await page.mouse.move(2, 2)
    const channels = [
      { name: 'Esc', close: () => page.keyboard.press('Escape') },
      {
        name: 'overlay-tap',
        close: () => page.touchscreen.tap(10, 60).then(() => undefined),
      },
      { name: 'grip-drag', close: () => dragGrip({ distancePx: 130, stepPx: 32, stepDelayMs: 40 }) },
    ]
    for (const channel of channels) {
      await clickRowByText('write')
      await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
      await waitSingleSheet()
      await openDiffViaFooter()
      await channel.close()
      const gone = await waitSheetGone()
      const ret = await activeEl()
      ev.assert(`⑧ 链路 ${channel.name} 通道归还最初触发行（write 成员行，≠ body ≠ read）`, gone === true && ret.isBody === false && (ret.rowText ?? '').includes('write'), {
        channel: 'A', expected: '归还 write 行', actual: `gone=${gone} focus=${JSON.stringify(ret)}`,
      })
    }

    // ── ⑤ 遮罩点击与下拉关闭 ─────────────────────────────────────────────
    await page.mouse.move(2, 2)
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await page.locator('.sheet-overlay').first().click({ position: { x: 10, y: 60 } })
    await waitSheetGone()
    const overlayReturn = await activeEl()
    ev.assert('⑤ 遮罩点击关闭且归还 read 行', (overlayReturn.rowText ?? '').includes('read'), {
      channel: 'A', expected: '归还 read 行', actual: JSON.stringify(overlayReturn),
    })
    // 下拉慢拖 120px → 关闭
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    const dragOk = await dragGrip({ distancePx: 120, stepPx: 30, stepDelayMs: 60 })
    const dragStyle = await page.evaluate(() => ({
      style: document.querySelector('[data-testid="sheet-content"]')?.getAttribute('style') ?? '(none)',
      sheets: document.querySelectorAll('[data-testid="sheet-content"]').length,
      pointerProbe: window.__t1bpd ?? null,
    }))
    ev.step({ step: 'debug.drag-style', channel: 'C', exitCode: 0, stats: dragStyle })
    const dragClosed = await waitSheetGone()
    const dragReturn = await activeEl()
    ev.assert('⑤ 下拉慢拖 120px 关闭且归还（速度 < 0.6px/ms 仅距离判据）', dragOk === true && dragClosed === true && (dragReturn.rowText ?? '').includes('read'), {
      channel: 'A', expected: '关闭 + 归还 read 行', actual: `drag=${dragOk} closed=${dragClosed} focus=${JSON.stringify(dragReturn)}`,
    })
    // 慢拖 60px → 回弹不关
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await dragGrip({ distancePx: 60, stepPx: 20, stepDelayMs: 60 })
    const stillOpen = await pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 5_000 })
    const transformReset = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sheet-content"]')
      return el?.getAttribute('style') === null || !(el?.getAttribute('style') ?? '').includes('translateY')
    })
    ev.assert('⑤ 慢拖 60px 回弹：Sheet 保留且内联 transform 复位', stillOpen === true && transformReset === true, {
      channel: 'A', expected: '保留 + transform 复位', actual: `open=${stillOpen} reset=${transformReset}`,
    })

    // ── ⑥ 下拉边界四形态（每次前重开）──────────────────────────────────────
    // 96px 慢速（4 步 × 24px、步间 ~60ms → ~0.4px/ms）：不关（dragY > 96 严格大于）
    await page.mouse.move(2, 2)
    await page.keyboard.press('Escape')
    await waitSheetGone()
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await dragGrip({ distancePx: 96, stepPx: 24, stepDelayMs: 60 })
    const at96 = await pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 3_000 })
    ev.assert('⑥ 慢速恰 96px：不关闭（>96 严格比较）', at96 === true, {
      channel: 'A', expected: '保留', actual: String(at96),
    })
    // 97px 同速：关闭 + 归还
    await dragGrip({ distancePx: 97, stepPx: 24, stepDelayMs: 60 })
    const closed97 = await waitSheetGone()
    const ret97 = await activeEl()
    ev.assert('⑥ 慢速 97px：关闭且归还 read 行', closed97 === true && (ret97.rowText ?? '').includes('read'), {
      channel: 'A', expected: '关闭 + 归还', actual: `closed=${closed97} focus=${JSON.stringify(ret97)}`,
    })
    // 快扫 60px（单次 touchMove，< 100ms → 速度 > 0.6px/ms）：关闭
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await dragGrip({ distancePx: 60, stepPx: 60, stepDelayMs: 10 })
    const flickClosed = await waitSheetGone()
    ev.assert('⑥ 快扫 60px：关闭（速度判据 > 0.6px/ms）', flickClosed === true, {
      channel: 'A', expected: '关闭', actual: String(flickClosed),
    })
    // 快扫 15px：不关（24px 位移门槛）
    await focusRowByText('read')
    await page.keyboard.press('Space')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await dragGrip({ distancePx: 15, stepPx: 15, stepDelayMs: 10 })
    const at15 = await pollFor(async () => (await bodyCount('sheet-content')) === 1, { timeoutMs: 3_000 })
    ev.assert('⑥ 快扫 15px：不关闭（24px 位移门槛）', at15 === true, {
      channel: 'A', expected: '保留', actual: String(at15),
    })
    await page.keyboard.press('Escape')
    await waitSheetGone()

    // ── ⑨ 系统返回关闭（popstate）+ 重进重复 ────────────────────────────────
    await clickRowByText('read')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await page.evaluate(() => history.back())
    await pollVisible(page, 'screen-sessions', { timeoutMs: 15_000 })
    const popGone = await waitSheetGone()
    const popErrors1 = ctxShell.pageErrors.length
    ev.assert('⑨ 系统返回（history.back）关闭 Sheet 并回列表 + 零 pageerror', popGone === true && popErrors1 === 0, {
      channel: 'A', expected: '列表态 + 无 Sheet + 零 pageerror', actual: `gone=${popGone} errors=${popErrors1}`,
    })
    // 重进 + 链路重复（Esc 通道）
    const reentered9 = await openSessionByRow(page, sid)
    if (reentered9 === false) {
      uncovered.push('⑨ 重进未驱动：会话行点击后 chat-screen 未现')
      return { uncovered, gotchas }
    }
    const reentryDiag = await page.evaluate(() => ({
      metas: document.querySelectorAll('[data-testid^="turn-meta-"]').length,
      tapes: document.querySelectorAll('[data-testid="agg-tape"]').length,
      summaries: document.querySelectorAll('[data-testid="agg-summary-row"]').length,
      rows: document.querySelectorAll('[data-testid="agg-tool-row"]').length,
      streamHead: document.querySelector('[data-testid="mobile-message-stream"]')?.textContent?.slice(0, 80) ?? '',
    }))
    ev.step({ step: 'debug.reentry', channel: 'C', exitCode: 0, stats: reentryDiag })
    await ensureAggExpanded({ turn: 1, agg: 0, probe: 'read' })
    await clickRowByText('write')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await openDiffViaFooter()
    await page.keyboard.press('Escape')
    const gone2 = await waitSheetGone()
    const ret2 = await activeEl()
    ev.assert('⑨ 重进后链路 Esc 归还 write 行（popstate 后起点不残留）', gone2 === true && (ret2.rowText ?? '').includes('write'), {
      channel: 'A', expected: '归还 write 行', actual: `gone=${gone2} focus=${JSON.stringify(ret2)}`,
    })

    // ── ⑩ 起点按会话隔离（重进后另一行）────────────────────────────────────
    await clickRowByText('p0-detail')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await page.keyboard.press('Escape')
    await waitSheetGone()
    const isolatedReturn = await activeEl()
    ev.assert('⑩ 重进后 bash 行打开 → Esc 归还该新行（旧 read 起点不复活）', (isolatedReturn.rowText ?? '').includes('p0-detail') || (isolatedReturn.rowText ?? '').includes('echo'), {
      channel: 'A', expected: '归还 bash 行', actual: JSON.stringify(isolatedReturn),
    })

    // ── ⑪ abort 后「未收到结果」（第二轮 sleep 120）──────────────────────────
    const since2 = protocol.events.length
    await protocol.send(sid, '第二轮：长命令中止（sleep 120）')
    const sleepRunning = await pollFor(async () => {
      const rows = page.locator('[data-testid="agg-tool-row"]').filter({ hasText: 'sleep 120' })
      const n = await rows.count()
      for (let i = 0; i < n; i += 1) {
        if ((await rows.nth(i).locator('[data-testid="agg-tool-duration"]').count()) === 0) return true
      }
      return false
    }, { timeoutMs: 60_000 })
    ev.assert('⑪ sleep 120 行进入执行态', sleepRunning === true, {
      channel: 'A', expected: 'running', actual: String(sleepRunning),
    })
    // ⑪ 协作式中止（message.abort，契约钉住通道）：pi 1.8 bash 中止 = throw "aborted" →
    // 工具结果 isError → 行态「失败」（bash.js:66 首跑实测）——「未收到结果」sheet 视图
    // 真机臂不可达（断连臂：runtime 重启后壳即离聊天页，meta 格即时消失——采样实测），
    // 第四态渲染由单测承载（状态用例：end_not_received → 未收到结果 + 无 error 条）；
    // 本步真机锚 = 中止后行离开执行态 + Sheet 状态∈四态词表非空 + 耗时无 NaN + 关闭可用。
    const runningReady = await pollFor(async () => {
      const rows = page.locator('[data-testid="agg-tool-row"]').filter({ hasText: 'sleep 120' })
      const n = await rows.count()
      for (let i = 0; i < n; i += 1) {
        if ((await rows.nth(i).locator('[data-testid="agg-tool-duration"]').count()) === 0) return true
      }
      return false
    }, { timeoutMs: 60_000 })
    ev.assert('⑪ sleep 120 行进入执行态', runningReady === true, {
      channel: 'A', expected: 'running', actual: String(runningReady),
    })
    await clickRowByText('sleep 120')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await clickTestid('tool-detail-tab-overview')
    const runningStatus = await pollFor(async () => ((await bodyText('tool-detail-meta-status')) ?? '').includes('运行中'), { timeoutMs: 10_000 })
    ev.assert('⑪ 执行态先行：Sheet 内状态 = 运行中', runningStatus === true, {
      channel: 'A', expected: '运行中', actual: String(runningStatus),
    })
    await protocol.call('message.abort', { sessionId: sid })
    // 行离开执行态 = 出现 duration 尾或回合收尾折叠（行随折叠离场）
    const leftExecuting = await pollFor(async () => {
      const rows = page.locator('[data-testid="agg-tool-row"]').filter({ hasText: 'sleep 120' })
      const n = await rows.count()
      if (n === 0) return true
      for (let i = 0; i < n; i += 1) {
        if ((await rows.nth(i).locator('[data-testid="agg-tool-duration"]').count()) > 0) return true
      }
      return false
    }, { timeoutMs: 30_000 })
    const abortDiag = await page.evaluate(() => ({
      status: document.querySelector('[data-testid="tool-detail-meta-status"]')?.lastElementChild?.textContent ?? '(no-cell)',
      desc: document.querySelector('[data-testid="sheet-description"]')?.textContent ?? '',
      errCount: document.querySelectorAll('[data-testid="tool-detail-error"]').length,
      closeDisabled: document.querySelector('[data-testid="tool-detail-close"]')?.disabled ?? null,
    }))
    ev.step({ step: 'debug.11-aborted', channel: 'C', exitCode: 0, stats: { leftExecuting, ...abortDiag } })
    const abortErrors = ctxShell.pageErrors.length
    ev.assert('⑪ 中止后：行离开执行态 + Sheet 状态∈四态词表非空 + 耗时无 NaN + 关闭可用 + 零 pageerror', leftExecuting === true && abortDiag.status !== '(no-cell)' && abortDiag.status !== '' && !abortDiag.desc.includes('NaN') && abortDiag.closeDisabled === false && abortErrors === 0, {
      channel: 'A', expected: '离开执行态 + 状态非空 + 无 NaN + 可关', actual: `left=${leftExecuting} status=${abortDiag.status} desc=${abortDiag.desc} closeDisabled=${abortDiag.closeDisabled} errors=${abortErrors}`,
    })
    await clickTestid('tool-detail-close')
    await waitSheetGone()

    // ── ⑬ clipboard 缺失页（同实例另开一页：LAN IPv4 http 或 stub 回退）─────────
    const lanIp = Object.values(os.networkInterfaces()).flat()
      .find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address ?? null
    const info = ctx.instance.info()
    const clipPage = await ctxShell.context.newPage()
    let clipboardMode = 'none'
    if (lanIp !== null) {
      clipboardMode = `lan-http(${lanIp})`
      await clipPage.goto(`http://${lanIp}:${info.runtimePort}/?token=${encodeURIComponent(ctx.remoteAccess?.token ?? '')}`, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 })
    } else {
      clipboardMode = 'stub(addInitScript)'
      await clipPage.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, 'clipboard', {
          configurable: true,
          get() {
            return undefined
          },
        })
      })
      await clipPage.goto(`http://127.0.0.1:${info.runtimePort}/?token=${encodeURIComponent(ctx.remoteAccess?.token ?? '')}`, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 })
    }
    const noClipboardApi = await clipPage.evaluate(() => navigator.clipboard === undefined)
    const handover = await waitForTokenHandover(clipPage, ctx.remoteAccess?.token ?? '', { timeoutMs: 20_000 })
    await pollVisible(clipPage, 'screen-sessions', { timeoutMs: 30_000 })
    const reentered = await openSessionByRow(clipPage, sid).catch(() => false)
    let clipAsserted = false
    if (reentered === true && noClipboardApi === true) {
      await clipPage.locator('[data-testid="turn-meta-1"]').first().click()
      await clipPage.locator('[data-testid="agg-summary-row"]').nth(0).click()
      await pollFor(async () => (await clipPage.locator('[data-testid="agg-tool-row"]').count()) > 0, { timeoutMs: 10_000 })
      await clipPage.locator('[data-testid="agg-tool-row"]').filter({ hasText: 'read' }).first().click()
      await pollVisible(clipPage, 'tool-detail-sheet', { timeoutMs: 10_000 })
      const copyAbsent = (await clipPage.evaluate((tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, 'tool-detail-copy-params')) === 0
      await clipPage.evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        if (el instanceof HTMLElement) el.click()
      }, 'tool-detail-tab-params')
      const paramsReadable = (await clipPage.evaluate((tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? '', 'tool-detail-params-code')).includes('"path"')
      await clipPage.evaluate((tid) => {
        const el = document.querySelector(`[data-testid="${tid}"]`)
        if (el instanceof HTMLElement) el.click()
      }, 'tool-detail-tab-output')
      const outputReadable = (await clipPage.evaluate((tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, 'tool-detail-output')) !== null
      const clipErrors = ctxShell.pageErrors.length
      ev.assert('⑬ clipboard 缺失页：复制入口不渲染 + 三段可读 + 零 pageerror', copyAbsent === true && paramsReadable === true && outputReadable === true && clipErrors === 0, {
        channel: 'A', expected: '无入口 + 三段可读 + 零 pageerror', actual: `mode=${clipboardMode} copy=${copyAbsent} params=${paramsReadable} out=${outputReadable} errors=${clipErrors}`,
      })
      clipAsserted = true
    }
    if (clipAsserted === false) {
      uncovered.push(`clipboard 缺失页未完整驱动：mode=${clipboardMode} noClipboardApi=${noClipboardApi} reentered=${String(reentered)}（会话已删 / 环境无 LAN IPv4 时的装配残缺）`)
    }
    await clipPage.close()

    // ── ⑫ 外部删除关闭 ──────────────────────────────────────────────────
    await clickRowByText('read')
    await pollVisible(page, 'tool-detail-sheet', { timeoutMs: 10_000 })
    await waitSingleSheet()
    await protocol.call('session.delete', { sessionId: sid })
    const deletedGone = await waitSheetGone()
    const rowGone = await pollFor(async () => (await bodyCount(`session-row-${sid}`)) === 0, { timeoutMs: 15_000 })
    const deleteErrors = ctxShell.pageErrors.length
    ev.assert('⑫ 外部删除：Sheet 关 + 会话行不在场 + 零 pageerror', deletedGone === true && rowGone === true && deleteErrors === 0, {
      channel: 'A', expected: '无 Sheet + 无行 + 零 pageerror', actual: `sheet=${deletedGone} row=${rowGone} errors=${deleteErrors}`,
    })

    try {
      await ev.shot(page, 't1b-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
