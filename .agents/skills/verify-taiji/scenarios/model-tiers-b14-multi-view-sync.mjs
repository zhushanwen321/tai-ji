/**
 * model-tiers-b14-multi-view-sync —— 真机 B14（多视图同步，草稿形态；正式登记归探针枝收口）。
 * 验收契约 = model-tiers acceptance.md B14 行。
 *
 * 形态偏差（登记 problems.json，宿主裁决）：acceptance 原文「同会话开两个视图（分屏）」——
 * 分屏（PanelContainer split）已随三卡化容器 v2 退役（恒单 Panel），「两个视图」当前产品
 * 无该形态。本剧本以机制面等价承载 B14 判据：**popover 开着的状态下由协议侧写入**
 * （session.setModelTiers 直发，等价「另一处视图」的写入路径——runtime handler 同一
 * publishModelTiers 广播），断言已打开的 popover 行内容刷新为 reply 终态、无需重开。
 * 被测链 = session.modelTiers 广播 → useSessionEvents 捕获订阅 → 分区刷新 → popover DOM。
 *
 * 退出标记（acceptance B14 contains）：SECOND_VIEW_REFRESHED。
 */
import {
  FAUX_MODEL_REASONING,
  addTierViaUi,
  closeTiersPopover,
  createActivatedSession,
  openTiersPopover,
  readSessionTiers,
  resetTiersState,
} from './lib/model-tiers-lib.mjs'

export const meta = {
  id: 'model-tiers-b14-multi-view-sync',
  priority: 'P1',
  title: 'B14：已打开 popover 的外部写入同步——session.modelTiers 广播 → 行内容刷新（无需重开）',
  covers: ['session.create', 'render.composer', 'protocol.session-channel'],
  requires: ['faux'],
  estimateSec: 150,
  provable: [
    'A：popover 打开状态下协议侧 setModelTiers（另一处写路径）→ 已打开 popover 行内容刷新为 reply 终态（模型列显示新值）',
    'A：刷新不重开 popover（同一弹层实例内的 DOM 变更，无关闭/重开动作）',
    'C：广播帧 session.modelTiers 在 protocol.events 在场（机制面取证）',
  ],
  notProvable: [
    '「分屏双视图」字面形态（acceptance 原文）：split 容器已退役，同会话双视图无产品可达形态——机制面以协议侧写入承载（同 handler 同广播），字面双窗对拍不构造',
  ],
  faux: {
    responses: [{ text: 'mt-b14-ok', stopReason: 'stop' }],
  },
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, repo } = ctx
  let sid = null
  try {
    const created = await createActivatedSession({ ...ctx, repo }, 'mt-b14')
    sid = created.sid
    const page = created.page

    // 建立覆盖态（UI 添加一档，popover 内操作）
    await openTiersPopover(ctx.ui)
    await addTierViaUi(ctx.ui, 'fast')
    await ctx.ui.expectText('testid=tier-src-badge', '本会话覆盖')

    // popover 保持打开：协议侧直发写入（等价「另一处视图」的写路径）
    const externalWrite = await protocol.call(
      'session.setModelTiers',
      {
        sessionId: sid,
        tiers: [{ id: 'fast', model: FAUX_MODEL_REASONING, thinkingLevel: 'high' }],
      },
      { timeoutMs: 30_000 },
    )
    ev.assert('C: 协议侧外部写入成功（reply 终态）', externalWrite.view?.status === 'ok', {
      channel: 'C',
      expected: 'view.ok',
      actual: `status=${externalWrite.view?.status} tiers=${JSON.stringify(externalWrite.view?.tiers)}`,
    })

    // SECOND_VIEW_REFRESHED：已打开 popover 行内容刷新为终态（fast 行模型列显示 faux-1-reasoning）
    let refreshed = false
    let rowText = ''
    for (let i = 0; i < 25; i++) {
      rowText = await ctx.ui.text('css=[data-testid="model-tier-row"][data-tier-id="fast"]')
      if (rowText.includes('faux-1-reasoning')) {
        refreshed = true
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    ev.assert('A: SECOND_VIEW_REFRESHED —— 已打开 popover 行内容随外部写入刷新（无需重开）', refreshed, {
      channel: 'A',
      expected: 'fast 行模型列 = faux-1-reasoning（reply 终态经广播推达）',
      actual: `rowText=${JSON.stringify(rowText.slice(0, 120))}`,
    })
    log('SECOND_VIEW_REFRESHED')

    // 机制面取证：广播帧在场
    const frameSeen = protocol.events.some((e) => e.type === 'session.modelTiers')
    ev.assert('C: session.modelTiers 广播帧在场（机制面）', frameSeen, {
      channel: 'C',
      expected: 'protocol.events 含 session.modelTiers',
      actual: `events=${protocol.events.length} hit=${frameSeen}`,
    })
    // 协议侧终态对账
    const view = await readSessionTiers(protocol, sid)
    ev.assert('C: 协议对账（source=session 且 thinkingLevel=high）', view.source === 'session' && view.tiers?.[0]?.thinkingLevel === 'high', {
      channel: 'C',
      expected: 'source=session thinkingLevel=high',
      actual: `source=${view.source} tier0=${JSON.stringify(view.tiers?.[0])}`,
    })

    await ev.shot(page, 'b14-external-refresh')
    await closeTiersPopover(ctx.ui)
  } finally {
    await resetTiersState(protocol, dataDir, sid)
    log('复位完成：全局默认表已清空' + (sid ? `，会话覆盖 ${sid} 已删除` : ''))
  }
}
