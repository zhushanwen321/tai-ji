/**
 * chat-log-reconnect-restart —— 真机 T2（docs/chat-log/acceptance.md T2 行）。
 *
 * 两形态（同一实例内串行）：
 *   ② 流式中 WS 断连重连（routeWebSocket sever/restore + 产品自身的 visibility 重连入口）
 *   ① 流式中重启 runtime（SIGKILL runtime → supervisor 广播 runtime-failed 等手动重试 →
 *      剧本点连接屏 runtime-retry-btn → 新 runtime 进程 + 端口迁移重连）
 *
 * 断言（acceptance T2 行）：
 *   - 重连后对话流无重复（每个哨兵恰好一份）
 *   - isGenerating：流式中 true（停止位在场）/ 结束后 false（停止位消失）
 *   - pathVersion.instance 跨 runtime 重启必变；新快照 watermark 不低于旧值且等于文件行号减一
 *   - 诊断记录 reason=runtime-restart（重启形态）/ reconnect（重连形态）
 *   - 崩溃恢复横幅：runtime 重启后不复活（一次性通知语义）；同进程重连后仍在
 *   - 失效 skill 注入提示：notice{kind:'skill'} 记录同进程重连后仍在（DOM 内联行对含
 *     `<taiji-skill/>` 的文本结构性不可达，见段 3.5 / 段 5 注释）
 *
 * 轮次编排（faux 队列驻 pi 进程内存，见 faux.responses 注释）：
 *   P1 → step1 短回合（落成）→ 杀 pi → 等 crashExit 上报 → P1B 触发惰性恢复
 *   （队列回队首，吃的还是 step1）→ 横幅 + 恢复轮落成 → P2 → step2 长回合（sever 落在
 *   其流式窗口内）→ 重连自愈 → P3 → step3 长回合（SIGKILL runtime 落在其窗口内）。 *
 * 断言口径（宿主裁决 2026-11-29，docs/chat-log/t1-rootcause.md §4 F2/F3）：
 * - F2 哨兵收集根 = `[data-testid="message-stream"]`：TurnRail 的 agent 摘要（第一条非空
 *   assistant 正文）是合法产品表面，按 body 全文收集会把摘要算成消息重复。
 * - F3 skill 覆盖面改用失效 skill（不存在的 name → skill_missing 降级分支）：成功注入按
 *   D8 契约静默不产提示，成功面没有可断言的记录。
 *
 * 形态 ① 现行契约（宿主裁决 2026-11-30，t1-rootcause.md §4 F8）：ADR-0190 已退役 runtime
 * 自动重启——SIGKILL 后 supervisor 广播 `runtime-failed` 并等用户手动重试（连接屏
 * `runtime-retry-btn` → IPC runtime-restart → supervisor.restartRuntime）。本剧本按现行
 * 契约立断言：崩溃广播与「无自动重启」→ failed 屏 → 剧本代用户点重试 → 回到 connected →
 * 新进程从文件长度建立游标（pathVersion.instance 换代、watermark 单调）→ 投影整体
 * 替换零重复 → 一次性通知（崩溃横幅）不复活。在飞回合随 runtime 死亡：其正文从未落 pi
 * 文件（assistant entry 在 message_end 才 append），重启后投影 = 文件真值，故该回合哨兵
 * 计数 0 是正确终态（不断言其复活）。
 *
 * 退出标记（acceptance 预期列）：RECONNECT_NO_DUPLICATE / W_MONOTONIC。
 *
 * 装配与驱动依据：
 * - faux 通道（SKILL.md §1.1）+ TAIJI_FAUX_TPS 拉长流式窗口；
 * - WS 断连手段沿用 p1-disconnect-selfheal 实测形态（page.routeWebSocket 拦 renderer→runtime
 *   WS，先装路由再 page.reload() 让 renderer 连接进入路由代；sever = 关全部服务端腿）；
 * - 重连入口 = 产品自身的 visibility 监听（use-connection：切回可见且未连接 → 用上次
 *   url/凭据重连）——ws-client 无自动重连定时器（ADR-0190 零定时器），本剧本以合成
 *   visibilitychange 事件驱动该产品路径（等价于用户切回前台）；
 * - runtime 重启手段 = runtimePidOf + SIGKILL（形态 ① 的故障注入），恢复 = 点连接屏
 *   runtime-retry-btn（App.vue onRetry → IPC runtime-restart → supervisor.restartRuntime）
 *   等实例 waitReady + composer-box 回场；
 * - pi 崩溃手段 = 精确定位被测 session 的 pi 进程后 SIGKILL（runtime 直系子进程 + `--mode rpc`
 *   + 实际 cwd=会话 cwd 三锚定合取，零命中/多命中抛错，禁取第一个；依据见
 *   locateSessionPiProcess 注释——p0-stall-kill9 的「command 含 repo 路径」匹配式在本
 *   形态会命中本 worktree 全部 pi 进程，首跑实测杀错进程致横幅断言超时），并**先等
 *   runtime 的 crashExit 上报行落盘**再发下一轮（SIGKILL 与 prompt 相隔一次 RPC 往返，
 *   exit 事件未收敛时 ensureActive 快路径会把死 client 当活进程返回 → prompt 写进死管道 →
 *   投递终败 → 恢复链不触发、横幅永不产生；等确定性事实而非等时间）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readLaunchLog, readRuntimeLog, readRuntimePort, runtimePidOf, signalPid } from './lib-conn-datasync.mjs'

/**
 * 正文哨兵（每个 assistant 轮一个；重连/重启后各恰好一份）。
 */
/**
 * 正文哨兵（每个 assistant 轮一个）：
 * - SENTINEL_LANDED：step 2 回合的哨兵——回合已落成且落盘，重连 / 重启后各恰好一份；
 * - SENTINEL_KILLED_INFLIGHT：step 3 回合的哨兵——SIGKILL runtime 落在其流式窗口内，pi 随
 *   runtime 死亡，assistant entry 从未落盘（message_end 才 append）→ 重启后投影 = 文件真值，
 *   计数 0 是正确终态（段 6 断其不幽灵复活，不断言复活）。
 */
const SENTINEL_LANDED = 'RST-TEXT-1'
const SENTINEL_KILLED_INFLIGHT = 'RST-TEXT-2'

