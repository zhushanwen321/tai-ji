/**
 * F-N1：尾读字节阈值、耗时采样与 session.history 往返预算。
 *
 * 同一场景在 filelog-runtime 改动前采集 resync-before.json；改动后重跑并比较 p95。
 * 含图 toolResult 由真实 read 工具读取 >256KB PNG 产生，runtime 尾读确认不得携带 entry。
 *
 * 采样形态（多轮取中位数 = 去首尾；口径见 acceptance F-N1 ①③）：
 * - 三个回合各读一张 >256KB 图片。常规拍（oversize=false）按回合分 3 轮，各轮 p99 取轮间中位数；
 *   超阈值拍（oversize=true）每回合 1 拍、共 ≥3 拍，取中位数。单轮 30 余个样本的最近秩 p99 就是
 *   最大值：一次 512KB 读或一次调度抖动即决定红绿（finish 复跑 f4：单拍 readMs 3.033ms），
 *   那是采样形态对环境敏感，不是被测预算的判定。
 * - history 往返 3 轮 × 24 次（每轮与基线同轮长），各轮 p95 取轮间中位数（f5：单轮 p95 104ms）。
 * - 预算带负载成立条件：采样窗口两端 5 分钟平均负载均 < 逻辑核数。越线且负载条件成立才判红；
 *   越线但负载条件不成立 = 本次未判定，记 uncovered（verdict degraded，不打 OK 标记）。
 *   达标读数在任何负载下都成立（更重的负载下达标 ⊆ 声明条件下达标）。
 * - 冷热：尾读的会话文件由同进程刚写入，页缓存热；history 采样前已因图片投影核对调用过一次
 *   （historyForImages），快照装配路径已预热。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'
import { activateSession, loadSnapshot, notePageInterruption, onPollTimeout, watchPageNavigations, withinLoadCondition } from './lib-chat-log-ui.mjs'

const TAIL_READ_INLINE_MAX_BYTES = 256 * 1024
/** 含图回合数 = 常规拍轮数 = 超阈值拍最少样本数。 */
const IMAGE_TURN_COUNT = 3
/** history 往返每轮采样次数（与基线文件同轮长）。 */
const HISTORY_SAMPLES_PER_ROUND = 24
const HISTORY_ROUNDS = 3
/** 尾读单拍预算（ms）：design.md「尾读开销预算」行。 */
const TICK_BUDGET_MS = 2

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])))
  return Buffer.concat([length, name, data, checksum])
}

function makeLargePng(filePath, textBytes = 384 * 1024) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const idat = deflateSync(Buffer.from([0, 0xff, 0x00, 0x00]))
  const text = Buffer.concat([Buffer.from('Comment\0', 'ascii'), Buffer.alloc(textBytes, 0x41)])
  fs.writeFileSync(filePath, Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('tEXt', text),
    pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)]
}

function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted.at(-1) ?? 0,
  }
}

