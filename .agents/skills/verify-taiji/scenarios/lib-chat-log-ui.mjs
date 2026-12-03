/**
 * lib-chat-log-ui —— chat-log 真机剧本共用的 UI 驱动与中断取证原语（verify-taiji scenario 层 lib）。
 *
 * 只提供机制，不定义业务断言。三个原语各自的依据：
 *
 * activateSession —— 以「目标会话行可见」为就绪事实的侧栏激活。
 *   侧栏默认项目区默认收起（useProjectGroups 的 DEFAULT_GROUP_PERSIST.defaultZone = false，
 *   localStorage 持久化；验收实例每次都是新数据目录，恒为收起），临时 cwd 建的会话全部落在默认
 *   项目区。项目表加载在途时列表走降级形态（degradedZone：会话行恒显、无头行），加载完成后才切到
 *   分组形态并把默认区收起——「有任意 .session-item 可见」只在降级窗口内成立，拿它当就绪事实会在
 *   窗口关闭后等到目标行消失（F-P4 实证：首探通过、目标行 20s 不可见；其余各轮首探恒超时 10s 后
 *   才走展开分支）。本原语直接探目标行，不在场时先展开默认区，再展开收起的命名项目组。
 *
 * watchPageNavigations / notePageInterruption —— 页面导航 / 崩溃类中断的识别与取证。
 *   page.evaluate 在主文档被替换时抛「Execution context was destroyed」；这类中断不是被测行为的
 *   断言结果，必须与断言失败分开归类，并留下足以归因的现场（导航目标 URL、主进程日志里的
 *   render-process-gone、装配日志里的 vite 重载行、当时的系统负载）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { LibError, pollUntil, readLaunchLog, readMainLog } from './lib-conn-datasync.mjs'

/**
 * 轮询超时的回落（`.catch(onPollTimeout(兜底值或兜底函数))`）：只吞 pollUntil 的超时，其它错误——
 * 页面被整页重载 / 崩溃、读取失败——原样抛出。`.catch(() => 兜底值)` 会把页面中断吞成一条
 * 「行不在场」的假红，notePageInterruption 与 runner 的中断重试也就认不出来。
 */
export function onPollTimeout(fallback) {
  return (error) => {
    if (error instanceof LibError && String(error.message).startsWith('轮询超时')) {
      return typeof fallback === 'function' ? fallback() : fallback
    }
    throw error
  }
}

// 选择器一律写裸 CSS：page.locator 只认裸选择器；ui.click / ui.expectVisible 两种形态都收（lib/ui.mjs resolveSelector）。

/** 默认项目区头行：data-expanded 是开合态的事实源（DefaultProjectHead.vue）。 */
const DEFAULT_ZONE_HEAD_COLLAPSED = '[data-testid="default-project-head"][data-expanded="false"]'

/** 收起态的命名项目组头（ProjectGroup.vue 的 aria-expanded）。 */
const COLLAPSED_PROJECT_GROUP_TOGGLE = '[data-testid="project-group-toggle"][aria-expanded="false"]'

/** 探目标行 / 展开后的等待窗：侧栏收到 config.sessions 广播后渲染，正常在 1s 内；过载下放宽到这个上限。 */
const SESSION_ITEM_WAIT_MS = 10_000
const POLL_INTERVAL_MS = 250
/** 「探行 → 不在则展开 → 等行」的轮数上限；行确实不在侧栏时按 UIError 失败。 */
const ACTIVATION_ATTEMPTS = 3

/** Playwright 在主文档被替换 / 渲染进程崩溃时抛出的错误形态。 */
const PAGE_INTERRUPTION_ERROR_RE = /Execution context was destroyed|most likely because of a navigation|Target page, context or browser has been closed|Target crashed|frame was detached/i

/** 装配日志（dev-instance + vite + concurrently 输出）里表示「开发服务器让页面整页重载」的行。 */
const DEV_SERVER_RELOAD_RE = /page reload|optimized dependencies changed|new dependencies optimized|restarting server|server restarted|\[vite\]/

/** 主进程对渲染进程崩溃的登记行（apps/electron/main/window/window-factory.ts render-process-gone）。 */
const RENDERER_CRASH_RE = /render-process-gone|renderer crashed, showing static error page/

