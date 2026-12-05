/**
 * mobile-pending-sync —— 待处理同源（spec §11.3）：聊天待回答条 / 会话行状态 pill「待回答」
 * 同帧出现与归零（mobile-v3 P0 枝 4 pending-entries，acceptance T3）。
 *
 * 同源机制（design G11）：待回答条（App.vue 读活跃分区队首）与会话行 pill（sessions-runtime
 * mobileRowStatusOf——已订阅经 deriveSessionStatus(hasBlockingOverlay)、未订阅并入同一注入
 * 读口）消费同一在场 pending 分区；请求终结（取消 null / 作答提交 / abort）后同一状态帧内
 * 条与 pill 一起消失。pill 文案 = locale `mobile.sessionList.status.waiting`（枝 4 改词「待回答」）。
 *
 * 场景流（acceptance T3 ①–⑦）：
 *   ① S1 聊天页 ask 到达 → 待回答条可见 + form Sheet 自动弹（同一 evaluate 读齐）；
 *   ② model Sheet 开着时新 ask 到达 → 不顶掉（仍 model、不弹 form、条在场）→ 关 model 后
 *      无二次自动弹 → 点条重开（条为入口）；
 *   ③ Esc 关闭 ≠ 取消（条保留、协议挂起表仍含 requestId、Composer 互斥隐藏）→ 点条重开同题；
 *   ④ 取消回传 null → 条与 pill 同帧归零（列表页首读行状态不含「待回答」）+ 协议挂起表清零
 *      + history 工具结果 details.cancelled===true + 回合继续收尾；
 *   ⑤ 已订阅会话 pill 同帧出现（列表页首读含「待回答」）→ 点入作答提交 → 三事实同帧
 *      （Sheet 关 ∧ 条消失 ∧ 流内「已提交回答」）→ pill 首读归零 + 挂起表有→空；
 *   ⑥ 不在聊天页到达（S2 停列表页）：行 pill 首读「待回答」→ 点入（分区切换沿）form Sheet
 *      自动弹 → 作答 → pill 首读归零；
 *   ⑦ 多会话并发待办互不影响：A、B 两行同帧「待回答」且同在进行中组 → 答 A 后 A 行清
 *      B 行仍在（同一 evaluate）→ 进入 B 出 B 的条（聊天页按活跃分区出条）。
 *
 * 同帧证据纪律：到达 / 归零一律「锚点可见即读」的首次读取（不 pollFor 等待其变化），
 * 同一 page.evaluate 内读齐该步全部事实。
 */
import {
  backToList,
  closeShell,
  openConnectedShell,
  openSessionByRow,
  pollFor,
} from './lib/mobile-drive.mjs'

const QUESTION_1 = 'P0-T3 首题：选哪个数据库？'
const QUESTION_2 = 'P0-T3 第二题：启用哪些观测特性？'
const QUESTION_3 = 'P0-T3 第三题：还需要继续吗？'