/**
 * 失效 skill 名（F3，同 T1 口径）：刻意取不存在的 name 走 `skill_missing` 失效分支——
 * 成功注入按 D8 契约静默（不产 notice），成功面没有可断言的提示行。保留 `chat-log-probe`
 * 前缀约定便于在证据里辨认本剧本的覆盖面。
 */
const MISSING_SKILL_NAME = 'chat-log-probe-missing'

/** notice{kind:'skill'} 记录过滤（F3 覆盖面：runtime 记录侧，DOM 内联行本形态不可达，见头注）。 */
const noticeBodyOf = (record) => record?.payload ?? record ?? {}
function skillNoticeRecordsOf(dump) {
  const records = [
    ...(Array.isArray(dump?.notices) ? dump.notices : []),
    ...(Array.isArray(dump?.records) ? dump.records : []),
  ]
  const matched = records.filter((record) =>
    record?.kind === 'skill' || (record?.kind === 'notice' && noticeBodyOf(record).kind === 'skill'),
  )
  const byKey = new Map()
  for (const record of matched) {
    const key = record?.key ?? noticeBodyOf(record).key
    if (typeof key === 'string' && key !== '') byKey.set(key, record)
    else byKey.set(Symbol(), record)
  }
  return [...byKey.values()]
}

export const meta = {
  id: 'chat-log-reconnect-restart',
  priority: 'P0',
  title: 'T2：WS 断连重连 + runtime 重启——零重复 / pathVersion 换代 / 诊断 reason / 一次性通知语义',
  covers: ['chat.send', 'chat.stream', 'session.history', 'chat.reload-equiv', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 540,
  // restore 后必须继续对话（段 3 的惰性恢复轮 + 段 6 的重启后轮）：faux 扩展的进程级
  // once 播种在「pi 进程内 factory 跑第二次」（session_start 侧重载行为）时会让**新 core**
  // 拿空队列 → 后续 turn 命中 `No more faux responses queued`（fixture 注释已实证该形态）。
  // 本 env 是 fixture 的显式退出通道：每次 factory 都播种，队列跨 reload 不回卷也不空转。
  env: { TAIJI_FAUX_RESEED_ON_RELOAD: '1' },
  faux: {
    tps: 6,
    responses: [
      // step 1 = 短回合（正常落成）。**被消费两次**：faux 响应队列驻 pi 进程内存
      // （packages/runtime/src/__tests__/fixtures/faux-llm-ext.ts createFauxCore +
      // setResponses，进程级 once 播种），pi 崩溃后 restore 起的是新进程 → 队列回到队首，
      // 故「杀 pi 后触发惰性恢复」那一轮吃的仍是 step 1。文案不含任何哨兵，两轮消费都
      // 不影响 RST-TEXT-1/2 的出现次数断言。
      { text: 'RST-RECOVER 短回复：建立一个已落成的回合；pi 崩溃恢复后这一轮会被再消费一次。', stopReason: 'stop' },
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
          'RST-TEXT-2 runtime 重启形态的长正文：第一段铺陈——runtime 重启后从 pi 会话文件建立游标，' +
          'pathVersion.instance 换代、watermark 单调，消费方按新快照整体替换投影。第二段补充——一次性通知（pi 崩溃' +
          '恢复横幅、skill 注入提示行）无文件侧对应，重启后随新种子消失，同进程重连则仍在。第三段继续' +
          '填充长度，保证杀 runtime 的动作稳定落在流式窗口内，最后给出结尾标记供对账。',
        stopReason: 'stop',
      },
    ],
  },
  provable: [
    '同进程重连后对话流零重复（每个哨兵恰好一份）',
    'isGenerating：流式中停止位在场，回合结束后消失',
    'runtime 重启后 pathVersion.instance 变化，新快照 watermark 不低于旧值且等于文件行号减一',
    '诊断记录 reason=reconnect（重连形态）/ reason=runtime-restart（重启形态，含手动重试后的重连）',
    '崩溃恢复横幅：runtime 重启后不复活；同进程重连后仍在且恰好一份',
    '失效 skill 注入提示：notice{kind:skill} 记录同进程重连后仍在且条数不变（不重复）',
    'runtime 重启期间快照同样来自 pi 会话文件（watermark 与文件行号对拍）',
    'runtime 意外退出的现行契约（ADR-0190）：广播 runtime-failed 等手动重试、无自动重启；页面切 failed 屏且重试按钮可驱动',
  ],
  notProvable: [
    '真实网络分区/网卡断开形态（本剧本断连 = WS 路由层关闭，页面与 runtime 进程均本地存活）',
    '重连入口以合成 visibilitychange 驱动产品的 visibility 重连路径（ws-client 无自动重连定时器，ADR-0190 零定时器）；等价于用户切回前台，非真实焦点事件',
    '手动重试以剧本点击 runtime-retry-btn 驱动（等价用户点击；IPC runtime-restart → supervisor.restartRuntime 的真实键鼠路径不进剧本）',
    'skill 注入提示的 DOM 面（toast / skill-notice-inline 内联行）：含 `<taiji-skill/>` 的文本按 skill-input-marker-pollution 裁决不走投递标记（session-delivery-registry isUnmarkedEntry → SKILL_MARKER_OPEN_RE），publishSkillNotices 从发送文本提取不到 clientUuid → 无内联锚；本剧本的 skill 覆盖面断在 runtime notice{kind:skill} 记录上',
    '「杀哪个 pi 进程」不靠 argv 宽匹配 / 顺序 / 时间推断：定位 = runtime 直系子进程 ∩ `--mode rpc` ∩ 实际 cwd=会话 cwd，零命中或多命中即抛错（列候选清单）不做兜底；被测 session 的 pi 尚未成为 runtime 直系子进程时本形态不可判定',
    '重启形态在飞回合的续流：pi 随 runtime 死亡，其正文从未落 pi 文件（assistant entry 在 message_end 才 append）——重启后该回合哨兵计数 0 是正确终态，不断言其复活',
  ],
}

/** 元素直接文本子节点包含 needle 的次数（出现次数的 DOM 判据；根 = message-stream）。
 *
 * F2 断言口径（同 T1）：TurnRail 浮层的 agent 摘要（summarize-turn 取第一条非空 assistant
 * 正文，常驻 DOM）与 bash 块的 command/output 是合法产品表面，按 body 全文收集会把它们
 * 算成消息重复；哨兵收集与正文计数只认 message-stream。
 */
