/**
 * mobile-disconnect-reconnect —— 移动壳断线与重连预算（remote-use-mobile-v2 §8.2 场景 V10；
 * A10；session-summary-channel T15 扩展段：R0 offline / R2 1006 / R3 1008）。
 *
 * 五段结构（close code 分流为主线）：
 *   R0 offline→online（context.setOffline 网络仿真，探测先行分流断言链）；
 *   第一段 SIGTERM 优雅关停（close 1001）→ 断线条 restarting 文案 → 视图/草稿/滚动不卸载
 *     → supervisor 自动重启 → 列表/历史收敛；
 *   R2 SIGKILL 异常死亡（close 1006，无优雅 close 帧）→ 断线条 reconnecting 文案 →
 *     崩溃重启恢复（与第一段对照成 close code 分流双证）；
 *   R3 token 轮换（auth 拒绝 close 1008）→ failed/token-input 双落点事实分支 →
 *     shell-failed-retry 点击恢复或手输凭据恢复（真实用户路径：桌面端重新扫码）；
 *   第二段 预算耗尽：连杀耗尽 supervisor 重启配额 → 服务不再回来 → 壳重连预算 60s
 *     耗尽 → failed 进连接页 + 可行动指引。
 *
 * 断线模拟形态（机制说明，非产品行为）：runtime 进程以 SIGTERM/SIGKILL 精确杀死（PID 取
 * <dataDir>/runtime-instance.json——runtime 自登记契约，shared/runtime-instance.ts）。
 * Electron main 的 runtime-supervisor 有崩溃自动重启（restart-policy 退避 1-16s，
 * MAX_RESTARTS=5），重启走 findAvailablePort（端口段起点探测，旧端口已释放 → 复得同
 * 端口）→ 移动壳 ws-client 自动重连成功。SIGTERM 走 graceful shutdown 链 →
 * connection-manager.stop() 对全部存量连接 close(1001,'Server shutting down')；SIGKILL
 * 无优雅链 → Chromium abnormal closure（close 1006）——杀法差异即 close code 分流变量。
 *
 * 预算耗尽段：ws-client 重连总时长上限 60s 为模块硬编码常量（packages/core/src/
 * transport/ws-client.ts MAX_RECONNECT_DURATION_MS = 60_000，无 env 覆盖点——已核实），
 * 无法缩短。为制造「服务长期不在」，连杀 runtime 耗尽 supervisor 重启配额
 * （MAX_RESTARTS=5，前面段落已消耗部分配额，连杀至「无新实例登记」即 break）：配额尽后
 * 死亡不再重启，壳侧重连预算 60s 耗尽 → failed 终态。全程产品机制（占端口方案在 macOS
 * 原理性不可行已实测弃用：SO_REUSEADDR 双方重叠 bind 合法、连接归后绑者）。
 *
 * 断言（§8.2 V10 + T15 扩展，逐条对应）：
 *   ① close code 分流文案三态：1001→restarting「服务重启中」/ 1006→reconnecting「连接已断
 *      开，正在重连」/ 1008→failed 页「主机已关闭远程访问或凭据失效」（或凭据重摄先行落
 *      token-input——真机事实分支如实断言，failed 分支单测背书）；
 *   ② 断线期间视图不卸载（chat-screen 保持）+ 草稿保留 + 滚动位置保持；
 *   ③ 恢复收敛：断线条消失 + 会话列表回到（runtime 重启后 config.sessions 重扫）
 *      + 历史回到（refreshHistory 重拉，消息文本在流；offline 段含窗口内边照轮收敛）；
 *   ④ shell-failed-retry 点击恢复（failed 落点分支）或 token-input 手输凭据恢复；
 *   ⑤ 预算耗尽：failed 进连接页（connect-screen + shell-failed-screen）+ 指引文案
 *      （「连接失败」+「请刷新页面重试…」）。
 */
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  closeMobileShell,
  generateRemoteToken,
  openMobileShell,
  openSessionInShell,
  probeShellServing,
  resolveMobileDist,
  shellComposerInput,
  waitForShellConnected,
  waitForTestidVisible,
} from './lib/mobile-shell-helper.mjs'

