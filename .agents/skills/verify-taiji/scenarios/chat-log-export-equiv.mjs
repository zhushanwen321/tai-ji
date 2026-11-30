/**
 * chat-log-export-equiv —— 真机 R1（docs/chat-log/acceptance.md R1 行）。
 *
 * 契约：`export(log) ≡ 文件重放`。回合全部结束后：
 *   ① `session.logDump` 导出 runtime 驻留记录 → 经 core `foldLogRecords`（SSOT 派生，
 *      与 `session.history` 快照同一函数）折叠得**日志侧消息序列**；
 *   ② 读 pi 会话文件 entries（剥 header + 活跃路径裁剪）→ 经 core `replayEntries`
 *      （同一 reducer）重放得**文件侧参照序列**；
 *   ③ 逐条对照消息序列 / role / 块序 / usage。差异逐条打印（哪条消息 / 哪个字段 /
 *      日志侧值 / 文件侧值），禁止只打一句 mismatch。
 *
 * 覆盖面（acceptance R1 行列的形态全集）：thinking + toolUse + text + steer（投递中插话）
 * + custom notice（失效 skill）+ 模型切换 + custom_message 通知族（background-bash）+
 * bash_execution + model_change + compaction + message:system（工具集声明）+ 交接指令行 +
 * 错误 assistant（stopReason:'error'）。
 *
 * 显式排除：以 `packages/runtime/src/services/session-log/record-kinds.json` 的
 * `exportExcluded` 为唯一权威（剧本读它，不写死）。被排除的 entry 仍在两侧物理存在，
 * 只是在对照前按登记规则从**文件侧参照序列**剔除，并逐条记账（skipped 清单 + 依据）。
 *
 * 两侧定义性差异（不参与逐字对照，均有时钟/身份语义而非内容语义）：
 * - `id` / `piEntryId`：日志侧 message_end 合成 entry 无 id（pi 在 emit 之后才分配
 *   uuidv7，event-adapter 头注实证），文件侧有；消息序按下标对齐，身份一致性由
 *   `durableKey`（= 文件侧 `entry.message.taijiMsgId`）承担。
 * - `timestamp` / `startTime` / `endTime`：两侧观测时刻不同（runtime 到达时刻 vs pi 落盘
 *   时刻），墙钟值定义性不可比；时间维度由 identity-bind 剧本（I1）覆盖。
 * - `contentBlocks[].refId` / `thinking[].id`：由 baseId 派生（`e<N>` vs uuid），同上。
 *
 * faux 步序确定性（2026-11-30 首跑教训）：steer 在 one-at-a-time 投递语义下会在回合边界
 * 终结当前回合，使主回合的轮数随 steer 到达时机浮动（2 或 3 轮）——**任何依赖「第 N 步属于
 * 第 M 回合」的断言都会漂移**。故把两个需要特定 faux 步骤的形态（错误 assistant、
 * background-bash）放在脚本最前面的固定位（第一 / 第二个回合，步序确定性可达），其余回合
 * 全部吃形态相同的「中性步骤」，只按语义等待（waitTurnEnd + 记录在场），不按步号对齐。
 *
 * 退出标记（acceptance 预期列）：EXPORT_EQUIV_OK。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本 + tps 流控（steer 窗口）；
 * - composer bash 走 `message.bash` RPC（用户输入框直发 `!` 命令的协议层入口）；
 * - 压缩走 `session.compactBackground`（smart-context 接管路径，same-model 模式吃同一
 *   faux 队列——故每阶段之间都等该阶段的确定性记录到位再发下一个 prompt，防队列抢占）；
 * - fold / replayEntries 两条派生经 jiti 从仓库 TS 源码加载（单一实现，不复制第二套）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'

/**
 * clientUuid 必须是协议合法 uuid 形态（shared MSG_ID_TAG_RE：8-4-4-4-12 hex）——投递标记
 * `<!--taiji:msg:...-->` 的身份段按它提取，非 uuid 形态会让送达回执（confirmByMessageEnd）
 * 永远匹配不上、条目卡在队列里挡住后续全部投递（与 scripts/lib/protocol.mjs randomUuid 同口径）。
 */
const newClientUuid = () => randomUUID()

/** 失效 skill 名（走 skill_missing 降级分支产 notice{skill} 记录；成功注入按 D8 静默）。 */
const MISSING_SKILL_NAME = 'chat-log-probe-missing'
/** composer bash 哨兵。 */
const BASH_SENTINEL = 'EE-USER-BASH-OK'
/** background-bash 哨兵（custom_message 通知族覆盖面）。 */
const BG_BASH_SENTINEL = 'EE-BG-BASH-OK'
/** 错误 assistant 哨兵（faux 脚本 error 字段 → stopReason:'error'）。 */
const ERROR_SENTINEL = 'EE-ERROR-SENTINEL'
/** 中性步骤公共前缀（主回合的流式启动判据；不指认具体步号）。 */
const NEUTRAL_PREFIX = 'EE-NEUTRAL'
/** 后台 bash 完成通知的 customType（base-tool-enhance background 模式）。 */
const BG_BASH_CUSTOM_TYPE = 'background-bash'
/** host-internals 模型切换信号的 customType（model_select → 隐藏 custom message）。 */
const MODEL_SELECT_CUSTOM_TYPE = 'taiji:model-select'

