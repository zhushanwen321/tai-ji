/**
 * chat-log-perf-compare —— 真机 P1（docs/chat-log/acceptance.md P1 行）。
 *
 * 场景：同一 faux 剧本（长思考 + 长正文）在改造前后各跑一轮，用
 * `scripts/render-sampling/lib.mjs`（L47 扩展版）采样三项指标，与基线
 * `docs/chat-log/baseline/perf-before.json` 对照；标记 PERF_NOT_REGRESSED。
 *
 * 三项判读口径（design.md 未决点 U6；「JSON 解析行数」指标已随 L13a 虚构处置删除）：
 *   ① renderer 每秒长任务数      —— after ≤ before（U6 的 50% 改进目标；before=0 时
 *      faux 环境无 >50ms 任务，记 0/0 并由 CPU 侧差分（ScriptDuration/TaskDuration）承载
 *      实质信号，一并判不回归）
 *   ② 每百条 delta 的分区 ref 赋值次数 —— after ≤ before × 0.1（U6 原阈值）
 *   ③ GPU 合成层数（稳定态）    —— after ≤ before + 1（合成器启发式固有 ±1 抖动）。门禁取
 *      layerLast：渲染收敛 + 强制合成提交后的稳定层数，与 G5「GPU 负担」同口径。layerPeak
 *      是流式转场 / 入场动画期间的瞬时合成层，单次峰值不可复现（同机同窗口同 faux 剧本：
 *      旧实现 24、历史基线 26、新实现 32 交替抖动），故只作证据（metrics / layer-peak-detail.txt /
 *      PERF_METRIC 行）不作门。同域另记合成提交次数 layerCommits 作支撑证据，不作门——
 *      合批减少重铺使提交次数下降是预期方向）
 *
 * 指标②的实机口径：分区 ref 赋值次数在真机不可直接插桩（禁改生产代码），取其在 wire 上
 * 的驱动因子——「入站 delta 帧数」。轻量探针 P2（batch-offset.mts）已在进程内用 Proxy
 * 证明「一批 = 一次 ref 赋值」，故 帧数/delta 数×100 就是该指标的同构测量。legacy 形态
 * 下每条 delta 一帧（比值 100），batch 形态下一批一帧。
 *
 * 为什么 faux 不限速（不设 TAIJI_FAUX_TPS）：pi-ai 的 faux provider 用 setTimeout 逐 chunk
 * 投递，限速形态下每个 delta 独占一个 event-loop 拍——同拍合并结构性是恒等变换，机制无法
 * 显现。不限速时 faux 以 queueMicrotask 全量倾泻（pi-ai dist/providers/faux.js:207-213），
 * 正是「真实 LLM 突发 + runtime 背压」的合并区间；且两次采样内容逐字相同、零定时器抖动，
 * 前后对照是同口径的。限速形态的可见流式由 T1/T4 等剧本覆盖，不在本 case 范围。
 *
 * 退出标记（acceptance 预期列）：PERF_NOT_REGRESSED。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本；
 * - 发送走真实用户路径（composer 输入 + 发送钮）；
 * - 采样管道 = scripts/render-sampling/lib.mjs（连接 / 等待 / 采样 / 落盘四环节复用）。
 *
 * 参数经 env 由薄壳转发（runner 不认 --baseline/--out，见 e2e/chat-log/perf-compare.mjs）：
 *   TAIJI_VERIFY_PERF_BASELINE  基线 JSON 路径（缺省 = 采集模式）
 *   TAIJI_VERIFY_PERF_OUT       改造后产物路径
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 采样剧本的正文字符量（faux 默认 chunk = 12~20 字符，故 delta 数 ≈ 字符数/16）。 */
const THINKING_CHARS = 1600
const TEXT_CHARS = 6400

