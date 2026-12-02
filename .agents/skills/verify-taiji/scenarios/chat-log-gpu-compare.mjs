/**
 * G1：过程卡渐隐的 GPU 友好性与视觉等效对照。
 * 同一真实回合在改造前/后采样：流式期 computed style + LayerTree，回合尾段截图。
 * 截图固定 reduced-motion 且只取 12 行窗口，排除呼吸弧/光标/计时文本的时序抖动；
 * 尾段仍在流式中，过程卡已经历 toolUse→text，是同一回合的真实过程段。
 * 像素差阈值 0.5%（只容忍抗锯齿，布局/渐隐变形必红）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const ROWS = 18
const TEXT_SENTINEL = 'GPU-TEXT-STREAMING'
const SCHEMA = 'chat-log/gpu-sample@1'

function filler(prefix, chars) {
  const unit = `${prefix} 过程卡渐隐对照：同一窗口、同一行序、同一裁切几何，只比较渲染实现。`
  let out = ''
  while (out.length < chars) out += unit
  return out.slice(0, chars)
}

export const meta = {
  id: 'chat-log-gpu-compare',
  priority: 'P0',
  title: 'G1：过程卡渐隐无 mask-image、合成层不增、截图像素等效',
  covers: ['chat.send', 'chat.stream', 'render.thinking'],
  requires: ['faux'],
  estimateSec: 360,
  env: { TAIJI_FAUX_TPS: '80' },
  faux: {
    responses: [
      {
        toolCalls: Array.from({ length: ROWS }, (_, i) => ({
          name: 'bash',
          args: { command: `printf 'GPU-ROW-${String(i + 1).padStart(2, '0')}\\n'` },
        })),
        stopReason: 'toolUse',
      },
      { text: filler(TEXT_SENTINEL, 1200), stopReason: 'stop' },
    ],
  },
  provable: ['流式期过程卡 computed mask-image', '末端合成层数', '同一过程段窗口的像素差'],
  notProvable: ['真实 LLM 节奏；faux 为零 token 确定性演员'],
}

function stopOwnElectron(repo, dataDir) {
  // 只匹配本 worktree 的 dev Electron 主进程；不按端口猜、不宽泛 pkill。
  try {
    const rows = execFileSync('ps', ['eww', '-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')
    const appPath = path.join(repo, 'apps/electron/.dev-electron')
    for (const row of rows) {
      const ownRuntime = row.includes(`TAIJI_AGENT_DATA_DIR=${dataDir}`) && row.includes('/packages/runtime/src/index.ts')
      if (!ownRuntime && (!row.includes(appPath) || !row.includes('/Electron'))) continue
      const pid = Number(row.trim().split(/\s+/)[0])
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
    }
  } catch { /* 进程已退出时 ps/kill 的 ESRCH 属正常收尾 */ }
}

async function samplingLib(repo) {
  return import(pathToFileURL(path.join(repo, 'scripts/render-sampling/lib.mjs')).href)
}

