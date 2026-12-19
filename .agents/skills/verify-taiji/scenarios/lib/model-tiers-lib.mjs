/**
 * model-tiers-lib —— model-tiers UI 剧本（B10/B11/B14/B15/B17）共用驱动（草稿形态，
 * 正式登记归探针枝收口）。
 *
 * 纪律（acceptance 已知风险 5）：B10–B17 共用 dev 实例（资源键 dev-app）无 per-scenario
 * 复位——每个剧本结束时必须把全局默认表恢复为空、会话覆盖表删除；本 lib 的
 * resetTiersState 是该自律的单一实现（剧本 finally 调用）。
 *
 * 通道选择（B10–B17 全部纯 UI case）：faux 常规装配（零 token）。faux 物理模型目录
 * （faux/faux-1 非 reasoning、faux/faux-1-reasoning reasoning=true）承载行内模型选择与
 * supportedLevels 钳制场景；B17 的「目录外模型」直接写会话覆盖文件（协议不可达文件路径
 * 由剧本经 fs 构造——写侧 runtime 是唯一写方，但验收 B17 恰恰要构造「绕过写方的脏数据」，
 * fs 直写是该 case 的被测前提，不算破坏写方唯一性约束）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { activateSession } from '../lib-chat-log-ui.mjs'

/** faux 通道物理模型（agg-zero-config 同款目录事实）：非 reasoning / reasoning 各一。 */
export const FAUX_MODEL_PLAIN = 'faux/faux-1'
export const FAUX_MODEL_REASONING = 'faux/faux-1-reasoning'

/** 全局默认表预置（B10 起步态：fast / deep 两档，acceptance B10 行原文）。 */
export const SEED_TIERS = [
  { id: 'fast', model: FAUX_MODEL_PLAIN },
  { id: 'deep', model: FAUX_MODEL_REASONING, thinkingLevel: 'high' },
]

/** 清空全局默认表（写侧空表合法 = 清空）。 */
export async function clearGlobalTiers(protocol) {
  await protocol.call('config.setModelTiers', { tiers: [] }, { timeoutMs: 30_000 })
}

/**
 * 实例级档位状态复位（acceptance 风险 5 自律的单一实现）：全局默认表恢复空 + 会话覆盖删除。
 * 剧本 finally 必调；session 覆盖文件按 sid 删（sid 为 null 时只复位全局表）。
 */
export async function resetTiersState(protocol, dataDir, sid = null) {
  try {
    await clearGlobalTiers(protocol)
  } catch {
    // 复位失败不掩盖主断言：文件级兜底删除继续
  }
  if (sid) {
    const overridePath = path.join(dataDir, 'ext-sessions', sid, 'model-tiers.json')
    try {
      fs.rmSync(overridePath, { force: true })
    } catch {
      // 文件不存在 = 已是继承态，幂等
    }
  }
}

/**
 * 建会话 + 订阅 + 侧栏激活（真实用户路径，activateSession 展开区重试逻辑复用）。
 * 返回 sid；等 composer 就绪（档位按钮在场 = panel 态 composer 渲染完成的锚）。
 */
export async function createActivatedSession(ctx, label) {
  const { protocol, instance, ui, log } = ctx
  const created = await protocol.call('session.create', { cwd: ctx.repo, label }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await protocol.subscribe(sid)
  log(`会话 ${sid} 已建（label=${label}）`)
  const page = await instance.page()
  const activation = await activateSession(ui, page, { sid })
  // panel 态 composer 就绪锚 = 档位入口按钮可见（本枝被测面自身）
  await ui.expectVisible('testid=composer-tiers-btn')
  log(`会话激活完成（via=${activation.via} attempts=${activation.attempts}）`)
  return { sid, page }
}

/** 打开档位 popover（点触发钮 + 等内容体可见）。 */
export async function openTiersPopover(ui) {
  await ui.click('testid=composer-tiers-btn')
  await ui.expectVisible('testid=model-tiers-popover-body')
}

/** 关闭 popover（Escape；reka popover portal 到 body，焦点在弹层内时 Escape 即关）。 */
export async function closeTiersPopover(ui) {
  await ui.press('Escape')
  await ui.expectGone('testid=model-tiers-popover-body', { timeoutMs: 5_000 })
}

/** 行 DOM 存在性（popover 内容体内按 data-tier-id 定位行）。 */
export function tierRowSelector(tierId) {
  return `css=[data-testid="model-tier-row"][data-tier-id="${tierId}"]`
}

/**
 * 添加档位（demo 同款交互）：点添加 → 输名 → 确认 → 等 flash（写成功事实回读）。
 * 返回前断言行已在场。
 */
export async function addTierViaUi(ui, tierId) {
  await ui.click('testid=tier-add-btn')
  await ui.expectVisible('testid=tier-add-input')
  await ui.fill('testid=tier-add-input', tierId)
  await ui.click('testid=tier-add-confirm')
  await ui.expectVisible(tierRowSelector(tierId))
}
/** 读全局默认表当前值（协议侧真值，复位自证用）。 */
export async function readGlobalTiers(protocol) {
  const reply = await protocol.call('config.getModelTiers', {}, { timeoutMs: 30_000 })
  return reply.view
}

/** 读会话生效表当前值（协议侧真值；断言 reply/broadcast 终态用）。 */
export async function readSessionTiers(protocol, sid) {
  const reply = await protocol.call('session.getModelTiers', { sessionId: sid }, { timeoutMs: 30_000 })
  return reply.view
}
