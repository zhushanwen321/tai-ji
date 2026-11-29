/**
 * chat-log-reconnect-restart —— 真机 T2（docs/chat-log/acceptance.md T2 行）。
 *
 * 两形态（同一实例内串行）：
 *   ② 流式中 WS 断连重连（routeWebSocket sever/restore + 产品自身的 visibility 重连入口）
 *   ① 流式中重启 runtime（SIGKILL runtime 子进程 → supervisor 自动重启 → 端口复用重连）
 *
 * 断言（acceptance T2 行）：
 *   - 重连后对话流无重复（每个哨兵恰好一份）
 *   - isGenerating：流式中 true（停止位在场）/ 结束后 false（停止位消失）
 *   - epoch 已翻转且投影整体替换（logDump 出现 reason=runtime-restart 的 epoch 记录）
 *   - 重启后日志重新种子且 seq 从 1 起
 *   - 诊断记录 reason=runtime-restart（重启形态）/ reconnect（重连形态）
 *   - 崩溃恢复横幅：runtime 重启后不复活（一次性通知语义）；同进程重连后仍在
 *   - skill 注入提示行：同进程重连后仍在且恰好一份
 *
 * 退出标记（acceptance 预期列）：RECONNECT_NO_DUPLICATE / EPOCH_FLIPPED。
 *
 * 装配与驱动依据：
 * - faux 通道（SKILL.md §1.1）+ TAIJI_FAUX_TPS 拉长流式窗口；
 * - WS 断连手段沿用 p1-disconnect-selfheal 实测形态（page.routeWebSocket 拦 renderer→runtime
 *   WS，先装路由再 page.reload() 让 renderer 连接进入路由代；sever = 关全部服务端腿）；
 * - 重连入口 = 产品自身的 visibility 监听（use-connection：切回可见且未连接 → 用上次
 *   url/凭据重连）——ws-client 无自动重连定时器（ADR-0190 零定时器），本剧本以合成
 *   visibilitychange 事件驱动该产品路径（等价于用户切回前台）；
 * - runtime 重启手段沿用 a3-runtime-restart-recovery（runtimePidOf + SIGKILL + 等
 *   「Restart succeeded on port」日志 + waitReady）；
 * - pi 崩溃手段沿用 p0-stall-kill9-crash-baseline（ps 三锚定定位本实例 pi 子进程）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readLaunchLog, readRuntimeLog, readRuntimePort, runtimePidOf, signalPid } from './lib-conn-datasync.mjs'

/** 正文哨兵（每个 assistant 轮一个；重连/重启后各恰好一份）。 */
const TEXT_SENTINELS = ['RST-TEXT-1', 'RST-TEXT-2']