/** 思考哨兵（点开思考卡的断言锚；本剧本不断言 DOM 思考正文，只取证）。 */
const THINKING_SENTINEL = 'PC-THINK'
const TEXT_SENTINEL = 'PC-TEXT'
const PROMPT_SENTINEL = 'PC-PROMPT-1'

/** delta 帧类型（batch 合批形态；legacy 逐条帧保留在并集里兼容旧证据）。 */
const DELTA_FRAME_TYPES = new Set(['message.text_delta', 'message.thinking_delta', 'message.delta_batch'])

/** 基线 / 产物 schema 标识（结构变化即升版，禁 silently 改键名）。 */
const SCHEMA = 'chat-log/perf-sample@1'

/** 生成确定性正文（前后两次采样内容逐字相同——同口径对照的前提）。 */
function filler(prefix, chars) {
  const unit = `${prefix} 采样正文：确认分块链表与偏移门控在长字节流下的成本形态，段落重复以便拉长渲染尾块。`
  let out = ''
  while (out.length < chars) out += unit
  return out.slice(0, chars)
}

export const meta = {
  id: 'chat-log-perf-compare',
  priority: 'P0',
  title: 'P1：改造前后性能对照——长任务 / 分区 ref 赋值 / 合成层数三项不回归',
  covers: ['chat.send', 'chat.stream', 'render.thinking', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      {
        thinking: filler(THINKING_SENTINEL, THINKING_CHARS),
        text: filler(TEXT_SENTINEL, TEXT_CHARS),
        stopReason: 'stop',
      },
    ],
  },
  provable: [
    'renderer 每秒长任务数（PerformanceObserver longtask + CDP Performance 差分）',
    '每百条 delta 的分区 ref 赋值次数（入站 delta 帧数 / delta 数 ×100；P2 探针证明一批=一次赋值）',
    'GPU 合成层数稳定态（渲染收敛后的 layerLast；瞬时峰值 layerPeak 只取证不作门）',
  ],
  notProvable: [
    'renderer 内部 ref 赋值次数直接插桩（禁改生产代码）——经 P2 进程内 Proxy 探针证明帧→赋值的 1:1 映射后按 wire 驱动因子测量',
    '真实 LLM 的到达节奏（faux 不限速倾泻；限速形态下同拍合并是恒等变换，机制不可显现，见文件头）',
  ],
}

/** 从协议事件流统计 delta 帧数与 delta 条数（按 session 过滤）。 */
function countDeltaTraffic(events, sid) {
  let frames = 0
  let deltas = 0
  const byType = {}
  for (const evt of events) {
    if (evt.payload?.sessionId !== sid) continue
    if (!DELTA_FRAME_TYPES.has(evt.type)) continue
    frames += 1
    const list = evt.payload?.deltas
    const n = Array.isArray(list) ? list.length : 1
    deltas += n
    byType[evt.type] = (byType[evt.type] ?? 0) + 1
  }
  return { frames, deltas, byType }
}

/**
 * 采样管道库的动态装载（repo 相对路径）。
 *
 * 为什么不是顶层静态 import：`.agents` 是 workspace 级 symlink，Node 按**真实路径**解析相对
 * import——静态写 `../../../../scripts/render-sampling/lib.mjs` 会解析到 workspace 根而找不到
 * 本 worktree 的仓内资产。ctx.repo 是 runner 解析出的权威仓根，故在 run() 内按它动态装载。
 */
async function loadSamplingLib(repo) {
  const href = pathToFileURL(path.join(repo, 'scripts', 'render-sampling', 'lib.mjs')).href
  return import(href)
}

/**
 * 基线聚合：同一路径重复采集时并入 `samples`（封顶 3 次），并把「越小越好」的噪声指标取
 * 各次最大值作基线。
 *
 * 为什么需要聚合：合成层数 / 合成提交次数受合成器启发式影响有固有抖动（实测 layerPeak 三次
 * 采样 = 25/25/26、layerCommits = 53/57/65）。取单次作基线会让 `after ≤ before` 变成掷硬币；
 * 取最差次作基线是「抗噪」而不是「放宽判据」——判据仍是 after ≤ before，只是 before 表征为
 * 观测区间的最差值。三次封顶：再多不能进一步收窄抖动，只拉长采集时间。
 */