/** 会话与历史标记（恢复收敛断言的文本锚）。 */
const SESSION_LABEL = 'A10-RECONNECT'
const ROUND_MARKERS = ['ACK-ROUND-ALPHA', 'ACK-ROUND-BETA', 'ACK-ROUND-GAMMA']
/** offline 断连窗口内注入的边照轮（恢复后历史收敛的额外锚；T15 快照收敛语义）。 */
const OFFLINE_EDGE_MARKER = 'ACK-OFFLINE-EDGE'
/** 断线期草稿文本（Composer 输入，跨断线保留断言锚）。 */
const DRAFT_TEXT = 'draft-keep-me-through-reconnect'
/** 滚动就位目标（mobile-message-stream scrollTop）。 */
const SCROLL_TARGET = 120
/** close code 分流文案锚（zh-CN mobile.restarting / mobile.reconnecting；SSOT = locales 双侧文件）。 */
const BANNER_RESTARTING_TEXT = '服务重启中'
const BANNER_RECONNECTING_TEXT = '连接已断开，正在重连'
/** failed 页 1008 分流文案（mobile.failedHostClosed）。 */
const FAILED_HOST_CLOSED_TEXT = '主机已关闭远程访问或凭据失效'

export const meta = {
  id: 'mobile-disconnect-reconnect',
  priority: 'P0',
  title: '移动壳断线重连（V10）：断线条 + 视图/草稿/滚动不卸载 → 恢复收敛 → 预算耗尽进连接页 + 指引',
  covers: ['mobile.connection.banner', 'mobile.connection.reconnect', 'mobile.connection.budget'],
  requires: ['remote-access', 'mobile-dist', 'mock-http'],
  estimateSec: 780,
  remoteAccess: {},
  llm: {
    responses: {
      'mockllm/mock-1': [
        // 三轮长回复（无节流）：撑出消息流溢出供滚动就位 + 恢复后历史文本锚
        ...ROUND_MARKERS.map((m) => ({
          text: `${m} ` + 'detailed round reply for scroll depth. '.repeat(24),
          stopReason: 'stop',
        })),
        // offline 断连窗口内由剧本协议客户端驱动一轮边照（T15 快照收敛锚）
        { text: `${OFFLINE_EDGE_MARKER} offline-edge round reply.`, stopReason: 'stop' },
        { text: 'spare-1', stopReason: 'stop' },
        { text: 'spare-2', stopReason: 'stop' },
        { text: 'spare-3', stopReason: 'stop' },
      ],
    },
  },
  provable: [
    'A：SIGTERM 优雅关停（close 1001）断线条呈现且文案分流为 restarting「服务重启中」',
    'A：SIGKILL 异常死亡（close 1006）断线条文案分流为 reconnecting「连接已断开，正在重连」',
    'A：断线期间 chat-screen 不卸载 + Composer 草稿原值保留 + 滚动位置保持（1001 段）',
    'A：runtime 回来后断线条消失 + 列表收敛（会话行在）+ 历史收敛（轮次文本在流）',
    'A：offline 段按探测事实分流：WS 被切断 → 断线条 + 窗口内边照轮 + online 后快照收敛；WS 切不断（工具限制）→ fetch 层阻断事实 + 降级登记',
    'A：token 轮换（auth 拒绝 close 1008）→ failed 页 failedHostClosed 文案分流 + shell-failed-retry 点击恢复；或凭据重摄先行落 token-input（真机事实分支，如实断言）',
    'A：服务不再回来 >60s → failed 进连接页 + 「连接失败」指引文案（以耗尽 supervisor 重启配额模拟，60s 预算硬编码）',
  ],
  notProvable: [
    '真实网络层断开（Wi-Fi 关断/防火墙）——SIGKILL/SIGTERM 段以「runtime 不再回来/异常死亡」机制等价模拟；offline 段若探测证实 CDP 仿真切不断已建立 WS，则该工具限制如实登记（e2e-map S6 同款）',
    '重连预算的精确秒数（60s 常量不可 env 化；断言只证「断线条长时间呈现后才落 failed」的事实序列）',
    '1008 落 failed 的文案分流真机可达性——若 auth 拒绝被凭据重摄链先拦（token-input 视图），failed 页 1008 分流由 connect-screen 单测背书（failed 分支渲染 + 提示行分流），真机只断言实际落点',
  ],
}

/** 读 runtime 自登记（shared/runtime-instance.ts 契约：{pid, port, startedAt}）。 */
function readRuntimeInstance(dataDir) {
  const file = path.join(dataDir, 'runtime-instance.json')
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Number.isInteger(rec.pid) || !Number.isInteger(rec.port)) {
    throw new Error(`runtime-instance.json 形态异常：${JSON.stringify(rec).slice(0, 200)}`)
  }
  return { pid: rec.pid, port: rec.port }
}

function readRuntimeStartedAt(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime-instance.json'), 'utf8')).startedAt ?? ''
}