async function countOwnText(page, needle) {
  return page.evaluate((n) => {
    const root = document.querySelector('[data-testid="message-stream"]')
    if (root === null) return -1
    let count = 0
    for (const el of Array.from(root.querySelectorAll('*'))) {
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

/**
 * 进程实际 cwd（lsof -d cwd -F n：输出形如 `p<pid>` / `fcwd` / `n<path>`）。
 * macOS 上 /var 是 /private/var 的符号链接，lsof 报的是解析后的真实路径——比较前必须
 * realpath 化（见 samePath）。
 * @returns {string|null} 取不到（进程已退出 / lsof 不可用）时返回 null。
 */
function processCwdOf(pid) {
  let out
  try {
    out = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-F', 'n'], { encoding: 'utf8', timeout: 10_000 })
  } catch {
    return null
  }
  for (const line of String(out.stdout ?? '').split('\n')) {
    const t = line.trim()
    if (t.startsWith('n')) return t.slice(1)
  }
  return null
}

/** 路径相等判定：字面相等或 realpath 后相等（/var → /private/var 链接形态）。 */
function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a === b) return true
  let ra = a
  let rb = b
  try {
    ra = fs.realpathSync(a)
  } catch {
    /* 路径不存在时退回原值 */
  }
  try {
    rb = fs.realpathSync(b)
  } catch {
    /* 同上 */
  }
  return ra === rb
}

/**
 * 精确定位「被测 session 的主 agent pi 进程」——禁「取第一个候选」。
 *
 * 三锚定合取（缺一即抛，不猜、不用顺序/时间兜底）：
 *   ① ppid = runtime 直系子进程：runtime 进程 pid 由 runtimePidOf(dataDir) 取
 *      （lsof LISTEN 持有者 + --builtin-plugins-dir 指纹），主 agent pi 恒为 runtime
 *      spawn 的直系子进程（packages/runtime/src/infra/pi/rpc-client.ts:397
 *      `spawn(piCmd, args, { cwd: spawnCwd, … })`，无中间 shell / 无进程组中介）；
 *   ② command 含 `--mode rpc`：pi CLI 的 RPC 形态标记（PI_SPAWN_MODE_ARGS）；
 *   ③ 实际 cwd === 被测 session 的 cwd：spawn 侧 cwd 即会话 cwd，lsof 读 OS 真值。
 * 恰好一个命中才采用；零命中或多命中都抛错，错误文案列出全部候选（pid + ppid + cwd）。
 *
 * 为什么废弃「command 含 repo 路径 + 取第一个」：pi 的 argv 本身不含 repo 路径，命中来自
 * `--extension <repo>/apps/electron/resources/extensions/...` 这类值——该匹配器对本
 * worktree 的**全部** pi 进程（本实例其它 session 的 pi、subagent 的 pi）一律命中，再取
 * 第一个就杀错进程。T2 首跑实测：matched=5、杀到的不是被测 session 的 pi，runtime 日志
 * 全程无 `[pi-respawn] … pi process died unexpectedly` 行（crashExit 的唯一 warn），
 * 崩溃恢复横幅因此永不产生——剧本缺陷，不是实现缺陷。
 *
 * @returns {{pid:number, ppid:number, cwd:string|null, command:string, runtimePid:number, directChildren:Array}}
 */
function locateSessionPiProcess(dataDir, sessionCwd) {
  const runtimePid = runtimePidOf(dataDir)
  if (!runtimePid) {
    throw new Error('pi 定位链第①步失败：runtimePidOf(dataDir) 零命中（runtime 未就绪或端口文件缺失）——无法收窄到 runtime 直系子进程，不做宽匹配兜底')
  }
  const out = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 15_000 })
  const directChildren = []
  for (const line of String(out.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!m) continue
    if (Number(m[2]) !== runtimePid) continue
    if (!m[3].includes('--mode rpc')) continue
    directChildren.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3].slice(0, 200) })
  }
  const candidates = directChildren.map((c) => ({ ...c, cwd: processCwdOf(c.pid) }))
  const hits = candidates.filter((c) => samePath(c.cwd, sessionCwd))
  if (hits.length !== 1) {
    const listing = candidates.map((c) => `pid=${c.pid} ppid=${c.ppid} cwd=${c.cwd ?? '(不可读)'}`).join('\n  ')
    throw new Error(
      `pi 定位失败：runtime(pid=${runtimePid}) 直系 --mode rpc 子进程中 cwd 与会话 cwd 相等的有 ${hits.length} 个（要求恰好 1 个）。\n` +
      `  会话 cwd=${sessionCwd}\n  候选（${candidates.length} 个）：\n  ${listing || '(无)'}\n` +
      `  不取第一个、不按顺序猜：零命中说明该 session 的 pi 尚无 runtime 直系子进程关系，多命中说明 cwd 判据不足以收窄，两者都不可判定。`,
    )
  }
  return { ...hits[0], runtimePid, directChildren: candidates }
}

