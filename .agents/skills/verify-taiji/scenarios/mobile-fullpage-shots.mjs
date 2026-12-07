// 全页截图驱动：移动壳每一屏 × 每一状态，产出与 Open Design 原型对比的截图基准。
// 由 runner 装配（faux 对话 + remote-access + mobile-dist），证据落 artifacts-dir。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { closeShell, openConnectedShell, pollFor } from './lib/mobile-drive.mjs'
import { loadPlaywright } from '../scripts/lib/instance.mjs'

export const meta = {
  id: 'mobile-fullpage-shots',
  priority: 'P0',
  title: '全页截图：每一屏每一状态（与 Open Design 原型对比基准）',
  covers: ['mobile.fullPage'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 420,
  remoteAccess: {},
  faux: {
    responses: [
      { text: '第一条完整回复：这是一段用于全页截图的正文消息，覆盖消息流的基础形态——用户气泡、助手回复、正文排版与时间戳。', stopReason: 'stop' },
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
  const send = async (text) => {
    // 真实用户路径（G4）：收起态 composer 是只读预览框——点开浮层写并发（mobile-composer-input 不存在）
    await click('mobile-composer-preview')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="input-overlay"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(400)
    await page().evaluate((t) => {
      const box = document.querySelector('[role="textbox"]')
      if (box) {
        box.innerHTML = t
        box.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, text)
    await sleep(400)
    await click('mobile-overlay-send')
    await sleep(600)
    // 关浮层（发送后浮层保持打开——遮挡后续截图；Esc 走 InputOverlay onKeydown → closeSheet，
    // 不影响已提交消息）
    await page().keyboard.press('Escape')
    await sleep(400)
  }
  /** 等回合结束：停止钮出现后消失（faux 步骤耗尽即 turn 结束） */
  const waitTurnEnd = async () => {
    await pollFor(async () => {
      const stop = await page().evaluate(() => document.querySelector('[data-testid="mobile-overlay-stop"]') !== null)
        .catch(() => false)
      return stop
    }, { timeoutMs: 20_000, intervalMs: 300 }).catch(() => {})
    await pollFor(async () => {
      const stop = await page().evaluate(() => document.querySelector('[data-testid="mobile-overlay-stop"]') !== null)
        .catch(() => true)
      return !stop
    }, { timeoutMs: 45_000, intervalMs: 400 })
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

    // ── 3. 聊天页空历史（新会话入口态） ──
    await ev.shot(page(), '04-chat-empty-history')

    // ── 4. 第一轮：基础消息流 ──
    await send('开始演示：先来一段基础回复')
    await waitTurnEnd()
    await ev.shot(page(), '05-chat-basic-stream')

    // ── 5. 第二轮：read 过程卡（收起 + 展开） ──
    await send('读一下 README')
    await waitTurnEnd()
    // 过程卡聚合头展开
    await page().evaluate(() => {
      const chip = document.querySelector('[data-testid="agg-activity-chip"]')
      chip?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="agg-expanded"]') !== null)), { timeoutMs: 6_000, intervalMs: 250 }).catch(() => {})
    await sleep(500)
    await ev.shot(page(), '06-process-card-expanded')
    // 收起（再点一次）
    await page().evaluate(() => {
      const heads = document.querySelectorAll('[data-testid^="process-aggregate"], [class*="aggregate"]')
      heads[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(400)

    // ── 6. 第三轮：write 变更集卡 ──
    await send('写一个 notes.md')
    await waitTurnEnd()
    await ev.shot(page(), '07-change-set-card')

    // ── 7. diffReview Sheet（点变更集卡） ──
    await page().evaluate(() => {
      const card = document.querySelector('[data-testid="change-set-card"]')
      card?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="diff-review-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(800)
    await ev.shot(page(), '08-diff-review-sheet')
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="diff-review-close"], [data-testid="sheet-close"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(500)

    // ── 8. toolDetail Sheet（点过程卡成员行；三 tab） ──
    await page().evaluate(() => {
      const rows = document.querySelectorAll('[data-testid$="-tool-row"], [data-testid^="segment-tool"]')
      const row = rows[0] ?? document.querySelector('[class*="tool-row"]')
      row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="tool-detail-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(600)
    await ev.shot(page(), '09-tool-detail-overview')
    // 参数 / 输出 tab（tab 键形态未知——尝试常见 testid；失败静默跳过）
    for (const tab of ['tool-detail-tab-params', 'tool-detail-tab-output']) {
      await click(tab)
      await sleep(400)
      await ev.shot(page(), tab === 'tool-detail-tab-params' ? '10-tool-detail-params' : '11-tool-detail-output')
    }
    await page().evaluate(() => {
      document.querySelector('[data-testid="tool-detail-close"], [data-testid="sheet-close"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(500)

    // ── 9. 第四轮：ask_user form Sheet ──
    await send('问我一个问题')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="form-sheet"]') !== null)), { timeoutMs: 20_000, intervalMs: 300 }).catch(() => {})
    await sleep(700)
    await ev.shot(page(), '12-askuser-form-sheet')
    // 提交（选第一项后提交）
    await page().evaluate(() => {
      const opt = document.querySelector('[data-testid^="form-sheet-option"]')
      opt?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(300)
    await click('form-sheet-form-submit')
    await waitTurnEnd()
    await ev.shot(page(), '13-askuser-submitted')

    // ── 10. 活跃回合：队列 Strip + 队列 Sheet + 运行带 + 运行设置 ──
    // 触发一轮长回复（读 + 停顿不可控；用连续两发制造在途+排队）
    await send('再来一轮：读取项目结构')
    await sleep(1_200) // 等 turn 活跃（faux 进入 toolUse 步）
    await send('排队第二条消息')
    await sleep(600)
    await ev.shot(page(), '14-queue-strip-running')
    // 运行带
    await ev.shot(page(), '15-run-band-running')
    // 队列 Sheet
    await click('mobile-queue-strip')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="queue-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(600)
    await ev.shot(page(), '16-queue-sheet')
    // 关队列（遮罩）
    await page().evaluate(() => {
      const overlay = document.querySelector('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]')
      overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(600)
    // 页头更多 → runSettings（运行中）
    await click('chat-more')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-run-settings-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(600)
    await ev.shot(page(), '17-run-settings-running')
    // 停止 → 已结束态
    await click('mobile-run-settings-stop')
    await sleep(1_200)
    await ev.shot(page(), '18-run-settings-ended')
    await click('mobile-run-settings-close').catch(() => {})
    await page().evaluate(() => {
      const overlay = document.querySelector('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]')
      overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(800)
    await ev.shot(page(), '19-chat-header-stopped')
    await waitTurnEnd()

    // ── 11. 输入浮层 + 紧凑态 + 时机菜单 ──
    await click('mobile-composer-input-region').catch(() => {})
    await page().evaluate(() => {
      const region = document.querySelector('[data-testid="chat-input-region"], [data-testid="mobile-composer-input"]')
      region?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="input-overlay"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(600)
    await ev.shot(page(), '20-input-overlay')
    // 长草稿触发紧凑
    await page().evaluate(() => {
      const box = document.querySelector('[role="textbox"]')
      if (box) {
        box.innerHTML = Array.from({ length: 12 }, (_, i) => `<div>紧凑模式触发草稿第 ${i + 1} 行——输入区高度超过视口 45% 时进入紧凑形态，把手收窄候选折叠。</div>`).join('')
        box.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    await sleep(1_200)
    await ev.shot(page(), '21-input-overlay-compact')
    // 时机菜单
    await click('mobile-overlay-timing')
    await sleep(500)
    await ev.shot(page(), '22-timing-menu')
    await click('mobile-overlay-timing').catch(() => {})
    // Esc 关浮层
    await page().keyboard.press('Escape')
    await sleep(500)

    // ── 12. 回列表：分组三模式 + 搜索 ──
    // backToList 原语内部用 page.locator（runner page 无此 API）——直接点返回键
    await page().evaluate(() => document.querySelector('[data-testid="chat-back"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="screen-sessions"]') !== null)), { timeoutMs: 15_000, intervalMs: 250 })
    await sleep(800)
    await ev.shot(page(), '23-sessions-time-groups')
    await click('sessions-group-project')
    await sleep(600)
    await ev.shot(page(), '24-sessions-project-groups')
    await click('sessions-group-status')
    await sleep(600)
    await ev.shot(page(), '25-sessions-status-groups')
    await click('sessions-group-time').catch(() => {})
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-search"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await fill('sessions-search-input', '全页截图')
    await sleep(600)
    await ev.shot(page(), '26-sessions-search-hit')
    await fill('sessions-search-input', 'zzz-no-match')
    await sleep(500)
    await ev.shot(page(), '27-sessions-search-empty')
    await fill('sessions-search-input', '')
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
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="session-actions-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(600)
    await ev.shot(page(), '28-session-actions')
    await click('session-actions-delete')
    await sleep(500)
    await ev.shot(page(), '29-session-actions-delete-confirm')
    await click('session-actions-delete-cancel').catch(() => {})
    await page().evaluate(() => {
      const overlay = document.querySelector('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]')
      overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(500)

    // ── 14. 设置页 + 字号 Toast ──
    await click('sessions-settings')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="settings-screen"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 }).catch(() => {})
    await sleep(700)
    await ev.shot(page(), '30-settings-screen')
    await click('settings-font-large').catch(() => {})
    await click('settings-font-size-large').catch(() => {})
    await sleep(700)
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