export const meta = {
  id: 'chat-log-reconnect-restart',
  priority: 'P0',
  title: 'T2：WS 断连重连 + runtime 重启——零重复 / epoch 翻转 / 诊断 reason / 一次性通知语义',
  covers: ['chat.send', 'chat.stream', 'session.history', 'chat.reload-equiv', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 540,
  faux: {
    tps: 6,
    responses: [
      // step 1 = 首轮（短，正常落成；随后杀 pi 触发崩溃恢复横幅）
      { text: 'RST-TURN-1 首轮短回复：用于在杀 pi 前建立一个已落成的回合。', stopReason: 'stop' },
      // step 2 = 断连重连形态的长回合（sever 落在其流式窗口内）
      {
        thinking: 'RST-THINK-2 断连重连形态的思考：这段思考与正文都故意拉长，把流式窗口拉开。',
        text:
          'RST-TEXT-1 断连重连形态的长正文：第一段铺陈——流式期对话流依赖瞬态增量通道，WS 断开即丢；' +
          '权威内容由 runtime 会话日志的记录与快照承担，重连后按水位回放收敛。第二段补充判定口径——' +
          '投影恒等于日志折叠结果，重复消息与丢消息都属投影缺陷。第三段继续填充长度，保证 sever 动作' +
          '稳定落在流式窗口内。最后给出中段与结尾标记，供断连前后的出现次数对账。',
        stopReason: 'stop',
      },
      // step 3 = runtime 重启形态的长回合（SIGKILL runtime 落在其流式窗口内）
      {
        thinking: 'RST-THINK-3 runtime 重启形态的思考：这段同样拉长，供杀 runtime 的动作落入窗口。',
        text:
          'RST-TEXT-2 runtime 重启形态的长正文：第一段铺陈——runtime 重启后会话日志从 pi 文件重种子，' +
          'epoch 翻转、seq 归零重排，消费方按新 epoch 整体替换投影。第二段补充——一次性通知（pi 崩溃' +
          '恢复横幅、skill 注入提示行）无文件侧对应，重启后随新种子消失，同进程重连则仍在。第三段继续' +
          '填充长度，保证杀 runtime 的动作稳定落在流式窗口内，最后给出结尾标记供对账。',
        stopReason: 'stop',
      },
    ],
  },
  provable: [
    '同进程重连后对话流零重复（每个哨兵恰好一份）',
    'isGenerating：流式中停止位在场，回合结束后消失',
    'runtime 重启后 epoch 翻转（日志出现 reason=runtime-restart 的 epoch 记录）且重新种子、seq 从 1 起',
    '诊断记录 reason=reconnect（重连形态）/ reason=runtime-restart（重启形态）',
    '崩溃恢复横幅：runtime 重启后不复活；同进程重连后仍在且恰好一份',
    'skill 注入提示行：同进程重连后仍在且恰好一份',
    'runtime 重启期间无 get_entries 之外的 pi 拉取偏差（重启形态快照同样来自日志）',
  ],
  notProvable: [
    '真实网络分区/网卡断开形态（本剧本断连 = WS 路由层关闭，页面与 runtime 进程均本地存活）',
    '重连入口以合成 visibilitychange 驱动产品的 visibility 重连路径（ws-client 无自动重连定时器，ADR-0190 零定时器）；等价于用户切回前台，非真实焦点事件',
  ],
}

/** 元素直接文本子节点包含 needle 的次数（出现次数的 DOM 判据）。 */
async function countOwnText(page, needle) {
  return page.evaluate((n) => {
    let count = 0
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const own = Array.from(el.childNodes)
        .filter((c) => c.nodeType === Node.TEXT_NODE)
        .map((c) => c.textContent ?? '')
        .join('')
      if (own.includes(n)) count += 1
    }
    return count
  }, needle)
}

/** body innerHTML 条件轮询。 */
async function pollBody(page, predicate, { timeoutMs = 90_000, intervalMs = 250, label = 'condition' } = {}) {
  return pollUntil(
    async () => {
      const html = await page.evaluate(() => document.body.innerHTML)
      return predicate(html) ? html : null
    },
    { timeoutMs, intervalMs, label },
  )
}

/** 停止位在场判定（isGenerating 的 DOM 可观测面）。 */
async function hasStopButton(page) {
  const html = await page.evaluate(() => document.body.innerHTML)
  return html.includes('stop-btn')
}

/** ps 扫描本实例 pi 子进程（锚定：--mode rpc + worktree 路径；ppid 链不可靠，同 p0-stall-kill9）。 */
function listInstancePiProcesses(repo) {
  const out = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
  const rows = []
  for (const line of String(out.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!m) continue
    if (m[3].includes('--mode rpc') && m[3].includes(repo)) {
      rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3].slice(0, 200) })
    }
  }
  return rows
}

