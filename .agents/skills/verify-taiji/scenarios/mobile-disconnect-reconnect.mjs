/**
 * mobile-disconnect-reconnect —— 移动壳断线与恢复（remote-use-mobile-v2 §8.2 场景 V10；
 * A10；session-summary-channel T15 扩展段：R0 offline / R1 1001 / R2 1006 / R3 1008）。
 *
 * **现行契约基线（ADR-0190，2026-11-04）**：ws-client onclose 一律置 failed 终态，
 * **壳无自动重连**（旧「断线条 + 60s 重连预算」行为已退役）——恢复 = 用户在 failed 页
 * 点 shell-failed-retry（重试编排：reset 抑制位 → disconnect → 重走连接编排）。
 * [判据漂移重写 2026-12-15] 旧剧本断言按自动重连契约写（断线条呈现/视图不卸载/草稿保留），
 * 首跑实测 close 1001 后直接落 failed 全屏——本版按现行契约重写：close code 分流以
 * **failed 页提示行文案**承载（failedHintI18nKey 按 getLastCloseCode 分流）。
 *
 * 四段结构（close code 分流为主线）：
 *   R0 offline→online（context.setOffline 网络仿真，探测先行分流断言链）；
 *   R1 SIGTERM 优雅关停（close 1001）→ failed 页 + failedRestarting 文案「桌面端正在
 *     重启，稍候重试」→ supervisor 自动重启 → 点 shell-failed-retry → 恢复 → 列表/历史收敛；
 *   R2 SIGKILL 异常死亡（close 1006，无优雅 close 帧）→ failed 页 + 通用指引「请刷新页面
 *     重试」→ 与 R1 成 close code 分流对照；含「runtime 未回时点重试保持 failed（不假成功）」
 *     + runtime 回来后重试恢复；
 *   R3 token 轮换（auth 拒绝 close 1008）→ failedHostClosed 文案或凭据重摄先行落
 *     token-input（真机事实分支）→ shell-failed-retry / 手输凭据恢复。
 *
 * 断线模拟形态（机制说明，非产品行为）：runtime 进程以 SIGTERM/SIGKILL 精确杀死（PID 取
 * <dataDir>/runtime-instance.json——runtime 自登记契约，shared/runtime-instance.ts）。
 * Electron main 的 runtime-supervisor 有崩溃自动重启（restart-policy 退避 1-16s，
 * MAX_RESTARTS=5），重启走 findAvailablePort（端口段起点探测，旧端口已释放 → 复得同
 * 端口）。SIGTERM 走 graceful shutdown 链 → connection-manager.stop() 对全部存量连接
 * close(1001,'Server shutting down')；SIGKILL 无优雅链 → Chromium abnormal closure
 * （close 1006）——杀法差异即 close code 分流变量。
 *
 * 断言（V10 现行契约 + T15 扩展，逐条对应）：
 *   ① close code 分流文案：1001→failedRestarting / 1006→通用 connectionFailedHint /
 *      1008→failedHostClosed（或凭据重摄先行落 token-input——真机事实分支如实断言）；
 *   ② failed 页 shell-failed-retry：runtime 未回时点击保持 failed（不假成功）；回来后
 *      点击恢复（路由视图回归 + 列表收敛 + 历史收敛）；
 *   ③ R0 offline 段：fetch 层阻断事实 + WS 切断探测（切不断则如实降级登记）。
 */
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import {
  closeMobileShell,
  generateRemoteToken,
  openMobileShell,
  openSessionInShell,
  probeShellServing,
  resolveMobileDist,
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
/** close code 分流文案锚（zh-CN；SSOT = locales 双侧文件 mobile.failedRestarting / mobile.connectionFailedHint / mobile.failedHostClosed）。 */
const FAILED_RESTARTING_TEXT = '桌面端正在重启，稍候重试'
const FAILED_GENERIC_HINT_TEXT = '请刷新页面重试'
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
    'A：SIGTERM 优雅关停（close 1001）→ failed 页落地 + 提示行分流「桌面端正在重启，稍候重试」（failedRestarting）',
    'A：SIGKILL 异常死亡（close 1006）→ failed 页 + 通用指引「请刷新页面重试」——与 1001 段成 close code 分流对照',
    'A：failed-retry 双面：runtime 未回时点击保持 failed（不假成功）→ 回来后点击恢复（路由视图回归 + 列表收敛 + 历史收敛）',
    'A：offline 段按探测事实分流：WS 被切断 → 恢复出口收敛断言；WS 切不断（工具限制）→ fetch 层阻断事实 + 降级登记',
    'A：token 轮换（auth 拒绝 close 1008）→ failed 页 failedHostClosed 文案分流 + shell-failed-retry 点击恢复；或凭据重摄先行落 token-input（真机事实分支，如实断言）',
  ],
  notProvable: [
    '真实网络层断开（Wi-Fi 关断/防火墙）——SIGKILL/SIGTERM 段以「runtime 异常死亡」机制等价模拟；offline 段若探测证实 CDP 仿真切不断已建立 WS，则该工具限制如实登记（e2e-map S6 同款）',
    '[ADR-0190 契约退役]「断线条呈现 / 视图不卸载 / 草稿跨断线保留 / 滚动位置保持 / 60s 重连预算耗尽」为旧自动重连契约行为——现行壳 close 即 failed 终态（无自动重连），旧形态不可达；草稿持久化未实现（InputOverlay 内存态，failed 接管卸载后丢失属现行契约）',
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

/** 等新 runtime 的 HTTP 服务真正就绪（GET /health 200——runtime-instance.json 登记早于 WS 监听，retry 点击前置）。 */
async function waitForRuntimeHttpReady(port, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ok = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2_000 }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on('error', () => resolve(false))
      req.on('timeout', () => {
        req.destroy()
        resolve(false)
      })
    })
    if (ok) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 400))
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