export const meta = {
  id: 'chat-log-export-equiv',
  priority: 'P0',
  title: 'R1：export(log) ≡ 文件重放——日志折叠序列与 pi 会话文件重放序列逐字对照',
  covers: ['chat.send', 'chat.stream', 'chat.steer', 'chat.bash', 'model.switch', 'chat.compact', 'session.handoff', 'session.history', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 600,
  faux: {
    // 低速流式：把「回合生成中」的窗口稳定拉开，steer 动作可可靠落在窗口内
    tps: 6,
    responses: [
      // ① 错误 assistant（**第一个回合**，步序确定性）：faux 脚本 error 字段 → stopReason:'error'
      {
        text: 'EE-ERROR-TEXT 这一轮以脚本化错误收尾：正文仍会随 message_end 落盘，errorMessage 原样持久化。',
        stopReason: 'error',
        error: ERROR_SENTINEL,
      },
      // ② background-bash（**第二个回合**，步序确定性）：thinking + toolUse + text 三形态同回合
      {
        thinking: 'EE-THINK-BG 后台 bash 回合：派一条立即退出的短命令，等完成通知。',
        text: 'EE-TEXT-BG 后台 bash 回合：以 background 模式派一条短命令。',
        toolCalls: [{ name: 'bash', args: { command: `echo ${BG_BASH_SENTINEL}`, background: true } }],
        stopReason: 'toolUse',
      },
      { text: 'EE-TEXT-BG-2 后台任务已派出：等完成通知到达后收尾。', stopReason: 'stop' },
      // ③ 中性步骤（主回合 + steer 续轮 + 切换后回合 + 压缩生成 + 交接回合 + 完成通知续轮
      //    全部吃这一族）：形态完全相同，只按语义等待、不按步号对齐
      ...Array.from({ length: 26 }, (_unused, i) => ({
        text: `${NEUTRAL_PREFIX}-${i + 1} 中性回合：不承载形态断言，只把 faux 队列推进到下一阶段；`
          + '正文故意写长一点，把流式窗口拉开供 steer 动作可靠落入。',
        stopReason: 'stop',
      })),
    ],
  },
  provable: [
    '日志侧序列（logDump 记录经 foldLogRecords）与文件侧序列（pi 会话文件 entries 经 replayEntries）在消息数 / role / 块序 / usage 上逐字相等',
    'message:system（工具集声明，toolsAdded 非空）两侧同在场（reducer no-op 不产消息，对照集内恒等）',
    'model_change（model_select 路径）两侧同在场：文件侧 entry 与日志侧记录一一对应',
    'custom_message 通知族（background-bash）两侧同在场且同序',
    'bash_execution（composer bash）两侧同在场且内容逐字相等',
    'compaction 两侧同在场且 summary / tokensBefore 相等',
    '交接指令行（user entry 全文 = HANDOFF_PROMPT_TEMPLATE → system 提示行）两侧同派生',
    '错误 assistant（stopReason:"error" + errorMessage）两侧同形态',
    'thinking / toolUse / text 三形态同回合覆盖（background-bash 回合）',
    '被 exportExcluded 排除的 entry 逐条记账（类型 + 依据），不静默忽略',
  ],
  notProvable: [
    '消息 id / piEntryId 的逐字相等：日志侧 message_end 合成 entry 定义上无 id（pi 在 emit 之后才分配 uuidv7），文件侧有——身份一致性由 durableKey（= 文件侧 entry.message.taijiMsgId）承担，归 identity-bind 剧本 I1',
    'timestamp / startTime / endTime 的逐字相等：两侧观测时刻不同（runtime 到达时刻 vs pi 落盘时刻），墙钟值定义性不可比',
    'subagent-bg-notify / workflow-result / managed-session-notify / subagent-directive 四族：需派发 subagent / workflow，而 faux 在孙进程不可达（SKILL.md §1.1）——custom_message 通知族覆盖面取可得的 background-bash',
    '压缩后的模型上下文裁剪（pi buildContextEntries 的 firstKeptEntryId 截断）在两侧的差异：runtime 日志驻留全量记录（不因压缩裁剪），文件侧重放亦取全量 entries——本剧本不断言「投影上下文相等」，只断言「对话流消息序列相等」',
    'steer 并入同一回合 vs 开新回合的形态分野：取决于 pi steeringMode（one-at-a-time 下 steer 在回合边界终结当前回合、以该消息开新回合）——本剧本只断言「插话 user entry 落在同一段历史里且两侧同序」，不断言它挂在哪个回合边界',
  ],
}

// ── 会话文件定位 / 读取（同 identity-bind 剧本口径）────────────────────────────

/** 递归定位 session JSONL（pi 文件名 = <fileTimestamp>_<sessionId>.jsonl，按「含 sessionId」匹配）。 */
function findSessionJsonl(dataDir, sessionId) {
  const root = path.join(dataDir, 'agent', 'sessions')
  if (!fs.existsSync(root)) return null
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    const hit = names.find((n) => n.endsWith('.jsonl') && n.includes(sessionId))
    if (hit) return path.join(dir, hit)
    for (const n of names) {
      const full = path.join(dir, n)
      try {
        if (fs.statSync(full).isDirectory()) stack.push(full)
      } catch {
        /* 竞态删除跳过 */
      }
    }
  }
  return null
}

/** 读 session JSONL 全部行（坏行跳过——pi 写入中可能截断）。 */
function readSessionEntries(file) {
  const text = fs.readFileSync(file, 'utf8')
  const out = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* 半写行跳过 */
    }
  }
  return out
}

/**
 * 文件 entries → 活跃路径子集（对齐 runtime `trimFileEntriesToActivePath`：剥 session
 * header + 文件尾 leaf 沿 parentId 回溯）。本剧本不产分支，退化为「保物理序」；实现保留
 * 回溯是为分支 / 撤回形态不留隐式假设。
 */
function activePathEntries(entries) {
  const scoped = entries.filter((e) => e && typeof e === 'object' && e.type !== 'session')
  if (scoped.length === 0) return scoped
  const byId = new Map()
  for (const e of scoped) if (typeof e.id === 'string') byId.set(e.id, e)
  const last = scoped[scoped.length - 1]
  const leafId = typeof last?.id === 'string' ? last.id : undefined
  if (leafId === undefined) return scoped
  const walked = []
  let cur = byId.get(leafId)
  const guard = new Set()
  while (cur !== undefined && !guard.has(cur)) {
    guard.add(cur)
    walked.push(cur)
    cur = typeof cur.parentId === 'string' ? byId.get(cur.parentId) : undefined
  }
  walked.reverse()
  return walked.length === scoped.length ? scoped : walked
}

// ── 显式排除（exportExcluded，record-kinds.json 为唯一权威）───────────────────

/**
 * 记录 → entry 体（entry 记录的 payload 即 entry；message_end / tool_call_end 在 payload.entry）。
 * custom_message 经 pi `appendCustomMessageEntry` 落盘为 **custom_message** 型 entry，live 侧又
 * 只经 message_end 事件到达（不发 entry_appended）——故两类记录都要能取出 entry 体。
 */
function entryBodyOf(record) {
  if (record?.kind === 'entry') return record.payload
  if (record?.kind === 'message_end' || record?.kind === 'tool_call_end') {
    const payload = record.payload
    return payload && typeof payload === 'object' ? payload.entry : undefined
  }
  return undefined
}

/**
 * 载入 exportExcluded 并构造「文件侧 entry 是否排除」判定。
 *
 * 无条件条目（custom / label / usage / context_edit）按 type 直接排除；带 condition 的
 * 条目按登记条件求值——现役唯一条件是 `model_change` 的「_recordSelection 路径」。
 * 判定规则直接读登记条件原文：「virtual model 会话每次提示，**不发 model_select**」——
 * 即「同一 (provider, modelId) 无配对的 taiji:model-select custom_message」⇒ 该
 * model_change 属 _recordSelection 路径（激活后 live 不可得，排除）；有配对 ⇒ model_select
 * 路径，留在对照集内（api.md 记录种类登记表 model_change 行）。配对的事实源是文件里的
 * **custom_message** 型 entry（pi appendCustomMessageEntry 的落盘形态）。
 */
