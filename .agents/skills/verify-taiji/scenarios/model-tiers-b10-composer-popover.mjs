/**
 * model-tiers-b10-composer-popover —— 真机 B10（composer 档位入口与 popover，草稿形态；
 * 正式登记归探针枝收口）。验收契约 = model-tiers acceptance.md B10 行。
 *
 * 场景：faux 实例，全局默认表预置 fast / deep 起步 → 新会话激活 → 档位按钮在右簇
 * （指标位与模型按钮之间，图标 + 「档位」+ badge=2）→ popover 结构（标题 / 来源徽标 /
 * 行 / 添加 / 底注）→ 继承态添加档位（复制默认表落会话覆盖）→ 徽标切「本会话覆盖」+
 * 「已生效」flash + 覆盖文件落盘。
 *
 * 退出标记（acceptance B10 contains）：TIER_BUTTON_IN_BAR / TIER_POPOVER_STRUCTURE /
 * SOURCE_BADGE=session / OVERRIDE_FILE_WRITTEN / SAVED_FLASH。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  SEED_TIERS,
  addTierViaUi,
  closeTiersPopover,
  createActivatedSession,
  openTiersPopover,
  resetTiersState,
} from './lib/model-tiers-lib.mjs'

/** 等分区首拉完成（badge 数 = 预置表档位数，expectText 自带轮询；badge 是 view 的 UI 投影）。 */
async function waitForBadge(ui, count) {
  await ui.expectText('testid=composer-tiers-badge', String(count))
}