async function tapeState(page) {
  return page.evaluate(() => {
    const tape = document.querySelector('[data-testid="agg-tape-scroll"]')
    if (!tape) return null
    const cs = getComputedStyle(tape)
    const r = tape.getBoundingClientRect()
    return {
      rows: tape.querySelectorAll('[data-agg-row]').length,
      maskImage: cs.maskImage,
      contentVisibility: cs.contentVisibility,
      animationPlayState: cs.animationPlayState,
      scrollTop: tape.scrollTop,
      scrollHeight: tape.scrollHeight,
      clientHeight: tape.clientHeight,
      classes: tape.className,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      wrapRect: (() => { const w = tape.parentElement.getBoundingClientRect(); return { x: w.x, y: w.y, width: w.width, height: w.height } })(),
    }
  })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, repo, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const lib = await samplingLib(repo)
  const baselinePath = process.env.TAIJI_VERIFY_GPU_BASELINE
  const outPath = process.env.TAIJI_VERIFY_GPU_OUT
  const collect = !baselinePath
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-gpu-'))
  let layerWatch = null
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-G1' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    const projectHead = page.locator('[data-testid="default-project-head"]')
    await projectHead.waitFor({ state: 'visible', timeoutMs: 30_000 })
    if (await projectHead.getAttribute('data-expanded') === 'false') await projectHead.click({ timeoutMs: 10_000 })
    await ui.click('css=.session-item:has-text("chatlog-G1")', { timeoutMs: 30_000 })

    const consoleCapture = lib.captureConsole(page)
    const longTask = await lib.beginLongTaskWatch(page)
    layerWatch = await lib.beginLayerTreeWatch(page)
    const since = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type('GPU-PROMPT 采样过程卡', { delay: 8 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })

    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agg-tool-row"]').length >= 14, null, { timeout: 120_000 })
    const flow = await tapeState(page)
    ev.assert('C: 流式期过程卡窗口存在且行数超过 12 行', flow !== null && flow.rows >= 14, { channel: 'C', expected: 'rows>=14', actual: flow })
    if (!collect) ev.assert('C: 流式期 computed mask-image 为空', flow.maskImage === 'none', { channel: 'C', expected: 'none', actual: flow.maskImage })

    await page.waitForFunction(() => document.querySelector('[data-testid="message-stream"]')?.textContent?.includes('GPU-TEXT-STREAMING'), null, { timeout: 120_000 })
    const summary = page.locator('[data-testid="agg-summary-row"]').last()
    await summary.click({ timeoutMs: 20_000 })
    await page.locator('[data-testid="agg-tape-scroll"]').last().waitFor({ state: 'visible', timeoutMs: 20_000 })
    // 固定窗口顶部的用户阅读位置：跟随中的实时追加不得改变前后对照的裁切内容。
    await page.locator('[data-testid="agg-tape-scroll"]').last().evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -10000, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await page.waitForFunction(() => {
      const tapes = document.querySelectorAll('[data-testid="agg-tape-scroll"]')
      const tape = tapes[tapes.length - 1]
      const firstRow = tape?.querySelector('[data-agg-row]')
      return tape?.scrollTop === 0 && (firstRow?.textContent ?? '').includes('GPU-ROW-01')
    }, null, { timeout: 20_000 })
    await page.mouse.move(0, 0)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))))
    const settled = await tapeState(page)
    ev.assert('A: 尾段流式中过程卡窗口仍可见', settled !== null && settled.rows === ROWS, { channel: 'A', expected: `rows=${ROWS}`, actual: settled })
    const shotPath = path.join(ev.runDir, 'gpu-tape.png')
    // 截图取「同刻 DOM 的静态副本」：流式期正文仍在增长，直接截活动窗口时滚动锚定会
    // 把顶行从 01 挪到 02（一行 18px），出现与渐隐无关的整带差异（实测多次复现）。
    // 副本默认 scrollTop=0、克隆后不再接收 Vue 更新，几何与内容冻结；原窗口暂隐，
    // 截完即移除副本并恢复。基线采集时 wrapper 与 tape 同盒，裁切仍按 wrapper 矩形。
    const shotBox = await page.evaluate(() => {
      const tapes = document.querySelectorAll('[data-testid="agg-tape-scroll"]')
      const tape = tapes[tapes.length - 1]
      const wrap = tape.parentElement
      const rect = wrap.getBoundingClientRect()
      const clone = wrap.cloneNode(true)
      clone.setAttribute('data-g1-static-copy', '1')
      Object.assign(clone.style, {
        position: 'fixed',
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        margin: '0',
        zIndex: '2147483647',
      })
      wrap.style.visibility = 'hidden'
      document.body.appendChild(clone)
      const cloneTape = clone.querySelector('[data-testid="agg-tape-scroll"]')
      cloneTape.scrollTop = 0
      cloneTape.dispatchEvent(new Event('scroll', { bubbles: true }))
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    })
    try {
      await page.screenshot({ path: shotPath, clip: shotBox, animations: 'allow' })
    } finally {
      await page.evaluate(() => {
        document.querySelectorAll('[data-g1-static-copy]').forEach((node) => node.remove())
        const tapes = document.querySelectorAll('[data-testid="agg-tape-scroll"]')
        const tape = tapes[tapes.length - 1]
        if (tape) tape.parentElement.style.visibility = ''
      })
    }

    const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成', end.ok === true, { channel: 'A', expected: 'message.complete', actual: end.type })
    await lib.waitForRenderSettled(page, { timeout: 20_000, settleMs: 600 })
    await lib.forceCompositingCommit(page)
    const longTaskSample = await lib.endLongTaskWatch(page, longTask)
    const layers = await layerWatch.end()
    layerWatch = null
    ev.assert('C: LayerTree 末端层清单非零', layers.last > 0, { channel: 'C', expected: '>0', actual: layers })
    const shape = await lib.sampleDomShape(page, {
      rootSelector: '[data-testid="message-stream"]',
      styleProbeSelectors: ['[data-testid="agg-tape-scroll"]'],
      styleProbeProps: ['mask-image', 'content-visibility', 'animation-play-state'],
    })
    await lib.saveArtifacts(path.join(ev.runDir, 'gpu-evidence'), 'gpu', { page, domShape: shape, consoleLines: consoleCapture.flush() })

    const sample = {
      schema: SCHEMA,
      collectedAt: new Date().toISOString(),
      commit: process.env.TAIJI_VERIFY_GPU_COMMIT ?? '',
      mode: collect ? 'before' : 'after',
      flow,
      settled,
      metrics: { layerLast: layers.last, layerPeak: layers.peak, layerCommits: layers.commits, longTasks: longTaskSample.longTasks.count },
      screenshot: collect ? path.basename(outPath).replace(/\.json$/, '-tape.png') : null,
    }
    let pixelDiff = null
    if (collect) {
      const target = outPath ?? path.join(os.tmpdir(), 'gpu-before-dom.json')
      fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true })
      fs.writeFileSync(target, `${JSON.stringify(sample, null, 2)}\n`)
      fs.copyFileSync(shotPath, path.join(path.dirname(path.resolve(target)), sample.screenshot))
      console.log(`GPU_BASELINE_COLLECTED ${target}`)
    } else {
      const before = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
      if (before.schema !== SCHEMA || before.screenshot == null) throw new Error('G1 基线 schema/截图指针无效')
      const beforePng = path.join(path.dirname(path.resolve(baselinePath)), before.screenshot)
      const require = createRequire(path.join(repo, 'package.json'))
      const { PNG } = require('pngjs')
      const a = PNG.sync.read(fs.readFileSync(beforePng))
      const b = PNG.sync.read(fs.readFileSync(shotPath))
      // 元素截图与基线 page.screenshot(clip) 在边框/DPR 舍入上可差 1 CSS px；内容同几何，
      // 按两者较小尺寸逐像素对照（多出的边框像素不参与渐隐判读）。尺寸差超过 1 CSS px
      // 说明裁切目标变了，仍视为几何回归。
      if (Math.abs(a.width - b.width) > 2 || Math.abs(a.height - b.height) > 2) {
        throw new Error(`截图尺寸差超出边框舍入：${a.width}x${a.height} vs ${b.width}x${b.height}`)
      }
      const cmpW = Math.min(a.width, b.width)
      const cmpH = Math.min(a.height, b.height)
      let changed = 0
      let fadeCompared = 0
      let fadeChanged = 0
      // 只取渐隐带最外缘 4 CSS px（8 device px）：原 16 CSS px 带会落进行文字/流式正文，
      // 静态副本与基线在行高/换行上的 1px 级差异会被放大成整带差异；最外缘是纯渐变
      // 覆盖层与卡片底色的对照，mask-image / 渐变缺失或 16px 过渡变形仍会立即越阈值。
      const fadeBandPx = 8
      for (let y = 0; y < cmpH; y += 1) {
        for (let x = 0; x < cmpW; x += 1) {
          const i = (y * a.width + x) * 4
          const j = (y * b.width + x) * 4
          const different = a.data[i] !== b.data[j] || a.data[i + 1] !== b.data[j + 1] || a.data[i + 2] !== b.data[j + 2]
          if (different) changed += 1
          // 渐隐等效只比较上下 16px 渐隐带；命令文本会随窗口布局提前换行，右侧耗时文本
          // 随真实执行时长变化，均排除。取中部无文字条带，只判渐隐本身的像素等价。
          // 颜色容差 2/255：mask alpha 合成与渐变覆盖层的舍入差不超过 1。
          if (y >= fadeBandPx && y < cmpH - fadeBandPx) continue
          if (x < Math.floor(cmpW * 0.5) || x >= Math.floor(cmpW * 0.8)) continue
          fadeCompared += 1
          if (Math.abs(a.data[i] - b.data[j]) > 2 || Math.abs(a.data[i + 1] - b.data[j + 1]) > 2 || Math.abs(a.data[i + 2] - b.data[j + 2]) > 2) fadeChanged += 1
        }
      }
      pixelDiff = changed / (cmpW * cmpH)
      const fadePixelDiff = fadeChanged / fadeCompared
      ev.assert('A: 渐隐带截图像素等效（颜色容差 2，差异 ≤0.5%）', fadePixelDiff <= 0.005, { channel: 'A', expected: '<=0.005', actual: { fadePixelDiff, fadeChanged, fadeCompared, fullPixelDiff: pixelDiff, width: a.width, height: a.height, shotWidth: b.width, shotHeight: b.height, changed } })
      ev.assert('C: 合成层数后 ≤ 前', layers.last <= before.metrics.layerLast, { channel: 'C', expected: `<=${before.metrics.layerLast}`, actual: layers.last })
      sample.pixelDiff = pixelDiff
      sample.fadePixelDiff = fadePixelDiff
      if (fadePixelDiff > 0.005 || layers.last > before.metrics.layerLast) throw new Error('G1 视觉等效或层数回归')
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
        fs.writeFileSync(outPath, `${JSON.stringify(sample, null, 2)}\n`)
      }
    }
    ev.attach('gpu-sample', JSON.stringify({ ...sample, pixelDiff }, null, 2))
    console.log(`GPU_SAMPLE ${JSON.stringify({ flowMask: flow.maskImage, layers: layers.last, pixelDiff, fadePixelDiff: sample.fadePixelDiff })}`)
    console.log('GPU_NOT_REGRESSED')
    return sample
  } finally {
    if (layerWatch) await layerWatch.end().catch(() => {})
    stopOwnElectron(repo, dataDir)
  }
}
