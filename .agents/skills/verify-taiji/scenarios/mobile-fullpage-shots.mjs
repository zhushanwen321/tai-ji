// 全页截图驱动：移动壳每一屏 × 每一状态，产出与 Open Design 原型对比的截图基准。
// 由 runner 装配（faux 对话 + remote-access + mobile-dist），证据落 artifacts-dir。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { closeShell, openConnectedShell, pollFor, pollVisible } from './lib/mobile-drive.mjs'
import { loadPlaywright } from '../scripts/lib/instance.mjs'

export const meta = {
  id: 'mobile-fullpage-shots',
  priority: 'P0',
  title: '全页截图：每一屏每一状态（与 Open Design 原型对比基准）',
  covers: ['mobile.fullPage'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 600,
  remoteAccess: {},
  faux: {
    // tps=6：faux 每块 3-5 token、delay=tokens/tps——实测 6 ≈ 24 字符/s，第 10 组长回复
    // （≈165 token ≈ 27s）拉出足够 running 窗口完成队列 Strip / 运行带 / 运行设置
    // 「运行中→已停止」全部运行态截图（25 时窗口仅 ≈7s，17/18 已在 ended 态）。
    tps: 6,
    responses: [
      // R1：创建流自动首条的回合（send promise 在回合结束后才 resolve——入口屏截图总在
      // T0 完成后，拉长 R1 无法让 04 截到流式中途，故不拉长）
      { text: '第一条完整回复：这是一段用于全页截图的正文消息，覆盖消息流的基础形态——用户气泡、助手回复、正文排版与时间戳。', stopReason: 'stop' },
      // R1b：入口屏显式补发条（05 两轮基础消息流形态）
      { text: '第二条演示回复：基础消息流补一轮，用于入口屏多轮形态截图。', stopReason: 'stop' },
      { toolCalls: [{ name: 'read', args: { path: 'README.md' } }], stopReason: 'toolUse' },
      { text: '已读取 README，内容是种子说明。', stopReason: 'stop' },
      { toolCalls: [{ name: 'write', args: { path: 'notes.md', content: '# 截图用笔记\n\n变更集卡演示文件。\n' } }], stopReason: 'toolUse' },
      { text: '已写入 notes.md，可以在变更集卡里查看差异。', stopReason: 'stop' },
      {
        toolCalls: [{
          name: 'ask_user',
          args: {
            questions: [{
              header: '数据库',
              question: '选哪个数据库作为演示项目的存储？',
              options: [
                { label: 'SQLite', description: '零运维，单文件' },
                { label: 'Postgres', description: '成熟，强一致' },
                { label: 'DuckDB', description: '分析型，嵌入式' },
              ],
            }],
          },
        }],
        stopReason: 'toolUse',
      },
      { text: '收到选择，演示结束。', stopReason: 'stop' },
      // 第 10 组：长回复拉出 running 窗口（≈26s @ tps 25，覆盖 14-18 全部运行态截图）
      // + 排队第二条的消化步（停止后若队列自动接跑则消费）
      { text: '这是用于运行态截图的长回复。'.repeat(30), stopReason: 'stop' },
      { text: '排队消息已收到并处理完成。', stopReason: 'stop' },
    ],
  },
  provable: ['每一屏产出一张命名截图（列表/聊天/各 Sheet/设置/紧凑态）'],
  notProvable: [],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fullpage-shots-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), '# 全页截图种子\n\n演示用仓库。\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'seed'])
  return cwd
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function run(ctx) {
  const { protocol, ev } = ctx
  const cwd = setupRepo()
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  const click = (testid) => page().evaluate((id) => {
    document.querySelector(`[data-testid="${id}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }, testid)
  const fill = (testid, value) => page().evaluate(({ id, v }) => {
    const el = document.querySelector(`[data-testid="${id}"]`)
    if (el) {
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }, { id: testid, v: value })
  /** 输入浮层是否在开（浮层根 testid = mobile-input-overlay；InputOverlay.vue L275） */
  const overlayOpen = () => page().evaluate(() =>
    document.querySelector('[data-testid="mobile-input-overlay"]') !== null).catch(() => false)
  /** Esc 关 Sheet（reka DismissableLayer 文档级监听，焦点落位无关）+ 等锚点消失 */
  const escCloseSheet = async (testid) => {
    await page().keyboard.press('Escape')
    await pollFor(async () => page().evaluate(
      (id) => document.querySelector(`[data-testid="${id}"]`) === null, testid,
    ), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(400)
  }
  const send = async (text) => {
    // 真实用户路径（G4）：收起态 composer 是只读预览框——点击开浮层写并发
    await click('mobile-composer-preview')
    await pollFor(overlayOpen, { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(400)
    await page().evaluate((t) => {
      const box = document.querySelector('[data-testid="mobile-input-overlay"] [role="textbox"]')
        ?? document.querySelector('[role="textbox"]')
      if (box) {
        box.innerHTML = t
        box.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, text)
    await sleep(400)
    await click('mobile-overlay-send')
    await sleep(600)
    // 关浮层：点把手（@click 直连 closeSheet）。Esc 依赖焦点落在面板内才可达 onKeydown——
    // 焦点在 body 时浮层驻留，占住 sheet-manager 单槽顶掉后续 form Sheet 自动开
    await click('mobile-input-overlay-handle')
    await pollFor(async () => !(await overlayOpen()), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(300)
  }
  /** 等回合结束：停止钮（收起态 composer / 浮层）出现后消失（faux 步骤耗尽即 turn 结束） */
  const waitTurnEnd = async () => {
    const stopVisible = () => page().evaluate(() =>
      document.querySelector('[data-testid="mobile-composer-stop"], [data-testid="mobile-overlay-stop"]') !== null,
    ).catch(() => false)
    await pollFor(stopVisible, { timeoutMs: 8_000, intervalMs: 300 }).catch(() => {})
    await pollFor(async () => !(await stopVisible()), { timeoutMs: 90_000, intervalMs: 400 })
    await sleep(600)
  }

  try {
    // ── 1. 列表空态 ──
    await sleep(800)
    await ev.shot(page(), '01-sessions-empty')

    // ── 2. 新建会话 Sheet（chips 态 + manual 态） ──
    await click('sessions-new-task')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="new-task-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(500)
    await ev.shot(page(), '02-new-task-chips')
    await click('new-task-manual-switch')
    await sleep(400)
    await ev.shot(page(), '03-new-task-manual')
    await fill('new-task-cwd', cwd)
    await fill('new-task-message', '开始全页截图演示')
    await click('new-task-submit')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="screen-chat"]') !== null)), { timeoutMs: 20_000, intervalMs: 300 })
    await sleep(800)

    // ── 3. 进入聊天页（首条消息已由创建流自动发出；send promise 回合末才 resolve，
    //       此处 T0 已完成——04 = 入口屏单轮完成态） ──
    await ev.shot(page(), '04-chat-empty-history')

    // ── 4. 基础消息流两轮形态（T0 = 自动首条；T0b = 显式补发） ──
    await waitTurnEnd()
    await send('再补一轮基础回复')
    await waitTurnEnd()
    await ev.shot(page(), '05-chat-basic-stream')

    // ── 5. 第二轮：read 过程卡（落成轮展开态）──
    await send('读一下 README')
    await waitTurnEnd()
    // 两步展开：落成轮默认折叠 trace（聚合块不在 DOM）——先点 TurnMeta 行钮
    // （turn-meta-N > button，@click=toggle(turnKey)）展开 trace，聚合块卡头
    // （agg-summary-row）才出现；再点卡头开聚合窗（agg-expanded）。
    // agg-activity-chip 是运行中活动 chip，不是开合钮；agg-activity-chip/agg-summary-row
    // 在收起 trace 下都不存在。
    await page().evaluate(() => {
      const metas = document.querySelectorAll('[data-testid^="turn-meta-"] button')
      metas[metas.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollVisible(page(), 'agg-summary-row', { timeoutMs: 6_000, intervalMs: 250 })
    await click('agg-summary-row')
    await pollVisible(page(), 'agg-expanded', { timeoutMs: 6_000, intervalMs: 250 })
    await sleep(500)
    await ev.shot(page(), '06-process-card-expanded')
    // 收起（再点一次 TurnMeta 行钮，trace 折叠后聚合块随之离场）
    await page().evaluate(() => {
      const metas = document.querySelectorAll('[data-testid^="turn-meta-"] button')
      metas[metas.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="agg-summary-row"]') === null)), { timeoutMs: 6_000, intervalMs: 250 })
    await sleep(400)

    // ── 6. 第三轮：write 变更集卡 ──
    await send('写一个 notes.md')
    await waitTurnEnd()
    await pollVisible(page(), 'change-set-card', { timeoutMs: 8_000, intervalMs: 250 })
    await ev.shot(page(), '07-change-set-card')

    // ── 7. diffReview Sheet：移动密度卡头 = 整卡入口（onHeaderClick → 首文件 diff，
    //       外层 change-set-card 容器无点击语义） ──
    await click('change-set-header')
    await pollVisible(page(), 'diff-review-sheet', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(800)
    await ev.shot(page(), '08-diff-review-sheet')
    await click('diff-review-close')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="diff-review-sheet"]') === null)), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(500)

    // ── 8. toolDetail Sheet（展开 trace + 聚合窗后点成员行 agg-tool-row；三 tab） ──
    await page().evaluate(() => {
      const metas = document.querySelectorAll('[data-testid^="turn-meta-"] button')
      metas[metas.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollVisible(page(), 'agg-summary-row', { timeoutMs: 6_000, intervalMs: 250 })
    await click('agg-summary-row')
    await pollVisible(page(), 'agg-expanded', { timeoutMs: 6_000, intervalMs: 250 })
    await click('agg-tool-row')
    await pollVisible(page(), 'tool-detail-sheet', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '09-tool-detail-overview')
    // 参数 / 输出 tab
    for (const tab of ['tool-detail-tab-params', 'tool-detail-tab-output']) {
      await click(tab)
      await sleep(400)
      await ev.shot(page(), tab === 'tool-detail-tab-params' ? '10-tool-detail-params' : '11-tool-detail-output')
    }
    await click('tool-detail-close')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="tool-detail-sheet"]') === null)), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(500)

    // ── 9. 第四轮：ask_user form Sheet ──
    await send('问我一个问题')
    // 表单请求到达：待回答条点亮；Sheet 自动开（单槽空闲时），未开则点条（幂等 openSheet）。
    // Sheet 内 form 节根 = form-sheet-form-section（FormRequestSection 根；form-sheet 无此 testid）
    await pollVisible(page(), 'chat-ask-bar', { timeoutMs: 20_000, intervalMs: 250 })
    if (!(await pollVisible(page(), 'form-sheet-form-section', { timeoutMs: 3_000, intervalMs: 250 }))) {
      await click('chat-ask-bar')
      await pollVisible(page(), 'form-sheet-form-section', { timeoutMs: 8_000, intervalMs: 250 })
    }
    await sleep(600)
    await ev.shot(page(), '12-askuser-form-sheet')
    // 提交（选第一项后提交；选项 testid = form-sheet-option-<label>）
    await page().evaluate(() => {
      const opt = document.querySelector('[data-testid^="form-sheet-option-"]')
      opt?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(300)
    await click('form-sheet-form-submit')
    // 作答后 form 槽三源全空 → Sheet 自动收槽
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="form-sheet-form-section"]') === null)), { timeoutMs: 8_000, intervalMs: 250 })
    await waitTurnEnd()
    await ev.shot(page(), '13-askuser-submitted')

    // ── 10. 活跃回合：队列 Strip + 队列 Sheet + 运行带 + 运行设置 ──
    // R8 长回复（tps=25 ≈16s 流式窗口）内完成全部运行态截图
    await send('再来一轮：读取项目结构')
    await pollVisible(page(), 'chat-status-running', { timeoutMs: 10_000, intervalMs: 250 })
    await send('排队第二条消息')
    await pollVisible(page(), 'mobile-queue-strip', { timeoutMs: 8_000, intervalMs: 250 })
    await ev.shot(page(), '14-queue-strip-running')
    // 运行带（与 14 拉开间隔：运行计时文字走秒，保证像素非重复）
    await sleep(1_200)
    await pollVisible(page(), 'mobile-run-band', { timeoutMs: 3_000, intervalMs: 250 }).catch(() => {})
    await ev.shot(page(), '15-run-band-running')
    // 队列 Sheet
    await click('mobile-queue-strip')
    await pollVisible(page(), 'mobile-queue-sheet', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '16-queue-sheet')
    await escCloseSheet('mobile-queue-sheet')
    // 页头更多 → runSettings（运行中）
    await click('chat-more')
    await pollVisible(page(), 'mobile-run-settings-sheet', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '17-run-settings-running')
    // 停止 → 已结束态
    await click('mobile-run-settings-stop')
    await pollVisible(page(), 'mobile-run-settings-ended', { timeoutMs: 10_000, intervalMs: 250 })
    await sleep(400)
    await ev.shot(page(), '18-run-settings-ended')
    await escCloseSheet('mobile-run-settings-sheet')
    // 排队第二条若因停止自动接跑，等它收束；随后页头状态行落「已停止」
    await waitTurnEnd()
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="chat-status-running"]') === null)), { timeoutMs: 15_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '19-chat-header-stopped')

    // ── 11. 输入浮层 + 紧凑态 + 时机菜单 ──
    await click('mobile-composer-preview')
    await pollVisible(page(), 'mobile-input-overlay', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '20-input-overlay')
    // 紧凑态（§14.2 footer/app 高 > 45%）：压缩 viewport 高 = 键盘弹起同族真实路径
    // （visualViewport resize → --shell-viewport-h 收缩 → 紧凑重评估），非状态注入
    await page().setViewportSize({ width: 390, height: 320 })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-panel"]')?.getAttribute('data-compact'))) === 'true', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '21-input-overlay-compact')
    await page().setViewportSize({ width: 390, height: 664 })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-panel"]')?.getAttribute('data-compact'))) === 'false', { timeoutMs: 8_000, intervalMs: 250 })
    // 时机菜单：发送位 caret 钮 → 菜单。两处限定浮层子树——收起态 Composer 也有同
    // testid 实例（TimingMenu 双实例），全局 querySelector 会点到遮罩后面的那个
    const overlayClick = (testid) => page().evaluate((id) => {
      document.querySelector(`[data-testid="mobile-input-overlay"] [data-testid="${id}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, testid)
    const overlayVisible = (testid) => page().evaluate(
      (id) => document.querySelector(`[data-testid="mobile-input-overlay"] [data-testid="${id}"]`) !== null,
      testid,
    )
    await overlayClick('mobile-timing-caret')
    await pollFor(() => overlayVisible('mobile-timing-menu'), { timeoutMs: 6_000, intervalMs: 250 })
    await sleep(400)
    await ev.shot(page(), '22-timing-menu')
    // 收回时机菜单 + 关浮层（把手 @click 直连 closeSheet）
    await overlayClick('mobile-timing-caret')
    await click('mobile-input-overlay-handle')
    await pollFor(async () => !(await overlayOpen()), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(400)

    // ── 12. 回列表：分组三模式 + 搜索 ──
    // backToList 原语内部用 page.locator（runner page 无此 API）——直接点返回键
    await page().evaluate(() => document.querySelector('[data-testid="chat-back"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000, intervalMs: 250 })
    await sleep(800)
    await ev.shot(page(), '23-sessions-time-groups')
    await click('sessions-group-project')
    await sleep(600)
    await ev.shot(page(), '24-sessions-project-groups')
    await click('sessions-group-status')
    await sleep(600)
    await ev.shot(page(), '25-sessions-status-groups')
    await click('sessions-group-time')
    await sleep(400)
    // 搜索框 = sessions-search（@taiji/ui Input 根即原生 input，fallthrough testid；
    // sessions-search-input 不存在）
    await fill('sessions-search', '全页截图')
    // 命中态：无匹配空态不出现 ∧ 仍有会话行
    await pollFor(async () => {
      const hasEmpty = await page().evaluate(() => document.querySelector('[data-testid="sessions-clear-search"]') !== null)
      const rows = await page().evaluate(() => document.querySelectorAll('[data-testid^="session-row-"]').length)
      return !hasEmpty && rows > 0
    }, { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '26-sessions-search-hit')
    await fill('sessions-search', 'zzz-no-match')
    await pollVisible(page(), 'sessions-clear-search', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(500)
    await ev.shot(page(), '27-sessions-search-empty')
    await fill('sessions-search', '')
    await sleep(300)

    // ── 13. 长按会话动作 Sheet（动作列表 + 删除确认） ──
    // 长按 = pointerdown 保持 >480ms 后 pointerup（CDP 事件序列；runner page 无 locator）
    await page().evaluate(() => {
      const row = document.querySelector('[data-testid^="session-row-"]')
      if (row) {
        const r = row.getBoundingClientRect()
        row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerId: 1 }))
      }
    })
    await sleep(750)
    await page().evaluate(() => {
      document.querySelector('[data-testid^="session-row-"]')?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))
    })
    // 动作列表根 = session-actions-list（Sheet 原语 content 是通用 sheet-content，
    // 不作锚点；session-actions-sheet 无此 testid）
    await pollVisible(page(), 'session-actions-list', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(600)
    await ev.shot(page(), '28-session-actions')
    // 删除 = session-action-delete（动作钮单数形）；二级确认视图 = session-delete-confirm
    await click('session-action-delete')
    await pollVisible(page(), 'session-delete-confirm', { timeoutMs: 6_000, intervalMs: 250 })
    await sleep(400)
    await ev.shot(page(), '29-session-actions-delete-confirm')
    await click('session-delete-cancel')
    await pollVisible(page(), 'session-actions-list', { timeoutMs: 6_000, intervalMs: 250 })
    await escCloseSheet('session-actions-list')

    // ── 14. 设置页 + 字号 Toast ──
    await click('sessions-settings')
    await pollVisible(page(), 'settings-screen', { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(700)
    await ev.shot(page(), '30-settings-screen')
    // 字号分段控件选项 = segmented-option-<value>（SegmentedControl 原语；theme 段只有
    // dark/light，large 全页唯一；settings-font-size 为控件根 fallthrough testid）
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="settings-font-size"] [data-testid="segmented-option-large"]')
        ?? document.querySelector('[data-testid="segmented-option-large"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Toast 显示窗 2s（TOAST_DISPLAY_MS）——快轮询后立即截
    await pollVisible(page(), 'shell-toast', { timeoutMs: 6_000, intervalMs: 150 })
    await sleep(300)
    await ev.shot(page(), '31-settings-toast-font')

    return { cwd, uncovered: [] }
  } finally {
    await closeShell(ctxShell)
  }
}

/** 原型基准截图（独立步骤，runner 外执行）：同 iPhone viewport 打开 Open Design 原型页。 */
export async function shootPrototype(outDir) {
  const protoDir = '/Users/zhushanwen/Library/Application Support/Open Design/namespaces/release-stable/data/projects/8b9483f5-d5eb-4923-97dc-4bd34be4434e'
  const { loadPlaywright } = await import('../scripts/lib/instance.mjs')
  const { chromium, devices } = loadPlaywright('/Users/zhushanwen/Code/tai-ji-workspace/feat-mobile-optimize')
  const device = devices['iPhone 13']
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ ...device, locale: 'zh-CN' })
  const page = await context.newPage()
  for (const [file, name] of [['index.html', 'proto-index'], ['demo-states.html', 'proto-demo-states']]) {
    await page.goto(`file://${protoDir}/${file}`, { waitUntil: 'networkidle', timeout: 30_000 }).catch(() => {})
    await sleep(1_200)
    await page.screenshot({ path: path.join(outDir, `demo-${name}.png`), fullPage: true })
  }
  await browser.close()
}