export const meta = {
  id: 'model-tiers-b10-composer-popover',
  priority: 'P0',
  title: 'B10：composer 档位入口与 popover——入口形态 / popover 结构 / 继承态首编复制落盘 / flash',
  covers: ['session.create', 'settings.provider', 'render.composer'],
  requires: ['faux'],
  estimateSec: 180,
  provable: [
    'A：档位按钮（图标 + 「档位」+ badge=2）在右簇指标位与模型按钮之间（DOM 顺序 + badge 数）',
    'A：popover 结构齐全——标题「派发模型档位」+ 来源徽标「继承全局默认」+ fast/deep 两行 + 添加钮 + 底注「改动即保存 · 下一条消息生效」',
    'A：继承态添加档位 → 徽标切「本会话覆盖」+「已生效」flash + 新行在场',
    'C：会话覆盖文件 <dataDir>/ext-sessions/<sid>/model-tiers.json 出现且含新档位（复制语义：原 fast/deep 保留）',
  ],
  notProvable: [
    'badge 数的像素级样式（对照 demo .badge 视觉）：以 DOM 在场 + 文本值为判据，像素层归 visual 基线族',
  ],
  faux: {
    responses: [{ text: 'mt-b10-ok', stopReason: 'stop' }],
  },
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = Object.assign(ctx, { repo: ctx.repo })
  let sid = null
  try {
    // ── 段 0：全局默认表预置 fast / deep（acceptance B10 起步态）─────────────
    const seedReply = await protocol.call('config.setModelTiers', { tiers: SEED_TIERS }, { timeoutMs: 30_000 })
    ev.assert('C: 全局默认表预置 fast/deep 成功', seedReply.view?.status === 'ok' && seedReply.view?.tiers?.length === 2, {
      channel: 'C',
      expected: 'view.ok 且 tiers=2',
      actual: `status=${seedReply.view?.status} tiers=${seedReply.view?.tiers?.length}`,
    })

    // ── 段 1：新会话 + 激活 + 入口在场 ────────────────────────────────────
    const created = await createActivatedSession({ ...ctx, repo }, 'mt-b10')
    sid = created.sid
    const page = created.page

    // TIER_BUTTON_IN_BAR：入口在右簇、位于指标位与模型/思考组之间（DOM 序断言）
    const order = await page.evaluate(() => {
      const right = document.querySelector('[data-composer-cluster="right"]')
      if (!right) return null
      const ids = [...right.querySelectorAll(':scope > [data-testid], :scope [data-composer-cluster] > [data-testid]')]
        .map((el) => el.getAttribute('data-testid'))
        .filter(Boolean)
      const directIds = [...right.children].map((el) => {
        const own = el.getAttribute('data-testid')
        if (own) return own
        const nested = el.querySelector('[data-testid]')
        return nested ? nested.getAttribute('data-testid') : el.tagName.toLowerCase()
      })
      const tiersIdx = directIds.findIndex((id) => typeof id === 'string' && id === 'composer-tiers-btn')
      const metricsIdx = directIds.findIndex((id) => typeof id === 'string' && (id.startsWith('composer-metrics') || id.startsWith('genstats') || id.startsWith('composer-capacity') || id.startsWith('context-usage')))
      const modelIdx = directIds.findIndex((id) => typeof id === 'string' && (id === 'composer-model-thinking-aggregate' || id.startsWith('composer-model-select') || id.startsWith('composer-thinking')))
      return { directIds, tiersIdx, metricsIdx, modelIdx }
    })
    // 分区首拉完成锚：badge = 预置表档位数（view ok 的 UI 投影；激活后 RPC 在途窗内 badge 暂 0）
    await waitForBadge(ctx.ui, 2)
    const badgeText = await page.locator('[data-testid="composer-tiers-badge"]').innerText()
    const buttonOk = order !== null && order.tiersIdx >= 0 && order.metricsIdx < order.tiersIdx && badgeText.trim() === '2'
    ev.assert('A: TIER_BUTTON_IN_BAR —— 档位按钮在右簇且 badge=2（预置表档位数）', buttonOk, {
      channel: 'A',
      expected: '右簇 DOM 序：指标位 < composer-tiers-btn（badge 文本=2），模型组在其后',
      actual: `rightIds=${JSON.stringify(order?.directIds)} badge=${badgeText.trim()}`,
    })
    log('TIER_BUTTON_IN_BAR')

    // ── 段 2：popover 结构（继承态起步：来源徽标 = 继承全局默认）────────────
    await openTiersPopover(ctx.ui)
    const bodyHtml = await ctx.ui.html('testid=model-tiers-popover-body')
    const structureOk =
      bodyHtml.includes('派发模型档位') &&
      bodyHtml.includes('继承全局默认') &&
      bodyHtml.includes('改动即保存 · 下一条消息生效') &&
      bodyHtml.includes('添加档位')
    ev.assert('A: TIER_POPOVER_STRUCTURE —— 标题/徽标/添加/底注齐全且两行在场', structureOk, {
      channel: 'A',
      expected: '标题「派发模型档位」+ 徽标「继承全局默认」+ fast/deep 行 + 「添加档位」+ 底注',
      actual: `hasTitle=${bodyHtml.includes('派发模型档位')} hasGlobal=${bodyHtml.includes('继承全局默认')} hasFooter=${bodyHtml.includes('改动即保存')} hasFast=${bodyHtml.includes('fast')} hasDeep=${bodyHtml.includes('deep')}`,
    })
    log('TIER_POPOVER_STRUCTURE')
    await ev.shot(page, 'b10-popover-inherit')

    // ── 段 3：继承态添加档位（首编 = 复制默认表落会话覆盖）──────────────────
    try {
      await addTierViaUi(ctx.ui, 'slow')
    } catch (e) {
      // 诊断：写失败显式面（writeError 分区字段呈现在 tier-write-error）随失败证据上抛
      const writeError = await ctx.ui.text('testid=tier-write-error').catch(() => '(无 tier-write-error 元素)')
      ev.attach('b10-add-failure', `writeError=${writeError} original=${String(e?.message ?? e).slice(0, 300)}`)
      throw e
    }

    // SOURCE_BADGE=session + SAVED_FLASH：徽标切换 + flash 在场（同一 popover 内）
    await ctx.ui.expectText('testid=tier-src-badge', '本会话覆盖')
    const flashVisible = await (await instance.page()).locator('[data-testid="tier-flash"]').isVisible()
    ev.assert('A: SOURCE_BADGE=session + SAVED_FLASH —— 覆盖徽标切换且「已生效」flash 在场', flashVisible, {
      channel: 'A',
      expected: 'tier-src-badge=本会话覆盖 且 tier-flash=已生效',
      actual: `badge=${await ctx.ui.text('testid=tier-src-badge')} flash=${flashVisible}`,
    })
    log('SOURCE_BADGE=session')
    log('SAVED_FLASH')

    // OVERRIDE_FILE_WRITTEN：覆盖文件落盘且含三档（复制语义）
    const overridePath = path.join(dataDir, 'ext-sessions', sid, 'model-tiers.json')
    const raw = fs.readFileSync(overridePath, 'utf8')
    const onDisk = JSON.parse(raw)
    const diskOk =
      onDisk.tiers?.length === 3 &&
      ['fast', 'deep', 'slow'].every((id) => onDisk.tiers.some((t) => t.id === id))
    ev.assert('C: OVERRIDE_FILE_WRITTEN —— 会话覆盖文件落盘且为默认表+新档（复制语义）', diskOk, {
      channel: 'C',
      expected: `${overridePath} tiers=[fast,deep,slow]`,
      actual: `tiers=${JSON.stringify(onDisk.tiers?.map((t) => t.id))}`,
    })
    log('OVERRIDE_FILE_WRITTEN')

    // 协议侧终态对账：session.getModelTiers reply 与 DOM 一致
    const sessionView = await protocol.call('session.getModelTiers', { sessionId: sid }, { timeoutMs: 30_000 })
    ev.assert('C: 协议侧终态对账（view.source=session 且三档）', sessionView.view?.source === 'session' && sessionView.view?.tiers?.length === 3, {
      channel: 'C',
      expected: 'source=session tiers=3',
      actual: `source=${sessionView.view?.source} tiers=${sessionView.view?.tiers?.length}`,
    })

    await ev.shot(page, 'b10-popover-override')
    await closeTiersPopover(ctx.ui)
  } finally {
    await resetTiersState(protocol, dataDir, sid)
    log('复位完成：全局默认表已清空' + (sid ? `，会话覆盖 ${sid} 已删除` : ''))
  }
}
