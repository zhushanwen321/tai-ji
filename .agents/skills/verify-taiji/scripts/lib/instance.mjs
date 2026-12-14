/**
 * 实例生命周期原语（verify-taiji 能力原语层 · lib）。
 *
 * 职责边界（API-CONTRACT §0/§1.1）：只做「起实例 / 等就绪 / 委托 doctor / 收尾」的驱动与
 * 事实读取；不实现任何产品语义。端口与数据目录一律以装配器 `dev-instance.mjs --print`
 * 的 banner 为权威源（照 doctor.mjs 的解析法提炼为 parseBanner，doctor.mjs 本身保持独立）。
 *
 * 纪律：
 * - launch 用 detached spawn（后台常驻，不阻塞调用方）；
 * - 就绪判定 = 条件轮询 + 明确超时（禁「sleep 后断言」）；
 * - 只 kill 自己起的 PID（禁 pkill / 进程组宽匹配）；
 * - dispose 幂等，失败也留原始输出（实例启动日志 + 日志尾）。
 *
 * 两条零 token LLM 通道（API-CONTRACT §1.1）：
 * - `faux`    ：pi extension 注册 `api: 'faux'` provider（主会话可用；**孙进程不可达**）；
 * - `llm`     ：本机 mock HTTP 服务 + models.json 里的 `openai-completions` 自定义 provider
 *               （`lib/mock-llm.mjs`；**孙进程可达**，因为它只依赖 PI_CODING_AGENT_DIR 下的
 *               models.json，不依赖任何 extension）。
 *
 * 零第三方依赖：仅 node:*。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))

/** dev 数据树根（与 apps/electron/scripts/dev-instance-lib.mjs DEV_DATA_PARENT 同源语义）。 */
export const DEV_DATA_PARENT = path.join(os.homedir(), '.taiji-dev')

/** 扩展装载就绪阈值（SKILL.md §1 就绪判据三）。 */
export const EXT_READY_MIN_COUNT = 8

/** 轮询间隔（条件轮询，非盲等；判定条件每轮都重算）。 */
const POLL_INTERVAL_MS = 300

/** 默认就绪超时：pi 子进程 spawn + 扩展装载较慢，SKILL.md 给 30s 量级，这里留足。 */
const DEFAULT_READY_TIMEOUT_MS = 180_000

/**
 * stop() 的升级宽限：SIGTERM 宽限窗到期后，每一步升级（装配器第二次 SIGTERM / 强杀装配器 /
 * 强杀孤儿 Electron）再各等这么久。正常收尾（SIGTERM 后 ~1s 内退出）走不到这里。
 */
const ESCALATION_GRACE_MS = 10_000

/**
 * 端口释放的观察窗（验证基建的收尾观察，不是产品运行时的判死）。
 *
 * 判据 = 事实查询（lsof 端口占用者为空 + 本实例孤儿 Electron 已退出），条件轮询判定；
 * 超时只「报错并附残留 PID 清单」，不杀任何进程、不做任何自动处置——收终归人（按 PID 核对）。
 * 因此不落入 ADR-0190「时间阈值判死」禁令：那条禁的是「等 N 秒就杀进程 / 判任务失败」的
 * 产品语义，这里等的是 OS 收尾事实，且不存在任何被时间催动的终止动作。
 *
 * 为什么与进程退出窗分开：进程退出是即时事实（exitInfo / kill -0），端口释放滞后于进程
 * 退出——Electron 子进程树、runtime、pi 各层要依次走优雅链。宿主高负载下尾延迟可达数十秒：
 * 2026-12-03 实测（35~51 个并行实例、load 44~62）一次 dispose 耗时 46300ms，其中 launcher
 * 1.3s 内已退、45000ms 恰好是旧实现端口窗耗尽（46300 − 45000 = 1300），即假红完全由端口
 * 释放尾延迟造成，核心断言全过。本窗只定义「最多观察多久」，不放宽任何断言、不改判定条件。
 *
 * 量级取 120s（≈ 实测 45s 的 2.7 倍，余量留一倍多）：容错方向刻意偏大——偏小会重新引入假红
 * （浪费整轮复跑并把归因引向错误方向），偏大只让真挂死的报告晚到；真挂死无论如何都要人工按
 * PID 收尾。
 *
 * 为什么最终仍是「轮询 + 上限」而不是纯事件驱动：容器进程（launcher）退出有 exit 事件，
 * 但端口释放没有——占用者是子进程树里的 Electron / runtime / pi，它们的退出没有任何通向
 * 本进程的可观测事件，OS 也不广播「端口已释放」。可行的事实查询只有 lsof 快照，所以形态
 * 必须是轮询；能改的只有上限。
 */
const PORT_RELEASE_TIMEOUT_MS = 120_000

/**
 * 不得由被测实例继承的执行者身份 env（R-7）。
 *
 * 原则：被测实例是「验收对象」，不是「验证执行者」——执行者的进程身份、会话身份、
 * 派发标记都属于执行者，一旦随 spawn 链继承进实例，会让实例里的扩展按「我是被派发的
 * 子代理」错误降级，且静默无报错：
 * - `PI_SUBAGENT_*`：pi 引擎派发子进程的身份族。其中 `PI_SUBAGENT_SELF_RECORD_ID` 是
 *   subagent-workflow 的 `isDispatchedChildProcess()` 唯一判据——命中即只装 identity、
 *   不装 7 个工具与注入器（trunk 执行者经 bash → runner → dev → runtime → pi 全链继承时
 *   实测发生，subagent 工具整族缺席）。
 * - `TAIJI_AGENT_SUBAGENT`：引擎族 subagent 标记，ext-guards `isSubagentProcess()` 的唯一
 *   判据（base-tool-enhance 后台降级 / smart-context 不注册工具）——同一类误判。
 * - `TAIJI_SUBAGENT_CONTROL_*`：指向执行者 runtime 的 subagent 控制通道。实例继承会把
 *   自己的引擎 transport 接到别人的 socket 上。
 * - `PI_SESSION_ID` / `PI_SESSION_FILE` / `PI_MODEL` / `PI_PROVIDER` /
 *   `PI_REASONING_LEVEL`：执行者自己的会话身份与模型选择（pi 给内置 bash 前会删这几键，
 *   说明它们只描述「发起方」；这里对整条 launch 链做同样的隔离）。
 * - `PI_CODING_AGENT_DIR`：执行者的 agent 目录（典型值 = prod 的 `~/.taiji/agent`）。实例的
 *   agent 目录必须由自己的数据目录推导，继承会读到执行者的真实配置/凭据。
 * - `PI_WORKFLOW_SCHEMA`：执行者所在 workflow 的单次运行 schema。继承会让实例里的
 *   structured-output 误入 workflow 模式（工具面被替换）。
 * - `TAIJI_AGENT_PACKAGED` / `TAIJI_RUNTIME_ID` / `TAIJI_RUNTIME_TOKEN`：进程生命周期标志
 *   （spawn-env-contract 的「不出站」族）。陈旧的 PACKAGED=1 会让 dev 实例的 isPackaged()
 *   误判为打包态；runtime 标识/令牌则是已死实例的凭证。
 * - `TAIJI_AGENT_ENGINE_NODE` / `TAIJI_AGENT_ENGINE_ROOTS`：打包宿主注入的引擎执行器与
 *   staged 引擎根。dev 实例应走自己的 `<repo>/resources/engines`（runtime 只在未设时补齐），
 *   继承会让引擎发现指向被验证 worktree 之外的 packaged 引擎。
 * - `TAIJI_AGENT_DATA_DIR`：执行者的数据根（典型值 = prod 的 `~/.taiji`）。装配器
 *   buildDevEnv 会用 `--data-dir` 权威覆盖，但中间若干进程在覆盖前即已继承——非 PACKAGED
 *   进程持有 prod 值会触发 C-proc-26 的 fail-fast；这里从源头剥掉，避免依赖覆盖时序。
 */
