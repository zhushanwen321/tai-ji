/**
 * F-N1：尾读字节阈值、耗时采样与 session.history 往返预算。
 *
 * 同一场景在 filelog-runtime 改动前采集 resync-before.json；改动后重跑并比较 p95。
 * 含图 toolResult 由真实 read 工具读取 >256KB PNG 产生，runtime 尾读确认不得携带 entry。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'

const TAIL_READ_INLINE_MAX_BYTES = 256 * 1024
const HISTORY_SAMPLE_COUNT = 24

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

export const meta = {
  id: 'chat-log-tail-read-budget',
  priority: 'P0',
  title: 'F-N1：尾读阈值、耗时采样与重同步延迟预算',
  covers: ['chat.send', 'chat.stream', 'render.tool-call', 'session.history', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 360,
  faux: {
    tps: 1,
    responses: [
      {
        text: 'TRB-TEXT-1 先读取大图片，确认工具结果中的图片内容仍可显示。',
        toolCalls: [{ name: 'read', args: { path: 'large.png' } }],
        stopReason: 'toolUse',
      },
      { text: 'TRB-FINAL 图片读取完成，尾读预算与重同步延迟采样结束。', stopReason: 'stop' },
    ],
  },
  provable: [
    '大于 256KB 的单行 toolResult 不进入尾读 JSON.parse，确认帧省略 entry',
    '尾读采样行区分 oversize 拍并记录 stat/read 耗时与读字节数',
    '事件拍尾读采样 p99 < 2ms，空闲事件拍 bytes=0 且不重读 identity',
    '显式 session.history 的 identity 核对单独采样',
    '含图工具结果仍在对话流显示',
    'session.history 往返 p95 不超过基线 p95 × 1.5',
  ],
  notProvable: [
    '采样行只覆盖 runtime 文件侧 stat/read/parse，不包含 WS 出站与 renderer 渲染',
    'p95 比较使用同场景、同 faux 脚本与相同采样次数，不跨机器外推',
    '聚合过程卡的工具行默认不内联图片；本场景断言 history 图片投影与工具详情入口，不断言行内像素',
  ],
}

export async function run(ctx) {
  const { repo, protocol, instance, dataDir, ev, log } = ctx
  const { tailReadSampleSegmentsConsistent, TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS } = await import(
    pathToFileURL(path.join(repo, 'e2e', 'chat-log', 'tail-read-sample.mjs')).href
  )
  const baselineOut = process.env.TAIJI_VERIFY_TAIL_READ_BASELINE_OUT
  const baselineMode = baselineOut !== undefined
  const baselinePath = process.env.TAIJI_VERIFY_TAIL_READ_BASELINE ?? path.join(repo, 'docs', 'chat-log-filelog', 'baseline', 'resync-before.json')
  const outPath = process.env.TAIJI_VERIFY_TAIL_READ_OUT ?? path.join(repo, '.run', 'tree-plant', 'chat-log-filelog', 'exec', 'filelog-runtime-f-n1', 'resync-after.json')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-tail-budget-'))
  const page = await instance.page()

  try {
    makeLargePng(path.join(cwd, 'large.png'))
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-tail-budget' }, { timeoutMs: 120_000 })
    const sessionId = created.session?.id
    const sessionFile = created.session?.sessionFile
    if (typeof sessionId !== 'string' || typeof sessionFile !== 'string') {
      throw new Error(`session.create 未返回 sessionId/sessionFile：${JSON.stringify(created)}`)
    }
    await protocol.subscribe(sessionId)
    const sessionItem = 'css=.session-item:has-text("chatlog-tail-budget")'
    const targetVisible = await pollUntil(async () => (await page.locator(sessionItem).count()) > 0 ? true : null, {
      timeoutMs: 10_000,
      intervalMs: 250,
      label: '目标会话进入侧栏',
    }).then(() => true).catch(() => false)
    if (!targetVisible) {
      await ctx.ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 }).catch(() => {})
      const collapsedProjectHeads = page.locator('[data-testid="project-group-toggle"][aria-expanded="false"]')
      for (let index = 0; index < await collapsedProjectHeads.count(); index += 1) {
        await collapsedProjectHeads.nth(index).click({ timeoutMs: 10_000, force: true }).catch(() => {})
      }
      await page.evaluate(() => {
        for (const element of document.querySelectorAll('*')) {
          const style = getComputedStyle(element)
          if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && element.scrollHeight > element.clientHeight) {
            element.scrollTop = element.scrollHeight
          }
        }
      })
    }
    await ctx.ui.expectVisible(sessionItem, { timeoutMs: 60_000 })
    await ctx.ui.click(sessionItem, { timeoutMs: 20_000 })

    const since = protocol.events.length
    const tailSamplesBeforePrompt = runtimeSamples(readRuntimeLog(dataDir)).length
    await protocol.send(sessionId, 'TRB-PROMPT 读取 large.png，确认图片工具结果可见。')
    const end = await protocol.waitTurnEnd(sessionId, { since, timeoutMs: 240_000 })
    const tailSamplesAfterTurn = runtimeSamples(readRuntimeLog(dataDir)).length
    ev.assert('A: 含图工具回合正常落成', end.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })

    const lines = fs.readFileSync(sessionFile, 'utf8').split('\n').filter((line) => line.trim() !== '')
    let toolResultOrdinal = -1
    let maxLineBytes = 0
    for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
      const bytes = Buffer.byteLength(lines[ordinal], 'utf8')
      maxLineBytes = Math.max(maxLineBytes, bytes)
      if (toolResultOrdinal < 0 && lines[ordinal].includes('"role":"toolResult"') && lines[ordinal].includes('"type":"image"')) {
        toolResultOrdinal = ordinal
      }
    }
    ev.assert('C: 含图 toolResult 单行超过 256KB', toolResultOrdinal >= 0 && maxLineBytes > TAIL_READ_INLINE_MAX_BYTES, {
      channel: 'C',
      expected: `ordinal≥0 且 maxLineBytes>${TAIL_READ_INLINE_MAX_BYTES}`,
      actual: `ordinal=${toolResultOrdinal} maxLineBytes=${maxLineBytes}`,
    })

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
    if (((await imageSurface()).images + (await imageSurface()).placeholders + (await imageSurface()).fallbacks) === 0) {
      await page.locator('button.turn-meta').first().click({ timeoutMs: 20_000, force: true }).catch(() => {})
      await page.locator('[data-testid="agg-summary-row"]').first().click({ timeoutMs: 20_000, force: true }).catch(() => {})
      await pollUntil(async () => ((await page.locator('[data-testid="agg-tool-row"]').count()) > 0 ? true : null), {
        timeoutMs: 10_000,
        intervalMs: 250,
        label: '聚合工具行展开',
      }).catch(() => false)
      const toolRows = page.locator('[data-testid="agg-tool-row"]')
      for (let index = 0; index < await toolRows.count(); index += 1) {
        await toolRows.nth(index).dispatchEvent('click').catch(() => {})
      }
    }
    const imageVisible = await pollUntil(async () => {
      const surface = await imageSurface()
      return surface.images + surface.placeholders + surface.fallbacks > 0 ? surface : null
    }, {
      timeoutMs: 10_000,
      intervalMs: 250,
      label: '含图工具结果在对话流显示',
    }).then((surface) => surface).catch(() => null)
    await ctx.ui.screenshot('f-n1-image-diag')
    ev.attach('image-dom-diag', JSON.stringify(await page.evaluate(() => ({
      turnToggles: document.querySelectorAll('button.turn-meta').length,
      toolRows: document.querySelectorAll('[data-testid="agg-tool-row"]').length,
      traceBlocks: document.querySelectorAll('.trace-blk').length,
      toolImages: document.querySelectorAll('[data-testid^="tool-image"]').length,
    })), null, 2))
    ev.attach('tool-image-surface', JSON.stringify(imageVisible ?? await imageSurface(), null, 2))
    const imageProjected = toolSummary.some((tool) => tool.images > 0)
    if (!(await page.locator('body').innerText()).includes('image/png')) {
      const readRows = page.locator('[data-testid="agg-tool-row"]').filter({ hasText: 'read' })
      if (await readRows.count() > 0) await readRows.first().dispatchEvent('click').catch(() => {})
    }
    const detailVisible = await pollUntil(async () => (await page.locator('[data-testid="tool-call-detail"]').count()) > 0 ? true : null, {
      timeoutMs: 10_000,
      intervalMs: 250,
      label: '工具详情面板在场',
    }).then(() => true).catch(() => false)
    ev.assert('A: 含图工具结果仍在对话流投影与详情入口在场', imageProjected && detailVisible, {
      channel: 'A',
      expected: 'history.toolCalls.images≥1 且 tool-call-detail 面板在场',
      actual: `projected=${imageProjected} detailVisible=${detailVisible}`,
    })

    const historySamples = []
    const tailSamplesBeforeHistory = runtimeSamples(readRuntimeLog(dataDir)).length
    for (let index = 0; index < HISTORY_SAMPLE_COUNT; index += 1) {
      const started = performance.now()
      await protocol.call('session.history', { sessionId }, { timeoutMs: 60_000 })
      historySamples.push(performance.now() - started)
    }
    const tailSamplesAfterHistory = runtimeSamples(readRuntimeLog(dataDir)).length
    const latency = summarizeSamples(historySamples)
    writeJson(outPath, { scenario: meta.id, collectedAt: new Date().toISOString(), samplesMs: historySamples, ...latency })
    ev.attach('resync-latency', JSON.stringify(latency, null, 2))

    if (baselineMode) {
      writeJson(baselineOut, { scenario: meta.id, collectedAt: new Date().toISOString(), samplesMs: historySamples, ...latency })
      log(`TAIL_READ_BASELINE_OK p50=${latency.p50Ms.toFixed(3)}ms p95=${latency.p95Ms.toFixed(3)}ms`)
      return { uncovered: [], gotchas: [] }
    }

    const allTailSamples = runtimeSamples(readRuntimeLog(dataDir))
    const eventWindowSamples = allTailSamples.slice(tailSamplesBeforePrompt, tailSamplesAfterTurn)
    const samples = eventWindowSamples.filter(isEventSample)
    const initSamples = eventWindowSamples.filter((sample) => sample.initMs > 0)
    const historyIdentitySamples = allTailSamples.slice(tailSamplesBeforeHistory, tailSamplesAfterHistory)
      .filter((sample) => sample.trigger === 'snapshot-identity' && sample.identityRequested === true)
    const historyIdentityLatency = summarizeSamples(historyIdentitySamples.map((sample) => sample.identityMs))
    ev.attach('tail-read-sample-window', JSON.stringify({ beforePrompt: tailSamplesBeforePrompt, afterTurn: tailSamplesAfterTurn, streaming: samples.length }))
    ev.attach('tail-read-init-samples', JSON.stringify(initSamples, null, 2))
    ev.assert('C: 初始化样本单列且不进入事件拍预算', samples.every((sample) => sample.initMs === 0), {
      channel: 'C',
      expected: '事件拍样本 initMs=0；首次全量扫描只记 initMs',
      actual: `initSamples=${initSamples.length} eventInitSamples=${samples.filter((sample) => sample.initMs > 0).length}`,
    })
    ev.attach('tail-read-top-samples', JSON.stringify([...samples].sort((a, b) => b.ms - a.ms).slice(0, 20), null, 2))
    ev.attach('history-identity-summary', JSON.stringify({
      count: historyIdentitySamples.length,
      bytes: historyIdentitySamples.reduce((sum, sample) => sum + sample.bytes, 0),
      ...historyIdentityLatency,
    }, null, 2))
    ev.attach('session-snapshot-count', String(protocol.events.filter((event) => event.type === 'session.snapshot').length))
    const oversizeSamples = samples.filter((sample) => sample.oversize === true)
    const tailBudget = summarizeSamples(samples.map((sample) => sample.ms))
    ev.assert('C: 尾读采样行存在且含 oversize 拍', samples.length > 0 && oversizeSamples.some((sample) => sample.bytes > TAIL_READ_INLINE_MAX_BYTES), {
      channel: 'C',
      expected: `samples>0 且 oversize.bytes>${TAIL_READ_INLINE_MAX_BYTES}`,
      actual: `samples=${samples.length} oversize=${oversizeSamples.length} maxOversizeBytes=${Math.max(0, ...oversizeSamples.map((sample) => sample.bytes))}`,
    })
    const idleSamples = samples.filter((sample) => sample.bytes === 0)
    ev.assert('C: 空闲事件拍读 0 字节且不重读 identity', idleSamples.length > 0 && idleSamples.every((sample) =>
      sample.identityRequested === false && sample.identityMs === 0 && sample.readMs === 0), {
      channel: 'C',
      expected: 'bytes=0 的事件拍 identityRequested=false、identityMs=0、readMs=0',
      actual: `idle=${idleSamples.length} identityReads=${idleSamples.filter((sample) => sample.identityMs > 0).length}`,
    })
    ev.assert('C: 显式 history identity 核对单独采样', historyIdentitySamples.length === HISTORY_SAMPLE_COUNT
      && historyIdentitySamples.every((sample) => sample.bytes > 0 && Number.isFinite(sample.identityMs)), {
      channel: 'C',
      expected: `${HISTORY_SAMPLE_COUNT} 次 snapshot-identity 且 bytes>0`,
      actual: `samples=${historyIdentitySamples.length}`,
    })
    ev.assert('C: 尾读 ms 仅累加 stat/identity/read/parse 分段', samples.every(tailReadSampleSegmentsConsistent), {
      channel: 'C',
      expected: `ms 与四分段均在 3 位小数舍入容差 ${TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS}ms 内`,
      actual: '分段字段缺失或超出舍入容差',
    })
    ev.assert('C: 事件拍尾读 p99 < 2ms', tailBudget.p99Ms < 2, {
      channel: 'C', expected: '<2ms', actual: `${tailBudget.p99Ms.toFixed(3)}ms（samples=${samples.length}）`,
    })

    const confirmation = protocol.events.find((event) => event.type === 'message.entry_appended' && event.payload?.ordinal === toolResultOrdinal)
      ?? protocol.events.find((event) => event.type === 'message.message_end' && event.payload?.ordinal === toolResultOrdinal)
    const confirmationHasType = confirmation !== undefined
      && (confirmation.type === 'message.message_end' || confirmation.payload?.type === 'message')
    ev.assert('C: 超阈值确认帧省略 entry 并带类型', confirmation !== undefined && confirmation.payload?.entry === undefined && confirmationHasType, {
      channel: 'C',
      expected: 'ordinal 命中、entry 缺省、message_end 或 entry_appended{type:message}',
      actual: confirmation ? `type=${confirmation.type} ordinal=${confirmation.payload?.ordinal} payloadType=${confirmation.payload?.type} hasEntry=${confirmation.payload?.entry !== undefined}` : '未找到确认帧',
    })

    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    ev.assert('C: session.history p95 不超过基线 × 1.5', latency.p95Ms <= baseline.p95Ms * 1.5, {
      channel: 'C',
      expected: `≤ ${(baseline.p95Ms * 1.5).toFixed(3)}ms`,
      actual: `${latency.p95Ms.toFixed(3)}ms（baseline=${baseline.p95Ms.toFixed(3)}ms）`,
    })

    await ctx.ui.screenshot('f-n1-final')
    log('TAIL_READ_BUDGET_OK')
    log('RESYNC_LATENCY_OK')
    return { uncovered: [], gotchas: [] }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}
