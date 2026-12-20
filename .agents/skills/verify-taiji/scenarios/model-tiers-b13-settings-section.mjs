/**
 * model-tiers-b13-settings-section —— B13 设置页「模型档位」分区真机剧本（model-tiers 域 F10）。
 *
 * 【草稿形态】acceptance.md B13 行的 runner --scenario 内联实体；正式 scenarios/ 登记与
 * features/capabilities 矩阵对账归探针登记枝（B23）收口。
 *
 * 断言面（acceptance 预期列 contains 对应）：
 * - SETTINGS_NAV=modelTiers：nav 项存在 + 深链/点击进入内容页（model-tiers-page）；
 * - GLOBAL_FILE_WRITTEN：添加档位 fast → C：`<dataDir>/agent/config/model-tiers.json`
 *   落盘且 tiers[0].id=fast；
 * - STORAGE_NOTE_SHOWN：底部说明含存储位置（model-tiers.json 路径）与「下一条消息」生效文案；
 * - INVALID_NAME_REJECTED_UI：非法名（大写开头）确认 → 界面错误提示在场 + 文件内容不变。
 *
 * 复位自律（acceptance 已知风险 5）：结束时把全局默认表恢复为空。
 *
 * 装配：faux（零 token；本剧本无对话轮，faux 仅满足 launch 的 LLM 通道前提）。
 * 通道：A（UI 导航与表单交互）+ B（RPC 写侧与读回）+ C（落盘文件核对）。
 */
import fs from 'node:fs'
import path from 'node:path'

const TIER_ID = 'b13fast'