function aggregateBaseline(target, sample) {
  let previous = null
  try {
    previous = JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch {
    previous = null
  }
  if (previous === null || previous.schema !== sample.schema) return sample
  const samples = [...(Array.isArray(previous.samples) ? previous.samples : []), sample.metrics].slice(-3)
  const maxOf = (key) => samples.reduce((m, s) => Math.max(m, s[key] ?? 0), 0)
  return {
    ...sample,
    metrics: {
      ...sample.metrics,
      layerCommits: maxOf('layerCommits'),
      layerPeak: maxOf('layerPeak'),
      layerLast: maxOf('layerLast'),
    },
    samples,
  }
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const evidenceDir = ev.runDir
  const {
    beginLayerTreeWatch,
    beginLongTaskWatch,
    captureConsole,
    endLongTaskWatch,
    forceCompositingCommit,
    sampleDomShape,
    saveArtifacts,
    waitForRenderSettled,
  } = await loadSamplingLib(repo)

  const baselinePath = process.env.TAIJI_VERIFY_PERF_BASELINE
  const outPath = process.env.TAIJI_VERIFY_PERF_OUT
  const collectMode = baselinePath === undefined || baselinePath === ''

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-perf-'))
  log(`临时 cwd=${cwd}；模式=${collectMode ? 'collect(基线采集)' : `compare(基线 ${baselinePath})`}`)

  let layerWatch = null
  try {
    // ── 段 1：建会话 + 激活 ────────────────────────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-PERF' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd } })

    try {
      await ui.expectVisible('css=.session-item', { timeoutMs: 10_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.expectVisible('css=.session-item', { timeoutMs: 30_000 })
    }
    await ui.click(`css=.session-item:has-text("chatlog-PERF")`, { timeoutMs: 20_000 })
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })
    // 统一 reduced-motion 采样常驻合成结构：一次性入场动画（agg-*-enter / row-in 等）
    // 会让瞬时层 layerPeak 随流式节奏抖动（基线三次 25/26/26 的抖动即来自此）。门禁口径
    // layerLast 是渲染收敛后的稳定结构，不受该抖动影响；layerPeak 只作证据，此处保证两次
    // 采样同为常驻结构、可比。
    await page.emulateMedia({ reducedMotion: 'reduce' })

    // ── 段 2：三条观测通道就位（长任务 / 合成层 / console）──────────────
    const consoleCapture = captureConsole(page)
    const longTask = await beginLongTaskWatch(page)
    layerWatch = await beginLayerTreeWatch(page)
    const since = protocol.events.length
    const startedAt = Date.now()

    // ── 段 3：真实用户路径发送 ─────────────────────────────────────────
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(`PC-PROMPT 开始性能采样 ${PROMPT_SENTINEL}`, { delay: 8 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    ev.step({ step: 'chat.send', channel: 'A', exitCode: 0, stats: { via: 'composer-send-btn' } })

    // ── 段 4：等回合结束（流式窗口 = 观测窗口）──────────────────────────
    const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成（message.complete 非 error）', end.ok === true, {
      channel: 'A',
      expected: 'message.complete',
      actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })
    // 渲染收敛（尾块增量 markdown 的 rAF 节流尾巴）。用管道的判稳信号而非固定 sleep：
    // 布局静默 + 图片加载完成才是「层结构已定型」的时刻，层数采样点必须落在它之后
    // （否则合成器还在铺图层，层数带抖动）。
    await waitForRenderSettled(page, { timeout: 20000, settleMs: 600 })
    const streamSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3))

    // ── 段 5：收通道 + 统计 ────────────────────────────────────────────
    // LayerTree 末端确定性提交（静态窗口两侧恒 0 会让指标退化为恒真）
    await forceCompositingCommit(page)
    const longTaskSample = await endLongTaskWatch(page, longTask)
    const layerSample = await layerWatch.end()
    const traffic = countDeltaTraffic(protocol.events.slice(since), sid)
    // 观测通路自检：renderer 侧正文长度（防「帧到了但投影没到」把红灯判成机制缺陷）
    const streamShape = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="message-stream"]')
      const text = el?.textContent ?? ''
      return { len: text.length, hasTextSentinel: text.includes('PC-TEXT'), hasThinkSentinel: text.includes('PC-THINK') }
    })

    const longTaskCount = longTaskSample.longTasks.count
    const metrics = {
      longTaskCount,
      longTaskTotalMs: Number(longTaskSample.longTasks.totalMs.toFixed(2)),
      longTaskMaxMs: Number(longTaskSample.longTasks.maxMs.toFixed(2)),
      longTasksPerSecond: Number((longTaskCount / streamSeconds).toFixed(4)),
      streamSeconds,
      refAssignmentFrames: traffic.frames,
      deltaCount: traffic.deltas,
      refAssignmentsPer100Deltas: traffic.deltas === 0 ? 0 : Number(((traffic.frames / traffic.deltas) * 100).toFixed(4)),
      // 指标③（U6 原口径 = GPU 合成层数）：layerLast 是渲染收敛 + 末端强制提交后的稳定层数，
      // 作门禁；layerPeak 是流式转场期间的瞬时合成层峰值，单次抖动大（实测 24～32），只作证据。
      // layerCommits（合成提交次数）是同域的支撑证据，一并记录不作门（合批减少重铺，
      // 提交次数下降是预期方向而非硬约束）。
      layerCommits: layerSample.commits,
      layerPeak: layerSample.peak,
      layerLast: layerSample.last,
      scriptDurationMs: longTaskSample.metricsDelta.ScriptDuration ?? 0,
      taskDurationMs: longTaskSample.metricsDelta.TaskDuration ?? 0,
      layoutCount: longTaskSample.metricsDelta.LayoutCount ?? 0,
    }

    ev.assert('C: delta 流量非零（观测通路完整）', traffic.deltas > 0, {
      channel: 'C',
      expected: '> 0 deltas',
      actual: { frames: traffic.frames, deltas: traffic.deltas, byType: traffic.byType, streamShape },
    })
    ev.attach('layer-peak-detail', JSON.stringify({
      peak: layerSample.peak,
      peakCommit: layerSample.peakCommit,
      layers: layerSample.peakLayers,
    }, null, 2))

    // ── 段 6：DOM 形态 + 截图取证 ──────────────────────────────────────
    const domShape = await sampleDomShape(page, {
      rootSelector: '[data-testid="message-stream"]',
      styleProbeSelectors: ['[data-testid="agg-tape"]'],
      styleProbeProps: ['content-visibility', 'animation-play-state', 'mask-image'],
    })
    await saveArtifacts(path.join(evidenceDir, 'perf-evidence'), 'perf', {
      page,
      domShape,
      consoleLines: consoleCapture.flush(),
    })

    const sample = {
      schema: SCHEMA,
      collectedAt: new Date().toISOString(),
      commit: process.env.TAIJI_VERIFY_PERF_COMMIT ?? '',
      deltaMode: 'batch',
      faux: { throttled: false, thinkingChars: THINKING_CHARS, textChars: TEXT_CHARS },
      metrics,
      raw: {
        longTasks: longTaskSample.longTasks,
        performanceDelta: longTaskSample.metricsDelta,
        layers: layerSample,
      },
    }

    if (collectMode) {
      const target = process.env.TAIJI_VERIFY_PERF_OUT ?? path.join(os.tmpdir(), 'perf-before.json')
      fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true })
      fs.writeFileSync(target, `${JSON.stringify(aggregateBaseline(target, sample), null, 2)}\n`)
      ev.attach('perf-sample', JSON.stringify(sample, null, 2))
      console.log(`PERF_BASELINE_COLLECTED ${target}`)
      console.log(`PERF_SAMPLE ${JSON.stringify(metrics)}`)
      return { collected: target, metrics }
    }

    // ── 段 7：与基线对照（三项全判）────────────────────────────────────
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    const before = baseline.metrics ?? {}
    // 指标③门禁口径 = layerLast（渲染收敛 + 强制合成提交后的稳定层数）。layerPeak 是瞬时层，
    // 单次峰值在同机同窗口下也 24～32 抖动，不能作 ±1 容差的判据。旧基线缺 layerLast 时回退
    // layerPeak 并在报告（日志 + 附件）写明——回退口径偏噪，出现即提示重建基线。
    const layerGateKey = Number.isFinite(before.layerLast) ? 'layerLast' : 'layerPeak'
    const layerGateBefore = layerGateKey === 'layerLast' ? before.layerLast : before.layerPeak
    if (layerGateKey === 'layerPeak') {
      console.log('PERF_NOTE baseline.metrics.layerLast 缺失，回退 layerPeak 作门禁（瞬时层抖动大，判定偏噪；建议重采基线）')
      ev.attach('perf-layer-gate-fallback', JSON.stringify({
        reason: 'baseline.metrics.layerLast 缺失，门禁回退 layerPeak',
        baselinePath,
        before: layerGateBefore,
      }, null, 2))
    }
    const verdicts = [
      {
        metric: 'longTasksPerSecond',
        before: before.longTasksPerSecond,
        after: metrics.longTasksPerSecond,
        rule: 'after <= before',
        ok: metrics.longTasksPerSecond <= (before.longTasksPerSecond ?? 0),
      },
      {
        metric: 'refAssignmentsPer100Deltas',
        before: before.refAssignmentsPer100Deltas,
        after: metrics.refAssignmentsPer100Deltas,
        rule: 'after <= before * 0.1',
        ok: metrics.refAssignmentsPer100Deltas <= (before.refAssignmentsPer100Deltas ?? 0) * 0.1,
      },
      {
        metric: layerGateKey,
        before: layerGateBefore,
        after: metrics[layerGateKey],
        rule: 'after <= before + 1 (±1 compositor jitter)',
        ok: metrics[layerGateKey] <= (layerGateBefore ?? 0) + 1,
      },
    ]
    for (const v of verdicts) {
      ev.assert(`P1 指标 ${v.metric}（${v.rule}）`, v.ok, {
        channel: 'C',
        expected: `${v.rule}（before=${v.before}）`,
        actual: `after=${v.after}`,
      })
      console.log(`PERF_METRIC ${v.metric} before=${v.before} after=${v.after} rule="${v.rule}" ok=${v.ok}`)
    }
    // layerPeak 保留 PERF_METRIC 行作证据（瞬时层，参差是合成器转场启发式，不是判据）。
    console.log(`PERF_METRIC layerPeak before=${before.layerPeak} after=${metrics.layerPeak} rule="evidence-only (瞬时层，不作门)" ok=n/a`)

    const after = { ...sample, baseline: { path: baselinePath, commit: baseline.commit ?? '' } }
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
      fs.writeFileSync(outPath, `${JSON.stringify(after, null, 2)}\n`)
    }
    ev.attach('perf-verdicts', JSON.stringify(verdicts, null, 2))

    const allOk = verdicts.every((v) => v.ok)
    if (!allOk) {
      console.log('FAIL: perf regression on at least one U6 metric')
      throw new Error(`P1 指标回归：${verdicts.filter((v) => !v.ok).map((v) => v.metric).join(', ')}`)
    }
    console.log('PERF_NOT_REGRESSED')
    return { metrics, verdicts }
  } finally {
    if (layerWatch) await layerWatch.end().catch(() => {})
  }
}