/** 每 session 各自 spawn pi、各自从文件头消费（同 session 单队列）；S1 六轮、其余各两轮。 */
const RESPONSES = [
  {
    toolCalls: [{
      name: 'ask_user',
      args: {
        questions: [{ header: 'DB', question: QUESTION_1, options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }],
      },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T3-A 回合收尾（CANCEL-DONE）。', stopReason: 'stop' },
  {
    toolCalls: [{
      name: 'ask_user',
      args: {
        questions: [{ header: '观测', question: QUESTION_2, options: [{ label: '日志' }, { label: '指标' }] }],
      },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T3-B 回合收尾（CANCEL2-DONE）。', stopReason: 'stop' },
  {
    toolCalls: [{
      name: 'ask_user',
      args: {
        questions: [{ header: '确认', question: QUESTION_3, options: [{ label: '继续' }, { label: '结束' }] }],
      },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T3-C 回合收尾（SUBMIT-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-pending-sync',
  priority: 'P0',
  title: '待处理同源：待回答条 / 会话行 pill「待回答」同帧出现与归零 + 不顶掉 + 关闭≠取消 + 取消 null 协议取证 + 多会话隔离（§11.3 / design G11）',
  covers: ['mobile.pending.sync', 'interaction.askuser'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 420,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    'A：S1 聊天页 ask 到达 → chat-ask-bar 可见且 form Sheet 自动弹（同一 evaluate：恰一份 open sheet-content + form-sheet-form-section）→ 取消终结（回合阻塞解除，第二回合前置）',
    'A：model Sheet 在场时新回合 ask（第二回合）到达不顶掉——单读恰一份 open sheet-content（内含 model-sheet-close）∧ 无 form-sheet-form-section ∧ 条可见；关 model 后单读 0 份 open sheet（同一事件不二次自动弹）；点条重开',
    'A：Esc 关闭 ≠ 取消——单读 0 份 open sheet ∧ 条仍在 ∧ Composer 互斥隐藏；B：挂起表仍含该 requestId；点条重开同题（form-sheet-form-title 与首次相同）',
    'A：取消回传 null → 条与 pill 同帧归零（单读 Sheet 关 ∧ 条消失；列表页首读行 status 文本与 dot aria-label 均不含「待回答」）；B：挂起表清零 + history 工具结果 details.cancelled===true + 回合收尾',
    'A：已订阅会话 pill 同帧出现（列表页首读 status + dot aria 同含「待回答」）→ 点入作答提交 → 三事实同帧单读（Sheet 关 ∧ 条消失 ∧ 流内「已提交回答」）→ pill 首读归零；B：挂起表有→空',
    'A：S2 停列表页时 ask 到达 → 行 pill 首读「待回答」→ 点入（分区切换沿）form Sheet 自动弹 → 作答 → 首读归零；B：挂起表清零',
    'A：A、B 两行首读均「待回答」且同在 sessions-group-active；答 A 后单读 A 行清 B 行仍「待回答」；进入 B 出 B 的条（聊天页按活跃分区出条）；B：getPendingRequests(A)=1 ∧ (B)=1 → 答 B 后清零',
  ],
  notProvable: [
    '未打开过的会话其待处理在行上不可见（runtime ui_request 帧经 messageBus.publish(sid) 定向推送、reconcileNow 只迭代在场分区——A79 现状边界，design 显式不做，可达形态 = 本剧本先进入再返回的会话）',
    'permission 源的 pill 同帧（权限请求协议性无 sessionId、归属活跃会话——由 T3b ②③④ 承接）',
    '⑤ 重进同会话的 form Sheet 自动弹（auto-open watch 以 pendingFormRequest 值变化为沿，同会话往返值不变无沿）——重开走条点击通路（与 ③ 同一入口，gotchas 登记）',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, repo } = ctx
  const uncovered = []
  const gotchas = [
    '①→② 过渡：① 的请求先取消终结（回合被 ask_user 阻塞时新消息无法开第二回合），② 的「新回合 ask」是取消后的第二回合——取消的机制断言由 ④ 在第二个请求上重证',
    '⑤ 重进同一会话不重弹 form Sheet：auto-open watch（App.vue pendingFormRequest 值变化沿）在同会话往返间值不变——重开走 chat-ask-bar 点击（条为入口，与 ③ 同一通路）；⑥⑦ 点入异会话（分区切换沿）仍自动弹',
    'A/B 的 faux 队列各自从文件头加载（per-pi-进程单队列），两会话首题同文——A/B 文本判别由行级隔离（答 A 后 A 行清 B 行仍在）与协议层（getPendingRequests 各 1）承担，form 标题断言只证「进入的是该会话自己的分区表单」',
    '行 pill 首读语义：pollFor 只等 screen-sessions 锚点可见，行状态在该锚点出现后的第一次 evaluate 内读取（不 poll 行文本变化）——证派生是响应式的、不靠二次轮询补算',
  ]

  const opened = await openConnectedShell(ctx)
  const shell = opened.shell
  const rowStatusOf = (sid) =>
    shell.page
      .locator(`[data-testid="session-row-${sid}"]`)
      .evaluate((el) => ({
        statusText: el.querySelector('[data-testid="session-row-status"]')?.textContent ?? null,
        dotAria: el.querySelector('[data-testid="session-row-status-dot"]')?.getAttribute('aria-label') ?? null,
        groupId: el.closest('section[data-testid]')?.getAttribute('data-testid') ?? null,
      }))
      .catch(() => null)
  const sheetFacts = () =>
    shell.page.evaluate(() => ({
      openSheets: document.querySelectorAll('[data-testid="sheet-content"][data-state="open"]').length,
      formSection: document.querySelectorAll('[data-testid="form-sheet-form-section"]').length,
      modelSheet: document.querySelectorAll('[data-testid="model-sheet-close"]').length,
      askBars: document.querySelectorAll('[data-testid="chat-ask-bar"]').length,
      composer: document.querySelectorAll('[data-testid="mobile-composer"]').length,
    })).catch(() => null)

  try {
    ev.assert('A: 移动壳已连接并落会话列表', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }

    // ── 装配：S1（①–⑤ 主载体）、S2（⑥，先进入一次再返回——订阅与分区保留）──
    // 两会话先建齐再轮流进入/返回：行点击只能在列表页发生，装配顺序 = S1 进 → 返回 →
    // S2 进 → 返回 → S1 重进（① 起点；S1「先打开过并返回列表」形态同时就位）。
    const created1 = await protocol.call('session.create', { cwd: repo, label: 'T3-S1-主载体' }, { timeoutMs: 120_000 })
    const sid1 = created1.session?.id
    if (!sid1) throw new Error('session.create 未返回 S1 sessionId')
    await protocol.subscribe(sid1)
    const created2 = await protocol.call('session.create', { cwd: repo, label: 'T3-S2-列表页到达' }, { timeoutMs: 120_000 })
    const sid2 = created2.session?.id
    if (!sid2) throw new Error('session.create 未返回 S2 sessionId')
    await protocol.subscribe(sid2)
    const entered1 = await enterSession(shell, sid1)
    const back1 = entered1 ? await backToList(shell.page) : false
    const entered2 = await enterSession(shell, sid2)
    const back2 = entered2 ? await backToList(shell.page) : false
    ev.assert('A: 装配序：S1 进/返 + S2 进/返（订阅与在场分区保留——⑥ 行 pill 的可达形态前提）', entered1 && back1 && entered2 && back2, {
      channel: 'A', expected: '两会话各一轮进入/返回', actual: `S1=${entered1}/${back1} S2=${entered2}/${back2}`,
    })
    const reentered1 = await enterSession(shell, sid1)
    ev.assert('A: S1 重进聊天页（① 的活跃分区载体）', reentered1, {
      channel: 'A', expected: 'chat-screen 可见', actual: reentered1 ? '在' : '30s 未现',
    })
    if (!reentered1) {
      uncovered.push('后续断言未驱动：S1 未切入聊天页')
      return { uncovered, gotchas }
    }

    // ── ① ask 到达：条 + form Sheet 自动弹（同一 evaluate 读齐）──
    let since = protocol.events.length
    await protocol.send(sid1, '先问第一个问题')
    const bar1 = await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 60_000 })
    const facts1 = bar1 ? await sheetFacts() : null
    ev.assert('A: ① ask 到达 → 待回答条可见且 form Sheet 自动弹（同一 evaluate：恰一份 open sheet-content + form 节在场）', facts1?.openSheets === 1 && facts1?.formSection === 1 && facts1?.askBars === 1, {
      channel: 'A', expected: 'openSheets=1 ∧ formSection=1 ∧ askBars=1', actual: JSON.stringify(facts1 ?? { bar1 }),
    })
    if (facts1?.openSheets !== 1) {
      uncovered.push('① 未达成：form Sheet 未自动弹（后续 ②③④ 依赖该前提）')
      return { uncovered, gotchas }
    }

    // ── ①→② 过渡：① 的请求取消终结（回合被 ask_user 阻塞时新消息无法开第二回合）──
    await clickTestid(shell, 'form-sheet-form-cancel')
    const factsT = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 && f.askBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ①→② 过渡：取消终结后同帧收层（Sheet 关 ∧ 条消失）', factsT !== null, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=0', actual: JSON.stringify(factsT),
    })
    await protocol.waitTurnEnd(sid1, { since, timeoutMs: 180_000 }).catch(() => null)

    // ── ② 有 Sheet 不顶掉 + 同一事件只开一次 ──
    await clickTestid(shell, 'chat-model-chip')
    const modelOpen = await pollVisible(shell, 'model-sheet-close', { timeoutMs: 10_000 })
    ev.assert('A: ② model Sheet 打开并保持（不顶掉断言的占用前提）', modelOpen, {
      channel: 'A', expected: 'model-sheet-close 可见', actual: modelOpen ? '可见' : '10s 未现',
    })
    if (!modelOpen) {
      uncovered.push('② 未驱动：model Sheet 未打开')
      return { uncovered, gotchas }
    }
    since = protocol.events.length
    await protocol.send(sid1, '趁 Sheet 开着再问一个')
    const bar2 = await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 60_000 })
    const facts2 = bar2 ? await sheetFacts() : null
    ev.assert('A: ② 新 ask 到达不顶掉（单读：恰一份 open sheet-content 且内含 model-sheet-close ∧ 无 form 节 ∧ 条可见）', facts2?.openSheets === 1 && facts2?.modelSheet === 1 && facts2?.formSection === 0 && facts2?.askBars === 1, {
      channel: 'A', expected: 'openSheets=1(model) ∧ formSection=0 ∧ askBars=1', actual: JSON.stringify(facts2 ?? { bar2 }),
    })
    await clickTestid(shell, 'model-sheet-close')
    const modelGone = await pollFor(async () => (await shell.page.locator('[data-testid="model-sheet-close"]').count()) === 0, { timeoutMs: 10_000 })
    const facts2b = modelGone ? await sheetFacts() : null
    ev.assert('A: ② 关 model 后单读 0 份 open sheet（同一事件不二次自动弹）', facts2b?.openSheets === 0 && facts2b?.formSection === 0, {
      channel: 'A', expected: 'openSheets=0 ∧ formSection=0', actual: JSON.stringify(facts2b ?? { modelGone }),
    })
    await clickTestid(shell, 'chat-ask-bar')
    const reopen2 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 10_000 })
    ev.assert('A: ② 条为入口——点条重开 form 节', reopen2, {
      channel: 'A', expected: 'form-sheet-form-section 可见', actual: reopen2 ? '可见' : '10s 未现',
    })

    // ── ③ 关闭 ≠ 取消 ──
    await shell.page.keyboard.press('Escape')
    const facts3 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 ? f : null
    }, { timeoutMs: 10_000 })
    ev.assert('A: ③ Esc 关闭后单读：Sheet 关 ∧ 条仍在 ∧ Composer 互斥隐藏（请求仍在 → formPending）', facts3?.askBars === 1 && facts3?.composer === 0, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=1 ∧ composer=0', actual: JSON.stringify(facts3),
    })
    const pending3 = await protocol.call('extension.getPendingRequests', { sessionId: sid1 }, { timeoutMs: 30_000 })
    const count3 = countPending(pending3)
    ev.assert('B: ③ 协议挂起表仍含该 requestId（关闭 ≠ 取消）', count3 === 1, {
      channel: 'B', expected: 'getPendingRequests=1', actual: `count=${count3}`,
    })
    await clickTestid(shell, 'chat-ask-bar')
    const reopen3 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 10_000 })
    const title3 = reopen3 ? await shell.page.locator('[data-testid="form-sheet-form-title"]').first().innerText().catch(() => '') : ''
    ev.assert('A: ③ 点条重开同题（form-sheet-form-title 与首次相同）', title3 === QUESTION_2, {
      channel: 'A', expected: QUESTION_2, actual: `title=${title3}`,
    })

    // ── ④ 取消回传 null → 条与 pill 同帧归零 ──
    await clickTestid(shell, 'form-sheet-form-cancel')
    const facts4 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 && f.askBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ④ 取消后单读：Sheet 关 ∧ 条消失（同一状态帧收层）', facts4 !== null, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=0', actual: JSON.stringify(facts4),
    })
    const back4 = await backToList(shell.page)
    const row4 = back4 ? await rowStatusOf(sid1) : null
    ev.assert('A: ④ 列表页首读：行 status 文本与 dot aria-label 均不含「待回答」（同一 evaluate）', row4 !== null && !row4.statusText?.includes('待回答') && !row4.dotAria?.includes('待回答'), {
      channel: 'A', expected: 'status 与 aria 均不含「待回答」', actual: JSON.stringify(row4 ?? { back4 }),
    })
    const cleared4 = await pollFor(async () => {
      const reply = await protocol.call('extension.getPendingRequests', { sessionId: sid1 }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 15_000 })
    ev.assert('B: ④ 挂起表清零（cancel → respond(requestId, null) 终结）', cleared4 === true, {
      channel: 'B', expected: 'getPendingRequests=0', actual: cleared4 ? '0' : '15s 未清',
    })
    const end4 = await protocol.waitTurnEnd(sid1, { since, timeoutMs: 180_000 })
    ev.assert('B: ④ 取消后回合继续收尾（CANCEL-DONE）', end4.type === 'message.complete', {
      channel: 'B', expected: 'message.complete', actual: `${end4.type} stop=${end4.payload?.stopReason ?? ''}`,
    })
    const hist4 = await protocol.history(sid1, { limitTurns: 10 })
    const hist4Text = JSON.stringify(hist4.messages ?? [])
    ev.assert('B: ④ history 工具结果 details.cancelled===true（null 回传的协议事实源）', /"cancelled"\s*:\s*true/.test(hist4Text), {
      channel: 'B', expected: 'cancelled:true', actual: hist4Text.includes('cancelled') ? '含 cancelled 字段' : '无 cancelled 字段',
    })

    // ── ⑤ 已订阅会话 pill 同帧出现与归零（聊天页到达形态）──
    const reenter5 = await enterSession(shell, sid1)
    if (!reenter5) {
      uncovered.push('⑤ 未驱动：S1 未能重新点入聊天页')
      return { uncovered, gotchas }
    }
    since = protocol.events.length
    await protocol.send(sid1, '再问最后一个问题（作答提交载体）')
    const bar5 = await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 60_000 })
    const pending5 = bar5 ? await protocol.call('extension.getPendingRequests', { sessionId: sid1 }, { timeoutMs: 30_000 }).catch(() => null) : null
    ev.assert('B: ⑤ ask 到达时挂起表计数 1（有 → 空对照的前半）', countPending(pending5) === 1, {
      channel: 'B', expected: 'getPendingRequests=1', actual: `count=${countPending(pending5)}`,
    })
    // 到达态 Sheet 开着（①同款自动弹）；回列表需先关（遮罩互斥），关后回到列表页首读 pill
    await shell.page.keyboard.press('Escape')
    const back5 = await backToList(shell.page)
    const row5 = back5 ? await rowStatusOf(sid1) : null
    ev.assert('A: ⑤ 列表页首读：行 status 文本与 dot aria-label 同含「待回答」（同一 evaluate，锚点可见即读）', row5 !== null && row5.statusText?.includes('待回答') === true && row5.dotAria?.includes('待回答') === true, {
      channel: 'A', expected: 'status 与 aria 同含「待回答」', actual: JSON.stringify(row5 ?? { back5 }),
    })
    await clickTestid(shell, `session-row-${sid1}`)
    const chat5 = await pollVisible(shell, 'chat-screen', { timeoutMs: 20_000 })
    const bar5b = chat5 ? await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 10_000 }) : false
    ev.assert('A: ⑤ 重进后条在场（同会话往返无分区切换沿不重弹——重开走条点击通路，gotcha 登记）', bar5b, {
      channel: 'A', expected: 'chat-ask-bar 可见', actual: bar5b ? '可见' : '10s 未现',
    })
    await clickTestid(shell, 'chat-ask-bar')
    const form5 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 10_000 })
    if (form5) {
      // 第三轮 faux 题选项 = 继续/结束（QUESTION_3）；点击后提交门解锁再提交
      await clickTestid(shell, 'form-sheet-option-继续')
      await clickTestid(shell, 'form-sheet-form-submit')
    }
    const notice5 = await pollTextIn(shell, 'mobile-message-stream', '已提交回答', { timeoutMs: 15_000 })
    const facts5 = await sheetFacts()
    ev.assert('A: ⑤ 作答提交三事实同帧单读：Sheet 关 ∧ 条消失 ∧ 流内「已提交回答」', notice5 && facts5?.openSheets === 0 && facts5?.askBars === 0, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=0 ∧ 流含「已提交回答」', actual: `notice=${notice5} facts=${JSON.stringify(facts5)}`,
    })
    const cleared5 = await pollFor(async () => {
      const reply = await protocol.call('extension.getPendingRequests', { sessionId: sid1 }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 15_000 })
    ev.assert('B: ⑤ 挂起表有 → 空（提交后清零）', cleared5 === true, {
      channel: 'B', expected: '1 → 0', actual: cleared5 ? '0' : '15s 未清',
    })
    await waitTurnEndQuiet(protocol, sid1, since)
    const back5b = await backToList(shell.page)
    const row5b = back5b ? await rowStatusOf(sid1) : null
    ev.assert('A: ⑤ 归零首读：行 status 与 dot aria 均不含「待回答」（同一 evaluate）', row5b !== null && !row5b.statusText?.includes('待回答') && !row5b.dotAria?.includes('待回答'), {
      channel: 'A', expected: '均不含「待回答」', actual: JSON.stringify(row5b ?? { back5b }),
    })

    // ── ⑥ 不在聊天页到达（S2 停列表页；分区切换沿自动弹）──
    since = protocol.events.length
    await protocol.send(sid2, 'S2 的列表页到达提问')
    const row6 = await pollFor(async () => {
      const r = await rowStatusOf(sid2)
      return r && r.statusText?.includes('待回答') && r.dotAria?.includes('待回答') ? r : null
    }, { timeoutMs: 60_000 })
    ev.assert('A: ⑥ 壳停列表页时 S2 ask 到达 → 行 pill 首读含「待回答」且 dot aria 同词', row6 !== null, {
      channel: 'A', expected: 'status 与 aria 同含「待回答」', actual: JSON.stringify(row6),
    })
    await clickTestid(shell, `session-row-${sid2}`)
    const chat6 = await pollVisible(shell, 'chat-screen', { timeoutMs: 20_000 })
    const facts6 = chat6 ? await sheetFacts() : null
    ev.assert('A: ⑥ 点入 S2（分区切换沿）form Sheet 自动弹（openSheets=1 ∧ formSection=1）', facts6?.openSheets === 1 && facts6?.formSection === 1, {
      channel: 'A', expected: 'openSheets=1 ∧ formSection=1', actual: JSON.stringify(facts6 ?? { chat6 }),
    })
    if (facts6?.formSection !== 1) {
      uncovered.push('⑥ 后半未驱动：分区切换沿未自动弹 form Sheet')
      return { uncovered, gotchas }
    }
    await clickTestid(shell, 'form-sheet-option-Postgres')
    await clickTestid(shell, 'form-sheet-form-submit')
    const notice6 = await pollTextIn(shell, 'mobile-message-stream', '已提交回答', { timeoutMs: 15_000 })
    await waitTurnEndQuiet(protocol, sid2, since)
    const cleared6 = await pollFor(async () => {
      const reply = await protocol.call('extension.getPendingRequests', { sessionId: sid2 }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 15_000 })
    ev.assert('B: ⑥ S2 挂起表清零', cleared6 === true && notice6, {
      channel: 'B', expected: '0 且流内通知', actual: `cleared=${cleared6} notice=${notice6}`,
    })
    const back6 = await backToList(shell.page)
    const row6b = back6 ? await rowStatusOf(sid2) : null
    ev.assert('A: ⑥ 归零首读：S2 行不含「待回答」（同一 evaluate）', row6b !== null && !row6b.statusText?.includes('待回答') && !row6b.dotAria?.includes('待回答'), {
      channel: 'A', expected: '均不含「待回答」', actual: JSON.stringify(row6b ?? { back6 }),
    })

    // ── ⑦ 多会话并发待办互不影响 + 聊天页分区隔离 ──
    const createdA = await protocol.call('session.create', { cwd: repo, label: 'T3-A' }, { timeoutMs: 120_000 })
    const sidA = createdA.session?.id
    const createdB = await protocol.call('session.create', { cwd: repo, label: 'T3-B' }, { timeoutMs: 120_000 })
    const sidB = createdB.session?.id
    if (!sidA || !sidB) throw new Error('session.create 未返回 A/B sessionId')
    await protocol.subscribe(sidA)
    await protocol.subscribe(sidB)
    const enteredA = await enterSession(shell, sidA)
    const backA = enteredA ? await backToList(shell.page) : false
    const enteredB = await enterSession(shell, sidB)
    const backB = enteredB ? await backToList(shell.page) : false
    ev.assert('A: ⑦ A、B 均先经壳进入过一次再返回列表（在场分区前提）', enteredA && backA && enteredB && backB, {
      channel: 'A', expected: '两会话各一轮进入/返回', actual: `A=${enteredA}/${backA} B=${enteredB}/${backB}`,
    })
    await protocol.send(sidA, 'A 的提问')
    await protocol.send(sidB, 'B 的提问')
    const rows7 = await pollFor(async () => {
      const ra = await rowStatusOf(sidA)
      const rb = await rowStatusOf(sidB)
      return ra && rb && ra.statusText?.includes('待回答') && rb.statusText?.includes('待回答')
        && ra.groupId === 'sessions-group-active' && rb.groupId === 'sessions-group-active'
        ? { ra, rb }
        : null
    }, { timeoutMs: 60_000 })
    ev.assert('A: ⑦ 列表页首读：A、B 两行均「待回答」且同在 sessions-group-active', rows7 !== null, {
      channel: 'A', expected: '两行 status 含「待回答」∧ groupId=sessions-group-active', actual: JSON.stringify(rows7),
    })
    const pendingA = await protocol.call('extension.getPendingRequests', { sessionId: sidA }, { timeoutMs: 30_000 }).catch(() => null)
    const pendingB = await protocol.call('extension.getPendingRequests', { sessionId: sidB }, { timeoutMs: 30_000 }).catch(() => null)
    ev.assert('B: ⑦ 协议层隔离：getPendingRequests(A)=1 ∧ (B)=1', countPending(pendingA) === 1 && countPending(pendingB) === 1, {
      channel: 'B', expected: 'A=1 ∧ B=1', actual: `A=${countPending(pendingA)} B=${countPending(pendingB)}`,
    })
    // B 的 form Sheet 已随到达自动弹（activeSessionId=B 的分区沿）——先关掉再点入 A
    await shell.page.keyboard.press('Escape')
    await clickTestid(shell, `session-row-${sidA}`)
    const chatA = await pollVisible(shell, 'chat-screen', { timeoutMs: 20_000 })
    const factsA = chatA ? await sheetFacts() : null
    const titleA = factsA?.formSection === 1 ? await shell.page.locator('[data-testid="form-sheet-form-title"]').first().innerText().catch(() => '') : ''
    ev.assert('A: ⑦ 进入 A → form Sheet 自动弹且标题为 A 的题目（分区切换沿 + 该会话自己的分区表单）', factsA?.openSheets === 1 && factsA?.formSection === 1 && titleA === QUESTION_1, {
      channel: 'A', expected: `openSheets=1 ∧ formSection=1 ∧ title=${QUESTION_1}`, actual: `facts=${JSON.stringify(factsA)} title=${titleA}`,
    })
    if (factsA?.formSection !== 1) {
      uncovered.push('⑦ 后半未驱动：A 的 form Sheet 未自动弹')
      return { uncovered, gotchas }
    }
    await clickTestid(shell, 'form-sheet-option-Postgres')
    await clickTestid(shell, 'form-sheet-form-submit')
    await pollTextIn(shell, 'mobile-message-stream', '已提交回答', { timeoutMs: 15_000 })
    await waitTurnEndQuiet(protocol, sidA, protocol.events.length)
    const backA2 = await backToList(shell.page)
    const rowA2 = backA2 ? await rowStatusOf(sidA) : null
    const rowB2 = backA2 ? await rowStatusOf(sidB) : null
    ev.assert('A: ⑦ 答 A 后单读：A 行不含「待回答」∧ B 行仍含（同一 evaluate——答一个清两个的反证）', rowA2 !== null && rowB2 !== null && !rowA2.statusText?.includes('待回答') && rowB2.statusText?.includes('待回答') === true, {
      channel: 'A', expected: 'A 清 ∧ B 仍「待回答」（同一 evaluate）', actual: JSON.stringify({ rowA2, rowB2 }),
    })
    await clickTestid(shell, `session-row-${sidB}`)
    const chatB = await pollVisible(shell, 'chat-screen', { timeoutMs: 20_000 })
    const barB = chatB ? await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 10_000 }) : false
    const factsB = barB ? await sheetFacts() : null
    ev.assert('A: ⑦ 进入 B → chat-ask-bar 在场且 form 为 B 的（聊天页按活跃分区出条，A 的待办不在 B 页）', barB && factsB?.formSection === 1, {
      channel: 'A', expected: 'askBars=1 ∧ formSection=1', actual: `bar=${barB} facts=${JSON.stringify(factsB)}`,
    })
    await clickTestid(shell, 'form-sheet-option-Postgres')
    await clickTestid(shell, 'form-sheet-form-submit')
    await pollTextIn(shell, 'mobile-message-stream', '已提交回答', { timeoutMs: 15_000 })
    await waitTurnEndQuiet(protocol, sidB, protocol.events.length)
    const clearedB = await pollFor(async () => {
      const reply = await protocol.call('extension.getPendingRequests', { sessionId: sidB }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 15_000 })
    ev.assert('B: ⑦ 答 B 后挂起表清零', clearedB === true, {
      channel: 'B', expected: '0', actual: clearedB ? '0' : '15s 未清',
    })
  } finally {
    if (shell.pageErrors.length > 0) ev.attach('t3-page-errors', shell.pageErrors.join('\n---\n'))
    await closeShell(shell)
    ev.step({ step: 'mobile.browser.close', channel: 'C', exitCode: 0, stats: {} })
  }

  log('done')
  return { uncovered, gotchas }
}