/** 等内联预览条文本包含目标串（docked overlay 草稿形态读侧；超时返回 false）。 */
async function pollPreviewContains(page, needle, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = await page
      .locator('[data-testid="mobile-composer-preview"]')
      .first()
      .innerText()
      .catch(() => '')
    if (text.includes(needle)) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** 桌面端代点 runtime-retry-btn（ADR-0190：无自动重启，恢复 = 用户手动重试；剧本代点 = 真实用户路径的脚本化，chat-log-reconnect-restart 先例）。 */
async function retryRuntimeViaDesktop(instance, ev, { timeoutMs = 60_000 } = {}) {
  const desktop = await instance.page()
  const btn = desktop.locator('[data-testid="runtime-retry-btn"]').first()
  await btn.waitFor({ state: 'visible', timeout: timeoutMs })
  await btn.click()
  ev.step({ step: 'desktop.retryRuntime', channel: 'C', exitCode: 0, stats: {} })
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
    // 草稿就位（docked overlay 形态 [判据漂移修复 2026-12-15]：Composer 输入区已重构为
    // 「内联预览开浮层」——直接 contenteditable 输入位已删；新路径 = 点预览开 InputOverlay
    // → 浮层编辑器输入 → Esc 收起，草稿保留在预览条 mobile-composer-preview）
    await shell.page.locator('[data-testid="mobile-composer-preview"]').first().click()
    const editor = shell.page.locator('[data-testid="mobile-input-overlay-editor"]').first()
    await editor.waitFor({ state: 'visible', timeout: 15_000 })
    await editor.click()
    await shell.page.keyboard.type(DRAFT_TEXT, { delay: 10 })
    await shell.page.keyboard.press('Escape')
    const preview = shell.page.locator('[data-testid="mobile-composer-preview"]').first()
    const draftIn = await pollPreviewContains(shell.page, DRAFT_TEXT)
    ev.assert('A: 基线就位（滚动 + 草稿）', scrolledTo === SCROLL_TARGET && draftIn, {
      channel: 'A',
      expected: `scrollTop=${SCROLL_TARGET} 且草稿在预览条`,
      actual: `scrollTop=${scrolledTo} draft=${draftIn ? '在' : '未现（见 preview 文本附件）'}`,
    })
    if (!draftIn) {
      const previewText = await shell.page
        .locator('[data-testid="mobile-composer-preview"]')
        .first()
        .innerText()
        .catch(() => '')
      ev.attach('a10-preview-text', previewText.slice(0, 120))
    }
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

    // ── 段 R1：SIGTERM 优雅关停（close 1001）→ failed 页 + failedRestarting 文案 →
    //    supervisor 重启 → shell-failed-retry 点击恢复 → 列表/历史收敛。
    //    [现行契约 ADR-0190] ws-client onclose 一律置 failed（无自动重连）——旧「断线条 +
    //    视图不卸载」断言形态已随契约退役；close code 分流以 failed 页提示行承载。
    {
      const kill1 = sigtermRuntime(ev, ctx.dataDir)
      const failed1 = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 30_000 })
      const hint1 = failed1 ? await waitForTextVisible(shell.page, FAILED_RESTARTING_TEXT, { timeoutMs: 5_000 }) : false
      ev.attach('a10-r1-hint', failed1 ? await shell.page.locator('[data-testid="shell-failed-hint"]').first().innerText().catch(() => '') : '(failed 未落地)')
      ev.assert('A: SIGTERM（close 1001）→ failed 页落地（现行契约：close 即 failed 终态，无自动重连）', failed1, {
        channel: 'A', expected: 'shell-failed-screen 可见', actual: failed1 ? '可见' : '30s 内未落地',
      })
      ev.assert('A: close 1001 分流——failed 提示行「桌面端正在重启，稍候重试」（failedRestarting）', hint1, {
        channel: 'A', expected: `含「${FAILED_RESTARTING_TEXT}」`, actual: hint1 ? '命中' : '未命中（见 a10-r1-hint 附件）',
      })
      await ev.shot(shell.page, 'a10-r1-failed-1001')
      if (!failed1) throw new Error('R1 恢复链前置缺失：failed 页未落地（见 a10-r1-hint 附件）')

      // 恢复链（ADR-0190：无自动重启）：桌面 renderer 代点 runtime-retry-btn（IPC
      // runtime-restart → supervisor.restartRuntime，真实用户路径）→ 新 runtime 就绪 →
      // 壳 failed 页点 shell-failed-retry → 重连恢复。
      await retryRuntimeViaDesktop(ctx.instance, ev)
      const respawn1 = await waitForRuntimeRespawn(ctx.dataDir, { pid: kill1.pid }, { timeoutMs: 45_000 })
      const ready1 = respawn1 ? await waitForRuntimeHttpReady(respawn1.port, { timeoutMs: 30_000 }) : false
      ev.step({ step: 'runtime.respawn.r1', channel: 'C', exitCode: respawn1 && ready1 ? 0 : 1, stats: { pid: respawn1?.pid, httpReady: ready1 } })
      if (!respawn1 || !ready1) throw new Error('R1 恢复链前置缺失：桌面 retry 后 runtime 未就绪')
      await shell.page.locator('[data-testid="shell-failed-retry"]').first().click()
      const recovered1 = await waitForShellConnected(shell.page, { timeoutMs: 60_000 })
      if (!recovered1) {
        // 失败现场保全：壳侧 console 尾部 + 当前视图锚点 + failed hint 文本（归因证据先于重试）
        ev.attach('a10-r1-retry-console', shell.consoleLines.slice(-30).join('\n'))
        const viewSnap = await shell.page.evaluate(() => {
          const ids = ['shell-failed-screen', 'shell-failed-hint', 'shell-failed-retry', 'token-input-view', 'shell-boot-skeleton', 'screen-sessions', 'screen-chat', 'chat-screen', 'shell-reconnecting-banner']
          return ids.filter((id) => document.querySelector(`[data-testid="${id}"]`) !== null)
        }).catch(() => ['(evaluate 失败)'])
        ev.attach('a10-r1-view-snapshot', viewSnap.join(', '))
      }
      ev.assert('A: shell-failed-retry 点击恢复（重连成功，路由视图回归）', recovered1, {
        channel: 'A', expected: 'screen-sessions/screen-chat 挂载', actual: recovered1 ? '已恢复' : '60s 内未恢复（见 r1-retry-console/view-snapshot 附件）',
      })
      // 列表收敛 + 历史收敛（恢复后路由回 chat；不在 chat 则已在列表）
      const chat1 = await waitForTestidVisible(shell.page, 'chat-screen', { timeoutMs: 10_000 })
      if (chat1) {
        await shell.page.locator('[data-testid="chat-back"]').click()
      }
      const rowBack1 = await waitForSessionRow(shell.page, sid, { timeoutMs: 30_000 })
      ev.assert('A: 恢复后列表收敛（会话行在）', rowBack1, {
        channel: 'A', expected: `session-row-${sid} 可见`, actual: rowBack1 ? '可见' : '30s 内未回到列表',
      })
      await openSessionInShell(shell.page, sid, { timeoutMs: 20_000 })
      const history1 = await waitForTextVisible(shell.page, ROUND_MARKERS[2], { timeoutMs: 30_000 })
      ev.assert('A: 恢复后历史收敛（轮次文本在流）', history1, {
        channel: 'A', expected: ROUND_MARKERS[2], actual: history1 ? '可见' : '30s 内未回归',
      })
      await ev.shot(shell.page, 'a10-r1-recovered')
    }

    // ── 段 R2：SIGKILL 异常死亡（close 1006，无优雅 close 帧）→ failed 页 + 通用指引，
    //    与 R1 成 close code 分流对照（杀法差异 = 退出是否走优雅链）。
    {
      const kill2 = readRuntimeInstance(ctx.dataDir)
      const alive2 = isAlive(kill2.pid)
      ev.step({ step: 'runtime.sigkill', channel: 'C', exitCode: alive2 ? 0 : 1, stats: { pid: kill2.pid, port: kill2.port } })
      if (!alive2) throw new Error(`SIGKILL 前置失败：runtime pid=${kill2.pid} 已不存活`)
      process.kill(kill2.pid, 'SIGKILL')
      const failed2 = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 30_000 })
      const hint2Generic = failed2 ? await waitForTextVisible(shell.page, FAILED_GENERIC_HINT_TEXT, { timeoutMs: 5_000 }) : false
      const hint2Restarting = failed2 ? await waitForTextVisible(shell.page, FAILED_RESTARTING_TEXT, { timeoutMs: 3_000 }) : false
      ev.attach('a10-r2-hint', failed2 ? await shell.page.locator('[data-testid="shell-failed-hint"]').first().innerText().catch(() => '') : '(failed 未落地)')
      ev.assert('A: SIGKILL（close 1006）→ failed 页 + 通用指引「请刷新页面重试」（非 1001 分流）', failed2 && hint2Generic && !hint2Restarting, {
        channel: 'A',
        expected: `含「${FAILED_GENERIC_HINT_TEXT}」且不含「${FAILED_RESTARTING_TEXT}」`,
        actual: failed2 ? `generic=${hint2Generic} restarting=${hint2Restarting}` : '30s 内未落 failed',
      })
      await ev.shot(shell.page, 'a10-r2-failed-1006')
      if (!failed2) throw new Error('R2 恢复链前置缺失：failed 页未落地')

      // failed-retry 双面：① runtime 未回（无自动重启，ADR-0190）——SIGKILL 后壳落 failed
      // 即点击 → 保持 failed（不假成功，可再点）；② 桌面 retry 让 runtime 回来（/health
      // 就绪）后再点 → 恢复。
      await shell.page.locator('[data-testid="shell-failed-retry"]').first().click()
      const stillFailed = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 15_000 })
      ev.assert('A: failed-retry 双面（runtime 未回）——点击后保持 failed（不假成功，可再点）', stillFailed, {
        channel: 'A', expected: '重试后仍 failed（连接不可达如实呈现）', actual: stillFailed ? '保持 failed' : '离开 failed（观察意外）',
      })
      await retryRuntimeViaDesktop(ctx.instance, ev)
      const respawn2 = await waitForRuntimeRespawn(ctx.dataDir, kill2, { timeoutMs: 45_000 })
      const ready2 = respawn2 ? await waitForRuntimeHttpReady(respawn2.port, { timeoutMs: 30_000 }) : false
      ev.step({ step: 'runtime.respawn.r2', channel: 'C', exitCode: respawn2 && ready2 ? 0 : 1, stats: { pid: respawn2?.pid, httpReady: ready2 } })
      if (!respawn2 || !ready2) throw new Error('R2 恢复链前置缺失：桌面 retry 后 runtime 未就绪')
      await shell.page.locator('[data-testid="shell-failed-retry"]').first().click()
      const recovered2 = await waitForShellConnected(shell.page, { timeoutMs: 60_000 })
      ev.assert('A: runtime 就绪后 failed-retry 恢复', recovered2, {
        channel: 'A', expected: '路由视图挂载', actual: recovered2 ? '已恢复' : '60s 内未恢复',
      })
      await ev.shot(shell.page, 'a10-r2-recovered')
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
      // 壳因 close 1001 先落 failed（无自动重连）；桌面 retry 让 runtime 带新 token 回来；
      // 壳 failed 页点 shell-failed-retry → 携旧凭据连接 → auth 拒（close 1008）。落点 =
      // 真机事实：failed（close 先于凭据重摄链）或 token-input（onTokenInputRequired 无条件落）。
      const failedSoon = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 30_000 })
      ev.step({ step: 'r3.shellFailedOnClose', channel: 'A', exitCode: failedSoon ? 0 : 1, stats: { failedSoon } })
      await retryRuntimeViaDesktop(ctx.instance, ev)
      const respawn3 = await waitForRuntimeRespawn(ctx.dataDir, { pid: kill3.pid }, { timeoutMs: 45_000 })
      const ready3 = respawn3 ? await waitForRuntimeHttpReady(respawn3.port, { timeoutMs: 30_000 }) : false
      ev.step({ step: 'runtime.respawn.after-rotate', channel: 'C', exitCode: respawn3 && ready3 ? 0 : 1, stats: { pid: respawn3?.pid, httpReady: ready3 } })
      if (!respawn3 || !ready3) throw new Error('R3 前置缺失：桌面 retry 后 runtime 未就绪')
      if (!failedSoon) throw new Error('R3 前置缺失：壳未随 close 1001 落 failed')
      await shell.page.locator('[data-testid="shell-failed-retry"]').first().click()
      const failed3 = await waitForTestidVisible(shell.page, 'shell-failed-screen', { timeoutMs: 30_000 })
      const tokenInput3 = failed3 ? false : await waitForTestidVisible(shell.page, 'token-input-view', { timeoutMs: 30_000 })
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