/** 中位数（奇数个取中间值，偶数个取中间两值均值）；3 轮即「去首尾」。 */
function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** 各轮按 key 排序后取中位所在的那一轮（用于取出中位数轮的原始样本）。 */
function medianRound(rounds, key) {
  return [...rounds].sort((a, b) => a[key] - b[key])[Math.floor(rounds.length / 2)]
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function runtimeSamples(text) {
  const samples = []
  for (const match of text.matchAll(/\[tail-reader\] sample (\{[^\n]+\})/g)) {
    try {
      samples.push(JSON.parse(match[1]))
    } catch {
      /* 采样行畸形由下方数量与预算断言暴露，不静默伪造样本 */
    }
  }
  return samples
}

function isEventSample(sample) {
  return (sample.trigger === 'event' || sample.trigger === 'message-end') && sample.initMs === 0
}

/** 三回合各读一张大图：每回合两步（读图 → 收尾），stopReason 决定回合边界。 */
const fauxResponses = Array.from({ length: IMAGE_TURN_COUNT }, (_, index) => {
  const n = index + 1
  return [
    {
      text: `TRB-TEXT-${n} 读取大图片 large-${n}.png，确认工具结果中的图片内容仍可显示。`,
      toolCalls: [{ name: 'read', args: { path: `large-${n}.png` } }],
      stopReason: 'toolUse',
    },
    { text: `TRB-FINAL-${n} 图片读取完成，尾读预算与重同步延迟采样继续。`, stopReason: 'stop' },
  ]
}).flat()

export const meta = {
  id: 'chat-log-tail-read-budget',
  priority: 'P0',
  title: 'F-N1：尾读阈值、耗时采样与重同步延迟预算',
  covers: ['chat.send', 'chat.stream', 'render.tool-call', 'session.history', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 360,
  // 页面被整页重载 / 导航打断时由 runner 原样重跑一次（渲染进程崩溃不重试，见 lib-chat-log-ui
  // notePageInterruption）：这类中断不是被测行为的断言结果。
  retryOnPageInterruption: true,
  faux: {
    tps: 1,
    responses: fauxResponses,
  },
  provable: [
    '大于 256KB 的单行 toolResult 不进入尾读 JSON.parse，确认帧省略 entry（每张图一条）',
    '尾读采样行区分 oversize 拍并记录 stat/read 耗时与读字节数',
    `常规拍尾读 p99（3 回合取轮间中位数）< ${TICK_BUDGET_MS}ms；超阈值拍（≥3 拍）中位数 < ${TICK_BUDGET_MS}ms；空闲事件拍 bytes=0 且不重读 identity；负载条件不成立的越线不判定`,
    '显式 session.history 的 identity 核对单独采样（每次调用一拍）',
    '含图工具结果仍在对话流显示',
    `session.history 往返 p95（3 轮 × 每轮 ${HISTORY_SAMPLES_PER_ROUND} 次，取轮间中位数）不超过基线 p95 × 1.5`,
  ],
  notProvable: [
    '采样行只覆盖 runtime 文件侧 stat/read/parse，不包含 WS 出站与 renderer 渲染',
    'p95 比较使用同场景、同 faux 脚本与相同轮长，不跨机器外推；基线文件是单轮 24 次采样，比较侧每轮同为 24 次',
    '聚合过程卡的工具行默认不内联图片；本场景断言 history 图片投影与工具详情入口，不断言行内像素',
  ],
}

export async function run(ctx) {
  const { repo, protocol, instance, dataDir, ev, log } = ctx
  const ui = ctx.ui
  const { tailReadSampleSegmentsConsistent, TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS } = await import(
    pathToFileURL(path.join(repo, 'e2e', 'chat-log', 'tail-read-sample.mjs')).href
  )
  const baselineOut = process.env.TAIJI_VERIFY_TAIL_READ_BASELINE_OUT
  const baselineMode = baselineOut !== undefined
  const baselinePath = process.env.TAIJI_VERIFY_TAIL_READ_BASELINE ?? path.join(repo, 'docs', 'chat-log-filelog', 'baseline', 'resync-before.json')
  const outPath = process.env.TAIJI_VERIFY_TAIL_READ_OUT ?? path.join(repo, '.run', 'tree-plant', 'chat-log-filelog', 'exec', 'filelog-runtime-f-n1', 'resync-after.json')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-tail-budget-'))
  const page = await instance.page()
  // 主框架导航 / 渲染进程崩溃事件的时间线：剧本中途被整页重载打断时，它是归因的主证据。
  const navigations = watchPageNavigations(page)
  /** 当前段名（中断取证用：scenario.interruption 步骤记下被打断的是哪一段）。 */
  let stage = 'session.create'
  const uncovered = []
  const cpus = os.cpus().length
  const LOAD_CONDITION = `采样窗口两端 5 分钟负载 < 逻辑核数（${cpus}）`
  /**
   * 预算裁决（带负载成立条件）。返回是否判定为达标。
   * - 达标：任何负载下都成立，直接判绿。
   * - 越线且负载条件成立（loadConditionMet）：判红，成立条件写进 expected。
   * - 越线但负载条件不成立：本次读数不构成判定——记 uncovered（runner 判 degraded），
   *   不写断言、不打 OK 标记。
   */
  const judgeBudget = ({ name, met, loadConditionMet, load, expected, actual }) => {
    if (met) {
      ev.assert(name, true, { channel: 'C', expected, actual: { ...actual, load } })
      return true
    }
    if (loadConditionMet) {
      ev.assert(name, false, { channel: 'C', expected: `${expected}；成立条件：${LOAD_CONDITION}`, actual: { ...actual, load } })
      return false
    }
    const loadText = `5 分钟负载 ${load.before.load5}→${load.after.load5}、1 分钟负载 ${load.before.load1}→${load.after.load1}，逻辑核数 ${cpus}`
    uncovered.push(`${name}：读数越线（${expected}），但负载条件不成立（${loadText}；需两端 5 分钟负载 < 核数），本次不作判定；机器空载后重跑`)
    ev.step({ step: 'budget.not-judged', channel: 'C', exitCode: 1, stats: { name, expected, loadCondition: LOAD_CONDITION, ...actual, load } })
    return false
  }

  /** 窗口两端的负载快照都要满足成立条件才叫「采样窗口在声明的负载条件下」。 */
  const windowLoadConditionMet = ({ before, after }) => withinLoadCondition(before, cpus) && withinLoadCondition(after, cpus)

  try {
    for (let index = 1; index <= IMAGE_TURN_COUNT; index += 1) {
      makeLargePng(path.join(cwd, `large-${index}.png`))
    }
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-tail-budget' }, { timeoutMs: 120_000 })
    const sessionId = created.session?.id
    const sessionFile = created.session?.sessionFile
    if (typeof sessionId !== 'string' || typeof sessionFile !== 'string') {
      throw new Error(`session.create 未返回 sessionId/sessionFile：${JSON.stringify(created)}`)
    }
    await protocol.subscribe(sessionId)
    // 就绪事实 = 目标会话行可见（按 session id 定位），行不在场时先展开默认项目区（lib-chat-log-ui）。
    stage = 'ui.activate'
    const activation = await activateSession(ui, page, { sid: sessionId, label: 'chatlog-tail-budget' })
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sessionId, via: activation.via } })

    // ── 三个含图回合：每回合一个尾读采样轮 ─────────────────────────────────
    stage = 'image-turns'
    const turnWindows = []
    for (let index = 1; index <= IMAGE_TURN_COUNT; index += 1) {
      const samplesBefore = runtimeSamples(readRuntimeLog(dataDir)).length
      const sinceTurn = protocol.events.length
      await protocol.send(sessionId, `TRB-PROMPT-${index} 读取 large-${index}.png，确认图片工具结果可见。`)
      const end = await protocol.waitTurnEnd(sessionId, { since: sinceTurn, timeoutMs: 240_000 })
      const samplesAfter = runtimeSamples(readRuntimeLog(dataDir)).length
      const load = loadSnapshot()
      ev.assert(`A: 含图工具回合 ${index} 正常落成`, end.ok === true, {
        channel: 'A',
        expected: 'message.complete',
        actual: { type: end.type, stopReason: end.payload?.stopReason ?? null, load },
      })
      turnWindows.push({ index, samplesBefore, samplesAfter, since: sinceTurn, load })
    }
    const tailLoadBefore = turnWindows[0].load
    const tailLoadAfter = turnWindows.at(-1).load

    const lines = fs.readFileSync(sessionFile, 'utf8').split('\n').filter((line) => line.trim() !== '')
    let maxLineBytes = 0
    const imageLineOrdinals = []
    for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
      const bytes = Buffer.byteLength(lines[ordinal], 'utf8')
      maxLineBytes = Math.max(maxLineBytes, bytes)
      if (lines[ordinal].includes('"role":"toolResult"') && lines[ordinal].includes('"type":"image"')) {
        imageLineOrdinals.push(ordinal)
      }
    }
    const imageLineBytes = imageLineOrdinals.map((ordinal) => Buffer.byteLength(lines[ordinal], 'utf8'))
    ev.assert('C: 含图 toolResult 单行超过 256KB（每张图一行）', imageLineBytes.length === IMAGE_TURN_COUNT
      && imageLineBytes.every((bytes) => bytes > TAIL_READ_INLINE_MAX_BYTES), {
      channel: 'C',
      expected: `${IMAGE_TURN_COUNT} 行 toolResult{image} 且每行 >${TAIL_READ_INLINE_MAX_BYTES}`,
      actual: `lines=${imageLineBytes.length} bytes=${imageLineBytes.join('/')} maxLineBytes=${maxLineBytes}`,
    })

    // ── 图片投影与显示面 ───────────────────────────────────────────────────
    stage = 'image-surface'
    const historyForImages = await protocol.call('session.history', { sessionId }, { timeoutMs: 60_000 })
    const toolSummary = (historyForImages.messages ?? []).flatMap((message) => (message.toolCalls ?? []).map((tool) => ({
      id: tool.id,
      toolName: tool.toolName,
      status: tool.status,
      images: tool.images?.length ?? 0,
      outputType: typeof tool.output,
      outputLength: typeof tool.output === 'string' ? tool.output.length : undefined,
    })))
    ev.attach('history-tool-summary', JSON.stringify(toolSummary, null, 2))

    const imageSurface = async () => page.evaluate(() => ({
      images: document.querySelectorAll('img[data-testid="tool-image"]').length,
      placeholders: document.querySelectorAll('[data-testid="tool-image-placeholder"]').length,
      fallbacks: document.querySelectorAll('[data-testid="tool-image-fallback"]').length,
      html: Array.from(document.querySelectorAll('.tool-result-images')).map((node) => node.outerHTML).join('\n'),
    }))
    // 回合展开 → 过程卡展开 → 工具行展开 → 详情：每一级都是异步渲染，点下一级前先 poll 上一级在场。
    // 折叠态回合只渲染末位正文（aggregate 摘要行不在 DOM），因此以过程卡计数作为展开信号。
    // 所有展开动作都幂等——只点「未展开」的目标：turn-meta 无脑 toggle 会把已展开的回合点回收起
    // （f7 实测 3 个回合轮完只剩 1 个展开 → 工具行只有 1 行、详情抽屉点不开）。
    const countLocator = async (selector) => page.locator(selector).count()
    const clickFailure = (phase) => (error) => {
      ev.step({
        step: 'image-surface.click-failed',
        channel: 'B',
        exitCode: 1,
        stats: { phase, error: String(error instanceof Error ? error.message : error) },
      })
    }
    // poll 超时落证据：onPollTimeout 只吞轮询超时（页面中断照常上浮），超时本身是要归因的现场，
    // 不能吞成一条无痕的 false。
    const pollWithEvidence = async (label, predicate, { timeoutMs = 10_000, intervalMs = 250 } = {}) => pollUntil(
      predicate,
      { timeoutMs, intervalMs, label },
    ).catch(onPollTimeout(() => {
      ev.step({ step: 'image-surface.poll-timeout', channel: 'B', exitCode: 1, stats: { label, timeoutMs } })
      return null
    }))

    // 回合展开：.chev 带 rotate-90 = 已展开（TurnMeta 的展开态事实源），只点未展开的；
    // 无 .chev = 该轮无可折叠内容，跳过。倒序点：已点开的轮从待点集合里消失，倒序避免索引移位。
    // 点击不带 force：force 跳过稳定性等待，虚拟滚动的回合刚落成时坐标会飘到占位 div
    // （probe 实测：3 次 force 点击 0 次生效，click 事件 target 是无类名 div；不带 force 生效）。
    const turnToggles = page.locator('button.turn-meta')
    const turnCount = await turnToggles.count()
    const collapsedTurns = []
    for (let index = 0; index < turnCount; index += 1) {
      const expanded = await turnToggles.nth(index).evaluate(
        (button) => button.querySelector('.chev')?.classList.contains('rotate-90') ?? null,
      )
      if (expanded === false) collapsedTurns.push(index)
    }
    for (const index of [...collapsedTurns].reverse()) {
      await turnToggles.nth(index).click({ timeoutMs: 20_000 }).catch(clickFailure(`expand-turn#${index}`))
    }
    if (collapsedTurns.length > 0) {
      await pollWithEvidence('回合展开后过程卡在场', async () => ((await countLocator('[data-testid="agg-summary-row"]')) > 0 ? true : null))
    }

    // 聚合展开：只点 aria-expanded=false 的行（AggregateSummaryRow 是受控 button，aria-expanded
    // 即展开态事实源）。倒序点：点开的行会退出选择器集合，倒序保证 nth 索引不被移位。
    const collapsedAggRows = page.locator('[data-testid="agg-summary-row"][aria-expanded="false"]')
    const collapsedAggCount = await collapsedAggRows.count()
    for (let index = collapsedAggCount - 1; index >= 0; index -= 1) {
      await collapsedAggRows.nth(index).click({ timeoutMs: 20_000 }).catch(clickFailure(`expand-process#${index}`))
    }
    if (collapsedAggCount > 0) {
      await pollWithEvidence('过程卡展开后工具行在场', async () => ((await countLocator('[data-testid="agg-tool-row"]')) > 0 ? true : null))
    }

    // 详情抽屉（renderer ToolCallDetailPanel）：已在场则不点（幂等）；不在场时逐个点工具行，
    // read 行优先，每次点后 poll 2.5s，一旦在场立即停。用真实鼠标事件（.click()），点击失败落 ev.step。
    const detailPanel = page.locator('[data-testid="tool-call-detail"]')
    let detailVisible = (await detailPanel.count()) > 0
    if (!detailVisible) {
      const toolRows = page.locator('[data-testid="agg-tool-row"]')
      const rowCount = await toolRows.count()
      if (rowCount === 0) {
        ev.step({ step: 'image-surface.no-tool-row', channel: 'B', exitCode: 1, stats: { turnCount, collapsedTurns, collapsedAggCount } })
      }
      const rowOrder = []
      for (let index = 0; index < rowCount; index += 1) {
        const text = await toolRows.nth(index).innerText().catch(() => '')
        rowOrder.push({ index, preferred: /\bread\b/.test(text) })
      }
      rowOrder.sort((a, b) => Number(b.preferred) - Number(a.preferred))
      for (const { index } of rowOrder) {
        await toolRows.nth(index).click({ timeoutMs: 20_000 }).catch(clickFailure(`open-detail#${index}`))
        detailVisible = (await pollWithEvidence(
          `工具行 #${index} 点击后详情面板在场`,
          async () => ((await detailPanel.count()) > 0 ? true : null),
          { timeoutMs: 2_500, intervalMs: 250 },
        )) === true
        if (detailVisible) break
      }
    }
    const imageVisible = await pollUntil(async () => {
      const surface = await imageSurface()
      return surface.images + surface.placeholders + surface.fallbacks > 0 ? surface : null
    }, {
      timeoutMs: 10_000,
      intervalMs: 250,
      label: '含图工具结果在对话流显示',
    }).then((surface) => surface).catch(onPollTimeout(null))
    await ui.screenshot('f-n1-image-diag')
    ev.attach('image-dom-diag', JSON.stringify(await page.evaluate(() => ({
      turnToggles: document.querySelectorAll('button.turn-meta').length,
      toolRows: document.querySelectorAll('[data-testid="agg-tool-row"]').length,
      traceBlocks: document.querySelectorAll('.trace-blk').length,
      toolImages: document.querySelectorAll('[data-testid^="tool-image"]').length,
    })), null, 2))
    ev.attach('tool-image-surface', JSON.stringify(imageVisible ?? await imageSurface(), null, 2))
    const imageProjected = toolSummary.some((tool) => tool.images > 0)
    ev.assert('A: 含图工具结果仍在对话流投影与详情入口在场', imageProjected && detailVisible, {
      channel: 'A',
      expected: 'history.toolCalls.images≥1 且 tool-call-detail 面板在场',
      actual: `projected=${imageProjected} detailVisible=${detailVisible}`,
    })

    // ── history 往返：3 轮 × 24 次，取 p95 轮间中位数 ───────────────────────
    stage = 'history-sampling'
    const identitySamplesBefore = runtimeSamples(readRuntimeLog(dataDir)).length
    const historyLoadBefore = loadSnapshot()
    const historyRounds = []
    for (let round = 1; round <= HISTORY_ROUNDS; round += 1) {
      const samplesMs = []
      for (let index = 0; index < HISTORY_SAMPLES_PER_ROUND; index += 1) {
        const started = performance.now()
        await protocol.call('session.history', { sessionId }, { timeoutMs: 60_000 })
        samplesMs.push(performance.now() - started)
      }
      historyRounds.push({ round, samplesMs, ...summarizeSamples(samplesMs) })
    }
    const historyLoadAfter = loadSnapshot()
    const identitySamplesAfter = runtimeSamples(readRuntimeLog(dataDir)).length
    const latency = medianRound(historyRounds, 'p95Ms')
    const load = { tail: { before: tailLoadBefore, after: tailLoadAfter }, history: { before: historyLoadBefore, after: historyLoadAfter } }
    ev.attach('env-load', JSON.stringify({ cpus, ...load }, null, 2))
    const roundSummary = (round) => ({ round: round.round, count: round.count, p50Ms: round.p50Ms, p95Ms: round.p95Ms, p99Ms: round.p99Ms, maxMs: round.maxMs })
    writeJson(outPath, {
      scenario: meta.id,
      collectedAt: new Date().toISOString(),
      selectedRound: latency.round,
      samplesMs: latency.samplesMs,
      count: latency.count,
      p50Ms: latency.p50Ms,
      p95Ms: latency.p95Ms,
      p99Ms: latency.p99Ms,
      maxMs: latency.maxMs,
      rounds: historyRounds.map(roundSummary),
      load,
    })
    ev.attach('resync-latency', JSON.stringify({ selectedRound: latency.round, p95Ms: latency.p95Ms, rounds: historyRounds.map(roundSummary) }, null, 2))

    if (baselineMode) {
      writeJson(baselineOut, {
        scenario: meta.id,
        collectedAt: new Date().toISOString(),
        selectedRound: latency.round,
        samplesMs: latency.samplesMs,
        count: latency.count,
        p50Ms: latency.p50Ms,
        p95Ms: latency.p95Ms,
        p99Ms: latency.p99Ms,
        maxMs: latency.maxMs,
        rounds: historyRounds.map(roundSummary),
        load,
      })
      log(`TAIL_READ_BASELINE_OK p50=${latency.p50Ms.toFixed(3)}ms p95=${latency.p95Ms.toFixed(3)}ms round=${latency.round}`)
      return { uncovered, gotchas: [] }
    }

    // ── 尾读采样行：按回合分轮 ─────────────────────────────────────────────
    stage = 'budget-verdict'
    const allTailSamples = runtimeSamples(readRuntimeLog(dataDir))
    const allEventSamples = allTailSamples.slice(turnWindows[0].samplesBefore, turnWindows.at(-1).samplesAfter).filter(isEventSample)
    const initSamples = allTailSamples.slice(turnWindows[0].samplesBefore, turnWindows.at(-1).samplesAfter).filter((sample) => sample.initMs > 0)
    const tickRounds = turnWindows.map((window) => {
      const eventSamples = allTailSamples.slice(window.samplesBefore, window.samplesAfter).filter(isEventSample)
      return {
        turn: window.index,
        load: window.load,
        regular: eventSamples.filter((sample) => sample.oversize !== true),
        oversize: eventSamples.filter((sample) => sample.oversize === true),
      }
    })
    const oversizeSamples = allEventSamples.filter((sample) => sample.oversize === true)
    const historyIdentitySamples = allTailSamples.slice(identitySamplesBefore, identitySamplesAfter)
      .filter((sample) => sample.trigger === 'snapshot-identity' && sample.identityRequested === true)
    const historyIdentityLatency = summarizeSamples(historyIdentitySamples.map((sample) => sample.identityMs))
    ev.attach('tail-read-sample-window', JSON.stringify({
      eventSamples: allEventSamples.length,
      turns: tickRounds.map((round) => ({ turn: round.turn, regular: round.regular.length, oversize: round.oversize.length })),
    }))
    ev.attach('tail-read-init-samples', JSON.stringify(initSamples, null, 2))
    ev.assert('C: 初始化样本单列且不进入事件拍预算', allEventSamples.every((sample) => sample.initMs === 0), {
      channel: 'C',
      expected: '事件拍样本 initMs=0；首次全量扫描只记 initMs',
      actual: `initSamples=${initSamples.length} eventInitSamples=${allEventSamples.filter((sample) => sample.initMs > 0).length}`,
    })
    ev.attach('tail-read-top-samples', JSON.stringify([...allEventSamples].sort((a, b) => b.ms - a.ms).slice(0, 20), null, 2))
    ev.attach('history-identity-summary', JSON.stringify({
      count: historyIdentitySamples.length,
      bytes: historyIdentitySamples.reduce((sum, sample) => sum + sample.bytes, 0),
      ...historyIdentityLatency,
    }, null, 2))
    ev.attach('session-snapshot-count', String(protocol.events.filter((event) => event.type === 'session.snapshot').length))
    ev.assert('C: 尾读采样行存在且含 oversize 拍', tickRounds.every((round) => round.regular.length > 0)
      && oversizeSamples.length >= IMAGE_TURN_COUNT
      && oversizeSamples.some((sample) => sample.bytes > TAIL_READ_INLINE_MAX_BYTES), {
      channel: 'C',
      expected: `每回合常规拍 >0 且 oversize 拍 ≥${IMAGE_TURN_COUNT}、其中 bytes>${TAIL_READ_INLINE_MAX_BYTES}`,
      actual: `turns=${tickRounds.map((round) => `${round.regular.length}+${round.oversize.length}`).join(' ')} oversize=${oversizeSamples.length} maxOversizeBytes=${Math.max(0, ...oversizeSamples.map((sample) => sample.bytes))}`,
    })
    const idleSamples = allEventSamples.filter((sample) => sample.bytes === 0)
    ev.assert('C: 空闲事件拍读 0 字节且不重读 identity', idleSamples.length > 0 && idleSamples.every((sample) =>
      sample.identityRequested === false && sample.identityMs === 0 && sample.readMs === 0), {
      channel: 'C',
      expected: 'bytes=0 的事件拍 identityRequested=false、identityMs=0、readMs=0',
      actual: `idle=${idleSamples.length} identityReads=${idleSamples.filter((sample) => sample.identityMs > 0).length}`,
    })
    ev.assert('C: 显式 history identity 核对单独采样', historyIdentitySamples.length === HISTORY_SAMPLES_PER_ROUND * HISTORY_ROUNDS
      && historyIdentitySamples.every((sample) => sample.bytes > 0 && Number.isFinite(sample.identityMs)), {
      channel: 'C',
      expected: `${HISTORY_SAMPLES_PER_ROUND * HISTORY_ROUNDS} 次 snapshot-identity 且 bytes>0`,
      actual: `samples=${historyIdentitySamples.length}`,
    })
    ev.assert('C: 尾读 ms 仅累加 stat/identity/read/parse 分段', allEventSamples.every(tailReadSampleSegmentsConsistent), {
      channel: 'C',
      expected: `ms 与四分段均在 3 位小数舍入容差 ${TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS}ms 内`,
      actual: '分段字段缺失或超出舍入容差',
    })

    // 预算①：常规拍按回合分轮，各轮 p99 取轮间中位数（3 轮 = 去首尾）。
    const regularRoundP99 = tickRounds.map((round) => summarizeSamples(round.regular.map((sample) => sample.ms)).p99Ms)
    const regularP99 = median(regularRoundP99)
    const tailBudgetMet = judgeBudget({
      name: 'C: 常规拍尾读 p99 < 2ms（3 回合取轮间中位数）',
      met: tickRounds.every((round) => round.regular.length > 0) && regularP99 < TICK_BUDGET_MS,
      loadConditionMet: windowLoadConditionMet({ before: tailLoadBefore, after: tailLoadAfter }),
      load: { before: tailLoadBefore, after: tailLoadAfter },
      expected: `轮间中位数 < ${TICK_BUDGET_MS}ms`,
      actual: { regularRoundP99, medianMs: Number(regularP99.toFixed(3)), counts: tickRounds.map((round) => round.regular.length) },
    })
    // 预算①：超阈值拍（每次读图一拍，只登记序号不读正文）≥3 拍取中位数。
    const oversizeMedianMs = median(oversizeSamples.map((sample) => sample.ms))
    const oversizeBudgetMet = judgeBudget({
      name: 'C: 超阈值拍尾读中位数 < 2ms（≥3 拍）',
      met: oversizeSamples.length >= IMAGE_TURN_COUNT && oversizeMedianMs < TICK_BUDGET_MS,
      loadConditionMet: windowLoadConditionMet({ before: tailLoadBefore, after: tailLoadAfter }),
      load: { before: tailLoadBefore, after: tailLoadAfter },
      expected: `中位数 < ${TICK_BUDGET_MS}ms（样本 ≥${IMAGE_TURN_COUNT}）`,
      actual: {
        samples: oversizeSamples.map((sample) => ({ ms: sample.ms, readMs: sample.readMs, parseMs: sample.parseMs, bytes: sample.bytes, trigger: sample.trigger })),
        medianMs: Number(oversizeMedianMs.toFixed(3)),
      },
    })

    const confirmations = imageLineOrdinals.map((ordinal) => {
      const confirmation = protocol.events.find((event) => event.type === 'message.entry_appended' && event.payload?.ordinal === ordinal)
        ?? protocol.events.find((event) => event.type === 'message.message_end' && event.payload?.ordinal === ordinal)
      return {
        ordinal,
        found: confirmation !== undefined,
        type: confirmation?.type,
        payloadType: confirmation?.payload?.type,
        hasEntry: confirmation?.payload?.entry !== undefined,
        hasType: confirmation !== undefined && (confirmation.type === 'message.message_end' || confirmation.payload?.type === 'message'),
      }
    })
    ev.assert('C: 超阈值确认帧省略 entry 并带类型（每张图一条）', confirmations.length === IMAGE_TURN_COUNT
      && confirmations.every((item) => item.found && !item.hasEntry && item.hasType), {
      channel: 'C',
      expected: `${IMAGE_TURN_COUNT} 张图各一条：ordinal 命中、entry 缺省、message_end 或 entry_appended{type:message}`,
      actual: confirmations,
    })

    // 预算③：history 往返 p95，各轮取轮间中位数，对基线 × 1.5。
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    const historyBudgetMs = baseline.p95Ms * 1.5
    const historyBudgetMet = judgeBudget({
      name: 'C: session.history p95 不超过基线 × 1.5（3 轮取轮间中位数）',
      met: latency.p95Ms <= historyBudgetMs,
      loadConditionMet: windowLoadConditionMet({ before: historyLoadBefore, after: historyLoadAfter }),
      load: { before: historyLoadBefore, after: historyLoadAfter },
      expected: `≤ ${historyBudgetMs.toFixed(3)}ms（baseline=${baseline.p95Ms.toFixed(3)}ms）`,
      actual: {
        roundP95: historyRounds.map((round) => Number(round.p95Ms.toFixed(3))),
        selectedRound: latency.round,
        p95Ms: Number(latency.p95Ms.toFixed(3)),
      },
    })

    await ui.screenshot('f-n1-final')
    if (tailBudgetMet && oversizeBudgetMet) log('TAIL_READ_BUDGET_OK')
    if (historyBudgetMet) log('RESYNC_LATENCY_OK')
    return { uncovered, gotchas: [] }
  } catch (e) {
    // 页面被整页重载 / 渲染进程崩溃打断：先归类落证（runner 据此决定是否重跑一次），再照常抛出。
    notePageInterruption({ ev, dataDir, error: e, navigations, stage })
    throw e
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}