export function isPageInterruptionError(error) {
  return error instanceof Error && PAGE_INTERRUPTION_ERROR_RE.test(String(error.message))
}

/** 目标会话行的选择器：优先 session id（SessionItem.vue 的 data-session-id），退回 label 子串匹配。 */
function sessionItemSelector({ sid, label }) {
  if (typeof sid === 'string' && sid !== '') return `.session-item[data-session-id="${sid}"]`
  if (typeof label !== 'string' || label === '') {
    throw new Error('activateSession 需要 sid 或 label 之一')
  }
  return `.session-item:has-text("${label}")`
}

async function sessionItemVisible(page, selector) {
  // 不吞错误：locator 不存在时 isVisible 本就返回 false，会抛的只有页面中断类错误，那要原样上浮。
  return page.locator(selector).first().isVisible()
}

async function waitForSessionItem(page, selector, timeoutMs) {
  return pollUntil(async () => ((await sessionItemVisible(page, selector)) ? true : null), {
    timeoutMs,
    intervalMs: POLL_INTERVAL_MS,
    label: `会话行可见 ${selector}`,
  }).then(() => true).catch(onPollTimeout(false))
}

/**
 * 在侧栏点击指定会话行（真实用户路径）；行不在场时先把它所在的折叠区展开再点。
 *
 * 探到行可见与点到它之间，列表可能正好从降级形态切到分组形态（默认区随之收起），点击会等满一个
 * 等待窗后超时——所以点击失败按「行不在场」处理：展开所在区、等行回来、再点，至多
 * ACTIVATION_ATTEMPTS 轮。点击失败不吞页面中断：下一轮探测会把它原样抛出。
 *
 * @returns {Promise<{ via: 'direct' | 'default-zone-expanded' | 'project-groups-expanded', attempts: number }>}
 *   via = 目标行靠哪种方式才可见。
 */
export async function activateSession(ui, page, { sid, label } = {}) {
  const item = sessionItemSelector({ sid, label })
  let via = 'direct'
  for (let attempt = 1; attempt <= ACTIVATION_ATTEMPTS; attempt += 1) {
    if (await sessionItemVisible(page, item)) {
      const clicked = await ui.click(item, { timeoutMs: SESSION_ITEM_WAIT_MS }).then(() => true).catch(() => false)
      if (clicked) return { via, attempts: attempt }
    }
    // 先探「收起态的区头」是否在场再点：不在场（项目表仍在加载的降级形态）时不为一次注定超时的
    // 点击白等一个等待窗，直接等行渲染。
    if ((await page.locator(DEFAULT_ZONE_HEAD_COLLAPSED).count()) > 0) {
      via = 'default-zone-expanded'
      await ui.click(DEFAULT_ZONE_HEAD_COLLAPSED, { timeoutMs: SESSION_ITEM_WAIT_MS }).catch(() => {})
    } else {
      const collapsedGroups = page.locator(COLLAPSED_PROJECT_GROUP_TOGGLE)
      const count = await collapsedGroups.count()
      if (count > 0) {
        via = 'project-groups-expanded'
        for (let index = 0; index < count; index += 1) {
          await collapsedGroups.nth(index).click({ timeoutMs: SESSION_ITEM_WAIT_MS, force: true }).catch(() => {})
        }
      }
    }
    if (await waitForSessionItem(page, item, SESSION_ITEM_WAIT_MS)) continue
  }
  await ui.expectVisible(item, { timeoutMs: SESSION_ITEM_WAIT_MS })
  await ui.click(item, { timeoutMs: SESSION_ITEM_WAIT_MS })
  return { via, attempts: ACTIVATION_ATTEMPTS }
}

/** 负载事实（计时类断言的成立条件与失败归因都要带上它）：1 / 5 / 15 分钟负载 + 逻辑核数。 */
export function loadSnapshot() {
  const [load1, load5, load15] = os.loadavg()
  return { load1: Number(load1.toFixed(2)), load5: Number(load5.toFixed(2)), load15: Number(load15.toFixed(2)), cpus: os.cpus().length }
}