/** 等 supervisor 重启的新 runtime 登记出现（pid 与上次被杀者不同）。超时返回 null。 */
async function waitForRuntimeRespawn(dataDir, lastKilled, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const rec = readRuntimeInstance(dataDir)
      if (rec.pid !== lastKilled.pid && rec.port > 0) return rec
    } catch {
      /* json 瞬态不可读：继续轮询 */
    }
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 500))
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 优雅杀 runtime（SIGTERM 精确 PID；杀前核对存活与命令行归属——只动自己实例）。 */
function sigtermRuntime(ev, dataDir) {
  const { pid, port } = readRuntimeInstance(dataDir)
  const cmd = (() => {
    try {
      return execSync(`ps -o command= -p ${pid}`, { encoding: 'utf8' }).trim()
    } catch {
      return '(进程已不在)'
    }
  })()
  ev.step({ step: 'runtime.sigterm', channel: 'C', exitCode: isAlive(pid) ? 0 : 1, stats: { pid, port, cmd: cmd.slice(0, 200) } })
  if (!isAlive(pid)) throw new Error(`runtime pid=${pid} 已不存活（runtime-instance.json 陈旧？）`)
  process.kill(pid, 'SIGTERM')
  return { pid, port, killedAt: Date.now() }
}

/** 条件等文本出现（text 引擎全页匹配）。 */
async function waitForTextVisible(page, text, { timeoutMs = 15_000 } = {}) {
  try {
    await page.locator(`text=${text}`).first().waitFor({ state: 'visible', timeout: timeoutMs })
    return true
  } catch {
    return false
  }
}

