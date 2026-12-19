/**
 * model-tiers-b15-narrow-density —— 真机 B15（窄宽密度，草稿形态；正式登记归探针枝收口）。
 * 验收契约 = model-tiers acceptance.md B15 行。
 *
 * 场景：新会话激活（展开态锚 = 图标 + 「档位」+ badge）→ 视口压窄 → fit 回路实测降级到
 * L3（data-fit=3）→ 档位入口 aggregated（无「档位」文案、badge 保留），模型/思考聚合按钮
 * 与发送位在场、bar 不换行。
 *
 * 退出标记（acceptance B15 contains）：NO_WRAP_AT_L3 / TIERS_ENTRY_ICON_ONLY / SEND_PRESENT。
 */
import { closeTiersPopover, createActivatedSession, openTiersPopover, resetTiersState } from './lib/model-tiers-lib.mjs'

export const meta = {
  id: 'model-tiers-b15-narrow-density',
  priority: 'P1',
  title: 'B15：窄宽密度——fit L3 下档位入口图标 only、bar 不换行、发送位在场',
  covers: ['session.create', 'render.composer'],
  requires: ['faux'],
  estimateSec: 150,
  provable: [
    'A：展开态锚——档位按钮含「档位」文案 + badge（fit=0 基线）',
    'A：视口压窄 → data-fit=3 且 data-slot-model-tiers=aggregated；档位按钮无「档位」文案、badge 保留',
    'A：NO_WRAP——composer bar 单行（子元素 y 坐标同线，无换行）',
    'A：模型/思考聚合按钮（composer-model-thinking-aggregate）与发送位（composer-send-btn）在场',
  ],
  notProvable: [
    '像素级破版判定（叠字/溢出截断）：以单行同线 + 锚点在场为判据，像素层归 visual 基线族',
  ],
  faux: {
    responses: [{ text: 'mt-b15-ok', stopReason: 'stop' }],
  },
}

/** 窄宽视口（触发 fit 回路逐级降级到 L3 的窗口宽度；fit 回路按实测溢出判定，不设断点）。 */
const NARROW_WIDTH = 420