function loadExclusion(repo) {
  const file = path.join(repo, 'packages', 'runtime', 'src', 'services', 'session-log', 'record-kinds.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rules = Array.isArray(raw?.exportExcluded?.entryTypes) ? raw.exportExcluded.entryTypes : []
  const unconditional = new Map() // type → reason
  const conditional = []
  for (const rule of rules) {
    if (typeof rule?.type !== 'string') continue
    if (typeof rule.condition === 'string' && rule.condition !== '') conditional.push(rule)
    else unconditional.set(rule.type, rule.reason ?? '')
  }
  return {
    source: path.relative(repo, file),
    unconditional,
    conditional,
    /** @returns {{excluded:boolean, reason:string}} */
    judge(entry, ctx) {
      const type = typeof entry?.type === 'string' ? entry.type : ''
      if (unconditional.has(type)) return { excluded: true, reason: unconditional.get(type) }
      for (const rule of conditional) {
        if (rule.type !== type) continue
        if (type === 'model_change' && /_recordSelection/.test(rule.condition)) {
          const paired = ctx.modelSelectPairs.has(`${entry.provider}/${entry.modelId}`)
          // 附加判据：**首条** model_change 是 pi `createAgentSession` 的会话创建基线（非
          // _recordSelection 路径——那条每次提示发、且要求 virtual model），必须留在对照集内：
          // reducer 的 dispatchModelChangeEntry 对首条只记 lastModel 不出行，把它排除掉会让
          // 其后真正的切换行也因 previous 为空而被跳过（行永不出现）。
          if (!paired && ctx.modelChangeIndex > 0) {
            return {
              excluded: true,
              reason: `${rule.condition}（同 (provider, modelId) 无配对的 ${MODEL_SELECT_CUSTOM_TYPE} custom_message）`,
            }
          }
        }
      }
      return { excluded: false, reason: '' }
    },
  }
}

// ── 归一化 + 差异归因 ─────────────────────────────────────────────────────────

/** 递归剔除 undefined（Object.keys 语义对齐，避免 `{a:undefined}` vs `{}` 假差异）。 */
function prune(value) {
  if (Array.isArray(value)) return value.map(prune)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) {
      const v = prune(value[k])
      if (v !== undefined) out[k] = v
    }
    return out
  }
  return value
}

/** 图片段只比形态不比 base64 正文（证据可读性；正文一致性归 toolResult 记录侧）。 */
function imageSummary(images) {
  if (!Array.isArray(images)) return images
  return images.map((i) => (i && typeof i === 'object'
    ? { mediaType: i.mediaType, dataLength: typeof i.data === 'string' ? i.data.length : null }
    : i))
}

/**
 * Message → 对照形态。剔除的字段全是「两侧定义性不同」的身份 / 墙钟字段（见文件头），
 * 其余字段（role / status / content / thinking 序 / toolCalls / contentBlocks 序 / usage /
 * error / bashExecution / compactionSummary / customType / details / display / modelSwitch /
 * handoffInstruction / durableKey）逐字保留。
 */
function normalizeMessage(m) {
  const out = {
    role: m.role,
    status: m.status,
    content: prune(m.content),
    contentBlocks: (m.contentBlocks ?? []).map((b) => ({ type: b.type, contentIndex: b.contentIndex })),
    usage: prune(m.usage),
    durableKey: m.durableKey,
    error: m.error,
  }
  if (m.thinking !== undefined) {
    out.thinking = m.thinking.map((t) => ({ contentIndex: t.contentIndex, content: t.content }))
  }
  if (m.toolCalls !== undefined) {
    out.toolCalls = m.toolCalls.map((t) => prune({
      toolName: t.toolName,
      input: t.input,
      status: t.status,
      output: t.output,
      outputRaw: t.outputRaw,
      outputTruncated: t.outputTruncated,
      isError: t.isError,
      diffStat: t.diffStat,
      images: imageSummary(t.images),
      details: t.details,
    }))
  }
  if (m.bashExecution !== undefined) {
    const b = m.bashExecution
    out.bashExecution = prune({
      command: b.command,
      output: b.output,
      exitCode: b.exitCode,
      cancelled: b.cancelled,
      truncated: b.truncated,
      excludeFromContext: b.excludeFromContext,
      fullOutputPath: b.fullOutputPath,
    })
  }
  if (m.compactionSummary !== undefined) {
    out.compactionSummary = prune({ summary: m.compactionSummary.summary, tokensBefore: m.compactionSummary.tokensBefore })
  }
  if (m.branchSummary !== undefined) {
    out.branchSummary = prune({ summary: m.branchSummary.summary, fromId: m.branchSummary.fromId })
  }
  for (const k of ['customType', 'display', 'modelSwitch', 'handoffInstruction']) {
    if (m[k] !== undefined) out[k] = prune(m[k])
  }
  return prune(out)
}

/** 叶子差异收集（路径精到字段级，值原样带上便于归因）。 */
function deepDiff(a, b, at, out) {
  if (a === b) return
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    out.push({ where: at, log: a, file: b })
    return
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    out.push({ where: at, log: a, file: b })
    return
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  for (const k of ka) if (!kb.includes(k)) out.push({ where: `${at}.${k}`, log: a[k], file: '<absent>' })
  for (const k of kb) if (!ka.includes(k)) out.push({ where: `${at}.${k}`, log: '<absent>', file: b[k] })
  for (const k of ka) if (kb.includes(k)) deepDiff(a[k], b[k], `${at}.${k}`, out)
}

function shapeOf(m) {
  const parts = [m.role]
  if (m.status !== undefined) parts.push(`status=${m.status}`)
  if (m.usage !== undefined) parts.push(`usage=${JSON.stringify(m.usage)}`)
  if (m.bashExecution !== undefined) parts.push(`bash=${JSON.stringify(m.bashExecution.command)}`)
  if (m.compactionSummary !== undefined) parts.push('compaction')
  if (m.customType !== undefined) parts.push(`customType=${m.customType}`)
  if (m.modelSwitch !== undefined) parts.push('modelSwitch')
  if (m.handoffInstruction !== undefined) parts.push('handoffInstruction')
  if (m.thinking !== undefined) parts.push(`thinking=${m.thinking.length}`)
  if (m.toolCalls !== undefined) parts.push(`tools=${m.toolCalls.length}`)
  if (typeof m.content === 'string') parts.push(`text=${JSON.stringify(m.content.slice(0, 48))}`)
  else if (Array.isArray(m.content)) parts.push(`segs=${JSON.stringify(m.content).slice(0, 80)}`)
  return parts.join(' ')
}