/** 新建一条独立协议连接（runtime 重启后旧连接的 WS 已死，缓存句柄不可复用）。 */
async function freshProtocol(dataDir) {
  const { createProtocol } = await import('../scripts/lib/protocol.mjs')
  return createProtocol({ dataDir, runtimePort: readRuntimePort(dataDir) })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const gotchas = [
    'faux 响应队列驻 pi 进程内存（createFauxCore + setResponses）：pi 崩溃后 restore 起新进程 → 队列回队首，故「杀 pi 后触发惰性恢复」那一轮吃的仍是 step 1 短回复，之后才轮到 step 2/3 两个长回合——剧本按四轮 prompt 设计，不是三轮',
    '断连即整屏切「连接中…」过渡屏（App.vue 非 connected 分支卸载 AppShell）——断连窗口内对话 DOM 不可断言',
    '重连入口 = 产品 visibility 监听（ws-client 零自动重连定时器）；剧本以合成 visibilitychange 驱动',
    'runtime 重启（形态 ①）后页面切 failed 屏（ws onclose + supervisor runtime-failed 广播，ADR-0190 无自动重启）：恢复入口 = 连接屏 runtime-retry-btn（IPC runtime-restart → supervisor.restartRuntime），剧本代用户点击；点完到 connected 之间 AppShell 卸载，对话 DOM 同样不可断言',
    'runtime 重启后 pi 随 runtime 一起死，在飞回合不可能续流——isGenerating 复位为 false 是正确终态；该回合正文从未落 pi 文件（assistant entry 在 message_end 才 append），重启后投影 = 文件真值，其哨兵计数 0 不断言复活',
    '哨兵收集根 = message-stream：TurnRail 的 agent 摘要（第一条非空 assistant 正文）是合法产品表面，按 body 收会把摘要算成消息重复',
    'skill 覆盖面用失效 skill（chat-log-probe-missing）：成功注入按 D8 静默不产 notice；含 <taiji-skill/> 的文本不走投递标记 → 提示行只有 notice 记录，没有内联行',
    '杀 pi 后必须等 runtime 的 crashExit 上报行落盘再发下一轮：SIGKILL 与 prompt 相隔一次 RPC 往返，exit 事件未收敛时 ensureActive 快路径把死 client 当活进程返回 → prompt 写进死管道 → 投递终败 → 恢复链不触发（等确定性事实，非等时间）',
    '杀 pi 后必须重订协议连接：崩溃收敛链把全部 session 订阅者摘掉（clear-session subscribersRemoved=2 = 渲染进程 WS + 本协议连接），渲染进程由 onSessionRestored 自动重订、本连接不会——不重订则恢复轮起所有 session 帧丢失，waitTurnEnd 只能超时收场',
    '杀 pi 前必须精确定位被测 session 的 pi：runtime 直系子进程 + --mode rpc + 实际 cwd=会话 cwd 三锚定合取，零命中/多命中抛错——按「command 含 repo 路径」匹配会命中本 worktree 全部 pi 进程，取第一个即杀错（横幅断言超时的根因）',
    '形态 ① 杀 runtime 后旧协议连接随进程死亡：logDump / history 断言必须新建协议连接（freshProtocol 读新端口文件）；且须先等新进程的 reason=runtime-restart 重同步诊断落盘再断 watermark/pathVersion——reattach 与渲染进程重连并行，早到会读到未建立游标的快照',
  ]
  const ui = ctx.ui
  const page = await instance.page()

  // ── 段 0：临时 cwd（skill 覆盖面用失效 skill，不落项目级 skill 目录）────────
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-rst-'))
  log(`临时 cwd=${cwd}（无 .taiji/skills：skill 覆盖面走失效分支 ${MISSING_SKILL_NAME}）`)

  // ── 段 1：WS 路由 + reload 进路由代（形态 ② 的断连手段前提）────────
  const runtimePort = readRuntimePort(dataDir)
  const activeServerLegs = new Set()
  let severed = false
  await page.routeWebSocket(
    (url) => url.port === String(runtimePort),
    (ws) => {
      if (severed) {
        void ws.close().catch(() => {})
        return
      }
      // 记下服务端腿：sever 时必须关**已建立**的连接，只翻旗标对新连接生效、既有腿不断
      // （p1-disconnect-selfheal 实测形态）——不断既有腿则页面看不到断连、无过渡屏、
      // 也无 reason=reconnect 的重同步诊断。
      activeServerLegs.add(ws.connectToServer())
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
    await protocol.send(sid, `RST-PROMPT-1 首轮 <taiji-skill name="${MISSING_SKILL_NAME}"/> 开始。`)
    await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
    ev.assert('B: 首轮正常落成', true, { channel: 'B', expected: 'message.complete', actual: 'ok' })

    let sessionFile = created.session?.sessionFile
    if (typeof sessionFile !== 'string') {
      const listed = await protocol.call('session.list', {}, { timeoutMs: 60_000 })
      sessionFile = (listed.groups ?? []).flatMap((group) => group.sessions ?? []).find((item) => item.id === sid)?.sessionFile
    }
    if (typeof sessionFile !== 'string' || !fs.existsSync(sessionFile)) {
      throw new Error(`首轮后仍无 sessionFile，无法对拍文件行号：${String(sessionFile)}`)
    }
    const fileLineCount = () => fs.readFileSync(sessionFile, 'utf8').split('\n').filter((line) => line.trim() !== '').length

    // ── 段 3：杀 pi → 崩溃恢复横幅（一次性 notice 记录的产生点）──────
    // 精确定位被测 session 的 pi：runtime 直系子进程 + --mode rpc + cwd=会话 cwd 三锚定合取，
    // 零命中/多命中都抛错（禁「取第一个」——首跑实测因此杀错进程，见 locateSessionPiProcess 注释）。
    const pi = locateSessionPiProcess(dataDir, cwd)
    ev.assert('C: 被测 session 的 pi 进程定位唯一（runtime 直系 + --mode rpc + cwd=会话 cwd）', samePath(pi.cwd, cwd) && pi.ppid === pi.runtimePid, {
      channel: 'C',
      expected: `恰好 1 个候选，ppid=${pi.runtimePid}，cwd=${cwd}`,
      actual: `pid=${pi.pid} ppid=${pi.ppid} cwd=${pi.cwd ?? '(不可读)'}（runtime 直系 --mode rpc 子进程共 ${pi.directChildren.length} 个）`,
    })
    signalPid(pi.pid, 'SIGKILL')
    ev.step({ step: 'pi.kill9', channel: 'C', exitCode: 0, stats: { pid: pi.pid, ppid: pi.ppid, cwd: pi.cwd, runtimePid: pi.runtimePid, directChildren: pi.directChildren.length } })

    // 等 runtime 自己的崩溃上报行落盘（确定性事实，非时间等待）：crashExit 的唯一 warn
    // （packages/runtime/src/services/session/pi-respawn.ts `pi process died unexpectedly`）。
    // 为什么必须等它再发下一轮：ensureActive 的快路径判据是 `client.exited`，而该标志由
    // child_process 的 exit 事件处理后置位——SIGKILL 与 prompt 之间隔着一次 RPC 往返
    // （首跑实测相隔 4ms，exit 事件 115ms 后才收敛），此刻快路径会把「已死但 runtime 尚
    // 未得知」的 client 当活进程返回 → prompt 写进死管道 → 投递终败（delivery failed
    // terminal，ADR-0122 ⑧ 首败即停）→ 恢复链根本不触发、崩溃横幅永不产生。
    // 等事实（runtime 已上报死亡）而非等时间：报告行落盘 = exit 事件已收敛 + 崩溃已登记，
    // 此后 ensureActive 必走 ensureRestored → onRestoreSuccess 发布 notice{pi-respawn}。
    const crashReportLine = `[pi-respawn] session ${sid} pi process died unexpectedly`
    const crashReported = await pollUntil(
      async () => (readRuntimeLog(dataDir).includes(crashReportLine) ? crashReportLine : null),
      { timeoutMs: 60_000, intervalMs: 100, label: 'runtime 上报 pi 崩溃（crashExit warn）' },
    ).then(() => true).catch(() => false)
    ev.assert('C: runtime 已上报被测 session 的 pi 崩溃（crashExit warn 落盘，杀对了进程）', crashReported, {
      channel: 'C',
      expected: crashReportLine,
      actual: crashReported ? '在场' : '60s 内未出现（定位杀错进程或 runtime 未感知死亡）',
    })

    // 杀 pi 后发下一轮：崩溃已登记 → lazy restore 成功 → notice{pi-respawn} → 崩溃恢复横幅
    // 先重订协议连接：崩溃收敛链（onSessionExit → removeSessionEntry → bus.clearSession）
    // 把**全部** session 订阅者摘掉（实测 clear-session subscribersRemoved=2 = 渲染进程 WS +
    // 本协议连接），渲染进程侧由 onSessionRestored → resubscribe 自动重订，本连接不会——
    // 不重订则恢复轮及其后所有 session 帧都收不到，waitTurnEnd 只能靠超时收场。
    await protocol.subscribe(sid)
    const since2 = protocol.events.length
    await protocol.send(sid, `RST-PROMPT-1B pi 崩溃后的惰性恢复轮（本发送触发 ensureActive → restore）<taiji-skill name="${MISSING_SKILL_NAME}"/>。`)
    // 崩溃恢复横幅：判据与断言同源——直接轮询 testid 计数。
    // testid 用 slot 形态（`respawn-notice-bar-slot`）：SystemNotice 给 RespawnNoticeBar 传了
    // `data-testid="respawn-notice-bar-slot"`，Vue 属性透传覆盖组件根自身的
    // `data-testid="respawn-notice-bar"`（实测：经 SystemNotice 渲染时前者在、后者不在，
    // packages/ui/src/features/chat/__tests__/SystemNotice.test.ts:158 即按 slot testid 断言）。
    // 判据取「两者任一」防将来任一侧改名漏判，但不用 innerHTML 字符串包含——
    // `respawn-notice-bar-slot` 含 `respawn-notice-bar` 前缀串，字符串判据与 locator 计数
    // 不是同一判据（曾据此把「横幅在场」判成真而计数为 0）。
    const BANNER_SEL = '[data-testid="respawn-notice-bar-slot"], [data-testid="respawn-notice-bar"]'
    const bannerCount = async () => page.locator(BANNER_SEL).count()
    const bannerPresent = await pollUntil(
      async () => ((await bannerCount()) >= 1 ? true : null),
      { timeoutMs: 120_000, intervalMs: 250, label: '崩溃恢复横幅在场（testid 计数 ≥ 1）' },
    ).then(() => true).catch(() => false)
    ev.assert('A: pi 崩溃恢复横幅在场（notice{pi-respawn} 记录投影）', bannerPresent && (await bannerCount()) === 1, {
      channel: 'A', expected: '轮询命中且计数 = 1', actual: `wait=${bannerPresent} count=${await bannerCount()}`,
    })
    // 恢复轮（prompt 2）吃的是重种子后的队首 step 1（faux 队列驻 pi 进程内存，新进程回队首）
    // ——短回合，等它落成以证明「惰性恢复后会话可用」，再进断连重连形态。
    const endRecover = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 240_000 })
    ev.assert('B: 惰性恢复后回合正常落成（restore 出的新 pi 可收发）', endRecover.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${endRecover.type} ${endRecover.payload?.stopReason ?? ''}`,
    })

    // ── 段 3.5：失效 skill 注入提示「在场」（notice 记录侧，F3）───────────
    // 前两轮 prompt 都带 <taiji-skill name="..."/> 且 name 不存在 → skill-injector 走
    // skill_missing 失效分支 → runtime 产 notice{kind:'skill'} 记录（成功注入按 D8 静默、
    // 零记录——这正是覆盖面改用失效 skill 的理由）。
    const dumpBeforeSever = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    const skillNoticesBeforeSever = skillNoticeRecordsOf(dumpBeforeSever)
    ev.assert(`A: 失效 skill 注入提示在场（${MISSING_SKILL_NAME} → skill_missing 降级分支，notice{kind:skill} 记录）`, skillNoticesBeforeSever.length >= 1 && skillNoticesBeforeSever.every((r) => noticeBodyOf(r).details?.reason === 'skill_missing'), {
      channel: 'A',
      expected: `>=1 条 notice{skill}，reason 恒 skill_missing`,
      actual: `${skillNoticesBeforeSever.length} 条`,
    })
    ev.attach('before-sever-logDump-summary', JSON.stringify({
      pathVersion: dumpBeforeSever.pathVersion,
      watermark: dumpBeforeSever.watermark,
      confirms: (dumpBeforeSever.confirms ?? []).length,
      notices: (dumpBeforeSever.notices ?? []).map(noticeBodyOf),
    }, null, 2))

    // ── 段 4：形态 ② —— 长回合流式中 sever WS → 回合在 runtime 侧照常完成 ──
    // 第三轮（restore 后队列的 step 2 = RST-TEXT-1 长回合）：先等流式启动，再 sever，
    // 让断连动作稳定落在流式窗口内。
    const since3 = protocol.events.length
    await protocol.send(sid, `RST-PROMPT-2 断连重连形态的长回合（本轮流式中将 sever WS）<taiji-skill name="${MISSING_SKILL_NAME}"/>。`)
    await pollBody(page, (h) => h.includes('RST-TEXT-1'), { timeoutMs: 120_000, label: '第二轮流式启动' })
    severed = true
    const legsAtSever = [...activeServerLegs]
    for (const leg of legsAtSever) {
      await leg.close().catch(() => {})
    }
    activeServerLegs.clear()
    ev.step({ step: 'ws.severed', channel: 'C', exitCode: 0, stats: { legs: legsAtSever.length } })
    // 断连窗口内页面切过渡屏（App.vue 非 connected 分支）
    const severedHtml = await pollBody(page, (h) => h.includes('connecting-screen'), { timeoutMs: 30_000, label: '断连过渡屏' }).catch(() => '')
    ev.assert('A: 断连窗口页面切连接过渡屏（断连成立的用户可见面）', severedHtml.includes('connecting-screen'), {
      channel: 'A', expected: 'connecting-screen', actual: `present=${severedHtml.includes('connecting-screen')}`,
    })

    // 回合在 runtime 侧继续（pi 与 runtime 都活着；协议连接独立于页面 WS）
    const end2 = await protocol.waitTurnEnd(sid, { since: since3, timeoutMs: 240_000 })
    ev.assert('B: 断连期间回合在 runtime 侧照常完成', end2.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end2.type} ${end2.payload?.stopReason ?? ''}`,
    })

    // ── 段 5 前的 notice 基线（重连不变量的正确基准）──────────────────
    // P2 也带 `<taiji-skill/>` 失效标签 → skill_missing 分支在 P2 投递时合法地产出**第二条**
    // notice{skill} 记录（T-f F6 后恢复窗口记录不再被 no-op 门丢弃）。段 3.5 的基线取自 P2
    // 之前，直接用它做「重连后条数不变」的基准会把 P2 的合法新增误判成重连重复（实测红）。
    // 基准改在「重连动作之前、P2 回合已落成之后」取：断言的语义 = 重连本身不增不减 notice
    // 记录（既不断连复活旧 notice，也不因重连二次投影）。
    const dumpBeforeReconnect = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    const skillNoticesBeforeReconnect = skillNoticeRecordsOf(dumpBeforeReconnect)

    // ── 段 5：restore + 产品 visibility 重连入口 → 自愈断言 ──────────
    severed = false
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await pollBody(page, (h) => h.includes('RST-TEXT-1') && h.includes('composer-box'), { timeoutMs: 90_000, label: '重连后对话流回场' })

    // reason=reconnect 的重同步诊断记录（connected 边沿的 resubscribeAll / refreshHistory）
    const reconnectWindow = readRuntimeLog(dataDir)
    const reconnectReasonLines = [...reconnectWindow.matchAll(/\[chat-log\] resync [a-z.]+ \{[\s\S]*?\n/g)]
      .map((m) => m[0])
      .filter((l) => l.includes('"reason":"reconnect"'))
    ev.assert('C: 重连的重同步诊断记录带 reason=reconnect', reconnectReasonLines.length > 0, {
      channel: 'C',
      expected: '至少一条 [chat-log] resync {"reason":"reconnect", ... }',
      actual: `${reconnectReasonLines.length} 条`,
    })
    ev.attach('reconnect-resync-lines', reconnectReasonLines.slice(-3).join('\n'))

    // 已落盘回合的哨兵才可断「恰好一份」：段 5 时只消费到 step 2，step 3 的在飞回合哨兵
    // 尚未产生——对未产出的哨兵断 1 是口径错（首跑实测恒 0 的红，见 SENTINEL 常量注释）。
    const landedAfterReconnect = await countOwnText(page, SENTINEL_LANDED)
    ev.assert(`A: 重连后 ${SENTINEL_LANDED} 出现次数 = 1（零重复）`, landedAfterReconnect === 1, { channel: 'A', expected: 1, actual: landedAfterReconnect })
    const bannerAfterReconnect = await page.locator(BANNER_SEL).count()
    ev.assert('A: 崩溃恢复横幅同进程重连后仍在且恰好一份', bannerAfterReconnect === 1, {
      channel: 'A', expected: 1, actual: bannerAfterReconnect,
    })
    // 失效 skill 注入提示：同进程重连后仍在（notice{kind:'skill'} 记录条数不变、不新增不丢失）。
    // DOM 内联行（skill-notice-inline）对含 `<taiji-skill/>` 的文本结构性不可达——该文本按
    // skill-input-marker-pollution 裁决不走投递标记（session-delivery-registry
    // isUnmarkedEntry → SKILL_MARKER_OPEN_RE），publishSkillNotices 提取不到 clientUuid →
    // 无内联锚；可得性由 runtime 记录承载（api.md 对账表 SkillNoticeInline 行归类「记录（新）」）。
    const dumpAfterReconnect = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    const skillNoticesAfterReconnect = skillNoticeRecordsOf(dumpAfterReconnect)
    ev.assert('A: 失效 skill 注入提示同进程重连后仍在且不重复（notice{kind:skill} 记录条数不变）', skillNoticesAfterReconnect.length === skillNoticesBeforeReconnect.length, {
      channel: 'A',
      expected: skillNoticesBeforeReconnect.length,
      actual: skillNoticesAfterReconnect.length,
    })
    const generatingAfterReconnect = await hasStopButton(page)
    ev.assert('A: 重连后 isGenerating 已复位（回合已结束，停止位消失）', generatingAfterReconnect === false, {
      channel: 'A', expected: '无 stop-btn', actual: `present=${generatingAfterReconnect}`,
    })

    log('RECONNECT_NO_DUPLICATE')

    // ── 段 6：形态 ① —— 流式中 SIGKILL runtime → runtime-failed 广播 → 手动重试 → 重连 ────
    // 第四轮（restore 后队列的 step 3 = RST-TEXT-2 长回合）：runtime 重启形态。
    await protocol.send(sid, `RST-PROMPT-3 runtime 重启形态的长回合（本轮流式中将重启 runtime）<taiji-skill name="${MISSING_SKILL_NAME}"/>。`)
    await pollBody(page, (h) => h.includes('RST-TEXT-2'), { timeoutMs: 120_000, label: '第三轮流式启动' })
    const generatingBeforeKill = await hasStopButton(page)
    ev.assert('A: 杀 runtime 前 isGenerating = true（停止位在场）', generatingBeforeKill === true, {
      channel: 'A', expected: 'stop-btn 在场', actual: `present=${generatingBeforeKill}`,
    })

    const beforeRestartHistory = await protocol.call('session.history', { sessionId: sid, reason: 'runtime-restart' }, { timeoutMs: 60_000 })
    const oldPathVersion = beforeRestartHistory.pathVersion
    const oldWatermark = Number(beforeRestartHistory.watermark)
    const rtPid = runtimePidOf(dataDir)
    if (!rtPid) throw new Error('未定位到 runtime 进程 PID')
    const launchLogLen = readLaunchLog(dataDir).length
    signalPid(rtPid, 'SIGKILL')
    ev.step({ step: 'runtime.kill9', channel: 'C', exitCode: 0, stats: { pid: rtPid } })

    // ADR-0190 现行契约：意外退出不自动重启——supervisor 广播 runtime-failed 等用户手动重试
    // （runtime-supervisor.ts onRuntimeExit：`Process exited unexpectedly (code N) — broadcasting
    // runtime-failed, waiting for manual retry`）。等这条确定性事实落盘（非等时间）。
    const failedTail = await pollUntil(
      async () => {
        const tail = readLaunchLog(dataDir).slice(launchLogLen)
        return /Process exited unexpectedly \(code \d+\) — broadcasting runtime-failed/.test(tail) ? tail : null
      },
      { timeoutMs: 60_000, intervalMs: 250, label: 'supervisor 广播 runtime-failed（等手动重试）' },
    ).then((tail) => tail).catch(() => '')
    ev.assert('C: runtime 意外退出 → 广播 runtime-failed、等待手动重试（ADR-0190 现行契约）', /Process exited unexpectedly/.test(failedTail) && /broadcasting runtime-failed/.test(failedTail), {
      channel: 'C',
      expected: 'Process exited unexpectedly (code N) — broadcasting runtime-failed, waiting for manual retry',
      actual: failedTail.split('\n').filter((l) => /Process exited|runtime-failed/.test(l)).slice(-2).join(' | ') || '(60s 内未出现)',
    })
    // 无自动重启：同一窗口内不出现旧自动重启形态的成功行（Restart succeeded on port）
    ev.assert('C: 无自动重启（窗口内不出现 Restart succeeded on port）', !/Restart succeeded on port/.test(failedTail), {
      channel: 'C', expected: '窗口内零命中', actual: `${(failedTail.match(/Restart succeeded on port/g) ?? []).length} 处`,
    })
    ev.attach('runtime-failed-launch-tail', failedTail.slice(-3000))

    // 页面切 failed 屏：ws onclose + IPC runtime-failed → App.vue failed 分支（重试按钮在场）
    const RETRY_SEL = '[data-testid="runtime-retry-btn"]'
    const retryBtnCount = async () => page.locator(RETRY_SEL).count()
    const failedScreen = await pollUntil(
      async () => ((await retryBtnCount()) >= 1 ? true : null),
      { timeoutMs: 60_000, intervalMs: 250, label: 'failed 屏 runtime-retry-btn 在场' },
    ).then(() => true).catch(() => false)
    ev.assert('A: runtime 崩溃后页面切 failed 屏（runtime-retry-btn 手动重试入口在场）', failedScreen && (await retryBtnCount()) === 1, {
      channel: 'A', expected: '轮询命中且计数 = 1', actual: `wait=${failedScreen} count=${await retryBtnCount()}`,
    })

    // 用户（剧本代）点重试 → IPC runtime-restart → supervisor.restartRuntime → 新进程 + 新端口
    await ui.click(`css=${RETRY_SEL}`, { timeoutMs: 30_000 })
    ev.step({ step: 'runtime.manual-retry', channel: 'C', exitCode: 0 })
    const readyAfter = await instance.waitReady({ timeoutMs: 180_000 })
    ev.step({ step: 'runtime.ready', channel: 'C', exitCode: 0, stats: { runtimePort: readyAfter.runtimePort } })

    // 等页面重连（restartRuntime spawn → listen-ready → runtime-port 广播 → 连接迁移）
    await pollBody(page, (h) => h.includes('composer-box'), { timeoutMs: 120_000, label: '手动重试后页面重连' })

    // 等新进程产出 runtime-restart 重同步诊断（确定性事实）；诊断必须带文件水位与路径版本。
    const restartReady = await pollUntil(
      async () => {
        const text = readRuntimeLog(dataDir)
        return /\[chat-log\] resync [a-z.]+ \{[\s\S]*?(?:"reason"|reason):\s*"runtime-restart"[\s\S]*?\n/.test(text)
          && /(?:"pathVersion"|pathVersion):/.test(text)
          && /(?:"leafEntryId"|leafEntryId):/.test(text)
          ? text
          : null
      },
      { timeoutMs: 120_000, intervalMs: 500, label: 'runtime-restart 重同步诊断落盘' },
    ).then((tail) => tail).catch(() => '')
    ev.assert('C: 新进程产出 reason=runtime-restart 重同步诊断', /(?:"reason"|reason):\s*"runtime-restart"/.test(restartReady), {
      channel: 'C', expected: 'reason=runtime-restart + pathVersion + leafEntryId', actual: restartReady ? '在场' : '(120s 内未出现)',
    })
    ev.attach('restart-resync-lines', restartReady.split('\n').filter((l) => /chat-log] resync/.test(l)).slice(-3).join('\n'))

    // 新协议连接（旧连接随 runtime 死亡；freshProtocol 读新端口文件）
    const proto2 = await freshProtocol(dataDir)
    let historyAfterRestart
    let dump
    try {
      historyAfterRestart = await proto2.call('session.history', { sessionId: sid, reason: 'runtime-restart' }, { timeoutMs: 60_000 })
      dump = await proto2.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    } finally {
      await proto2.close().catch(() => {})
    }
    ev.assert('C: runtime 重启后 pathVersion.instance 必变', Boolean(oldPathVersion?.instance)
      && historyAfterRestart.pathVersion?.instance !== oldPathVersion.instance, {
      channel: 'C', expected: `≠ ${oldPathVersion?.instance}`, actual: historyAfterRestart.pathVersion?.instance,
    })
    ev.assert('C: runtime 重启后 watermark 单调且等于文件行数 - 1', Number(historyAfterRestart.watermark) >= oldWatermark
      && Number(historyAfterRestart.watermark) === fileLineCount() - 1, {
      channel: 'C', expected: `>= ${oldWatermark} 且 = ${fileLineCount() - 1}`, actual: `${historyAfterRestart.watermark}（文件行数=${fileLineCount()}）`,
    })
    ev.assert('C: 协议连接无 message.epoch 帧', protocol.events.every((event) => event.type !== 'message.epoch'), {
      channel: 'C', expected: 0, actual: protocol.events.filter((event) => event.type === 'message.epoch').length,
    })
    const confirms = Array.isArray(dump.confirms) ? dump.confirms : []
    const confirmOrdinals = confirms.map((entry) => entry.ordinal)
    const fileOrdinals = new Set(Array.from({ length: fileLineCount() }, (_, index) => index))
    ev.assert('C: 重启后确认序号唯一且 ⊆ 文件行号', confirmOrdinals.length === new Set(confirmOrdinals).size
      && confirmOrdinals.every((ordinal) => fileOrdinals.has(ordinal)), {
      channel: 'C', expected: '唯一序号且均为文件行号', actual: `confirms=${confirmOrdinals.length} unique=${new Set(confirmOrdinals).size}`,
    })
    log('W_MONOTONIC')

    // ── 重启后的投影收敛驱动 ────────────────────────────────────────
    // reattach 与渲染进程重连并行：connected 边沿的 refreshHistory 可能早于新 runtime 的
    // 尾读状态建立。路径版本已换代时消费方按规则 1 接受新快照并整体替换；本剧本仍按产品
    // 自己的收敛路径，重点一次侧栏的本 session 项，等到稳定终态再立断言。
    // 断言口径不变（零重复 / 不复活 / 一次性通知 / isGenerating 复位）——只把产品先驱动到
    // 它自己的收敛终态，不断言竞争中的瞬态。
    await ui.click('css=.session-item:has-text("chatlog-rst")', { timeoutMs: 30_000 })
    const restartSettled = await pollUntil(
      async () => {
        const m = await page.evaluate(() => {
          const root = document.querySelector('[data-testid="message-stream"]')
          const html = root ? root.innerHTML : ''
          const c = (s) => (html.split(s).length - 1)
          return { t1: c('RST-TEXT-1'), t2: c('RST-TEXT-2'), stop: document.body.innerHTML.includes('stop-btn') }
        })
        // 收敛判据 = 三条 DOM 断言各自的前提同时成立：已落盘回合哨兵恰一笔、被杀回合哨兵
        // 不在场、停止位消失（旧投影含被杀回合的部分正文 + 幽灵停止位，天然被排除）。
        return m.t1 === 1 && m.t2 === 0 && m.stop === false ? m : null
      },
      { timeoutMs: 90_000, intervalMs: 250, label: '重启后投影收敛（重切会话 → 新 pathVersion 快照整体替换）' },
    ).then(() => true).catch(() => false)
    log(`重启后投影收敛（重切会话驱动）：settled=${restartSettled}`)
    // 投影整体替换 + 零重复 + 一次性通知不复活。在飞回合（step 3）的正文从未落 pi 文件
    // （assistant entry 在 message_end 才 append）→ 重启后投影 = 文件真值：RST-TEXT-1
    // （已落成回合）恰一份、RST-TEXT-2（被杀回合）0 份是正确终态，不断言其复活。
    const landedAfterRestart = await countOwnText(page, SENTINEL_LANDED)
    ev.assert(`A: 重启后 ${SENTINEL_LANDED} 出现次数 = 1（投影整体替换零重复）`, landedAfterRestart === 1, { channel: 'A', expected: 1, actual: landedAfterRestart })
    const killedAfterRestart = await countOwnText(page, SENTINEL_KILLED_INFLIGHT)
    ev.assert(`A: 重启后在飞回合正文不复活（${SENTINEL_KILLED_INFLIGHT} = 0：未落盘内容不幽灵重现）`, killedAfterRestart === 0, { channel: 'A', expected: 0, actual: killedAfterRestart })
    const bannerAfterRestart = await page.locator(BANNER_SEL).count()
    ev.assert('A: 崩溃恢复横幅 runtime 重启后不复活（一次性通知语义）', bannerAfterRestart === 0, {
      channel: 'A', expected: 0, actual: bannerAfterRestart,
    })
    const generatingAfterRestart = await hasStopButton(page)
    ev.assert('A: 重启后 isGenerating = false（在飞回合随 runtime 死亡而收尾）', generatingAfterRestart === false, {
      channel: 'A', expected: '无 stop-btn', actual: `present=${generatingAfterRestart}`,
    })

    // 重连快照来自 pi 文件：watermark 与行号对拍，pathVersion 在场。
    const proto3 = await freshProtocol(dataDir)
    try {
      const history = await proto3.call('session.history', { sessionId: sid }, { timeoutMs: 60_000 })
      ev.assert('C: 重启后的 session.history 快照来自文件（watermark 与行号对拍 + pathVersion 在场）', Number(history.watermark) === fileLineCount() - 1 && Boolean(history.pathVersion), {
        channel: 'C', expected: `watermark=${fileLineCount() - 1} 且 pathVersion 在场`, actual: `watermark=${history.watermark} pathVersion=${JSON.stringify(history.pathVersion)}`,
      })
      const notices = Array.isArray(history.notices) ? history.notices : []
      ev.assert('C: 重启后快照 notices 段为空（一次性通知无文件侧对应，不复活）', notices.length === 0, {
        channel: 'C', expected: 0, actual: notices.length,
      })
    } finally {
      await proto3.close().catch(() => {})
    }

    await ui.screenshot('t2-final')
    ev.attach('restart-logDump-summary', JSON.stringify({
      sid,
      pathVersion: dump.pathVersion,
      watermark: dump.watermark,
      leafEntryId: dump.leafEntryId,
      confirms: confirms.length,
      aliases: (dump.aliases ?? []).length,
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
    try {
      ev.attach('failure-launch-log-tail', readLaunchLog(dataDir).slice(-6000))
    } catch {
      /* 装配日志不可用 */
    }
    try {
      ev.attach(
        'failure-log-dir',
        JSON.stringify(
          fs.readdirSync(path.join(dataDir, 'logs')).map((f) => ({ f, size: fs.statSync(path.join(dataDir, 'logs', f)).size })),
          null,
          1,
        ),
      )
    } catch {
      /* 日志目录不可用 */
    }
    try {
      ev.attach(
        'failure-protocol-events',
        JSON.stringify(
          (protocol.events ?? []).slice(-40).map((e) => ({
            type: e.type,
            at: e.receivedAt,
            payload: JSON.stringify(e.payload ?? {}).slice(0, 500),
          })),
          null,
          1,
        ),
      )
    } catch {
      /* 协议事件不可用 */
    }
    throw e
  }
}