const EXECUTOR_IDENTITY_ENV_PREFIXES = ['PI_SUBAGENT_']
const EXECUTOR_IDENTITY_ENV_KEYS = [
  'PI_SESSION_ID',
  'PI_SESSION_FILE',
  'PI_MODEL',
  'PI_PROVIDER',
  'PI_REASONING_LEVEL',
  'PI_CODING_AGENT_DIR',
  'PI_WORKFLOW_SCHEMA',
  'TAIJI_AGENT_SUBAGENT',
  'TAIJI_SUBAGENT_CONTROL_SOCKET',
  'TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID',
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_ID',
  'TAIJI_RUNTIME_TOKEN',
  'TAIJI_AGENT_ENGINE_NODE',
  'TAIJI_AGENT_ENGINE_ROOTS',
  'TAIJI_AGENT_DATA_DIR',
]

/**
 * 复制一份剥掉执行者身份 env 的 env（不 mutate 入参）。
 *
 * 唯一使用点 = 本文件内一切「为被测实例起进程」的 spawn：launch 的装配器、`--print` 探测、
 * seed-faux 预置、doctor 委托。名单与理由见上方 EXECUTOR_IDENTITY_ENV_* 常量。
 */
function withoutExecutorIdentity(source) {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (EXECUTOR_IDENTITY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key]
  }
  for (const key of EXECUTOR_IDENTITY_ENV_KEYS) delete env[key]
  return env
}

export class InstanceError extends Error {
  constructor(message, { hint, evidence } = {}) {
    super(message)
    this.name = 'InstanceError'
    this.hint = hint
    this.evidence = evidence
  }
}

/**
 * 关掉 rename-session 自动标题（验收确定性）。
 *
 * 只删 `auto-rename-enabled` 不够：runtime 首启后台串行链的 ensureAutoRenameDefault 见
 * `auto-rename-initialized` 标记不存在会重建 enabled flag（默认开，2026-10-22 实测）。
 * 标题生成对响应队列的插队消耗按通道分两种形态：
 * - faux：llm-shared 走 pi-ai compat 的双注册（同进程两处注册共享同一 core 队列），
 *   按全局到达序消耗——主轮之间的插队让后续 turn 命中「队列耗尽」error；
 * - mock-http：models.json 真实 provider 直打本地 mock（无注册概念），消耗的是 mock
 *   server 的 per-model 单游标——插队让主队游标错位。
 * 两种形态都必须「删 flag + 预置 initialized 标记」一起做：ensureAutoRenameDefault 见
 * 标记存在即跳过，不再创建 enabled flag。
 * 契约源：packages/runtime/src/services/rename-session-config.ts +
 * extensions/universal/rename-session/src/pure.ts（flag 存在=开，不存在回落 config.enabled）。
 */
function disarmAutoRename(agentDir) {
  try {
    fs.rmSync(path.join(agentDir, 'auto-rename-enabled'), { force: true })
    const initialized = path.join(agentDir, 'auto-rename-initialized')
    if (!fs.existsSync(initialized)) fs.writeFileSync(initialized, '', 'utf-8')
  } catch (e) {
    throw new InstanceError(`auto-rename 开关处置失败：${e instanceof Error ? e.message : String(e)}`, {
      hint: 'agentDir 不可写（检查 dataDir 权限/磁盘）。auto-rename 未关会让标题生成消耗剧本步，失败形态是后续 turn 队列耗尽 error，极难归因',
      evidence: { agentDir },
    })
  }
}

/** 极简条件轮询：predicate 返回真值即返回；超时返回 undefined（调用方给带 hint 的错）。 */
async function pollUntil(predicate, { timeoutMs, intervalMs = POLL_INTERVAL_MS }) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) return undefined
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 解析 worktree 根并校验装配器在场。 */
export function resolveRepo(repoArg) {
  const repo = path.resolve(repoArg ?? process.cwd())
  const devInstance = path.join(repo, 'apps/electron/scripts/dev-instance.mjs')
  if (!fs.existsSync(devInstance)) {
    throw new InstanceError(`不是 taiji worktree 根：${repo}（缺 apps/electron/scripts/dev-instance.mjs）`, {
      hint: '传 worktree 根绝对路径（含 apps/electron/scripts/dev-instance.mjs 的目录）',
    })
  }
  return repo
}

/**
 * 解析 `dev-instance.mjs --print` 的 banner（doctor.mjs 与 lib 共用的解析语义）。
 *
 * banner 形态（printBanner）：
 *   │  worktree/实例:  <name>
 *   │  数据目录:       <abs>
 *   │  Vite:           http://localhost:<port>
 *   │  CDP:            http://localhost:<port>
 *   │  runtime 端口段:  <start>-<end> (offset=<n>)
 *   │  后台模式:       是/否...
 */