/**
 * 序列对照：先取最长公共前缀 / 后缀定位分歧窗，窗内逐条 deepDiff；长度不等时把多出的一侧
 * 逐条报出来（哪一侧多、在哪一条、形态是什么）。
 */
function diffSequences(logMsgs, fileMsgs) {
  const diffs = []
  const n = Math.min(logMsgs.length, fileMsgs.length)
  const same = (i) => {
    const out = []
    deepDiff(logMsgs[i], fileMsgs[i], `msg[${i}]`, out)
    return out.length === 0
  }
  let p = 0
  while (p < n && same(p)) p += 1
  let s = 0
  while (s < n - p && same(n - 1 - s)) s += 1
  const logMid = logMsgs.slice(p, logMsgs.length - s)
  const fileMid = fileMsgs.slice(p, fileMsgs.length - s)
  if (logMid.length !== fileMid.length) {
    diffs.push({
      where: 'sequence.length',
      log: `${logMsgs.length} 条（分歧窗 ${logMid.length} 条）`,
      file: `${fileMsgs.length} 条（分歧窗 ${fileMid.length} 条）`,
    })
  }
  const m = Math.min(logMid.length, fileMid.length)
  for (let i = 0; i < m; i += 1) {
    deepDiff(logMid[i], fileMid[i], `msg[${p + i}]`, diffs)
  }
  for (let i = m; i < logMid.length; i += 1) {
    diffs.push({ where: `msg[${p + i}]`, log: shapeOf(logMid[i]), file: '<absent>' })
  }
  for (let i = m; i < fileMid.length; i += 1) {
    diffs.push({ where: `msg[${p + i}]`, log: '<absent>', file: shapeOf(fileMid[i]) })
  }
  return { prefix: p, suffix: s, diffs }
}

/** body innerHTML 条件轮询（同 T1/T2 口径）。 */
async function pollBody(page, predicate, { timeoutMs = 90_000, intervalMs = 250, label = 'condition' } = {}) {
  return pollUntil(
    async () => {
      const html = await page.evaluate(() => document.body.innerHTML)
      return predicate(html) ? html : null
    },
    { timeoutMs, intervalMs, label },
  )
}

/** 在侧栏点击指定 label 的 session 行（真实用户路径；分组可能折叠）。 */
async function clickSessionItem(ui, label) {
  try {
    await ui.click(`css=.session-item:has-text("${label}")`, { timeoutMs: 10_000 })
  } catch {
    await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
    await ui.click(`css=.session-item:has-text("${label}")`, { timeoutMs: 20_000 })
  }
}