/** 等元素消失（断线条消失 = 重连成功呈现信号）。 */
async function waitForTestidGone(page, testid, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const visible = await page
      .locator(`[data-testid="${testid}"]`)
      .first()
      .isVisible()
      .catch(() => false)
    if (!visible) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** 等会话列表出现目标行（runtime 重启后 config.sessions 重扫 + connected 边沿 loadSessions）。 */
async function waitForSessionRow(page, sessionId, { timeoutMs = 30_000 } = {}) {
  try {
    await page
      .locator(`[data-testid="session-row-${sessionId}"]`)
      .first()
      .waitFor({ state: 'visible', timeout: timeoutMs })
    return true
  } catch {
    return false
  }
}

export async function run(ctx) {
  const { instance, ev, log, remoteAccess, protocol: proto } = ctx
  const gotchas = []
  const uncovered = []
  const info = instance.info()
  const runtimePort = info.runtimePort
  const token = remoteAccess?.token
  if (!token) throw new Error('ctx.remoteAccess 缺失：meta.remoteAccess 预置未生效')

  // ── 装配判定 ──
  const distIndex = fs.existsSync(path.join(resolveMobileDist(ctx.repo), 'index.html'))
  const serving = await probeShellServing(runtimePort)
  ev.step({
    step: 'mobile.assembly.probe',
    channel: 'C',
    exitCode: distIndex && serving.shellStatus === 200 ? 0 : 1,
    stats: { distIndex, shellStatus: serving.shellStatus },
  })
  if (!distIndex || serving.shellStatus !== 200) {
    uncovered.push('V10 未驱动：壳静态托管不可达——修复装配后复跑')
    return { uncovered, gotchas }
  }

  // ── 会话准备：3 轮长回复（历史 + 溢出）+ offline 边照轮备用步 ──
  const created = await proto.call('session.create', { cwd: ctx.repo, label: SESSION_LABEL }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  ev.step({ step: 'session.create', channel: 'B', exitCode: sid ? 0 : 1, stats: { sessionId: sid } })
  if (!sid) throw new Error('session.create 未返回 session.id')
  await proto.subscribe(sid)
  for (let i = 0; i < ROUND_MARKERS.length; i++) {
    const sinceSend = proto.events.length
    await proto.send(sid, `round ${i + 1}`)
    const end = await proto.waitTurnEnd(sid, { since: sinceSend, timeoutMs: 120_000 })
    ev.step({ step: `prep.round.${i + 1}`, channel: 'B', exitCode: end.ok ? 0 : 1, stats: { marker: ROUND_MARKERS[i], type: end.type } })
  }

  // ── 壳：打开 → connected → 进会话 → 滚动就位 + 草稿 ──
  let shell = null
  try {
    shell = await openMobileShell({ repo: ctx.repo, runtimePort, token, locale: 'zh-CN' })
    const connected = await waitForShellConnected(shell.page, { timeoutMs: 30_000 })
    ev.assert('A: 壳连接成功（bottom-nav 挂载）', connected, {
      channel: 'A', expected: 'bottom-nav 可见', actual: connected ? '可见' : '30s 内未出现',
    })
    if (!connected) {
      ev.attach('boot-console', shell.consoleLines.slice(-40).join('\n'))
      uncovered.push('V10 未驱动：壳未达 connected')
      return { uncovered, gotchas }
    }
    const chatShown = await openSessionInShell(shell.page, sid, { timeoutMs: 20_000 })
    if (!chatShown) {
      uncovered.push('V10 未驱动：会话切入失败')
      return { uncovered, gotchas }
    }
    // 等历史渲染（末轮文本锚）+ 溢出检查 + 滚动就位
    const historyLoaded = await waitForTextVisible(shell.page, ROUND_MARKERS[2], { timeoutMs: 30_000 })
    ev.assert('A: 历史渲染（末轮文本在流）', historyLoaded, {
      channel: 'A', expected: ROUND_MARKERS[2], actual: historyLoaded ? '可见' : '30s 内未出现',
    })
    const stream = shell.page.locator('[data-testid="mobile-message-stream"]')
    const overflow = await stream.evaluate((el) => el.scrollHeight - el.clientHeight)
    ev.step({ step: 'stream.overflow', channel: 'A', exitCode: overflow > 200 ? 0 : 1, stats: { overflowPx: overflow } })
    if (overflow <= 200) {
      uncovered.push(`滚动就位断言跳过：消息流未溢出（overflow=${overflow}px）——滚动位置保持无从证`)
    } else {
      await stream.evaluate((el, target) => {
        el.scrollTop = target
      }, SCROLL_TARGET)
    }
    const scrolledTo = await stream.evaluate((el) => el.scrollTop)
    // 草稿就位
    const input = shellComposerInput(shell.page)
    await input.waitFor({ state: 'visible', timeout: 15_000 })
    await input.click()
    await input.pressSequentially(DRAFT_TEXT, { delay: 10 })
    const draftIn = (await input.innerText()).includes(DRAFT_TEXT)
    ev.assert('A: 基线就位（滚动 + 草稿）', scrolledTo === SCROLL_TARGET && draftIn, {
      channel: 'A',
      expected: `scrollTop=${SCROLL_TARGET} 且草稿在输入框`,
      actual: `scrollTop=${scrolledTo} draft=${draftIn}`,
    })
    await ev.shot(shell.page, 'a10-baseline')

    // ── 段 R0：offline→online（context.setOffline 网络仿真）。探测先行：既有登记
    //    「CDP offline 模拟无法切断已建立 WS」（e2e-map S6 同款工具限制）——以探测事实
    //    分流断言链：切断 → 断线条 + 窗口内边照轮 + online 后快照收敛；切不断 →
    //    fetch 层阻断事实 + 降级登记（断连窗口语义由 1006 段承载）。
    await shell.context.setOffline(true)
    const offlineProbe = await shell.page
      .evaluate(async () => {
        try {
          await fetch('/health', { cache: 'no-store' })
          return { fetchBlocked: false }
        } catch (e) {
          return { fetchBlocked: true, err: String(e) }
        }
      })
      .catch((e) => ({ fetchBlocked: true, err: String(e) }))
    ev.step({ step: 'offline.probe', channel: 'A', exitCode: offlineProbe.fetchBlocked ? 0 : 1, stats: offlineProbe })
    ev.assert('A: offline 仿真生效（fetch 层被阻断）', offlineProbe.fetchBlocked === true, {
      channel: 'A', expected: 'fetch /health 失败（ERR_INTERNET_DISCONNECTED）', actual: JSON.stringify(offlineProbe),
    })
    const offlineWsCut = await waitForTestidVisible(shell.page, 'shell-reconnecting-banner', { timeoutMs: 6_000 })
    if (offlineWsCut) {
      // 分支 A：WS 被切断——窗口内协议客户端驱动边照轮（runtime 不受壳 offline 影响），
      // online 后重连 + 快照/历史收敛断言（T15 断连窗口语义）
      ev.step({ step: 'offline.wsCut', channel: 'A', exitCode: 0, stats: {} })
      const sinceOffline = proto.events.length
      await proto.send(sid, 'offline edge round')
      const endOffline = await proto.waitTurnEnd(sid, { since: sinceOffline, timeoutMs: 120_000 })
      ev.step({ step: 'offline.edgeRound', channel: 'B', exitCode: endOffline.ok ? 0 : 1, stats: { marker: OFFLINE_EDGE_MARKER } })
      await shell.context.setOffline(false)
      const bannerBackOff = await waitForTestidGone(shell.page, 'shell-reconnecting-banner', { timeoutMs: 60_000 })
      const edgeBack = await waitForTextVisible(shell.page, OFFLINE_EDGE_MARKER, { timeoutMs: 30_000 })
      ev.assert('A: offline→online 恢复（断线条消失 + 窗口内边照轮历史收敛）', bannerBackOff && edgeBack, {
        channel: 'A', expected: '断线条消失 ∧ 边照轮文本在流', actual: `bannerGone=${bannerBackOff} edgeBack=${edgeBack}`,
      })
      await ev.shot(shell.page, 'a10-offline-recovered')
    } else {
      // 分支 B：WS 切不断（工具限制）——如实断言 fetch 层阻断已证 + 降级登记
      ev.step({ step: 'offline.wsNotCut', channel: 'A', exitCode: 1, stats: {} })
      ev.assert('A: offline 未切断已建立 WS（工具限制，与 e2e-map S6 登记同口径）——断连窗口语义由 SIGKILL 段承载', true, {
        channel: 'A', expected: '（探测事实：断线条未出现）', actual: 'WS 存活；fetch 层阻断已证',
      })
      uncovered.push('offline 断连窗口重连收敛：CDP setOffline 切不断已建立 WS（工具限制），由 SIGKILL 1006 段等价承载')
      await shell.context.setOffline(false)
    }

    // ── 第一段：杀 runtime（SIGTERM 优雅关停 → close 1001）→ 断线条 + 不卸载 → 自动重启恢复 ──
    const kill1 = sigtermRuntime(ev, ctx.dataDir)
    const bannerShown = await waitForTestidVisible(shell.page, 'shell-reconnecting-banner', { timeoutMs: 20_000 })
    const bannerText = bannerShown
      ? await shell.page.locator('[data-testid="shell-reconnecting-banner"]').first().innerText()
      : ''
    ev.assert('A: 断线条呈现（shell-reconnecting-banner）', bannerShown, {
      channel: 'A', expected: '断线条可见', actual: bannerShown ? `可见，文案「${bannerText.trim()}」` : '20s 内未出现',
    })
    // close 1001 分流（SIGTERM 优雅关停 → connection-manager stop 广播 Going Away）：
    // 文案应落 restarting「服务重启中」而非通用 reconnecting（D8 文案区分，ws-client onclose 读码）
    ev.assert('A: close 1001 分流——断线条文案为 restarting「服务重启中」（计划内关停）', bannerText.includes(BANNER_RESTARTING_TEXT), {
      channel: 'A', expected: `含「${BANNER_RESTARTING_TEXT}」`, actual: `文案「${bannerText.trim()}」`,
    })
    ev.step({
      step: 'banner.copy',
      channel: 'A',
      exitCode: bannerText.includes(BANNER_RESTARTING_TEXT) ? 0 : 1,
      stats: { text: bannerText.trim(), isRestarting: bannerText.includes('重启'), isReconnecting: bannerText.includes('重连') },
    })

    // 断线期间：视图不卸载 + 草稿保留 + 滚动保持
    const chatAlive = await shell.page
      .locator('[data-testid="chat-screen"]')
      .first()
      .isVisible()
      .catch(() => false)
    const draftKept = (await input.innerText().catch(() => '')).includes(DRAFT_TEXT)
    const scrollKept = overflow > 200 ? (await stream.evaluate((el) => el.scrollTop)) === SCROLL_TARGET : null
    ev.assert('A: 断线期间视图不卸载（chat-screen 保持）', chatAlive, {
      channel: 'A', expected: 'chat-screen 可见', actual: chatAlive ? '可见' : '已卸载',
    })
    ev.assert('A: 断线期间草稿保留', draftKept, {
      channel: 'A', expected: DRAFT_TEXT, actual: draftKept ? '原值保留' : '草稿丢失',
    })
    if (scrollKept !== null) {
      ev.assert('A: 断线期间滚动位置保持', scrollKept, {
        channel: 'A', expected: `scrollTop=${SCROLL_TARGET}`, actual: `scrollTop=${await stream.evaluate((el) => el.scrollTop)}`,
      })
    }
    await ev.shot(shell.page, 'a10-disconnected')

    // 恢复：断线条消失（ws-client 自动重连；supervisor 退避重启）→ 列表 + 历史收敛
    const bannerGone = await waitForTestidGone(shell.page, 'shell-reconnecting-banner', { timeoutMs: 60_000 })
    ev.assert('A: 重连成功（断线条消失）', bannerGone, {
      channel: 'A', expected: '断线条 60s 内消失', actual: bannerGone ? '已消失' : '仍在（重连未成）',
    })
    // 路由保持在 chat（断线不换视图）；chat 态 BottomNav 结构性隐藏——popstate 回列表
    await shell.page.locator('[data-testid="chat-back"]').click()
    const rowBack = await waitForSessionRow(shell.page, sid, { timeoutMs: 30_000 })
    ev.assert('A: 恢复后列表收敛（会话行在）', rowBack, {
      channel: 'A', expected: `session-row-${sid} 可见`, actual: rowBack ? '可见' : '30s 内未回到列表',
    })
    await openSessionInShell(shell.page, sid, { timeoutMs: 20_000 })
    const historyBack = await waitForTextVisible(shell.page, ROUND_MARKERS[2], { timeoutMs: 30_000 })
    ev.assert('A: 恢复后历史收敛（轮次文本在流）', historyBack, {
      channel: 'A', expected: ROUND_MARKERS[2], actual: historyBack ? '可见' : '30s 内未回归',
    })
    await ev.shot(shell.page, 'a10-recovered')

    // ── 段 R2：SIGKILL 异常死亡（close 1006，无优雅 close 帧）→ 文案分流 reconnecting →
    //    supervisor 崩溃重启恢复。与第一段（SIGTERM→1001→restarting）对照成 close code
    //    分流双证：杀法差异唯一变量 = 退出是否走优雅链。
    {
      const kill2 = readRuntimeInstance(ctx.dataDir)
      const alive2 = isAlive(kill2.pid)
      ev.step({ step: 'runtime.sigkill', channel: 'C', exitCode: alive2 ? 0 : 1, stats: { pid: kill2.pid, port: kill2.port } })
      if (!alive2) throw new Error(`SIGKILL 前置失败：runtime pid=${kill2.pid} 已不存活`)
      process.kill(kill2.pid, 'SIGKILL')
      const banner2Shown = await waitForTestidVisible(shell.page, 'shell-reconnecting-banner', { timeoutMs: 20_000 })
      const banner2Text = banner2Shown
        ? await shell.page.locator('[data-testid="shell-reconnecting-banner"]').first().innerText()
        : ''
      ev.assert('A: SIGKILL（close 1006）断线条文案分流为 reconnecting「连接已断开，正在重连」', banner2Text.includes(BANNER_RECONNECTING_TEXT) && !banner2Text.includes(BANNER_RESTARTING_TEXT), {
        channel: 'A',
        expected: `含「${BANNER_RECONNECTING_TEXT}」且不含「${BANNER_RESTARTING_TEXT}」`,
        actual: `文案「${banner2Text.trim()}」`,
      })
      await ev.shot(shell.page, 'a10-sigkill-banner')
      const respawn2 = await waitForRuntimeRespawn(ctx.dataDir, kill2, { timeoutMs: 45_000 })
      ev.step({ step: 'runtime.respawn.after-sigkill', channel: 'C', exitCode: respawn2 ? 0 : 1, stats: respawn2 ? { pid: respawn2.pid } : {} })
      const banner2Gone = await waitForTestidGone(shell.page, 'shell-reconnecting-banner', { timeoutMs: 60_000 })
      const hist2Back = await waitForTextVisible(shell.page, ROUND_MARKERS[2], { timeoutMs: 30_000 })
      ev.assert('A: SIGKILL 后崩溃重启恢复（断线条消失 + 历史仍在流）', banner2Gone && hist2Back, {
        channel: 'A', expected: '断线条消失 ∧ 轮次文本在流', actual: `bannerGone=${banner2Gone} hist=${hist2Back}`,
      })
    }

    // ── 段 R3：token 轮换（auth 拒绝 close 1008）→ failed/token-input 双落点事实分支 →
    //    shell-failed-retry 点击恢复（failed 分支）或手输凭据恢复（token-input 分支）。
    //    真实用户路径等价：主机轮换远程访问 token（桌面端重新扫码）→ 手机旧凭据被拒 →
    //    壳侧恢复出口完成重连。
    {
      const raFile = path.join(ctx.dataDir, 'remote-access.json')
      const raOrigRaw = fs.readFileSync(raFile, 'utf8')
      const raOrig = JSON.parse(raOrigRaw)
      const rotated = { ...raOrig, token: generateRemoteToken(), rotatedAt: new Date().toISOString() }
      fs.writeFileSync(raFile, `${JSON.stringify(rotated, null, 2)}\n`, { mode: 0o600 })
      ev.step({ step: 'remoteAccess.rotate', channel: 'C', exitCode: 0, stats: { file: raFile } })
      const kill3 = sigtermRuntime(ev, ctx.dataDir)
      const respawn3 = await waitForRuntimeRespawn(ctx.dataDir, { pid: kill3.pid }, { timeoutMs: 45_000 })
      ev.step({ step: 'runtime.respawn.after-rotate', channel: 'C', exitCode: respawn3 ? 0 : 1, stats: respawn3 ? { pid: respawn3.pid } : {} })
      // 新 runtime 起来后壳自动重连携旧凭据 → auth 拒（close 1008）。落点 = 真机事实：
      // failed（close 先于凭据重摄链）或 token-input（onTokenInputRequired 无条件落）。45s 窗
      // = supervisor 退避 + 壳重连尝试 + auth 往返。
      const failed3 = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 45_000 })
      const tokenInput3 = failed3 ? false : await waitForTestidVisible(shell.page, 'token-input-view', { timeoutMs: 45_000 })
      ev.step({
        step: 'authReject.landing',
        channel: 'A',
        exitCode: failed3 || tokenInput3 ? 0 : 1,
        stats: { failed: failed3, tokenInput: tokenInput3 },
      })
      ev.assert('A: 轮换后旧凭据被拒（close 1008），壳落恢复出口（failed 或凭据重摄 token-input）', failed3 || tokenInput3, {
        channel: 'A', expected: 'shell-failed-screen 或 token-input-view 可见', actual: `failed=${failed3} tokenInput=${tokenInput3}`,
      })
      if (failed3) {
        // failed 分支：1008 分流文案 + shell-failed-retry 点击恢复（用户要求的恢复链断言）
        const hintClosed = await waitForTextVisible(shell.page, FAILED_HOST_CLOSED_TEXT, { timeoutMs: 5_000 })
        ev.assert('A: close 1008 分流——failed 页提示行为「主机已关闭远程访问或凭据失效」', hintClosed, {
          channel: 'A', expected: `含「${FAILED_HOST_CLOSED_TEXT}」`, actual: hintClosed ? '命中' : '5s 内未现（见 shell-failed-hint 文本附件）',
        })
        const hintRaw = await shell.page.locator('[data-testid="shell-failed-hint"]').first().innerText().catch(() => '')
        ev.attach('a10-failed-hint', hintRaw)
        await ev.shot(shell.page, 'a10-failed-1008')
        fs.writeFileSync(raFile, raOrigRaw)
        ev.step({ step: 'remoteAccess.restore', channel: 'C', exitCode: 0, stats: {} })
        await shell.page.locator('[data-testid="shell-failed-retry"]').first().click()
        const retryRecovered = await waitForShellConnected(shell.page, { timeoutMs: 60_000 })
        ev.assert('A: shell-failed-retry 点击恢复（写回凭据后重试 → 壳重连成功）', retryRecovered, {
          channel: 'A', expected: 'bottom-nav 挂载（重连成功）', actual: retryRecovered ? '已恢复' : '60s 内未恢复',
        })
        await ev.shot(shell.page, 'a10-retry-recovered')
      } else if (tokenInput3) {
        // 凭据重摄先行：auth 拒绝链（onTokenInputRequired）先于 close 1008 的 failed 转移。
        // 如实断言实际落点；failed 页 1008 文案分流 + shell-failed-retry 由 connect-screen
        // 单测背书（failed 分支渲染 + 提示行分流三态），真机不可达性登记降级。
        ev.assert('A: auth 拒绝落凭据重摄视图（token-input 先行——真机事实）', tokenInput3, {
          channel: 'A', expected: 'token-input-view 可见（1008 被凭据重摄链先拦）', actual: `tokenInput=${tokenInput3} failed=${failed3}`,
        })
        uncovered.push('failed 页 close 1008 文案分流与 shell-failed-retry 点击恢复：真机 auth 拒绝落 token-input（凭据重摄先行），failed 分支不可达——connect-screen 单测背书（1008 → failedHostClosed 分流 + failed 分支渲染）')
        await ev.shot(shell.page, 'a10-token-input-1008')
        await shell.page.locator('[data-testid="token-input"]').first().fill(rotated.token)
        await shell.page.locator('[data-testid="token-submit"]').first().click()
        const inputRecovered = await waitForShellConnected(shell.page, { timeoutMs: 60_000 })
        ev.assert('A: token-input 手输新凭据提交恢复（用户路径等价：桌面重新扫码后手机重输）', inputRecovered, {
          channel: 'A', expected: 'bottom-nav 挂载（重连成功）', actual: inputRecovered ? '已恢复' : '60s 内未恢复',
        })
        await ev.shot(shell.page, 'a10-token-input-recovered')
      } else {
        uncovered.push('1008 段未驱动：轮换后 90s 内壳未落任何恢复出口（自动重连仍在预算内或事件未达）——写回凭据后继续')
        fs.writeFileSync(raFile, raOrigRaw)
      }
    }

    // ── 第二段：预算耗尽（连杀耗尽 supervisor 重启配额 → 服务不再回来 → 60s 预算 →
    //    failed 指引）。占端口方案在 macOS 原理性不可行（SO_REUSEADDR 双方重叠 bind
    //    合法、连接归后绑者——两轮实测 supervisor 重启的 runtime 均绑回原端口），改走
    //    产品机制：runtime-supervisor 崩溃自动重启上限 MAX_RESTARTS=5（restart-policy.ts，
    //    退避 1/2/4/8/16s）——前面段落已消耗部分重启配额（SIGTERM/SIGKILL/轮换各一次），
    //    连杀至「无新实例登记」（waitForRuntimeRespawn 超时 break）后不再重启，壳侧重连
    //    预算（ws-client MAX_RECONNECT_DURATION_MS=60s 硬编码）耗尽落 failed。全程产品
    //    机制，无夹具 hack。
    const killTimeline = []
    const KILLS_NEEDED = 6
    let budgetInterrupted = false
    let lastKilled = { pid: -1, startedAt: '' }
    for (let i = 0; i < KILLS_NEEDED; i++) {
      // 等上一个被杀 runtime 的新实例登记出现（最后一杀后无重启，不等待）
      if (i > 0) {
        const newSpawn = await waitForRuntimeRespawn(ctx.dataDir, lastKilled, { timeoutMs: 45_000 })
        if (!newSpawn) {
          // 无重启 = 配额已尽（提前达成）或 supervisor 未按预期重启——交给 failed 观察判定
          killTimeline.push(`#${i + 1}: 无新实例登记（45s），停止连杀`)
          budgetInterrupted = true
          break
        }
      }
      const kill = sigtermRuntime(ev, ctx.dataDir)
      lastKilled = { pid: kill.pid, startedAt: readRuntimeStartedAt(ctx.dataDir) }
      killTimeline.push(`#${i + 1}: pid=${kill.pid} port=${kill.port} @${new Date(kill.killedAt).toISOString().slice(11, 23)}`)
      await new Promise((r) => setTimeout(r, 300))
    }
    ev.attach('budget-kill-timeline', killTimeline.join('\n'))
    // failed 等待：最后一次死亡 + ws-client 60s 预算 + 余量
    const failedShown = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 90_000 })
    const connectShown = failedShown ? await waitForTestidVisible(shell.page, 'connect-screen', { timeoutMs: 10_000 }) : false
    const failedText = failedShown ? await waitForTextVisible(shell.page, '连接失败', { timeoutMs: 5_000 }) : false
    const hintShown = failedShown ? await waitForTextVisible(shell.page, '请刷新页面重试', { timeoutMs: 5_000 }) : false
    ev.assert('A: 预算耗尽进连接页（shell-failed-screen）', failedShown, {
      channel: 'A',
      expected: '服务不再回来 >60s → shell-failed-screen 可见（60s 预算硬编码不可 env 化；以耗尽 supervisor 重启配额模拟「服务长期不在」）',
      actual: failedShown ? `failed 出现（连杀 ${killTimeline.length} 次${budgetInterrupted ? '，配额提前耗尽' : ''}）` : `90s 内未落 failed（连杀 ${killTimeline.length} 次）`,
    })
    if (failedShown) {
      ev.assert('A: failed 落连接页（connect-screen 路由）', connectShown, {
        channel: 'A', expected: 'connect-screen 可见', actual: connectShown ? '可见' : '仍在聊天布局',
      })
      ev.assert('A: failed 指引文案（「连接失败」+「请刷新页面重试」）', failedText && hintShown, {
        channel: 'A',
        expected: 'shell-failed 文案 + 可行动 hint',
        actual: `failed=${failedText} hint=${hintShown}`,
      })
      await ev.shot(shell.page, 'a10-budget-exhausted')
    }
  } finally {
    if (shell) {
      if (shell.pageErrors.length > 0) ev.attach('page-errors-tail', shell.pageErrors.join('\n---\n'))
      await closeMobileShell(shell)
      ev.step({ step: 'mobile.browser.close', channel: 'C', exitCode: 0, stats: {} })
    }
  }

  log('mobile-disconnect-reconnect 完成')
  return { uncovered, gotchas }
}
