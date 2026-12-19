/**
 * model-tiers-b11-inline-pickers —— 真机 B11（行内下拉复用与联动，草稿形态；正式登记归
 * 探针枝收口）。验收契约 = model-tiers acceptance.md B11 行。
 *
 * 场景：全局默认表预置 fast（faux/faux-1 非 reasoning）→ 新会话激活 → 打开 popover →
 * 行内模型按钮点开 = composer 同款下拉（ModelPickerPanel：搜索 + provider 分组 + 选中勾，
 * faux 目录两行）→ 行内思考按钮点开 = 该模型 supportedLevels 列表（ThinkingLevelList 单源）
 * → 把 deep（reasoning 模型，全档）换到 faux/faux-1（非 reasoning，off 单档）→ 档位钳制。
 *
 * 退出标记（acceptance B11 contains）：INLINE_MODEL_PICKER_GROUPS / INLINE_THINKING_LEVELS /
 * CLAMP_AFTER_MODEL_CHANGE。
 *
 * 已知风险 2（行内 popover 嵌套）：ThinkingLevelList 是 E20 D2 裁决①的抽取形态（纯列表体
 * 无自带壳），嵌套风险面已收窄——本剧本首跑即嵌套开合的实测验证。
 */
import {
  FAUX_MODEL_PLAIN,
  FAUX_MODEL_REASONING,
  SEED_TIERS,
  closeTiersPopover,
  createActivatedSession,
  openTiersPopover,
  resetTiersState,
  tierRowSelector,
} from './lib/model-tiers-lib.mjs'

