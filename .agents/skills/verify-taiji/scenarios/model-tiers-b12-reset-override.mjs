/**
 * model-tiers-b12-reset-override —— B12 恢复继承全局默认真机剧本（model-tiers 域 F11）。
 *
 * 【草稿形态】acceptance.md B12 行的 runner --scenario 内联实体；正式 scenarios/ 登记与
 * features/capabilities 矩阵对账归探针登记枝（B23）收口。
 *
 * 断言面（acceptance 预期列 contains 对应）：
 * - RESET_LINK_WHEN_OVERRIDE：会话有覆盖时「恢复继承全局默认」链接在场；
 * - OVERRIDE_FILE_REMOVED：点击后 C：`ext-sessions/<sid>/model-tiers.json` 消失；
 * - SOURCE_BADGE=global：来源徽标回「继承全局默认」；
 * - ROWS_MATCH_GLOBAL：生效表回读 = 全局默认表（B 通道 session.getModelTiers vs
 *   config.getModelTiers tiers 全等）。
 * 负向半边（acceptance 同行）：无覆盖时链接不在场（覆盖写入前断言）。
 *
 * 【文件面边界】恢复继承链接的承载面 = 设置页「当前会话」状态卡（本枝 ModelTiersSettings，
 * 任务书把 F11 按钮落在设置页枝文件面）；composer popover（E18，composer 枝文件面）的
 * 同款链接归 wave 合并后由探针枝扩展本剧本对拍。demo 锚（.p-foot .linkbtn）的语义等价物
 * = 本卡的 testid=model-tiers-reset-override。
 *
 * 装配：faux（零 token；本剧本无对话轮）。通道：A（UI）+ B（RPC）+ C（落盘）。
 * 复位自律（acceptance 已知风险 5）：结束时全局默认表恢复为空、会话覆盖表删除。
 */
import fs from 'node:fs'
import path from 'node:path'

const SESSION_LABEL = 'model-tiers-b12'
const GLOBAL_TIER = { id: 'b12global', model: 'verify-tiers/mock-model' }
const OVERRIDE_TIER = { id: 'b12ovr', model: 'verify-tiers/mock-model' }

