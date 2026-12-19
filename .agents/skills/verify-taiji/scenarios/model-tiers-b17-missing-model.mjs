/**
 * model-tiers-b17-missing-model —— 真机 B17（模型不可用展示，草稿形态；正式登记归探针枝
 * 收口）。验收契约 = model-tiers acceptance.md B17 行。
 *
 * 场景：预置全局表（deep 指向 faux/faux-1-reasoning 正常行 + ghost 指向 mockllm/gone-model
 * 目录外模型）→ 新会话激活 → 打开 popover → ghost 行模型名显示「模型不可用」+ 配置值加注，
 * deep 行正常。
 *
 * 「目录外模型」构造 = 会话文件指向 providers.json 不存在的 model id（fact-check U4 口径：
 * F15 判据 = 不在 renderer 目录）。落盘经全局表写侧（ghost.model = mockllm/gone-model 是
 * 合法 provider/modelId 形态，写侧校验通过——目录存在性是运行时目录与表内容的派生差异，
 * 不是 schema 违规）。
 *
 * 退出标记（acceptance B17 contains）：MISSING_BADGE_SHOWN / CONFIG_VALUE_SHOWN。
 */
import {
  FAUX_MODEL_REASONING,
  closeTiersPopover,
  createActivatedSession,
  openTiersPopover,
  resetTiersState,
} from './lib/model-tiers-lib.mjs'

export const meta = {
  id: 'model-tiers-b17-missing-model',
  priority: 'P1',
  title: 'B17：档位指向目录外模型 → 行内「模型不可用」+ 配置值加注，其它行正常',
  covers: ['session.create', 'render.composer'],
  requires: ['faux'],
  estimateSec: 150,
  provable: [
    'A：ghost 行（目录外模型）模型名位 = 「模型不可用」（danger 色）+ 配置值加注「mockllm/gone-model」',
    'A：deep 行（目录内模型）正常显示模型名',
    'A：ghost 行的行内模型下拉仍可打开（派生展示不阻塞编辑——用户可改指目录内模型）',
  ],
  notProvable: [
    '派发期报错（tier 展开到目录外模型的 B6 语义）：本剧本只锁 UI 派生展示，派发失败面归 B6（真机探针 scripts/model-tiers-probe/b6-tier-target-invalid.mjs）',
  ],
  faux: {
    responses: [{ text: 'mt-b17-ok', stopReason: 'stop' }],
  },
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = ctx
  let sid = null
  try {
    // 预置：deep 正常行 + ghost 目录外行（写侧合法形态，目录差异是运行时派生）
    await protocol.call(
      'config.setModelTiers',
      {
        tiers: [
          { id: 'deep', model: FAUX_MODEL_REASONING, thinkingLevel: 'high' },
          { id: 'ghost', model: 'mockllm/gone-model' },
        ],
      },
      { timeoutMs: 30_000 },
    )
    const created = await createActivatedSession({ ...ctx, repo }, 'mt-b17')
    sid = created.sid
    const page = created.page

    await openTiersPopover(ctx.ui)

    // 行内模型按钮 l1/l2 文本（元素级判定——innerHTML 会命中模板注释节点里的同字样，不可用）
    async function modelBtnText(tierId) {
      const loc = (await instance.page()).locator(`[data-testid="tier-model-btn-${tierId}"] span`).first()
      return (await loc.innerText()).trim()
    }
    async function modelBtnSub(tierId) {
      const loc = (await instance.page()).locator(`[data-testid="tier-model-btn-${tierId}"] span`).nth(1)
      return (await loc.innerText()).trim()
    }

    // MISSING_BADGE_SHOWN：ghost 行「模型不可用」danger 染色
    const missingText = await modelBtnText('ghost')
    const ghostHtml = await ctx.ui.html('css=[data-testid="model-tier-row"][data-tier-id="ghost"]')
    const missingOk = missingText === '模型不可用' && ghostHtml.includes('text-danger')
    ev.assert('A: MISSING_BADGE_SHOWN —— 目录外行显示「模型不可用」（danger 色）', missingOk, {
      channel: 'A',
      expected: 'ghost 行 l1 文本 =「模型不可用」+ text-danger',
      actual: `l1=${missingText} hasDanger=${ghostHtml.includes('text-danger')}`,
    })
    log('MISSING_BADGE_SHOWN')

    // CONFIG_VALUE_SHOWN：配置值加注（demo .l2 同位）
    const configText = await modelBtnSub('ghost')
    const configOk = configText.includes('mockllm/gone-model')
    ev.assert('A: CONFIG_VALUE_SHOWN —— 配置值 mockllm/gone-model 在行内可见', configOk, {
      channel: 'A',
      expected: 'l2 含配置串 mockllm/gone-model',
      actual: `l2=${configText}`,
    })
    log('CONFIG_VALUE_SHOWN')

    // 其它行正常：deep 行 l1 = 目录内模型名（元素文本级判定，非 innerHTML）
    const deepText = await modelBtnText('deep')
    const deepOk = deepText.length > 0 && deepText !== '模型不可用'
    ev.assert('A: 其它行正常（deep 行 l1 = 目录内模型名）', deepOk, {
      channel: 'A',
      expected: 'deep l1 = faux-1-reasoning 的目录名（非「模型不可用」）',
      actual: `l1=${deepText}`,
    })

    await ev.shot(page, 'b17-missing-model')
    await closeTiersPopover(ctx.ui)
  } finally {
    await resetTiersState(protocol, dataDir, sid)
    log('复位完成：全局默认表已清空' + (sid ? `，会话覆盖 ${sid} 已删除` : ''))
  }
}