// ── 局部小工具（mobile-drive 未覆盖的 FormSheet / 行读取读侧）──────────────────

async function enterSession(shell, sid, timeoutMs = 30_000) {
  const rowReady = await pollFor(async () => (await shell.page.locator(`[data-testid="session-row-${sid}"]`).count()) > 0, { timeoutMs })
  if (!rowReady) return false
  return openSessionByRow(shell.page, sid)
}

async function pollVisible(shell, testid, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const visible = await shell.page
      .locator(`[data-testid="${testid}"]`)
      .first()
      .isVisible()
      .catch(() => false)
    if (visible) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function clickTestid(shell, testid, { timeoutMs = 15_000 } = {}) {
  await shell.page.locator(`[data-testid="${testid}"]`).first().click({ timeout: timeoutMs })
}

async function pollTextIn(shell, testid, needle, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = await shell.page
      .locator(`[data-testid="${testid}"]`)
      .innerText()
      .catch(() => '')
    if (text.includes(needle)) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 300))
  }
}

function countPending(reply) {
  const requests = reply?.requests ?? reply?.pending ?? []
  return Array.isArray(requests) ? requests.length : 0
}

/** 提交后回合收尾等待（只消费事件不做断言——收尾断言已在各步 B 行承载或非本步焦点）。 */
async function waitTurnEndQuiet(protocol, sid, since) {
  try {
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
  } catch {
    // 收尾事件缺失由后续 getPendingRequests 清零断言兜底取证
  }
}