export function parseBanner(text) {
  const grab = (label) => {
    const m = String(text).match(new RegExp(`${label}:\\s*(.+)`))
    return m ? m[1].trim() : ''
  }
  const viteMatch = grab('Vite').match(/:(\d+)\s*$/)
  const cdpMatch = grab('CDP').match(/:(\d+)\s*$/)
  const rangeMatch = grab('runtime 端口段').match(/(\d+)\s*-\s*(\d+)/)
  return {
    instanceName: grab('worktree/实例'),
    dataDir: grab('数据目录'),
    vitePort: viteMatch ? Number(viteMatch[1]) : 0,
    cdpPort: cdpMatch ? Number(cdpMatch[1]) : 0,
    runtimePortRange: rangeMatch ? { start: Number(rangeMatch[1]), end: Number(rangeMatch[2]) } : null,
    background: grab('后台模式').startsWith('是'),
  }
}

/**
 * 权威派生参数（跑 `--print`，不启动实例）。
 * 对不存在的实例目录会从只读模板创建目录（doctor 同款幂等副作用，可接受）。
 */
export function printInstance({ repo, name, dataDir }) {
  const args = ['apps/electron/scripts/dev-instance.mjs', '--print']
  if (dataDir) args.push('--data-dir', dataDir)
  if (name) args.push('--name', name)
  const printed = spawnSync('node', args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
    // 同 R-7：探测子进程也不得携带执行者身份（它跑在 worktree 内、会读 agent 目录配置）。
    env: withoutExecutorIdentity(process.env),
  })
  if (printed.status !== 0) {
    throw new InstanceError(`dev-instance.mjs --print 退出码 ${printed.status}`, {
      hint: '先在 worktree 根跑 `node apps/electron/scripts/dev-instance.mjs --print` 看完整输出',
      evidence: { stderr: (printed.stderr ?? '').trim(), stdout: (printed.stdout ?? '').trim() },
    })
  }
  const parsed = parseBanner(printed.stdout)
  if (!parsed.vitePort || !parsed.cdpPort || !parsed.dataDir) {
    throw new InstanceError('banner 解析失败（装配器输出格式可能已变）', {
      hint: '核对 apps/electron/scripts/dev-instance.mjs 的 printBanner 格式',
      evidence: { stdout: String(printed.stdout).slice(0, 800) },
    })
  }
  return parsed
}

/** 端口占用者 PID 列表（lsof；无占用 = []）。 */
export function portOwners(port) {
  if (!port) return []
  const r = spawnSync('lsof', ['-ti', `:${port}`, '-P'], { encoding: 'utf8', timeout: 10_000 })
  return r.status === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : []
}

/** PID → 命令行（证据用）。 */
export function cmdOf(pid) {
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 })
  return r.status === 0 ? r.stdout.trim() : ''
}

/**
 * 从端口占用者中筛出本实例的 Electron PID。
 *
 * launcher 退出后 Electron 可能孤儿化并继续占 CDP 端口；只同时满足以下两项的 PID
 * 才允许清理：命令行位于本 repo 内，且 remote-debugging-port 等于本实例 cdpPort。
 * 不做进程名/父 PID/宽泛字符串猜测。
 */
export function ownedElectronPids(repo, cdpPort, pids, commandOf = cmdOf) {
  if (!cdpPort) return []
  const repoRoot = path.resolve(repo)
  const portFlag = new RegExp(`(?:^|\\s)--remote-debugging-port(?:=|\\s+)${cdpPort}(?=\\s|$)`)
  return [...new Set(pids.map(String))].filter((pid) => {
    const command = commandOf(pid)
    const repoIndex = command.indexOf(repoRoot)
    if (repoIndex < 0) return false
    const afterRepo = command[repoIndex + repoRoot.length]
    const belongsToRepo = afterRepo === undefined || afterRepo === path.sep || /\s/.test(afterRepo)
    return belongsToRepo && portFlag.test(command)
  })
}

/** CDP /json/list（不可达 = null）。 */
export function cdpPages(port, timeoutMs = 3_000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
  })
}

/** TCP 可连（用于 runtime.port 已在位但尚未 listen 的窗口）。 */
export function canConnect(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

export function readRuntimeLogs(dataDir) {
  const logDir = path.join(dataDir, 'logs')
  if (!fs.existsSync(logDir)) return ''
  return fs
    .readdirSync(logDir)
    .filter((f) => f.startsWith('runtime-'))
    .map((f) => {
      try {
        return fs.readFileSync(path.join(logDir, f), 'utf8')
      } catch {
        return ''
      }
    })
    .join('\n')
}

export function readPiLogs(dataDir) {
  // 树内布局：<dataDir>/ext-sessions/<sid>/logs/pi-<date>.jsonl（sessionId 在路径）
  const roots = [path.join(dataDir, 'logs'), path.join(dataDir, 'ext-sessions')]
  const files = []
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory()) {
        if (e.name.startsWith('pi-') && e.name.endsWith('.jsonl')) files.push(path.join(root, e.name))
        continue
      }
      const sub = path.join(root, e.name, 'logs')
      if (!fs.existsSync(sub)) continue
      for (const f of fs.readdirSync(sub)) {
        if (f.startsWith('pi-') && f.endsWith('.jsonl')) files.push(path.join(sub, f))
      }
    }
  }
  return files
    .map((f) => {
      try {
        return fs.readFileSync(f, 'utf8')
      } catch {
        return ''
      }
    })
    .join('\n')
}

/** 扩展装载数（runtime 日志末次 `resolved N extensions from M sources`；无信号 = 0）。 */
export function resolvedExtensionCount(dataDir) {
  const matches = [...readRuntimeLogs(dataDir).matchAll(/resolved (\d+) extensions from (\d+) sources/g)]
  if (matches.length === 0) return { count: 0, sources: 0, seen: false }
  const last = matches[matches.length - 1]
  return { count: Number(last[1]), sources: Number(last[2]), seen: true }
}

/**
 * 创建一个实例句柄（不启动）。
 * @see API-CONTRACT §1.1
 */