export const meta = {
  id: 'model-tiers-b12-reset-override',
  priority: 'P1',
  title: 'B12 恢复继承全局默认：无覆盖链接不在场 → 写覆盖链接在场 → 点击删文件/徽标回 global/生效表=默认表',
  covers: ['env.launch', 'env.ready', 'session.create'],
  requires: ['faux'],
  estimateSec: 240,
  faux: { responses: [{ text: 'b12-reset-spare', stopReason: 'stop' }] },
  provable: [
    'B+C: session.setModelTiers 写覆盖 → C：ext-sessions/<sid>/model-tiers.json 落盘 + 生效表 source=session',
    'A: 无覆盖时「恢复继承全局默认」链接不在场（负向半边）；有覆盖时链接在场（RESET_LINK_WHEN_OVERRIDE）',
    'A+C: 点击链接 → C：覆盖文件消失（OVERRIDE_FILE_REMOVED）+ A：徽标回「继承全局默认」（SOURCE_BADGE=global）',
    'B: 清除后 session.getModelTiers 生效表 = config.getModelTiers 全局默认表（ROWS_MATCH_GLOBAL）',
  ],
  notProvable: [
    'composer popover（E18，composer 枝文件面）内的同款链接——wave 合并后由探针枝扩展对拍（见文件头边界说明）',
    '「下一条消息注入段跟随默认表」的 run 侧行为——T3（trunk）已覆盖派发侧，本剧本只断 UI/文件/RPC 面',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, ui, dataDir, repo } = ctx
  const page = await ctx.instance.page()

  // ── 0. 已知状态：全局默认表清空 → 写入已知默认表（供 ROWS_MATCH_GLOBAL 对照）──
  await protocol.call('config.setModelTiers', { tiers: [] }, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
  const globalSet = await protocol.call(
    'config.setModelTiers',
    { tiers: [GLOBAL_TIER] },
    { replyType: 'config.modelTiers', timeoutMs: 60_000 },
  )
  ev.assert('B: 全局默认表预置一条已知档位', (globalSet.view?.tiers ?? []).some((t) => t.id === GLOBAL_TIER.id), {
    channel: 'B', expected: GLOBAL_TIER.id, actual: JSON.stringify(globalSet.view?.tiers ?? []).slice(0, 120),
  })

  // ── 1. 建会话并经侧栏行激活（协议 session.create 不切 UI 激活——agg 剧本实测 gotcha）──
  const created = await protocol.call('session.create', { cwd: repo, label: SESSION_LABEL }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  ev.assert('B: session.create 返回 sessionId', Boolean(sid), {
    channel: 'B', expected: 'sessionId', actual: String(sid ?? '(none)'),
  })
  if (!sid) throw new Error('session.create 未返回 sessionId')
  const rowSel = `text=${SESSION_LABEL}`
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 3_000 })
  } catch {
    await ui.click('text=默认项目') // 分组折叠时先展开
    await ui.expectVisible(rowSel, { timeoutMs: 5_000 })
  }
  await ui.click(rowSel)
  log(`session activated sid=${sid}`)

  const sessionTiersPath = path.join(dataDir, 'ext-sessions', sid, 'model-tiers.json')

  // ── 2. 打开设置 → modelTiers 分区：无覆盖态断言（负向半边）──
  await ui.click('testid=sidebar-settings')
  await ui.expectVisible('testid=settings-nav-modelTiers', { timeoutMs: 20_000 })
  await ui.click('testid=settings-nav-modelTiers')
  await ui.expectVisible('testid=model-tiers-page', { timeoutMs: 30_000 })
  await ui.expectVisible('testid=model-tiers-session-card', { timeoutMs: 20_000 })
  await ui.expectVisible('testid=model-tiers-source-badge', { timeoutMs: 10_000 })
  const badge0 = await ui.text('testid=model-tiers-source-badge')
  const linkAbsent0 = (await page.locator('[data-testid="model-tiers-reset-override"]').count()) === 0
  ev.assert('A: 无覆盖时徽标「继承全局默认」且恢复链接不在场', badge0.includes('继承全局默认') && linkAbsent0, {
    channel: 'A', expected: '继承全局默认 + 无链接', actual: `badge=${badge0} linkCount=${linkAbsent0 ? 0 : 1}`,
  })

  // ── 3. 写会话覆盖（B 通道协议写侧）→ C：覆盖文件落盘 ──
  const setReply = await protocol.call(
    'session.setModelTiers',
    { sessionId: sid, tiers: [OVERRIDE_TIER] },
    { replyType: 'session.modelTiers', timeoutMs: 60_000 },
  )
  ev.assert('B: 会话覆盖写入后生效表 source=session', setReply.view?.source === 'session' && setReply.view?.status === 'ok', {
    channel: 'B', expected: 'source=session status=ok', actual: `source=${setReply.view?.source} status=${setReply.view?.status}`,
  })
  let overrideFileSeen = fs.existsSync(sessionTiersPath)
  for (let i = 0; i < 40 && !overrideFileSeen; i++) {
    overrideFileSeen = fs.existsSync(sessionTiersPath)
    if (!overrideFileSeen) await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('C: ext-sessions/<sid>/model-tiers.json 落盘', overrideFileSeen, {
    channel: 'C', expected: sessionTiersPath, actual: overrideFileSeen ? '文件在场' : '文件缺席（40×250ms 轮询）',
  })

  // ── 4. 有覆盖态：徽标「本会话覆盖」+ 恢复链接在场（RESET_LINK_WHEN_OVERRIDE）──
  // 覆盖写入发生在弹层打开期间：session.modelTiers 广播 → 状态卡实时翻转（F17 同步链）。
  await ui.expectText('testid=model-tiers-source-badge', '本会话覆盖', { timeoutMs: 20_000 })
  await ui.expectVisible('testid=model-tiers-reset-override', { timeoutMs: 20_000 })
  ev.assert('A: 有覆盖时恢复继承链接在场（RESET_LINK_WHEN_OVERRIDE）', true, {
    channel: 'A', expected: '链接在场 + 徽标本会话覆盖', actual: '均可见',
  })
  log('RESET_LINK_WHEN_OVERRIDE')
  await ev.shot(page, 'b12-override-state')

  // ── 5. 点击恢复继承 → C：覆盖文件消失 + A：徽标回「继承全局默认」 ──
  await ui.click('testid=model-tiers-reset-override')
  let fileGone = !fs.existsSync(sessionTiersPath)
  for (let i = 0; i < 40 && !fileGone; i++) {
    fileGone = !fs.existsSync(sessionTiersPath)
    if (!fileGone) await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('C: 点击后覆盖文件删除（OVERRIDE_FILE_REMOVED）', fileGone, {
    channel: 'C', expected: '文件消失', actual: fileGone ? '已删除' : '文件仍在（40×250ms 轮询）',
  })
  log('OVERRIDE_FILE_REMOVED')
  await ui.expectText('testid=model-tiers-source-badge', '继承全局默认', { timeoutMs: 20_000 })
  const badge1 = await ui.text('testid=model-tiers-source-badge')
  const linkAbsent1 = (await page.locator('[data-testid="model-tiers-reset-override"]').count()) === 0
  ev.assert('A: 徽标回「继承全局默认」且链接退场（SOURCE_BADGE=global）', badge1.includes('继承全局默认') && linkAbsent1, {
    channel: 'A', expected: '继承全局默认 + 无链接', actual: `badge=${badge1} linkCount=${linkAbsent1 ? 0 : 1}`,
  })
  log('SOURCE_BADGE=global')
  await ev.shot(page, 'b12-after-reset')

  // ── 6. B：生效表 = 全局默认表（ROWS_MATCH_GLOBAL）──
  const sessionView = await protocol.call('session.getModelTiers', { sessionId: sid }, { replyType: 'session.modelTiers', timeoutMs: 60_000 })
  const globalView = await protocol.call('config.getModelTiers', {}, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
  const rowsMatch =
    sessionView.view?.source === 'global'
    && JSON.stringify(sessionView.view?.tiers ?? null) === JSON.stringify(globalView.view?.tiers ?? null)
  ev.assert('B: 清除后生效表 = 全局默认表（ROWS_MATCH_GLOBAL）', rowsMatch, {
    channel: 'B',
    expected: `source=global tiers=${JSON.stringify(globalView.view?.tiers ?? []).slice(0, 120)}`,
    actual: `source=${sessionView.view?.source} tiers=${JSON.stringify(sessionView.view?.tiers ?? []).slice(0, 120)}`,
  })
  log('ROWS_MATCH_GLOBAL')

  // ── 7. 复位自律：全局默认表恢复为空（已知风险 5；会话覆盖已被步骤 5 删除，幂等兜底再清一次）──
  await protocol.call('session.clearModelTiers', { sessionId: sid }, { replyType: 'session.modelTiers', timeoutMs: 60_000 }).catch(() => undefined)
  const reset = await protocol.call('config.setModelTiers', { tiers: [] }, { replyType: 'config.modelTiers', timeoutMs: 60_000 })
  ev.assert('B: 收尾复位——全局默认表恢复为空', (reset.view?.tiers ?? []).length === 0, {
    channel: 'B', expected: '0 tiers', actual: `${(reset.view?.tiers ?? []).length} tiers`,
  })

  return { uncovered: [] }
}