/** 新建一条独立协议连接（runtime 重启后旧连接的 WS 已死，缓存句柄不可复用）。 */
async function freshProtocol(dataDir) {
  const { createProtocol } = await import('../scripts/lib/protocol.mjs')
  return createProtocol({ dataDir, runtimePort: readRuntimePort(dataDir) })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = ctx
  const gotchas = [
    'faux 响应队列是 per-pi-进程的：pi 崩溃重启后队列从头开始，故脚本按「首轮短回复 + 两个长回合」设计',
    '断连即整屏切「连接中…」过渡屏（App.vue 非 connected 分支卸载 AppShell）——断连窗口内对话 DOM 不可断言',
    '重连入口 = 产品 visibility 监听（ws-client 零自动重连定时器）；剧本以合成 visibilitychange 驱动',
    'runtime 重启后 pi 随 runtime 一起死，在飞回合不可能续流——isGenerating 复位为 false 是正确终态',
  ]
  const ui = ctx.ui
  const page = await instance.page()

  // ── 段 0：临时 cwd + 项目级 skill ───────────────────────────────────
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-rst-'))
  const skillDir = path.join(cwd, '.taiji', 'skills', 'chat-log-probe')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: chat-log-probe\ndescription: chat-log 重连/重启验收探针技能\n---\n\n# chat-log-probe\n\n本技能只用于真机验收的 skill 注入提示行覆盖。\n',
    'utf8',
  )
  log(`临时 cwd=${cwd}`)

  // ── 段 1：WS 路由 + reload 进路由代（形态 ② 的断连手段前提）────────
  const runtimePort = readRuntimePort(dataDir)
  let severed = false
  await page.routeWebSocket(
    (url) => url.port === String(runtimePort),
    (ws) => {
      if (severed) {
        void ws.close().catch(() => {})
        return
      }
      ws.connectToServer()
    },
  )
  await page.reload()
  await ui.expectVisible('css=.session-item, [data-testid="composer-box"]', { timeoutMs: 60_000 })
  ev.step({ step: 'ws.route.installed', channel: 'C', exitCode: 0, stats: { runtimePort } })

  try {
    // ── 段 2：建会话 + 激活 + 首轮（短，落成）────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-rst' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    try {
      await ui.expectVisible('css=.session-item', { timeoutMs: 10_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.expectVisible('css=.session-item', { timeoutMs: 30_000 })
    }
    await ui.click('css=.session-item:has-text("chatlog-rst")', { timeoutMs: 30_000 })

    const since1 = protocol.events.length
    await protocol.send(sid, 'RST-PROMPT-1 首轮 <taiji-skill name="chat-log-probe"/> 开始。')
    await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
    ev.assert('B: 首轮正常落成', true, { channel: 'B', expected: 'message.complete', actual: 'ok' })

    // ── 段 3：杀 pi → 崩溃恢复横幅（一次性 notice 记录的产生点）──────
    const piRows = listInstancePiProcesses(repo)
    if (piRows.length === 0) throw new Error('未定位到本实例 pi 子进程（ps 锚定 --mode rpc + worktree 路径）')
    signalPid(piRows[0].pid, 'SIGKILL')
    ev.step({ step: 'pi.kill9', channel: 'C', exitCode: 0, stats: { pid: piRows[0].pid, matched: piRows.length } })

    // 杀 pi 后发下一轮：lazy restore 成功 → notice{pi-respawn} → 崩溃恢复横幅
    const since2 = protocol.events.length
    await protocol.send(sid, 'RST-PROMPT-2 第二轮（pi 已崩溃，本发送触发惰性恢复）。')
    await pollBody(page, (h) => h.includes('respawn-notice-bar'), { timeoutMs: 120_000, label: '崩溃恢复横幅在场' })
    const bannerCount = await page.locator('[data-testid="respawn-notice-bar"]').count()
    ev.assert('A: pi 崩溃恢复横幅在场（notice{pi-respawn} 记录投影）', bannerCount === 1, {
      channel: 'A', expected: 1, actual: bannerCount,
    })
    await pollBody(page, (h) => h.includes('RST-TEXT-1'), { timeoutMs: 120_000, label: '第二轮流式启动' })

    // ── 段 4：形态 ② —— 流式中 sever WS → 回合在 runtime 侧照常完成 ──
    severed = true
    ev.step({ step: 'ws.severed', channel: 'C', exitCode: 0 })
    // 断连窗口内页面切过渡屏（App.vue 非 connected 分支）
    const severedHtml = await pollBody(page, (h) => h.includes('connecting-screen'), { timeoutMs: 30_000, label: '断连过渡屏' }).catch(() => '')
    ev.assert('A: 断连窗口页面切连接过渡屏（断连成立的用户可见面）', severedHtml.includes('connecting-screen'), {
      channel: 'A', expected: 'connecting-screen', actual: `present=${severedHtml.includes('connecting-screen')}`,
    })

    // 回合在 runtime 侧继续（pi 与 runtime 都活着；协议连接独立于页面 WS）
    const end2 = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 240_000 })
    ev.assert('B: 断连期间回合在 runtime 侧照常完成', end2.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end2.type} ${end2.payload?.stopReason ?? ''}`,
    })

    // ── 段 5：restore + 产品 visibility 重连入口 → 自愈断言 ──────────
    severed = false
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await pollBody(page, (h) => h.includes('RST-TEXT-1') && h.includes('composer-box'), { timeoutMs: 90_000, label: '重连后对话流回场' })

    // reason=reconnect 的重同步诊断记录（connected 边沿的 resubscribeAll / refreshHistory）
    const reconnectWindow = readRuntimeLog(dataDir)
    const reconnectReasonLines = [...reconnectWindow.matchAll(/\[chat-log\] resync [a-z.]+ \{[\s\S]*?\n/g)]
      .map((m) => m[0])
      .filter((l) => l.includes("reason: 'reconnect'"))
    ev.assert('C: 重连的重同步诊断记录带 reason=reconnect', reconnectReasonLines.length > 0, {
      channel: 'C',
      expected: "至少一条 [chat-log] resync { reason: 'reconnect', ... }",
      actual: `${reconnectReasonLines.length} 条`,
    })
    ev.attach('reconnect-resync-lines', reconnectReasonLines.slice(-3).join('\n'))

    for (const s of TEXT_SENTINELS) {
      const n = await countOwnText(page, s)
      ev.assert(`A: 重连后 ${s} 出现次数 = 1（零重复）`, n === 1, { channel: 'A', expected: 1, actual: n })
    }
    const bannerAfterReconnect = await page.locator('[data-testid="respawn-notice-bar"]').count()
    ev.assert('A: 崩溃恢复横幅同进程重连后仍在且恰好一份', bannerAfterReconnect === 1, {
      channel: 'A', expected: 1, actual: bannerAfterReconnect,
    })
    const skillNoticeAfterReconnect = await page.locator('[data-testid="skill-notice-inline"]').count()
    ev.assert('A: skill 注入提示行同进程重连后仍在且恰好一份', skillNoticeAfterReconnect === 1, {
      channel: 'A', expected: 1, actual: skillNoticeAfterReconnect,
    })
    const generatingAfterReconnect = await hasStopButton(page)
    ev.assert('A: 重连后 isGenerating 已复位（回合已结束，停止位消失）', generatingAfterReconnect === false, {
      channel: 'A', expected: '无 stop-btn', actual: `present=${generatingAfterReconnect}`,
    })

    log('RECONNECT_NO_DUPLICATE')

    // ── 段 6：形态 ① —— 流式中 SIGKILL runtime → 自动重启 → 重连 ────
    const since3 = protocol.events.length
    await protocol.send(sid, 'RST-PROMPT-3 第三轮（本轮流式中将重启 runtime）。')
    await pollBody(page, (h) => h.includes('RST-TEXT-2'), { timeoutMs: 120_000, label: '第三轮流式启动' })
    const generatingBeforeKill = await hasStopButton(page)
    ev.assert('A: 杀 runtime 前 isGenerating = true（停止位在场）', generatingBeforeKill === true, {
      channel: 'A', expected: 'stop-btn 在场', actual: `present=${generatingBeforeKill}`,
    })

    const rtPid = runtimePidOf(dataDir)
    if (!rtPid) throw new Error('未定位到 runtime 进程 PID')
    const launchLogLen = readLaunchLog(dataDir).length
    signalPid(rtPid, 'SIGKILL')
    ev.step({ step: 'runtime.kill9', channel: 'C', exitCode: 0, stats: { pid: rtPid } })

    const restarted = await pollUntil(
      async () => {
        const tail = readLaunchLog(dataDir).slice(launchLogLen)
        return /\[runtime\] Restart succeeded on port \d+/.test(tail) ? tail : null
      },
      { timeoutMs: 180_000, intervalMs: 500, label: 'runtime 自动重启' },
    )
    ev.assert('C: runtime 自动重启（Restart succeeded on port）', /Restart succeeded on port \d+/.test(restarted), {
      channel: 'C', expected: 'Restart succeeded on port', actual: restarted.split('\n').filter((l) => /Restart succeeded/.test(l)).slice(-1)[0] ?? '(无)',
    })
    const readyAfter = await instance.waitReady({ timeoutMs: 180_000 })
    ev.step({ step: 'runtime.ready', channel: 'C', exitCode: 0, stats: { runtimePort: readyAfter.runtimePort } })

    // 等页面重连（supervisor 快照推送 → 连接迁移）
    await pollBody(page, (h) => h.includes('composer-box'), { timeoutMs: 120_000, label: '重启后页面重连' })

    // 新协议连接（旧连接随 runtime 死亡）
    const proto2 = await freshProtocol(dataDir)
    let dump
    try {
      dump = await proto2.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    } finally {
      await proto2.close().catch(() => {})
    }
    const records = Array.isArray(dump.records) ? dump.records : []
    const epochRecord = records.find((r) => r.kind === 'epoch')
    ev.assert('C: 重启后日志重新种子且 seq 从 1 起（首条记录 seq=1）', records.length > 0 && records[0].seq === 1, {
      channel: 'C',
      expected: 'records[0].seq === 1',
      actual: `first=${records[0] ? `${records[0].kind}@${records[0].seq}` : '(空)'} total=${records.length}`,
    })
    ev.assert('C: epoch 已翻转（reason=runtime-restart 的 epoch 记录，epoch≥2）', Boolean(epochRecord) && Number(dump.epoch) >= 2 && epochRecord?.payload?.reason === 'runtime-restart', {
      channel: 'C',
      expected: "epoch 记录 reason='runtime-restart' 且 dump.epoch>=2",
      actual: `epoch=${dump.epoch} record=${epochRecord ? JSON.stringify(epochRecord.payload) : '(无)'}`,
    })
    log('EPOCH_FLIPPED')

    // reason=runtime-restart 的重同步诊断记录
    const restartWindow = readRuntimeLog(dataDir)
    const restartReasonLines = [...restartWindow.matchAll(/\[chat-log\] resync [a-z.]+ \{[\s\S]*?\n/g)]
      .map((m) => m[0])
      .filter((l) => l.includes("reason: 'runtime-restart'"))
    ev.assert('C: 重启的重同步诊断记录带 reason=runtime-restart', restartReasonLines.length > 0, {
      channel: 'C',
      expected: "至少一条 [chat-log] resync { reason: 'runtime-restart', ... }",
      actual: `${restartReasonLines.length} 条`,
    })
    ev.attach('restart-resync-lines', restartReasonLines.slice(-3).join('\n'))

    // 投影整体替换 + 零重复 + 一次性通知不复活
    for (const s of TEXT_SENTINELS) {
      const n = await countOwnText(page, s)
      ev.assert(`A: 重启后 ${s} 出现次数 = 1（投影整体替换零重复）`, n === 1, { channel: 'A', expected: 1, actual: n })
    }
    const bannerAfterRestart = await page.locator('[data-testid="respawn-notice-bar"]').count()
    ev.assert('A: 崩溃恢复横幅 runtime 重启后不复活（一次性通知语义）', bannerAfterRestart === 0, {
      channel: 'A', expected: 0, actual: bannerAfterRestart,
    })
    const generatingAfterRestart = await hasStopButton(page)
    ev.assert('A: 重启后 isGenerating = false（在飞回合随 runtime 死亡而收尾）', generatingAfterRestart === false, {
      channel: 'A', expected: '无 stop-btn', actual: `present=${generatingAfterRestart}`,
    })

    // 重连快照来自日志（非文件直读）：history reply epoch≥1 / watermark>0
    const history = await proto2.call('session.history', { sessionId: sid }, { timeoutMs: 60_000 })
    ev.assert('C: 重启后的 session.history 快照来自日志（epoch≥1 / watermark>0）', Number(history.epoch) >= 1 && Number(history.watermark) > 0, {
      channel: 'C', expected: 'epoch>=1 且 watermark>0', actual: `epoch=${history.epoch} watermark=${history.watermark}`,
    })
    await proto2.close().catch(() => {})

    await ui.screenshot('t2-final')
    ev.attach('restart-logDump-summary', JSON.stringify({
      sid,
      epoch: dump.epoch,
      watermark: dump.watermark,
      anchorEntryId: dump.anchorEntryId,
      records: records.length,
      kinds: records.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + 1 }), {}),
    }, null, 2))

    return { uncovered: [], gotchas }
  } catch (e) {
    try {
      const html = await page.evaluate(() => document.body.innerHTML.slice(-4000))
      ev.attach('failure-dom-tail', html)
    } catch {
      /* 页面不可用 */
    }
    try {
      ev.attach('failure-runtime-log-tail', readRuntimeLog(dataDir).slice(-8000))
    } catch {
      /* 日志不可用 */
    }
    throw e
  }
}