export function createInstance(options = {}) {
  const repo = resolveRepo(options.repo)
  const explicitDataDir = options.dataDir ? path.resolve(options.dataDir) : undefined
  const nameProvided = typeof options.name === 'string' && options.name.length > 0
  let instanceName = options.name ?? `verify-${Date.now().toString(36)}`
  const background = options.background !== false
  const faux = options.faux
  const llm = options.llm
  if (faux && llm) {
    throw new InstanceError('faux 与 llm 是两条互斥的 LLM 通道，只能选一个', {
      hint: '主会话用 faux（extension 通道）或 mock-http（llm 通道）；需孙进程可用 → 用 llm',
    })
  }
  const extraEnv = options.env ?? {}
  /** mock-http 服务的句柄（launch 时起、dispose 时关）。 */
  let mockLlm = null
  /** llm 通道装配出的 provider id / 模型清单（供探针断言与记录）。 */
  let llmTopology = null

  let state = 'idle' // idle | launched | stopped | disposed
  let parsed = null
  let pid = null
  let logFile = null
  let exitInfo = null
  let selfCreatedDataDir = false
  let readyReport = null
  let proto = null
  let uiInstance = null
  let pageInstance = null

  function dataDir() {
    if (explicitDataDir) return explicitDataDir
    if (!parsed) {
      // 自建目录：mkdtemp 到 ~/.taiji-dev/verify-*（与 --data-dir 值域规则一致）
      fs.mkdirSync(DEV_DATA_PARENT, { recursive: true })
      parsed = { ...(parsed ?? {}), dataDir: fs.mkdtempSync(path.join(DEV_DATA_PARENT, 'verify-')) }
      selfCreatedDataDir = true
    }
    return parsed.dataDir
  }

  /**
   * 保证 parsed（端口/数据目录）在位：launch 之外的「接入已有实例」路径（page/protocol/
   * waitReady/doctor）在此按 --print 派生，不 spawn、不覆盖实例目录（幂等种子）。
   */
  function ensureParams() {
    if (!parsed) {
      // 接入已有实例（无显式 name）时优先采用实例元数据里的名字，否则端口会按
      // worktree 默认名派生 → doctor/ports 判错实例。
      if (!nameProvided) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dataDir(), 'verify-instance.json'), 'utf8'))
          if (typeof meta.instanceName === 'string' && meta.instanceName.length > 0) instanceName = meta.instanceName
        } catch {
          /* 无元数据：按默认名派生 */
        }
      }
      parsed = printInstance({ repo, name: instanceName, dataDir: dataDir() })
    }
    return parsed
  }

  function ensureFaux(dir) {
    if (!faux) return
    const seedScript = path.resolve(LIB_DIR, '..', 'seed-faux.mjs')
    const tmpResponses = path.join(os.tmpdir(), `verify-faux-${process.pid}-${Date.now()}.json`)
    fs.writeFileSync(tmpResponses, JSON.stringify(faux.responses ?? []))
    const args = [seedScript, repo, dir, tmpResponses]
    if (faux.force) args.push('--force')
    const r = spawnSync(process.execPath, args, {
      cwd: repo,
      encoding: 'utf8',
      timeout: 120_000,
      // 同 R-7：seed-faux 只读写产物目录，不需要执行者身份。
      env: withoutExecutorIdentity(process.env),
    })
    try {
      fs.rmSync(tmpResponses, { force: true })
    } catch {
      /* tmp 清理失败不阻塞装配 */
    }
    if (r.status !== 0) {
      throw new InstanceError('faux 预置失败（seed-faux.mjs 非 0 退出）', {
        hint: '检查 dataDir 是否在 ~/.taiji-dev 树内且非保留目录；已有预置时加 faux.force',
        evidence: { stderr: (r.stderr ?? '').trim(), stdout: (r.stdout ?? '').trim() },
      })
    }
  }

  function buildLaunchEnv(dir, name) {
    // R-7：先剥执行者身份（名单与理由见 EXECUTOR_IDENTITY_ENV_* 常量），再叠 scenario 显式
    // env——显式 env 是「验收剧本要注入给实例」的意图，允许覆盖（如实测需要某个标记）。
    const env = withoutExecutorIdentity(process.env)
    Object.assign(env, extraEnv)
    if (background) env.TAIJI_DEV_BACKGROUND = '1'
    env.TAIJI_DEV_INSTANCE_NAME = name
    // 钥匙串隔离（2026-12-03 真机事故）：CLI 会话后台拉起的 dev 实例首触 safeStorage 时
    // SecurityAgent 弹系统框（「@taiji/electron Key 找不到钥匙串」），case 卡死到超时。
    // --use-mock-keychain = Chromium 内存 mock 钥匙串：safeStorage 语义保持
    //（isEncryptStringAvailable=true，加解密可用，仅不持久），被测实例与系统钥匙串零接触。
    // 经 dev-electron.mjs 既有逃生舱注入并幂等去重（extraEnv 显式传值不会被覆盖）。
    const extraFlags = (process.env.TAIJI_DEV_EXTRA_CHROMIUM_FLAGS ?? '').split(/\s+/).filter(Boolean)
    env.TAIJI_DEV_EXTRA_CHROMIUM_FLAGS = [...new Set(['--use-mock-keychain', ...extraFlags])].join(' ')
    if (faux) {
      env.TAIJI_FAUX_SCRIPT = path.join(dir, 'agent', 'faux-responses.json')
      env.TAIJI_EXTENSION_PATHS = path.join(repo, 'e2e', 'fixtures', 'faux-provider-ext')
      // [M13 修] faux.tps 必须落到 TAIJI_FAUX_TPS（旧实现静默丢弃 → 永远拿不到流式窗口，
      // 所有「流式中途态」断言必然错过）。官方形态见 e2e/fixtures/launch-app-real.ts。
      if (faux.tps !== undefined && Number(faux.tps) > 0) env.TAIJI_FAUX_TPS = String(faux.tps)
    }
    // llm 通道不需要任何 env：provider 定义全在 <dataDir>/agent/models.json 里，
    // 主 pi 与孙进程都按 PI_CODING_AGENT_DIR 读同一份。
    // 子进程不允许继承「另一个实例」的残留标记
    delete env.TAIJI_E2E
    return env
  }

  /**
   * llm（mock-http）通道装配：起 mock server → 写 models.json / settings.json /
   * subagents/config.json → 删 auto-rename 标志。返回拓扑供探针断言。
   *
   * 关键事实（源码核对，勿凭示例硬写）：
   * - models.json schema = `packages/runtime/src/infra/pi/pi-provider-store.ts` 的
   *   `PiProviderConfig`：provider 级 name/baseUrl/apiKey/api/models[]，模型级
   *   id/name/api/baseUrl/reasoning/input/contextWindow/maxTokens；
   * - apiKey 用**字面量**（pi 的 resolve-config-value 把 `$VAR` 当 env 模板、`!cmd` 当命令，
   *   纯字面量才是静态 key）；
   * - 孙进程模型默认走 `<agentDir>/subagents/config.json` 的 `engineDefaults.pi`
   *   （`packages/subagent-core/src/execution/assembly/types.ts` 的
   *   `SubagentsGlobalConfig.engineDefaults`，无 per-engine defaultModel 字段）。
   */
  async function ensureLlm(dir) {
    if (!llm) return
    const { createMockLlm } = await import('./mock-llm.mjs')
    const providerId = llm.providerId ?? 'mockllm'
    const mainModel = llm.mainModel ?? 'mock-1'
    const subModel = llm.subModel ?? 'mock-sub-a'
    const actors = Array.isArray(llm.models) && llm.models.length > 0
      ? llm.models
      : [mainModel, 'mock-sub-a', 'mock-sub-b']
    mockLlm = await createMockLlm({
      port: llm.port ?? 0,
      script: llm.responses ?? llm.script ?? [],
      name: `verify-${instanceName}`,
      ...(llm.tps ? { tps: llm.tps } : {}),
    })
    llmTopology = {
      providerId,
      mainRef: `${providerId}/${mainModel}`,
      subRef: `${providerId}/${subModel}`,
      models: actors,
      baseUrl: mockLlm.baseUrl,
      port: mockLlm.port,
      mock: mockLlm,
    }

    const agentDir = path.join(dir, 'agent')
    fs.mkdirSync(path.join(agentDir, 'subagents'), { recursive: true })
    // 1) models.json：只写本 provider（模板里用户自己的 provider 保留不动）
    const modelsPath = path.join(agentDir, 'models.json')
    let models = { providers: {} }
    try {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
        models = parsed
      }
    } catch {
      /* 不存在 / 坏 JSON：以最小骨架起（验收实例不承担配置迁移职责） */
    }
    models.providers[providerId] = {
      name: 'Mock LLM (verify-taiji local mock-http)',
      api: 'openai-completions',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'mock-key-not-needed',
      models: actors.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    }
    fs.writeFileSync(modelsPath, `${JSON.stringify(models, null, 2)}\n`)

    // 2) settings.json：defaultProvider/defaultModel + enabledModels（pi 的 model scope）
    const settingsPath = path.join(agentDir, 'settings.json')
    let settings = {}
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      if (parsed && typeof parsed === 'object') settings = parsed
    } catch {
      /* 模板种子理论上已写入；缺失时以空对象起 */
    }
    settings.defaultProvider = providerId
    settings.defaultModel = mainModel
    const enabled = new Set(Array.isArray(settings.enabledModels) ? settings.enabledModels : [])
    for (const id of actors) enabled.add(`${providerId}/${id}`)
    settings.enabledModels = [...enabled]
    // 重试会让「剧本耗尽」变成慢速重放，验收实例显式关掉
    settings.retry = { ...(settings.retry ?? {}), enabled: false }
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)

    // 2.5) config/providers.json 顶层 scopedModels：workflow 成员派发模型白名单
    //（scoped-models 设计，权威文件 = <agentDir>/config/providers.json）。成员演员模型
    //（llm.models 全集）必须入白名单，否则 workflow agent 调用按 scoped 校验拒单
    //（「outside the scoped-models allowlist」）。合并语义：模板种子条目保留，只追加。
    const providersConfigDir = path.join(agentDir, 'config')
    const providersConfigPath = path.join(providersConfigDir, 'providers.json')
    fs.mkdirSync(providersConfigDir, { recursive: true })
    let providersConfig = {}
    try {
      const parsed = JSON.parse(fs.readFileSync(providersConfigPath, 'utf8'))
      if (parsed && typeof parsed === 'object') providersConfig = parsed
    } catch {
      /* 模板种子理论上已写入；缺失时以空对象起 */
    }
    const scoped = new Set(Array.isArray(providersConfig.scopedModels) ? providersConfig.scopedModels : [])
    for (const id of actors) scoped.add(`${providerId}/${id}`)
    providersConfig.scopedModels = [...scoped]
    fs.writeFileSync(providersConfigPath, `${JSON.stringify(providersConfig, null, 2)}\n`)

    // 3) subagents/config.json：engineDefaults.pi = 孙进程缺省模型（pi 引擎无 config 时
    //    会继承主 agent 模型；显式写死让「子演员」与主 agent 区分开，且不依赖派发参数）
    const subagentsPath = path.join(agentDir, 'subagents', 'config.json')
    let subCfg = {}
    try {
      const parsed = JSON.parse(fs.readFileSync(subagentsPath, 'utf8'))
      if (parsed && typeof parsed === 'object') subCfg = parsed
    } catch {
      /* 无文件：以最小骨架起 */
    }
    subCfg.defaultEngine = subCfg.defaultEngine ?? 'pi'
    subCfg.engineDefaults = { ...(subCfg.engineDefaults ?? {}), pi: `${providerId}/${subModel}` }
    fs.writeFileSync(subagentsPath, `${JSON.stringify(subCfg, null, 2)}\n`)

    // 4) auto-rename 关掉（标题生成会经 llm-shared 打 mock，消耗剧本 step 并污染断言）
    disarmAutoRename(agentDir)
    return llmTopology
  }

  const api = {
    get repo() {
      return repo
    },
    /** mock-http 服务句柄（launch 后可用；faux 通道为 null）。 */
    get mockLlm() {
      return mockLlm
    },
    /** llm 通道拓扑（providerId / mainRef / subRef / models / baseUrl）；faux 通道为 null。 */
    get llm() {
      return llmTopology
    },
    get name() {
      return instanceName
    },
    get pid() {
      return pid
    },
    get state() {
      return state
    },
    get logFile() {
      return logFile
    },
    get ready() {
      return readyReport
    },
    get dataDir() {
      return dataDir()
    },

    /** 启动实例（detached 后台）。幂等：已启动直接返回同一份参数。 */
    async launch() {
      if (state === 'launched') return api.info()
      if (state === 'disposed') throw new InstanceError('实例已 dispose，不能再次 launch', { hint: '重新 createInstance' })
      if (explicitDataDir) {
        parsed = { ...(parsed ?? {}), dataDir: explicitDataDir }
      }
      const dir = dataDir()
      if (llm) {
        // llm 通道：先让 --print 完成模板种子（models.json / settings.json 骨架来自模板，
        // 我们只在骨架之上覆写本 provider 相关字段），再起 mock 并写盘。
        // 顺序与 faux 相反，是因为 mock-http 装配是「合并式」而非「整文件预置」。
        const printed = printInstance({ repo, name: instanceName, dataDir: dir })
        parsed = printed
        await ensureLlm(dir)
      } else {
        // 1) faux 预置必须先于 --print：--print 会从只读模板种子实例目录（settings.json 等），
        //    seed-faux 遇已存在的 settings.json 会拒绝覆盖。seed 先写，模板种子不覆盖已有文件。
        ensureFaux(dir)
        // 2) --print 拿权威端口（同时完成模板种子，幂等副作用）
        const printed = printInstance({ repo, name: instanceName, dataDir: dir })
        parsed = printed
        if (faux) {
          // 放在 --print 之后：无论模板种子写了什么开关状态，disarm 最后执行兜底
          disarmAutoRename(path.join(dir, 'agent'))
        }
      }
      fs.mkdirSync(dir, { recursive: true })
      logFile = path.join(dir, 'verify-launch.log')
      const fd = fs.openSync(logFile, 'a')
      const args = ['apps/electron/scripts/dev-instance.mjs', '--data-dir', dir, '--name', instanceName]
      let child
      try {
        child = spawn(process.execPath, args, {
          cwd: repo,
          detached: true,
          stdio: ['ignore', fd, fd],
          env: buildLaunchEnv(dir, instanceName),
        })
      } catch (e) {
        fs.closeSync(fd)
        throw new InstanceError(`实例 spawn 失败: ${e instanceof Error ? e.message : String(e)}`, {
          hint: '检查 node 可执行与 worktree 权限',
          evidence: { args, logFile },
        })
      }
      fs.closeSync(fd)
      pid = child.pid ?? null
      child.once('exit', (code, signal) => {
        exitInfo = { code, signal, at: Date.now() }
      })
      child.once('error', (e) => {
        exitInfo = { error: e instanceof Error ? e.message : String(e), at: Date.now() }
      })
      child.unref()
      // 实例元数据（验收辅助信息，非产品数据）：让只拿到 --data-dir 的调用方
      // （vp.mjs / 人工复检）能还原实例名 → 端口派生与 doctor 判定同源。
      try {
        fs.writeFileSync(
          path.join(dir, 'verify-instance.json'),
          `${JSON.stringify(
            {
              instanceName,
              repo,
              vitePort: parsed?.vitePort ?? 0,
              cdpPort: parsed?.cdpPort ?? 0,
              runtimePortRange: parsed?.runtimePortRange ?? null,
              pid,
              launchedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        )
      } catch {
        /* 元数据写失败不阻塞启动 */
      }
      state = 'launched'
      return api.info()
    },

    info() {
      return {
        pid,
        vitePort: parsed?.vitePort ?? 0,
        cdpPort: parsed?.cdpPort ?? 0,
        runtimePort: readRuntimePort(parsed?.dataDir ?? ''),
        runtimePortRange: parsed?.runtimePortRange ?? null,
        dataDir: parsed?.dataDir ?? '',
        instanceName: parsed?.instanceName ?? instanceName,
        logFile,
      }
    },

    /**
     * 三条就绪判据 + 明细（condition poll，超时抛带 hint 的错）。
     * @returns {Promise<{ok:boolean,elapsedMs:number,conditions:Array,runtimePort:number,extensions:number}>}
     */
    async waitReady(opts = {}) {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS
      const minExtensions = opts.minExtensions ?? EXT_READY_MIN_COUNT
      ensureParams()
      const startedAt = Date.now()
      const dir = parsed.dataDir
      const conditions = [
        { name: 'runtime.port', ok: false, detail: '' },
        { name: 'cdp.page', ok: false, detail: '' },
        { name: 'extensions', ok: false, detail: '' },
      ]
      const ok = await pollUntil(
        async () => {
          // ① runtime.port + token + 可连
          const portFile = path.join(dir, 'runtime.port')
          const tokenFile = path.join(dir, 'runtime-token')
          const port = readRuntimePort(dir)
          const hasToken = fs.existsSync(tokenFile) && fs.readFileSync(tokenFile, 'utf8').trim().length > 0
          conditions[0] = {
            name: 'runtime.port',
            ok: port > 0 && hasToken && (await canConnect(port)),
            detail: `port=${port || '缺'} token=${hasToken ? '在' : '缺'}`,
          }
          // ② CDP 页面 URL 归属本实例 vitePort（防连错实例看旧代码）
          const pages = await cdpPages(parsed.cdpPort)
          const mine = Array.isArray(pages) ? pages.filter((p) => String(p.url ?? '').includes(`:${parsed.vitePort}`)) : []
          conditions[1] = {
            name: 'cdp.page',
            ok: mine.length > 0,
            detail: Array.isArray(pages) ? `pages=${pages.length} mine=${mine.length} urls=${pages.map((p) => p.url).join('|').slice(0, 200)}` : 'CDP 不可达',
          }
          // ③ 扩展装载完成
          const ext = resolvedExtensionCount(dir)
          conditions[2] = {
            name: 'extensions',
            ok: ext.seen && ext.count >= minExtensions,
            detail: ext.seen ? `resolved ${ext.count} extensions from ${ext.sources} sources` : '尚无 "resolved N extensions"',
          }
          return conditions.every((c) => c.ok)
        },
        { timeoutMs },
      )
      const report = {
        ok: Boolean(ok),
        elapsedMs: Date.now() - startedAt,
        conditions,
        runtimePort: readRuntimePort(dir),
        extensions: resolvedExtensionCount(dir).count,
        pid,
        exitInfo,
      }
      readyReport = report
      if (!ok) {
        // 装配期 lsof 预检与 vite bind 之间有竞态窗口：另一 worktree 的 vite 抢注派生端口后
        // strictPort 静默退出，Electron 连到外占页面，三条件永不满足、超时不可归因。
        // 超时归因把撞车变成 fail-visible，上层按「派生端口被占用」标记重试。
        const foreignOwners = portOwners(parsed.vitePort)
          .map((ownerPid) => ({ pid: ownerPid, cmd: cmdOf(ownerPid) }))
          .filter(({ cmd }) => {
            // 边界判定同 ownedElectronPids：命令行含 repo 根路径视为己方，否则外占
            const i = cmd.indexOf(repo)
            const after = i < 0 ? undefined : cmd[i + repo.length]
            const mine = i >= 0 && (after === undefined || after === path.sep || /\s/.test(after))
            return !mine
          })
        if (foreignOwners.length > 0) {
          const ownerSummary = foreignOwners.map((o) => `pid=${o.pid} cmd=…${o.cmd.slice(-200)}`).join('；')
          throw new InstanceError(
            `派生端口被占用（就绪超时归因）：vitePort=${parsed.vitePort}，外占 ${ownerSummary}`,
            {
              hint: '另一 worktree 的 vite 在装配预检后抢注派生端口（竞态窗口）；等其释放后重试，或换 --name 避开',
              evidence: { conditions, foreignOwners, logTail: api.logTail(80), dataDir: dir },
            },
          )
        }
        throw new InstanceError(
          `实例未在 ${timeoutMs}ms 内就绪（第 ${conditions.findIndex((c) => !c.ok) + 1} 项未过）`,
          {
            hint: '看 evidence.logTail（装配日志尾）与 <dataDir>/logs/runtime-*.log；端口被占时换 --name',
            evidence: { conditions, logTail: api.logTail(80), exitInfo, dataDir: dir },
          },
        )
      }
      return report
    },

    /** 委托 doctor.mjs（不重复实现），RED 不抛错（由调用方判 ok）。 */
    async doctor() {
      const script = path.resolve(LIB_DIR, '..', 'doctor.mjs')
      ensureParams()
      const dir = dataDir()
      const args = [script, repo, '--data-dir', dir, '--name', instanceName, '--json']
      const r = spawnSync(process.execPath, args, {
        cwd: repo,
        encoding: 'utf8',
        timeout: 120_000,
        // 同 R-7：doctor 看的是被测实例，不带执行者身份。
        env: withoutExecutorIdentity(process.env),
      })
      let payload = null
      try {
        payload = JSON.parse(r.stdout)
      } catch {
        payload = null
      }
      if (!payload) {
        throw new InstanceError(`doctor 输出不可解析（退出码 ${r.status}）`, {
          hint: '手工跑 node <skill>/scripts/doctor.mjs <repo> --json 看输出',
          evidence: { stdout: String(r.stdout).slice(0, 800), stderr: String(r.stderr).slice(0, 800) },
        })
      }
      return {
        ok: payload.verdict === 'GREEN',
        checks: payload.checks ?? [],
        raw: payload,
        exitCode: r.status,
      }
    },

    /** CDP 连接（幂等）+ 页面归属核对（连错实例 = 抛错，不静默看旧代码）。 */
    async page() {
      if (pageInstance) return pageInstance
      ensureParams()
      const { chromium } = loadPlaywright(repo)
      let browser
      try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${parsed.cdpPort}`)
      } catch (e) {
        throw new InstanceError(`CDP 连接失败: http://127.0.0.1:${parsed.cdpPort}`, {
          hint: '实例未起或 CDP 端口不对；先跑 instance.waitReady()/doctor',
          evidence: { error: e instanceof Error ? e.message : String(e) },
        })
      }
      const contexts = browser.contexts()
      const pages = contexts.flatMap((c) => c.pages())
      const mine = pages.find((p) => p.url().includes(`:${parsed.vitePort}`))
      if (!mine) {
        await browser.close().catch(() => {})
        throw new InstanceError('连错实例：CDP 页面 URL 不属于本实例 vitePort', {
          hint: `期望页面 URL 含 :${parsed.vitePort}；实际 ${pages.map((p) => p.url()).join(', ').slice(0, 300)}`,
          evidence: { vitePort: parsed.vitePort, cdpPort: parsed.cdpPort, pages: pages.map((p) => p.url()) },
        })
      }
      pageInstance = mine
      pageInstance.__verifyBrowser = browser
      return pageInstance
    },

    /** 协议客户端（幂等；依赖 runtime.port/token）。 */
    async protocol() {
      if (proto) return proto
      ensureParams()
      const { createProtocol } = await import('./protocol.mjs')
      proto = await createProtocol({ dataDir: parsed.dataDir, runtimePort: readRuntimePort(parsed.dataDir) })
      return proto
    },

    /** UI 封装（懒加载 Playwright；需 page）。 */
    async ui() {
      if (uiInstance) return uiInstance
      const { createUI } = await import('./ui.mjs')
      uiInstance = createUI({ page: await api.page(), repo })
      return uiInstance
    },

    /**
     * 释放本实例持有的客户端句柄（CDP browser + 协议 WS）。
     *
     * [M14 修] 旧实现只在 dispose() 里关这些句柄；`stop()` 单独调用（`--keep` 编排 /
     * 只停不删目录的调用方）会留下 Playwright 连接吊住 node 进程（审查 C 实测：
     * stop 后 8s 进程仍存活）。契约 §1.1「stop = 停实例」应当自洽地释放自己开的连接。
     */
    async releaseClients() {
      try {
        if (pageInstance?.__verifyBrowser) await pageInstance.__verifyBrowser.close().catch(() => {})
      } catch {
        /* CDP 断开失败不影响收尾 */
      }
      pageInstance = null
      if (proto) {
        await proto.close().catch(() => {})
        proto = null
      }
    },

    /**
     * 停止实例：SIGTERM 自己起的 launcher PID + 等端口释放。SIGTERM 宽限窗到期仍不退时逐级升级
     * （装配器第二次 SIGTERM → 强杀装配器 → 强杀吞信号的孤儿 Electron，轨迹进 evidence.escalation），
     * 升级后仍停不下来才报错，错误带残留 PID 明细。
     */
    async stop(opts = {}) {
      if (state === 'stopped' || state === 'disposed') return
      // 该预算约束「优雅链观察到多久后才本级升级」——升级对象只有本实例自己创建的 PID
      // （signalOwn / ownedElectronPids 双重筛选），属于验证基建对自己资源的收尾动作，
      // 不是对产品任务的判死（ADR-0190 禁的是后者）。端口释放另有独立观察窗，见常量注释。
      const timeoutMs = opts.timeoutMs ?? 45_000
      const dir = parsed?.dataDir ?? ''
      const runtimePort = readRuntimePort(dir)
      const ports = [parsed?.vitePort, parsed?.cdpPort, runtimePort].filter((p) => p > 0)
      // mock server 属于本实例的生命周期：stop 也要关（否则调用方只 stop 不 dispose 时
      // 会留一个 listen 中的 HTTP server 吊住进程）；幂等（已关 = no-op）。
      if (mockLlm) {
        try {
          await mockLlm.close()
        } catch {
          /* 关闭失败不阻断 stop */
        }
        mockLlm = null
      }
      if (pid === null) {
        state = 'stopped'
        await api.releaseClients()
        return
      }
      const exited = () => exitInfo !== null || !isAlive(pid)
      // 升级轨迹：进 evidence，让「停不下来」的失败信息指出走到哪一步（run.mjs 的 dispose 断言只转述 message）。
      const escalation = []
      const signalOwn = (target, signal, label) => {
        try {
          process.kill(target, signal)
        } catch (e) {
          if (e?.code !== 'ESRCH') {
            throw new InstanceError(`${label} 失败: ${e instanceof Error ? e.message : String(e)}`, {
              hint: '按 PID 核对归属后处置（禁 pkill / 进程组宽匹配）',
              evidence: { pid: target, signal, ports, escalation },
            })
          }
        }
      }
      signalOwn(pid, 'SIGTERM', `kill ${pid}`)
      let launcherGone = await pollUntil(exited, { timeoutMs, intervalMs: 400 })
      if (!launcherGone) {
        // 机器过载时优雅链（app.quit → runtime stop → 销毁全部 pi）会拖过宽限窗。只报错会让整棵
        // 实例树残留，继续抢 CPU 拖慢后续 case。装配器的信号转发器把第二次 SIGTERM 升级为对
        // 子树进程组的 SIGKILL（apps/electron/scripts/dev-instance.mjs makeSignalForwarder）——这里
        // 仍只对自己起的 launcher PID 发信号；装配器自己卡死才直接强杀它。
        escalation.push(`launcher ${pid} 未在 ${timeoutMs}ms 内退出 → 第二次 SIGTERM（装配器升级子树 SIGKILL）`)
        signalOwn(pid, 'SIGTERM', `kill ${pid}`)
        launcherGone = await pollUntil(exited, { timeoutMs: ESCALATION_GRACE_MS, intervalMs: 400 })
      }
      if (!launcherGone) {
        escalation.push(`launcher ${pid} 仍在 → SIGKILL`)
        signalOwn(pid, 'SIGKILL', `kill ${pid}`)
        launcherGone = await pollUntil(exited, { timeoutMs: ESCALATION_GRACE_MS, intervalMs: 400 })
      }
      if (!launcherGone) {
        throw new InstanceError(`launcher PID ${pid} 未在 ${timeoutMs + ESCALATION_GRACE_MS * 2}ms 内退出`, {
          hint: '按 PID 核对命令行后手工处置（禁 pkill / 进程组宽匹配）',
          evidence: { pid, command: cmdOf(pid), ports, escalation, logTail: api.logTail(60) },
        })
      }
      const owners = [...new Set(ports.flatMap((port) => portOwners(port)))]
      const orphanPids = ownedElectronPids(repo, parsed?.cdpPort, owners).filter((owner) => owner !== String(pid))
      for (const owner of orphanPids) {
        try {
          process.kill(Number(owner), 'SIGTERM')
        } catch (e) {
          if (e?.code !== 'ESRCH') {
            throw new InstanceError(`kill orphan Electron ${owner} 失败: ${e instanceof Error ? e.message : String(e)}`, {
              hint: '按残留 PID 逐个核对命令行后处置（禁 pkill）',
              evidence: { pid: owner, command: cmdOf(owner), ports },
            })
          }
        }
      }
      const portsFreeState = async () => {
        const portsFree = ports.every((p) => portOwners(p).length === 0)
        const orphansExited = orphanPids.every((owner) => !isAlive(Number(owner)))
        return portsFree && orphansExited
      }
      let freed = await pollUntil(portsFreeState, { timeoutMs: PORT_RELEASE_TIMEOUT_MS, intervalMs: 400 })
      if (!freed) {
        // 孤儿 Electron 吞掉 SIGTERM 时只认强杀；强杀对象仍限 ownedElectronPids 的筛选结果。
        const stubborn = orphanPids.filter((owner) => isAlive(Number(owner)))
        if (stubborn.length > 0) {
          escalation.push(`孤儿 Electron ${stubborn.join(',')} SIGTERM 未生效 → SIGKILL`)
          for (const owner of stubborn) signalOwn(Number(owner), 'SIGKILL', `kill orphan Electron ${owner}`)
          // 强杀之后端口释放只取决于进程消亡（不再等优雅链），沿用短宽限即可。
          freed = await pollUntil(portsFreeState, { timeoutMs: ESCALATION_GRACE_MS, intervalMs: 400 })
        }
      }
      if (!freed) {
        const residual = ports
          .map((p) => ({ port: p, pids: portOwners(p) }))
          .filter((x) => x.pids.length > 0)
          .map((x) => `:${x.port} → PID ${x.pids.join(',')}`)
        residual.push(...orphanPids.filter((owner) => isAlive(Number(owner))).map((owner) => `PID ${owner} 仍存活（SIGTERM 未生效）`))
        throw new InstanceError(`端口未在 ${PORT_RELEASE_TIMEOUT_MS}ms 内释放`, {
          hint: '按残留 PID 逐个核对命令行（只杀自己实例的 PID；禁 pkill）',
          evidence: { residual, pid, orphanPids, escalation, logTail: api.logTail(60) },
        })
      }
      await api.releaseClients()
      state = 'stopped'
    },

    /** stop + 删除自建 dataDir（传入的 dataDir 不删；仅 verify-* 前缀自建目录删）。幂等。 */
    async dispose() {
      if (state === 'disposed') return
      let stopError = null
      try {
        await api.stop()
      } catch (e) {
        stopError = e
      }
      await api.releaseClients()
      // mock server 在 stop() 里已关闭（dispose 幂等）；此处不重复 close。
      if (!stopError && selfCreatedDataDir) {
        const dir = parsed?.dataDir ?? ''
        if (path.basename(dir).startsWith('verify-')) {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
      state = 'disposed'
      if (stopError) {
        // 外层 message 是固定文案，真正的原因（哪一步没停：装配器未退 / 端口未释放）放 evidence.stage——
        // run.mjs 的 dispose 断言只转述 message 与 evidence，不带原因的失败只能靠猜。
        throw new InstanceError('dispose 未完成（进程未停，数据目录保留以便定位）', {
          hint: stopError.hint ?? '见 evidence.residual',
          evidence: { stage: stopError instanceof Error ? stopError.message : String(stopError), ...(stopError?.evidence ?? {}) },
        })
      }
    },

    /** 装配日志尾（定位启动失败：presteps / exit 1 文案都在这里）。 */
    logTail(lines = 60) {
      if (!logFile || !fs.existsSync(logFile)) return ''
      const text = fs.readFileSync(logFile, 'utf8')
      return text.split('\n').slice(-lines).join('\n')
    },

    /** 便捷截图（内部转 ui.screenshot）。 */
    async screenshot(name) {
      const ui = await api.ui()
      return ui.screenshot(name)
    },
  }

  return api
}

/** PID 存活（EPERM 也视为存活）。 */
function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

function readRuntimePort(dir) {
  if (!dir) return 0
  const file = path.join(dir, 'runtime.port')
  try {
    const n = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10)
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

/** Playwright 从 repo 解析（脚本不在 repo 内，裸 import 会失败）。 */
export function loadPlaywright(repo) {
  try {
    return createRequire(path.join(repo, 'package.json'))('playwright')
  } catch (e) {
    throw new InstanceError('无法从 repo 解析 playwright', {
      hint: `在 ${repo} 执行 \`pnpm install\`（playwright 在根 devDependencies）`,
      evidence: { error: e instanceof Error ? e.message : String(e) },
    })
  }
}