/** logDump 记录按 kind 计数。 */
function kindCounts(records) {
  const out = {}
  for (const r of records) out[r.kind] = (out[r.kind] ?? 0) + 1
  return out
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；扩展内 LLM 调用（rename-session 首轮命名 / smart-context 压缩生成）吃同一条队列——故每阶段之间都等该阶段的确定性记录到位再发下一个 prompt，防队列抢占导致步序漂移',
    'steer 在 pi one-at-a-time 投递语义下于回合边界终结当前回合：主回合轮数随 steer 到达时机浮动，故两个需要特定 faux 步骤的形态（错误 assistant / background-bash）放在脚本最前面的固定位，其余回合吃形态相同的中性步骤、只按语义等待',
    'steer 窗口靠 tps=6 拉长：投递中插话的 lane 判定唯一事实源是 delivery.submit 回执；clientUuid 必须是协议合法 uuid 形态（否则送达回执永不命中、条目卡队列挡住后续全部投递）',
    '失效 skill 覆盖面走 composer 真实路径（含 <taiji-skill/> 的发送文本）：协议直发不建乐观气泡，notice{skill} 记录仍产但内联锚不可达',
    'compaction 经 session.compactBackground（smart-context same-model 模式），完成事实 = 日志侧 entry{type:compaction} 记录在场',
    '背景 bash 完成通知经 steer 档注入，会多驱动一个 assistant 轮次——faux 脚本预留中性步骤吸收',
    '消息 id / timestamp 不参与逐字对照（文件头「两侧定义性差异」节），身份一致性由 durableKey 承担',
  ]

  // ── 段 0：环境守卫 + 临时 cwd ────────────────────────────────────────────
  if (process.env['TAIJI_AGENT_SUBAGENT'] === '1') {
    throw new Error(
      '环境守卫：检测到 TAIJI_AGENT_SUBAGENT=1（本验收进程树跑在 taiji subagent 内）——pi 子进程会继承它，'
      + 'bash 工具 background:true 分支按 D14 降级走前台，custom_message 通知族（background-bash）不可达。'
      + '修法：env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/export-equiv.mjs --repo . --artifacts-dir <dir>',
    )
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-ee-'))
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'ee-probe', version: '0.0.0' }, null, 2))
  log(`临时 cwd=${cwd}（skill 覆盖面走失效分支 ${MISSING_SKILL_NAME}）`)

  // fold / replayEntries 两条派生：经 jiti 从仓库 TS 源码加载（单一实现，不复制第二套）。
  // createRequire 的锚点必须是仓库内路径——.agents 是 workspace 级 symlink，Node 的 ESM/CJS
  // 解析按 realpath 走，从技能目录解析不到仓库 node_modules。
  const req = createRequire(path.join(repo, 'package.json'))
  const { createJiti } = req('jiti')
  const jiti = createJiti(pathToFileURL(path.join(repo, 'noop.mjs')).href, {
    interopDefault: true,
    moduleCache: false,
    fsCache: false,
  })
  const foldMod = await jiti.import(pathToFileURL(path.join(repo, 'packages', 'runtime', 'src', 'services', 'session-log', 'fold.ts')).href)
  const coreMod = await jiti.import(pathToFileURL(path.join(repo, 'packages', 'core', 'src', 'domain', 'chat', 'apply-entry.ts')).href)
  if (typeof foldMod.foldLogRecords !== 'function' || typeof coreMod.replayEntries !== 'function') {
    throw new Error('fold / apply-entry 派生加载失败（jiti import 未拿到预期导出）')
  }
  const exclusion = loadExclusion(repo)
  log(`exportExcluded 权威源=${exclusion.source}（无条件 ${exclusion.unconditional.size} 条 / 带条件 ${exclusion.conditional.length} 条）`)

  let sid = ''
  const dumpLog = async (timeoutMs = 30_000) => {
    const d = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs })
    return { records: Array.isArray(d.records) ? d.records : [], epoch: Number(d.epoch), watermark: Number(d.watermark) }
  }
  /** 阶段进度日志（记录数 + kind 分布，便于失败时定位卡在哪一阶段）。 */
  const logProgress = async (label) => {
    try {
      const d = await dumpLog(15_000)
      log(`${label}: records=${d.records.length} epoch=${d.epoch} W=${d.watermark} kinds=${JSON.stringify(kindCounts(d.records))}`)
    } catch (e) {
      log(`${label}: logDump 失败（${e instanceof Error ? e.message : String(e)}）`)
    }
  }
  /** 等某类记录在场（确定性阶段边界，防扩展 LLM 调用抢占 faux 队列）。 */
  const waitForRecord = async (predicate, label, timeoutMs = 180_000) => {
    const hit = await pollUntil(
      async () => {
        const { records } = await dumpLog()
        return records.some(predicate) ? records : null
      },
      { timeoutMs, intervalMs: 500, label },
    ).catch(() => null)
    return hit
  }
  /** 提交一条 prompt（统一投递入口）并返回起始事件游标。 */
  const submit = async (content) => {
    const since = protocol.events.length
    await protocol.call(
      'delivery.submit',
      { sessionId: sid, content, clientUuid: newClientUuid() },
      { replyType: 'delivery.submit', timeoutMs: 60_000 },
    )
    return since
  }

  try {
    // ── 段 1：建会话 + 激活 ───────────────────────────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-EE' }, { timeoutMs: 120_000 })
    sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd } })

    try {
      await ui.expectVisible('css=.session-item', { timeoutMs: 10_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.expectVisible('css=.session-item', { timeoutMs: 30_000 })
    }
    await clickSessionItem(ui, 'chatlog-EE')
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })

    // ── 段 2：错误 assistant（faux 脚本第 1 步，步序确定性）────────────────
    const sinceErr = await submit('EE-PROMPT-ERROR 这一轮应当以脚本化错误收尾。')
    const endErr = await protocol.waitTurnEnd(sid, { since: sinceErr, timeoutMs: 240_000 })
    await logProgress('错误 assistant 回合收尾')
    ev.assert('A: 错误 assistant 回合以 stopReason=error 落成', endErr.type === 'message.complete' && endErr.payload?.stopReason === 'error', {
      channel: 'A',
      expected: 'message.complete{stopReason:"error"}',
      actual: `${endErr.type} ${JSON.stringify(endErr.payload?.stopReason ?? '')}`,
    })

    // ── 段 3：background-bash（faux 脚本第 2 步，步序确定性）──────────────
    const sinceBg = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type('EE-PROMPT-BG 后台 bash 回合：以 background 模式派一条短命令。', { delay: 15 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    await pollBody(page, (h) => h.includes('EE-TEXT-BG 后台 bash 回合'), { timeoutMs: 180_000, label: '后台 bash 回合正文流式启动' })
    const endBg = await protocol.waitTurnEnd(sid, { since: sinceBg, timeoutMs: 300_000 })
    await logProgress('后台 bash 回合落成')
    ev.assert('A: 后台 bash 回合落成', endBg.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${endBg.type}`,
    })
    // 完成通知由扩展退出感知链投递（直接后台任务持 child 句柄、exit 事件驱动）→ custom_message
    // entry 记录；通知经 steer 档注入会多驱动一个 assistant 轮次，一并等它收尾。
    const bgRecords = await waitForRecord(
      (r) => { const e = entryBodyOf(r)
        return e?.type === 'message' && e.message?.role === 'custom' && e.message?.customType === BG_BASH_CUSTOM_TYPE },
      `background-bash 的 custom_message 记录在场（customType=${BG_BASH_CUSTOM_TYPE}）`,
    )
    ev.assert(`C: custom_message 通知族记录在场（customType=${BG_BASH_CUSTOM_TYPE}）`, bgRecords !== null, {
      channel: 'C', expected: `entry{message.role=custom, customType=${BG_BASH_CUSTOM_TYPE}}`, actual: bgRecords === null ? '未出现' : '在场',
    })
    const bgExtra = await protocol.waitTurnEnd(sid, { since: protocol.events.length, timeoutMs: 180_000 })
      .then((e) => e.type)
      .catch(() => 'none')
    ev.step({ step: 'chat.bgbash.notify-turn', channel: 'A', exitCode: 0, stats: { endType: bgExtra } })

    // ── 段 4：主回合（thinking + toolUse + text）+ 流式中 steer + 失效 skill ─
    const sinceMain = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(
      `EE-PROMPT-MAIN 开始 export(log) 等价验收 <taiji-skill name="${MISSING_SKILL_NAME}"/> 请按步骤推进。`,
      { delay: 15 },
    )
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    // 流式启动判据取「回合进入生成态」（停止位上场），不指认具体 faux 步号——steer 必须落在
    // 首轮正文流式窗口内（tps=6 拉宽），届时时序由 one-at-a-time 投递语义决定主回合轮数。
    await pollUntil(
      async () => {
        const html = await page.evaluate(() => document.body.innerHTML)
        return html.includes('activity-strip') || html.includes('（进行中）') ? html : null
      },
      { timeoutMs: 120_000, intervalMs: 100, label: '主回合进入生成态（停止位 / 活动条上场）' },
    )
    const steerReply = await protocol.call(
      'delivery.submit',
      { sessionId: sid, content: 'EE-STEER-1 流式中插话：并入当前回合历史。', clientUuid: newClientUuid() },
      { replyType: 'delivery.submit', timeoutMs: 60_000 },
    )
    ev.assert('B: 投递中插话回执 lane=steer', steerReply?.lane === 'steer', {
      channel: 'B',
      expected: "lane='steer'（活跃 run 内投递）",
      actual: `lane=${String(steerReply?.lane)}`,
    })
    const endMain = await protocol.waitTurnEnd(sid, { since: sinceMain, timeoutMs: 300_000 })
    await logProgress('主回合落成')
    ev.assert('A: 主回合落成（message.complete 非 error）', endMain.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${endMain.type} ${JSON.stringify(endMain.payload?.stopReason ?? '')}`,
    })
    // steer 在 one-at-a-time 语义下以该消息开新回合——再等一个终态（缺席即容忍并记录）。
    const afterMain = protocol.events.length
    const endSteerTurn = await protocol.waitTurnEnd(sid, { since: afterMain, timeoutMs: 240_000 })
      .then((e) => e.type)
      .catch(() => 'none')
    ev.step({ step: 'chat.steer.turn', channel: 'A', exitCode: 0, stats: { endType: endSteerTurn } })
    // steer 条目必须离开队列（送达回执 confirmByMessageEnd 命中标记后才剪枝）——卡在队列里
    // 会挡住后续全部投递，是本剧本 2026-11-30 首跑失败的根因（clientUuid 非 uuid 形态）。
    const steerUuid = steerReply?.clientUuid
    const steerLeftQueue = await pollUntil(
      async () => {
        const html = await page.evaluate(() => document.body.innerHTML)
        return steerUuid !== undefined && !html.includes(`queue-item-${steerUuid}`) ? true : null
      },
      { timeoutMs: 60_000, intervalMs: 250, label: 'steer 条目离开投递队列（送达回执命中）' },
    ).then(() => true).catch(() => false)
    ev.assert('A: steer 条目离开投递队列（送达回执命中标记，不挡住后续投递）', steerLeftQueue, {
      channel: 'A',
      expected: `queue-item-${steerUuid} 不在 DOM`,
      actual: steerLeftQueue ? '已离场' : '仍在队列（送达回执未命中）',
    })
    // rename-session（first-stop 默认）在首个 stop 轮次触发一次 LLM 调用，吃同一条 faux 队列。
    // 等它的确定性落点（session_info entry 记录）到位再进下一阶段；rename 是 best-effort
    // （LLM 失败 / 标题为空即静默跳过），未出现不等于缺陷，只记录 NOTE。
    const renameRecords = await waitForRecord(
      (r) => (entryBodyOf(r))?.type === 'session_info',
      'rename-session 首轮命名的 session_info 记录在场',
      25_000,
    )
    if (renameRecords === null) {
      log('NOTE: rename-session 首轮命名未落 session_info 记录（best-effort 静默跳过）——不影响对照')
      ev.step({ step: 'rename.session_info', channel: 'C', exitCode: 0, stats: { present: false } })
    } else {
      ev.step({ step: 'rename.session_info', channel: 'C', exitCode: 0, stats: { present: true } })
    }

    // ── 段 5：模型切换（model_change + taiji:model-select custom_message）───
    const switched = await protocol.call(
      'model.switch',
      { sessionId: sid, provider: 'faux', modelId: 'faux-1-reasoning' },
      { replyType: 'model.switched', timeoutMs: 120_000 },
    )
    ev.assert('B: model.switched 回执生效值 = faux-1-reasoning', switched?.provider === 'faux' && switched?.modelId === 'faux-1-reasoning', {
      channel: 'B', expected: 'faux/faux-1-reasoning', actual: `${String(switched?.provider)}/${String(switched?.modelId)}`,
    })
    ev.step({ step: 'model.switch', channel: 'B', exitCode: 0, stats: { modelId: switched?.modelId } })

    // ── 段 6：切换后回合（把切换行夹在两条 assistant 之间）────────────────
    const sinceAfterSwitch = await submit('EE-PROMPT-AFTER-SWITCH 切换模型后的回合。')
    const endAfterSwitch = await protocol.waitTurnEnd(sid, { since: sinceAfterSwitch, timeoutMs: 240_000 })
    await logProgress('切换后回合落成')
    ev.assert('A: 切换后回合落成', endAfterSwitch.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${endAfterSwitch.type}`,
    })

    // ── 段 7：composer bash（bash_execution entry）────────────────────────
    await protocol.call(
      'message.bash',
      { sessionId: sid, command: `echo ${BASH_SENTINEL} && sleep 1`, excludeFromContext: false },
      { replyType: 'message.status', timeoutMs: 120_000 },
    )
    const bashRecords = await waitForRecord(
      (r) => { const e = entryBodyOf(r)
        return e?.type === 'message' && e.message?.role === 'bashExecution' },
      'composer bash 的 bash_execution 记录在场',
    )
    ev.assert('C: composer bash 的 bash_execution 记录在场', bashRecords !== null, {
      channel: 'C', expected: 'entry{message.role=bashExecution}', actual: bashRecords === null ? '未出现' : '在场',
    })

    // ── 段 8：把上下文养到可压缩规模（压缩切点判据只看字符量，与 faux 用量无关）───
    // pi 的 findCutPoint / smart-context 的 buildBackgroundPreparation 都以
    // DEFAULT_COMPACTION_SETTINGS.keepRecentTokens = 20000 tokens（≈80000 字符）为保留预算：
    // 低于它时「全部上下文在保留预算内」→ 压缩直接以「没有可压缩内容」拒绝（2026-11-30 首跑
    // 实测）。faux 的 usage 是脚本化小值、帮不上忙，故用大 prompt 把估算字符量抬过阈值。
    // 走协议直发（不经过 composer 逐字输入——85KB 级文本敲键盘要几十分钟）。
    const GROW_PROMPTS = 8
    const GROW_CHARS = 12_000
    for (let i = 0; i < GROW_PROMPTS; i += 1) {
      const sinceGrow = await submit(`EE-GROW-${i + 1} 上下文扩容段（压缩覆盖面用，无形态断言）：${'x'.repeat(GROW_CHARS)}`)
      const endGrow = await protocol.waitTurnEnd(sid, { since: sinceGrow, timeoutMs: 240_000 })
      if (!endGrow.ok) {
        ev.assert(`A: 扩容段 ${i + 1} 回合落成`, false, {
          channel: 'A', expected: 'message.complete', actual: `${endGrow.type} ${JSON.stringify(endGrow.payload?.stopReason ?? '')}`,
        })
        break
      }
    }
    await logProgress('上下文扩容完成')

    // ── 段 9：压缩（compaction entry）─────────────────────────────────────
    // 触发取 session.compactBackground（taiji 现行压缩所有权 = smart-context 后台路径）。
    // pi 原生 `/compact` 在 RPC prompt 通道不可达——`_tryExecuteExtensionCommand` 只认**扩展**
    // 注册的命令（`_extensionRunner.getCommand`），内置 compact 是 TUI 命令、不经该路径
    // （2026-11-30 实测：`/compact` 当普通 prompt 发给 LLM，零 compaction entry）。
    await protocol.call('session.compactBackground', { sessionId: sid }, { replyType: 'session.compactBackground', timeoutMs: 120_000 })
    const compactRecords = await waitForRecord(
      (r) => (entryBodyOf(r))?.type === 'compaction',
      'compaction 记录在场（smart-context same-model 接管路径）',
    )
    ev.assert('C: compaction 记录在场', compactRecords !== null, {
      channel: 'C', expected: 'entry{type:compaction}', actual: compactRecords === null ? '未出现' : '在场',
    })

    // ── 段 10：失效 skill 注入提示记录（notice{skill}）─────────────────────
    const skillRecords = await waitForRecord(
      (r) => r.kind === 'notice' && r.payload?.kind === 'skill',
      '失效 skill 注入提示的 notice{skill} 记录在场',
    )
    ev.assert('C: 失效 skill 注入提示记录在场（notice{kind:skill}）', skillRecords !== null, {
      channel: 'C', expected: 'notice{skill}', actual: skillRecords === null ? '未出现' : '在场',
    })

    // ── 段 11：交接（HANDOFF_PROMPT_TEMPLATE user entry → 交接指令行）──────
    const handed = await protocol.call(
      'session.handoff',
      { sessionId: sid },
      { replyType: 'message.status', timeoutMs: 300_000 },
    )
    ev.assert('B: session.handoff 完成（message.status{sent}）', handed?.status === 'sent', {
      channel: 'B', expected: 'sent', actual: String(handed?.status),
    })
    ev.step({ step: 'session.handoff', channel: 'B', exitCode: 0, stats: { status: handed?.status } })
    await logProgress('交接完成')

    // ── 段 12：export(log) ≡ 文件重放 ────────────────────────────────────
    const dump = await dumpLog()
    ev.assert('C: 日志已种子化（epoch≥1 且记录非空）', dump.epoch >= 1 && dump.records.length > 0, {
      channel: 'C', expected: 'epoch>=1 且 records>0', actual: `epoch=${dump.epoch} records=${dump.records.length} watermark=${dump.watermark}`,
    })

    // 在飞闭合不变式：回合全部结束后不得有未闭合的 message_start（否则 fold 缺该 assistant
    // 而文件侧有——正是 perf-batch F-15 修过的 key 闭合簿记）。
    const openStarts = foldMod.openStartOrder(dump.records)
    ev.assert('C: 回合全部结束后无未闭合 message_start（fold 与文件侧重放同基）', openStarts.length === 0, {
      channel: 'C',
      expected: '0 条 open',
      actual: openStarts.map((o) => `${o.key}@${o.seq}`).join(', ') || '0 条',
    })

    // 日志侧：fold(records, W) —— 与 session.history 快照同一函数（SSOT 派生）
    const logMessages = foldMod.foldLogRecords(dump.records, dump.watermark)

    // 文件侧：剥 header + 活跃路径裁剪 → 按 exportExcluded 剔除 → replayEntries
    const sessionFile = findSessionJsonl(dataDir, sid)
    ev.assert('C: pi 会话文件在场（首条 user 消息即建文件）', sessionFile !== null, {
      channel: 'C', expected: '<dataDir>/agent/sessions/<编码cwd>/<sid>.jsonl', actual: String(sessionFile),
    })
    if (sessionFile === null) throw new Error('pi 会话文件缺失，无法构造文件侧参照序列')
    const rawEntries = readSessionEntries(sessionFile)
    const branchEntries = activePathEntries(rawEntries)
    const modelSelectPairs = new Set()
    for (const e of branchEntries) {
      // 配对事实源 = custom_message 型 entry（pi appendCustomMessageEntry 的落盘形态）
      if (e?.type === 'custom_message' && e.customType === MODEL_SELECT_CUSTOM_TYPE) {
        const d = e.details
        if (d && typeof d === 'object' && !Array.isArray(d)
          && typeof d.provider === 'string' && typeof d.modelId === 'string') {
          modelSelectPairs.add(`${d.provider}/${d.modelId}`)
        }
      }
    }
    const skipped = []
    const kept = []
    let modelChangeIndex = -1
    for (const e of branchEntries) {
      if (e?.type === 'model_change') modelChangeIndex += 1
      const verdict = exclusion.judge(e, { modelSelectPairs, modelChangeIndex })
      if (verdict.excluded) skipped.push({ type: e.type, reason: verdict.reason })
      else kept.push(e)
    }
    const fileMessages = coreMod.replayEntries(kept)

    const logNorm = logMessages.map(normalizeMessage)
    const fileNorm = fileMessages.messages.map(normalizeMessage)
    const { prefix, suffix, diffs } = diffSequences(logNorm, fileNorm)

    ev.step({
      step: 'export.equivalence',
      channel: 'C',
      exitCode: diffs.length === 0 ? 0 : 1,
      stats: {
        logRecords: dump.records.length,
        logKinds: kindCounts(dump.records),
        watermark: dump.watermark,
        logMessages: logNorm.length,
        fileEntries: rawEntries.length,
        branchEntries: branchEntries.length,
        excludedEntries: skipped.length,
        fileMessages: fileNorm.length,
        commonPrefix: prefix,
        commonSuffix: suffix,
        diffs: diffs.length,
      },
    })

    // 覆盖面逐项命中（每条形态一行：覆盖方式 / 是否参与比对 / 若排除则依据）
    const coverage = []
    const push = (name, how, participates, basis) => coverage.push({ form: name, how, participates, basis })

    const systemEntries = branchEntries.filter((e) => e.type === 'message' && e.message?.role === 'system')
    const systemLogRecords = dump.records.filter(
      (r) => { const e = entryBodyOf(r)
        return e?.type === 'message' && e.message?.role === 'system' },
    )
    const systemToolsAdded = systemEntries.some((e) => Array.isArray(e.message?.toolsAdded) && e.message.toolsAdded.length > 0)
    push(
      'message:system（工具集声明）',
      `首个 assistant 轮前的 toolsAdded 系统消息（两侧各 ${systemLogRecords.length}/${systemEntries.length} 条；toolsAdded 非空=${systemToolsAdded}）`,
      '参与（reducer case system no-op，两侧同为零消息，恒等）',
      '不排除（api.md 记录种类登记表 entry(message system) 行：新设计不跳过）',
    )
    push(
      'model_change（model_select 路径）',
      `model.switch faux-1 → faux-1-reasoning（文件侧 ${branchEntries.filter((e) => e.type === 'model_change').length} 条；日志侧 ${dump.records.filter((r) => (entryBodyOf(r))?.type === 'model_change').length} 条）`,
      '参与（真实变化 → 模型切换 system 行）',
      '不排除（_recordSelection 路径才排除；本剧本非 virtual model 会话，切换必经 model_select）',
    )
    push(
      'custom_message 通知族（background-bash）',
      `bash 工具 background:true → 退出通知（customType=${BG_BASH_CUSTOM_TYPE}）`,
      '参与（custom_message entry → system 消息）',
      '不排除（custom_message 与 custom 是两种 entry 类型，排除清单只列 custom）',
    )
    push(
      'bash_execution',
      'message.bash RPC（输入框直发 ! 命令的协议层入口）',
      '参与（bashExecution → system 消息 + bashExecution 字段）',
      '不排除',
    )
    push(
      'compaction',
      'session.compactBackground（smart-context 后台落盘；上下文先以 8 条 12KB prompt 抬过 keepRecentTokens=20000 tokens 的保留预算，否则压缩以「没有可压缩内容」拒绝）',
      '参与（compaction → system 消息 + compactionSummary 字段）',
      '不排除',
    )
    push(
      '交接指令行',
      'session.handoff（runtime 发 HANDOFF_PROMPT_TEMPLATE 给源 session）',
      '参与（user entry 全文 = 模板 → reducer 派生 handoffInstruction system 行）',
      '不排除',
    )
    push(
      '错误 assistant',
      `faux 步骤 stopReason:'error' + errorMessage=${ERROR_SENTINEL}`,
      '参与（status:error + error 文本两侧同派生）',
      '不排除',
    )
    push(
      'thinking / toolUse / text',
      'background-bash 回合（thinking + bash 工具 toolUse + text 同回合；toolResult entry 两侧同在场）',
      '参与（thinking 序 / toolCalls / contentBlocks 序 / usage 逐字对照）',
      '不排除',
    )
    push(
      'steer（投递中插话）',
      'delivery.submit 于流式窗口内投递，回执 lane=steer',
      '参与（插话 user entry 落入同一段历史）',
      '不排除',
    )
    push(
      'custom notice（失效 skill）',
      `composer 发送含 <taiji-skill name="${MISSING_SKILL_NAME}"/> 的文本 → skill_missing 降级`,
      '不参与（notice 记录无 entry 体，fold 不投影；提示行由快照 notices 段与 records 回放承载）',
      '不适用（notice 是 taiji 自产记录种类，文件侧无对应 entry）',
    )
    push(
      'exportExcluded 显式排除项',
      skipped.length === 0
        ? '本轮零命中（脚本化会话未产生被排除类型的 entry）'
        : [...new Set(skipped.map((s) => s.type))].join(', '),
      '不参与（按登记规则从文件侧参照序列剔除后对照）',
      skipped.length === 0 ? '无' : [...new Set(skipped.map((s) => `${s.type}: ${s.reason}`))].join(' | '),
    )

    ev.attach('coverage-matrix', JSON.stringify(coverage, null, 2))
    ev.attach('excluded-entries', JSON.stringify({ source: exclusion.source, skipped }, null, 2))
    ev.attach('export-equiv-summary', JSON.stringify({
      sid,
      epoch: dump.epoch,
      watermark: dump.watermark,
      logRecords: dump.records.length,
      logKinds: kindCounts(dump.records),
      logMessages: logNorm.length,
      fileEntries: rawEntries.length,
      branchEntries: branchEntries.length,
      excludedEntries: skipped.length,
      fileMessages: fileNorm.length,
      commonPrefix: prefix,
      commonSuffix: suffix,
      diffs: diffs.length,
      sessionFile,
    }, null, 2))
    ev.attach('log-sequence', JSON.stringify(logNorm, null, 2))
    ev.attach('file-sequence', JSON.stringify(fileNorm, null, 2))

    if (diffs.length > 0) {
      const lines = diffs.slice(0, 60).map((d, i) => {
        const l = typeof d.log === 'string' ? d.log : JSON.stringify(d.log)
        const f = typeof d.file === 'string' ? d.file : JSON.stringify(d.file)
        return `  #${i + 1} ${d.where}\n     log =${l}\n     file=${f}`
      })
      const more = diffs.length > 60 ? `\n  …另有 ${diffs.length - 60} 条差异（见 log-sequence / file-sequence 附件）` : ''
      ev.attach('export-equiv-diffs', [`共 ${diffs.length} 条差异：`, ...lines, more].join('\n'))
      log(`EXPORT_EQUIV_DIFFS=${diffs.length}（前缀 ${prefix} / 后缀 ${suffix}）`)
      for (const line of lines) log(line)
      throw new Error(
        `export(log) ≡ 文件重放不成立：${diffs.length} 条差异（消息数 log=${logNorm.length} / file=${fileNorm.length}，`
        + `公共前缀 ${prefix} / 公共后缀 ${suffix}）。逐条差异见 export-equiv-diffs 附件。`,
      )
    }

    log(`EXPORT_EQUIV_OK messages=${logNorm.length} records=${dump.records.length} entries=${branchEntries.length} excluded=${skipped.length}`)
    await ui.screenshot('r1-final')
    return { uncovered: [], gotchas }
  } catch (e) {
    try {
      const diag = await page.evaluate(() => {
        const turns = Array.from(document.querySelectorAll('[data-testid^="turn-"]')).map((n) => (n.innerText ?? '').slice(0, 400))
        const stream = document.querySelector('[data-testid="message-stream"]')
        return {
          url: location.href,
          turns,
          streamText: (stream?.innerText ?? '').slice(-4000),
          testids: Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')),
        }
      })
      ev.attach('failure-dom-diag', JSON.stringify(diag, null, 2))
    } catch (e2) {
      ev.attach('failure-dom-diag', `evaluate failed: ${e2 instanceof Error ? e2.message : String(e2)}`)
    }
    try {
      await ui.screenshot('failure-state')
    } catch {
      /* 截图失败不掩盖原错 */
    }
    try {
      ev.attach('failure-runtime-log-tail', readRuntimeLog(dataDir).slice(-16000))
    } catch {
      /* 日志不可用 */
    }
    try {
      const d = await dumpLog(20_000).catch(() => null)
      if (d) {
        ev.attach('failure-logDump', JSON.stringify({
          epoch: d.epoch,
          watermark: d.watermark,
          records: d.records.length,
          kinds: kindCounts(d.records),
        }, null, 2))
      }
      const sf = findSessionJsonl(dataDir, sid)
      if (sf !== null) {
        const es = readSessionEntries(sf)
        ev.attach('failure-session-file', JSON.stringify({
          file: sf,
          lines: es.length,
          shapes: es.map((e) => (e?.type === 'message'
            ? `message:${e.message?.role}${e.message?.customType ? `(${e.message.customType})` : ''}`
            : String(e?.type))),
        }, null, 2))
      }
    } catch {
      /* sid 可能未建立 */
    }
    throw e
  }
}