export const meta = {
  id: 'model-tiers-b13-settings-section',
  priority: 'P1',
  title: 'B13 设置页「模型档位」分区：nav 注册 / 添加档位落盘 / 存储说明 / 非法名界面拒绝',
  covers: ['env.launch', 'env.ready', 'session.create'],
  requires: ['faux'],
  estimateSec: 180,
  faux: { responses: [{ text: 'b13-settings-spare', stopReason: 'stop' }] },
  provable: [
    'A: settings-nav-modelTiers 注册渲染，点击后 model-tiers-page 在场',
    'B+C: 设置页添加档位 → config.setModelTiers 整表覆盖 → C：agent/config/model-tiers.json 落盘该档位',
    'A: 底部存储说明含 model-tiers.json 路径与「下一条消息」生效文案',
    'A+C: 非法档位名（大写开头）确认 → 界面错误提示在场 + C：文件内容不变',
  ],
  notProvable: [
    'popover（composer 枝文件面）与本分区行编辑器的双份实现防漂移——归 wave 合并后的对账',
    '档位派发行为（派发入口枝 / 边界枝已覆盖）',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, ui, dataDir, repo } = ctx
  const page = await ctx.instance.page()

  const globalTiersPath = path.join(dataDir, 'agent', 'config', 'model-tiers.json')
  const readGlobalFile = () => {
    try {
      return JSON.parse(fs.readFileSync(globalTiersPath, 'utf8'))
    } catch {
      return null
    }
  }

  // ── 0. 已知状态：实例 dataDir 一次性 → 全局表默认空；防御性核对（非空则先复位） ──
  const baseline = await protocol.call('config.getModelTiers', {}, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
  if ((baseline.view?.tiers ?? []).length > 0) {
    await protocol.call('config.setModelTiers', { tiers: [] }, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
    log('baseline: 预置全局表非空，已复位为空（共用实例残留）')
  }
  ev.assert('B: 起点全局默认表为空（已知状态）', (baseline.view?.tiers ?? []).length === 0, {
    channel: 'B', expected: '0 tiers', actual: `${(baseline.view?.tiers ?? []).length} tiers`,
  })

  // ── 1. A：打开设置 → nav 项注册渲染 → 进入分区 ──
  await ui.click('testid=sidebar-settings')
  const navSel = 'testid=settings-nav-modelTiers'
  await ui.expectVisible(navSel, { timeoutMs: 20_000 })
  await ui.click(navSel)
  await ui.expectVisible('testid=model-tiers-page', { timeoutMs: 30_000 })
  ev.assert('A: settings-nav-modelTiers 注册渲染且内容页挂载', true, {
    channel: 'A', expected: 'SETTINGS_NAV=modelTiers + model-tiers-page', actual: 'nav 与内容页均可见',
  })
  log('SETTINGS_NAV=modelTiers')
  await ev.shot(page, 'b13-section-open')

  // ── 2. A：存储与生效说明在场（B13 STORAGE_NOTE_SHOWN）──
  const storageText = await ui.text('testid=model-tiers-storage-note')
  const storageOk = storageText.includes('model-tiers.json') && storageText.includes('下一条消息')
  ev.assert('A: 存储与生效说明含路径与「下一条消息」文案（STORAGE_NOTE_SHOWN）', storageOk, {
    channel: 'A', expected: 'STORAGE_NOTE_SHOWN: model-tiers.json + 下一条消息', actual: storageText.slice(0, 160),
  })
  log('STORAGE_NOTE_SHOWN')

  // ── 3. A+B+C：添加档位 → 整表落盘（GLOBAL_FILE_WRITTEN）──
  await ui.click('testid=model-tiers-add-btn')
  await ui.expectVisible('testid=model-tiers-add-input', { timeoutMs: 10_000 })
  await ui.fill('testid=model-tiers-add-input', TIER_ID)
  await ui.click('testid=model-tiers-add-confirm')
  await ui.expectVisible(`[data-testid="model-tier-row"][data-tier-id="${TIER_ID}"]`, { timeoutMs: 20_000 })
  ev.assert('A: 添加档位后行渲染', true, { channel: 'A', expected: TIER_ID, actual: '行 testid 在场' })

  // C：落盘核对（写链 reply + 广播读回终态后文件已原子写；条件轮询容忍 fs 可见延迟）
  let written = null
  for (let i = 0; i < 40 && written === null; i++) {
    const parsed = readGlobalFile()
    if (parsed?.tiers?.some((t) => t.id === TIER_ID)) written = parsed
    else await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('C: agent/config/model-tiers.json 落盘新档位（GLOBAL_FILE_WRITTEN）', Boolean(written), {
    channel: 'C', expected: `GLOBAL_FILE_WRITTEN: tiers 含 ${TIER_ID}`, actual: written ? JSON.stringify(written.tiers).slice(0, 160) : '文件未含该档位（40×250ms 轮询）',
  })
  log('GLOBAL_FILE_WRITTEN')
  ev.attach('global-file-after-add', JSON.stringify(written, null, 2))
  await ev.shot(page, 'b13-after-add')

  // ── 4. A+C：非法名 → 界面错误提示、文件不变（INVALID_NAME_REJECTED_UI）──
  const fileBeforeInvalid = JSON.stringify(readGlobalFile()?.tiers ?? null)
  await ui.click('testid=model-tiers-add-btn')
  await ui.expectVisible('testid=model-tiers-add-input', { timeoutMs: 10_000 })
  await ui.fill('testid=model-tiers-add-input', 'Fast')
  await ui.click('testid=model-tiers-add-confirm')
  await ui.expectVisible('testid=model-tiers-add-error', { timeoutMs: 10_000 })
  const errText = await ui.text('testid=model-tiers-add-error')
  const fileAfterInvalid = JSON.stringify(readGlobalFile()?.tiers ?? null)
  ev.assert('A+C: 非法名界面拒绝（INVALID_NAME_REJECTED_UI）', errText.length > 0 && fileAfterInvalid === fileBeforeInvalid, {
    channel: 'A', expected: 'INVALID_NAME_REJECTED_UI: 错误提示在场 + 文件字节不变', actual: `err=${errText.slice(0, 80)} fileUnchanged=${fileAfterInvalid === fileBeforeInvalid}`,
  })
  log('INVALID_NAME_REJECTED_UI')
  await ev.shot(page, 'b13-invalid-name')
  // 收起添加行（复位 UI 态，不影响落盘）
  await ui.click('testid=model-tiers-add-cancel')

  // ── 5. 复位自律：全局默认表恢复为空（共用 dev 实例，已知风险 5）──
  const resetReply = await protocol.call('config.setModelTiers', { tiers: [] }, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
  ev.assert('B: 收尾复位——全局默认表恢复为空', (resetReply.view?.tiers ?? []).length === 0, {
    channel: 'B', expected: '0 tiers', actual: `${(resetReply.view?.tiers ?? []).length} tiers`,
  })

  return { uncovered: [] }
}