/**
 * 预算断言的负载成立条件：5 分钟平均负载低于逻辑核数（运行队列平均长度不超过核数 = 没有 CPU 超订）。
 * 取 5 分钟而非 1 分钟：1 分钟均值被验收实例自身的启动 / 构建尖峰抬高，量的是实验自己；5 分钟均值
 * 量的是外部会话的持续背景负载，正是要声明的那个条件。
 */
export function withinLoadCondition(load, cpus = os.cpus().length) {
  return load.load5 < cpus
}

/**
 * 记录主框架导航事件（时间 + 目标 URL）与渲染进程崩溃事件，供 notePageInterruption 取证。
 * 在拿到 page 之后、任何驱动动作之前调用。
 */
export function watchPageNavigations(page) {
  const navigations = []
  const mainFrame = page.mainFrame()
  page.on('framenavigated', (frame) => {
    if (frame !== mainFrame) return
    navigations.push({ at: new Date().toISOString(), url: frame.url() })
  })
  page.on('crash', () => {
    navigations.push({ at: new Date().toISOString(), crash: true })
  })
  return navigations
}

function tailOf(text, maxChars) {
  const value = String(text ?? '')
  return value.length > maxChars ? value.slice(-maxChars) : value
}

/**
 * 中断归因：读实例日志区分三类。
 * - renderer-crash：主进程日志有 render-process-gone 行——渲染进程崩溃，产品侧信号，不可重试。
 * - unknown：主进程日志不可读——无法排除崩溃，按不可重试处理。
 * - dev-server-reload / unattributed-navigation：主进程日志可读且无崩溃行；装配日志有 / 无 vite
 *   重载行。产品侧没有任何整页重载代码（renderer / ui / core / main 全量检索零命中），主进程只在
 *   崩溃页路径 loadFile——同源整页重载来自开发服务器（vite 客户端的 reload 路径）或未定来源。
 */
export function classifyPageInterruption(dataDir) {
  const logDir = path.join(dataDir, 'logs')
  let mainLogFiles = []
  try {
    mainLogFiles = fs.readdirSync(logDir).filter((f) => f.startsWith('main-'))
  } catch {
    mainLogFiles = []
  }
  const base = { kind: 'page-navigation', ...loadSnapshot() }
  if (mainLogFiles.length === 0) {
    return { ...base, cause: 'unknown', retryable: false, reason: '主进程日志不可读，无法排除渲染进程崩溃' }
  }
  const crashLines = readMainLog(dataDir).split('\n').filter((line) => RENDERER_CRASH_RE.test(line))
  if (crashLines.length > 0) {
    return { ...base, cause: 'renderer-crash', retryable: false, crashLines: crashLines.slice(-5) }
  }
  const devServerLines = readLaunchLog(dataDir).split('\n').filter((line) => DEV_SERVER_RELOAD_RE.test(line))
  return {
    ...base,
    cause: devServerLines.length > 0 ? 'dev-server-reload' : 'unattributed-navigation',
    retryable: true,
    devServerLines: devServerLines.slice(-20),
  }
}

/**
 * 剧本 catch 块的统一出口：错误是页面导航 / 崩溃类中断时落 scenario.interruption 步骤与现场附件，
 * 返回归因；其它错误原样放行（返回 null）。调用方随后照常 rethrow。
 * run.mjs 的有界重试（meta.retryOnPageInterruption）只认这个步骤。
 */
export function notePageInterruption({ ev, dataDir, error, navigations, stage }) {
  if (!isPageInterruptionError(error)) return null
  const classification = classifyPageInterruption(dataDir)
  ev.step({
    step: 'scenario.interruption',
    channel: 'B',
    exitCode: 1,
    stats: { ...classification, stage: stage ?? null, error: String(error.message), navigations: navigations ?? [] },
  })
  ev.attach('page-interruption', JSON.stringify({
    ...classification,
    stage: stage ?? null,
    error: String(error.message),
    navigations: navigations ?? [],
    mainLogTail: tailOf(readMainLog(dataDir), 6000),
    launchLogTail: tailOf(readLaunchLog(dataDir), 6000),
  }, null, 2))
  return classification
}