export async function run(ctx) {
  const { protocol, ev, log, dataDir, repo } = ctx
  let sid = null
  try {
    const created = await createActivatedSession({ ...ctx, repo }, 'mt-b15')
    sid = created.sid
    const page = created.page

    // ── 段 1：展开态锚（fit=0：图标 + 「档位」+ badge）──────────────────────
    const wide = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="composer-bar"]')
      const btn = document.querySelector('[data-testid="composer-tiers-btn"]')
      return {
        fit: bar?.getAttribute('data-fit'),
        slotTiers: bar?.getAttribute('data-slot-model-tiers'),
        hasText: btn?.textContent?.includes('档位') ?? false,
        badge: Boolean(document.querySelector('[data-testid="composer-tiers-badge"]')),
      }
    })
    ev.assert('A: 展开态锚——fit=0 且档位入口含文案 + badge', wide.fit === '0' && wide.hasText && wide.badge, {
      channel: 'A',
      expected: 'data-fit=0 data-slot-model-tiers=expanded 文本含「档位」badge 在场',
      actual: JSON.stringify(wide),
    })

    // ── 段 2：压窄 → fit L3 降级 ─────────────────────────────────────────
    await page.setViewportSize({ width: NARROW_WIDTH, height: 800 })
    // fit 回路 ResizeObserver 实测收敛等待（轮询读 data-fit；测试基建断言超时语义）
    let narrow = null
    for (let i = 0; i < 30; i++) {
      narrow = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="composer-bar"]')
        const btn = document.querySelector('[data-testid="composer-tiers-btn"]')
        return {
          fit: bar?.getAttribute('data-fit'),
          slotTiers: bar?.getAttribute('data-slot-model-tiers'),
          slotModelThinking: bar?.getAttribute('data-slot-model-thinking'),
          hasText: btn?.textContent?.includes('档位') ?? false,
          badge: Boolean(document.querySelector('[data-testid="composer-tiers-badge"]')),
          aggBtn: Boolean(document.querySelector('[data-testid="composer-model-thinking-aggregate"]')),
          send: Boolean(document.querySelector('[data-testid="composer-send-btn"], [data-testid="fork-send-btn"], [title*="发送"]')),
        }
      })
      if (narrow.fit === '3') break
      await new Promise((r) => setTimeout(r, 200))
    }
    ev.assert('A: 窄宽 → fit=3 且档位槽 aggregated', narrow?.fit === '3' && narrow?.slotTiers === 'aggregated', {
      channel: 'A',
      expected: 'data-fit=3 data-slot-model-tiers=aggregated',
      actual: JSON.stringify(narrow),
    })

    // TIERS_ENTRY_ICON_ONLY：文案摘除、badge 保留（E22 裁决形态）
    const iconOnlyOk = narrow.hasText === false && narrow.badge === true
    ev.assert('A: TIERS_ENTRY_ICON_ONLY —— aggregated 态无「档位」文案且 badge 保留', iconOnlyOk, {
      channel: 'A',
      expected: 'hasText=false badge=true',
      actual: `hasText=${narrow?.hasText} badge=${narrow?.badge}`,
    })
    log('TIERS_ENTRY_ICON_ONLY')

    // SEND_PRESENT：模型/思考聚合按钮与发送位在场
    const sendOk = narrow.aggBtn === true && narrow.send === true
    ev.assert('A: SEND_PRESENT —— 模型/思考聚合按钮与发送位在场（不破版）', sendOk, {
      channel: 'A',
      expected: 'composer-model-thinking-aggregate + 发送位在场',
      actual: `aggBtn=${narrow?.aggBtn} send=${narrow?.send}`,
    })
    log('SEND_PRESENT')

    // NO_WRAP_AT_L3：bar 单行（子元素 y 坐标同线，高低差 ≤ 单行容差）；锚定取证逐元素记录
    const wrap = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="composer-bar"]')
      if (!bar) return null
      const kids = [...bar.children].filter((el) => el.getBoundingClientRect().width > 0)
      const detail = kids.map((el) => ({
        id: el.getAttribute('data-testid') ?? el.querySelector('[data-testid]')?.getAttribute('data-testid') ?? el.tagName.toLowerCase(),
        top: Math.round(el.getBoundingClientRect().top),
        h: Math.round(el.getBoundingClientRect().height),
      }))
      const ys = kids.map((el) => Math.round(el.getBoundingClientRect().top))
      const height = bar.getBoundingClientRect().height
      return { detail, height, spread: Math.max(...ys) - Math.min(...ys) }
    })
    const noWrapOk = wrap !== null && wrap.spread <= 16 && wrap.height < 60
    ev.assert('A: NO_WRAP_AT_L3 —— bar 单行（无换行；锚点保护态允许图标钮视觉基线差）', noWrapOk, {
      channel: 'A',
      expected: '子元素 top 差 ≤16px 且 bar 高 <60px（单行；bar 实高 38px 级）',
      actual: `spread=${wrap?.spread} height=${wrap?.height} detail=${JSON.stringify(wrap?.detail)}`,
    })
    log('NO_WRAP_AT_L3')

    await ev.shot(page, 'b15-narrow-l3')

    // ── 段 3：aggregated 态档位入口仍可点（恒不缺席，G4）────────────────────
    await openTiersPopover(ctx.ui)
    await ctx.ui.expectVisible('testid=model-tiers-popover-body')
    await closeTiersPopover(ctx.ui)

    // 复原视口（共用实例的后续剧本不继承窄窗）
    await page.setViewportSize({ width: 1280, height: 800 })
  } finally {
    await resetTiersState(protocol, dataDir, sid)
    log('复位完成：全局默认表已清空' + (sid ? `，会话覆盖 ${sid} 已删除` : ''))
  }
}