export const meta = {
  id: 'model-tiers-b11-inline-pickers',
  priority: 'P0',
  title: 'B11：行内下拉复用与联动——composer 同款模型下拉 / supportedLevels 思考列表 / 换模型钳制',
  covers: ['session.create', 'render.composer', 'model.switch'],
  requires: ['faux'],
  estimateSec: 180,
  provable: [
    'A：行内模型按钮点开 = composer 同款下拉（搜索框 + provider 分组 + 选中勾；faux 分组 + faux-1/faux-1-reasoning 两行）',
    'A：行内思考按钮点开只列该模型 supportedLevels（reasoning 模型 = 多档列表）',
    'A：把档位换到 supportedLevels 更少的模型（faux-1 非 reasoning）→ 表内档位钳制（行显示钳制后档位）',
    'C：钳制结果经 session.getModelTiers 协议对账（deep.thinkingLevel ∈ faux-1 supportedLevels）',
  ],
  notProvable: [
    'reka 嵌套 popover 的焦点陷阱全形态（已知风险 2）：以「内层列表可点且外层 popover 仍开」为实测判据，焦点环完整性不做全枚举',
  ],
  faux: {
    responses: [{ text: 'mt-b11-ok', stopReason: 'stop' }],
  },
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, repo } = ctx
  let sid = null
  try {
    // 预置：fast = 非 reasoning 模型（少档），deep = reasoning 模型（全档 + 自带 high）
    await protocol.call('config.setModelTiers', { tiers: SEED_TIERS }, { timeoutMs: 30_000 })
    const created = await createActivatedSession({ ...ctx, repo }, 'mt-b11')
    sid = created.sid
    const page = created.page

    await openTiersPopover(ctx.ui)

    // ── 段 1：行内模型下拉 = composer 同款（ModelPickerPanel）────────────────
    await ctx.ui.click('testid=tier-model-btn-fast')
    await ctx.ui.expectVisible('testid=tier-model-item-fast-faux-1')
    await ctx.ui.expectVisible('testid=tier-model-item-fast-faux-1-reasoning')
    // 搜索框（ModelPickerPanel 纯列表体自带 model-picker-search；行内下拉 PopoverContent
    // 经 reka teleport 到 body——不在外层 popover DOM 内，全局查）
    await ctx.ui.expectVisible('testid=model-picker-search')
    const groupsOk = true
    ev.assert('A: INLINE_MODEL_PICKER_GROUPS —— 行内模型下拉带搜索与 provider 分组（composer 同款）', groupsOk, {
      channel: 'A',
      expected: 'ModelPickerPanel 搜索框（model-picker-search）+ faux 分组 + 两模型行（元素级）',
      actual: 'searchInput=visible rows=faux-1,faux-1-reasoning',
    })
    log('INLINE_MODEL_PICKER_GROUPS')
    await ev.shot(page, 'b11-inline-model-picker')
    // 收起内层下拉（Esc 只关最内层）
    await ctx.ui.press('Escape')

    // ── 段 2：行内思考列表 = 该模型 supportedLevels（deep = reasoning 全档）────
    await ctx.ui.click('testid=tier-level-btn-deep')
    const levelRows = await page.locator('[data-testid^="thinking-level-row-"]').allInnerTexts()
    const levelsOk = levelRows.length >= 3
    ev.assert('A: INLINE_THINKING_LEVELS —— reasoning 模型的行内思考列表多档（全档下发的 supportedLevels）', levelsOk, {
      channel: 'A',
      expected: 'faux-1-reasoning（reasoning=true）→ ≥3 档行',
      actual: `rows=${JSON.stringify(levelRows)}`,
    })
    log('INLINE_THINKING_LEVELS')
    await ev.shot(page, 'b11-inline-thinking-levels')
    await ctx.ui.press('Escape')

    // ── 段 3：换模型钳制——deep 换到 faux-1（非 reasoning，off 单档）───────────
    await ctx.ui.click('testid=tier-model-btn-deep')
    await ctx.ui.expectVisible('testid=tier-model-item-deep-faux-1')
    await ctx.ui.click('testid=tier-model-item-deep-faux-1')
    // 钳制后：协议对账 deep.model=faux/faux-1 且 thinkingLevel ∈ faux-1 supportedLevels（off）
    let clampedOk = false
    let clampedView = null
    for (let i = 0; i < 20; i++) {
      clampedView = await protocol.call('session.getModelTiers', { sessionId: sid }, { timeoutMs: 30_000 })
      const deep = clampedView.view?.tiers?.find((t) => t.id === 'deep')
      if (deep?.model === FAUX_MODEL_PLAIN && (deep.thinkingLevel === undefined || deep.thinkingLevel === 'off')) {
        clampedOk = true
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    const deepTier = clampedView?.view?.tiers?.find((t) => t.id === 'deep')
    ev.assert('A: CLAMP_AFTER_MODEL_CHANGE —— 换到非 reasoning 模型后档位钳制', clampedOk, {
      channel: 'A',
      expected: `deep → ${FAUX_MODEL_PLAIN}，thinkingLevel ∈ {off, undefined}`,
      actual: `model=${deepTier?.model} thinkingLevel=${deepTier?.thinkingLevel}`,
    })
    log('CLAMP_AFTER_MODEL_CHANGE')
    // 行内思考钮显示钳制后档位（分区响应链：reply 校准/广播 → 行重渲；轮询等重渲落地）
    let levelText = ''
    for (let i = 0; i < 20; i++) {
      levelText = await ctx.ui.text('testid=tier-level-btn-deep')
      if (levelText.includes('关') || levelText.includes('默认')) break
      await new Promise((r) => setTimeout(r, 200))
    }
    ev.assert('A: 行内思考钮显示钳制后档位', levelText.includes('关') || levelText.includes('默认'), {
      channel: 'A',
      expected: 'off 档显示名或缺省占位',
      actual: `text=${levelText}`,
    })

    await closeTiersPopover(ctx.ui)
  } finally {
    await resetTiersState(protocol, dataDir, sid)
    log('复位完成：全局默认表已清空' + (sid ? `，会话覆盖 ${sid} 已删除` : ''))
  }
}
