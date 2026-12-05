/**
 * mobile-pending-sync-lifecycle —— 待处理生命周期（acceptance T3b，T3 的副行）：
 * 并存 / 并发固定顺序 / abort 失效链 / 提交未送达 / runtime 受控重启对账。
 *
 * 装配（mobile-form-sheet-four-kinds + mobile-permission-sheet-attribution 同款）：
 * - strict 权限模式（`<dataDir>/agent/config/permission-ext-config.json`，run() 开头写、
 *   session.create 前）：pi tool_call hook 对所有工具生效——每条 ask_user 前置一次审批
 *   select dialog（剧本显式应答）；首段 bash 的审批 select 即 ① 的 dialog 载体；
 * - fixture 权限插件（`<dataDir>/plugins/<dirName>/` 声明 permissions 的 sandbox external，
 *   activationEvents 置空 → plugin.toggle 直触激活链停在权限门）：条与 pill 的 permission
 *   源载体；deny 不持久化 grant → 同一插件可反复触发（全剧本只 deny 不 approve）；
 * - 末段断连窗口经 driver 发 `runtime.restart`（远程受控重启：ack 后退出码 193 →
 *   supervisor 立即重新 spawn，A92）——不用 SIGTERM（意外退出 supervisor 不自动重启）。
 *
 * 场景流（acceptance T3b ①–⑦）：
 *   ① strict 审批 select dialog 与 Composer 并存（可见、可起草可发送、条计入 askPending、
 *      条 Enter 幂等开 Sheet）→ approve → 回合收尾；
 *   ② fixture 权限插件 toggle → 待授权条与 PermissionSheet 并存 Composer（权限不计入
 *      askPending）→ 条重开 Sheet → deny 清条；
 *   ③ form + permission 并发固定顺序不互顶（正序 ask 先到 / 反序 permission 先到）+ 协议
 *      口径（permission 走 plugin:permissionRequest 广播、不在 getPendingRequests 快照）；
 *   ④ 仅权限挂起时：活跃会话行显「待回答」（permission 归属 = 活跃会话，design G11 / A73）、
 *      其余行不显（不伪造归属）；
 *   ⑤ abort 非 respond 终结的失效链：Sheet 收层 + 「请求已失效」错误条 + 条/pill 归零 +
 *      挂起表清空；
 *   ⑥ 提交未送达（重启断连窗口内 submit）：failed 屏接管（Sheet 根级常驻保留）+ respond-error
 *      错误行，无假成功；
 *   ⑦ supervisor 重启后刷新重走验身链（现行恢复路径，ADR-0190 无自动重连）：无僵尸
 *      Sheet / 条 / pill，挂起表为空。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  backToList,
  closeShell,
  openConnectedShell,
  openSessionByRow,
  pollFor,
} from './lib/mobile-drive.mjs'

const PLUGIN_ID = 't3b-pending-gate'
const PERMISSIONS = ['plugin.storage.global.get']
const PERM_TIMEOUT_MS = 45_000

/** 场景模块 import 阶段执行（先于 runner 的 instance.launch——插件发现在 launch 期 scan）。 */
function resolveDataDirFromArgv() {
  const argv = process.argv.slice(2)
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`)
    if (i === -1) return process.env[name === 'data-dir' ? 'TAIJI_VERIFY_DATA_DIR' : name] ?? null
    const v = argv[i + 1]
    return v === undefined || v.startsWith('--') ? null : v
  }
  const explicit = flag('data-dir')
  if (explicit) {
    const expanded = explicit.startsWith('~') ? path.join(os.homedir(), explicit.slice(1)) : path.resolve(explicit)
    return path.resolve(expanded)
  }
  const runId = flag('run-id')
  if (!runId) {
    throw new Error('[mobile-pending-sync-lifecycle] 缺 --run-id/--data-dir：插件 fixture 预置需与 runner 同源派生 dataDir（如 --run-id t3b-<stamp>）')
  }
  return path.join(os.homedir(), '.taiji-dev', `verify-${runId}`)
}

/** 落盘 fixture 插件（sandbox external 一律需审批；activateBody 空实现——批准后激活零 RPC 依赖）。 */
function seedPermissionGatePlugin(dataDir, pluginId, permissions) {
  const dir = path.join(dataDir, 'plugins', pluginId)
  fs.mkdirSync(dir, { recursive: true })
  const pkg = {
    name: `@verify/${pluginId}`,
    version: '0.1.0',
    private: true,
    type: 'module',
    displayName: `${pluginId} (verify fixture)`,
    description: 'T3b permission gate fixture: activation stalls on approval gate',
    taijiPlugin: {
      manifestVersion: 1,
      main: 'index.js',
      activationEvents: [],
      permissions,
    },
  }
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `// verify-taiji fixture（T3b；激活体零 RPC——本剧本只消费审批门呈现与回传）\nexport async function activate() {}\nexport async function deactivate() {}\n`,
    'utf8',
  )
  return dir
}

const seedDir = resolveDataDirFromArgv()
seedPermissionGatePlugin(seedDir, PLUGIN_ID, PERMISSIONS)

const QUESTION = 'P0-T3B 待答：选哪个选项？'

const RESPONSES = [
  { toolCalls: [{ name: 'bash', args: { command: 'echo t3b-dialog-flow' } }], stopReason: 'toolUse' },
  { text: 'T3B-1 回合收尾（DIALOG-DONE）。', stopReason: 'stop' },
  {
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: '正序', question: QUESTION, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T3B-2 回合收尾（PARITY-DONE）。', stopReason: 'stop' },
  {
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: '反序', question: QUESTION, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T3B-3 回合收尾（REVERSE-DONE）。', stopReason: 'stop' },
  {
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: '失效链', question: QUESTION, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
    }],
    stopReason: 'toolUse',
  },
  {
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: '未送达', question: QUESTION, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
    }],
    stopReason: 'toolUse',
  },
]

export const meta = {
  id: 'mobile-pending-sync-lifecycle',
  priority: 'P0',
  title: '待处理生命周期：dialog/权限条与 Composer 并存 + form/permission 并发固定顺序 + abort 失效链 + 未送达保留 + runtime 受控重启对账（T3b）',
  covers: ['mobile.pending.sync', 'interaction.permission', 'mobile.connection.reconnect'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 480,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  env: { TAIJI_PLUGIN_PERMISSION_TIMEOUT_MS: String(PERM_TIMEOUT_MS) },
  provable: [
    'A：① strict 审批 select dialog 与 Composer 并存——单读 dialog 可见 ∧ Composer 可见 ∧ 条可见（dialog 计入 askPending）；输入框可起草、发送键非 disabled；条 Enter 幂等开 Sheet；approve 后条消失回合收尾',
    'A：② fixture 权限门触发——待授权条与 PermissionSheet 并存 Composer；Esc 后单读条仍在 ∧ Composer 可见 ∧ 条计数 askBars=0（权限不计入 askPending）；条重开 Sheet；deny 清条',
    'A/B：③ 正序——form 先到、permission 后到不互顶（单读 Sheet 仍 form ∧ 双条可见且 DOM 序 ask 先于 permission ∧ getPendingRequests 含 form requestId）；提交后条消失 permission 条仍在；反序——permission 先到占 Sheet，ask 到达只出条；deny 后 Sheet 关且 form 不自动弹，点条重开（strict 前置下先呈审批 dialog，approve 后 form 节呈现）',
    'A：④ 仅权限挂起时：活跃会话行显「待回答」（条与 pill 同帧跟随）、其余行不显（不伪造归属——design G11 permission 归属活跃会话）；聊天页 chat-permission-bar 在场',
    'A/B：⑤ abort 失效链——单读 Sheet 收层 ∧ 错误条含「请求已失效」∧ 条消失；getPendingRequests 清空；列表页首读行不含「待回答」',
    'A：⑥ 重启断连落点——failed 屏接管（shell-failed-screen；现行产品 WS 关闭即 failed 终态无自动重连）∧ Sheet 根级常驻保留；提交未送达：respond-error 错误行可见、Sheet 保留、流内无「已提交回答」',
    'A/B：⑦ 刷新重走验身链（产品恢复路径）→ 落列表；协议挂起表为空（新实例对账事实源）；无僵尸 Sheet/条/pill；流内无「已提交回答」；行不含「待回答」',
  ],
  notProvable: [
    '「对账中」提交挂起态（restart 重连对账期间禁答）——移动壳远程形态无 ipc，restarting 恒不可达（A81）；⑥ 如实记录断连窗口内 submit disabled 事实，不作断言（design 显式不做 + docs/todo 登记）',
    'permission 请求的会话归属聚合正分支——V-6 两问不成立后 sessionId 恒不填（一等分支即全部现实；④ 断言其反半「不伪造归属」）',
    'SIGTERM 意外退出的 supervisor 不重启路径（A92）——本剧本只走受控重启，不杀进程',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir } = ctx
  const uncovered = []
  const gotchas = [
    '⑥⑦ 断连落点与恢复按现行产品（ADR-0190 后）：WS 关闭即 failed 终态无自动重连（ws-client.ts:502-504），acceptance ⑥ 的「shell-reconnecting-banner」字面写于自动重连期已退役——锚 shell-failed-screen；恢复 = 刷新重走验身链（ConnectScreen.vue:72 指引原文），⑦ 以 reload 驱动等价用户路径；Sheet 族挂载段在路由 template 外（App.vue 根级常驻）→ failed 屏上 Sheet 仍在、提交仍可达',
    '① modal 开启时 Composer 物理不可达：reka FocusScope 陷阱把焦点拉回 Sheet 内（A23），起草半不硬断言（互斥面判据 = Composer 未被 dialog 挂起隐藏）；回合在途时发送位被停止键替换（showStop），发送键非 disabled 仅无运行回合时可达——两处均如实记录',
    'strict 模式下 tool_call hook 对所有工具生效——每条 ask_user 前置一次审批 select dialog，剧本显式应答后才见 ask 表单；③ 反序「点条开 form」先呈的即该审批 dialog（approve 后同槽推进到 ask 表单节）',
    'fixture 插件全剧本只 deny 不 approve：deny 不持久化 grant，同一插件可反复触发权限门（approve 会 grant+save 使后续 toggle 恒跳过门——mobile-permission-sheet-attribution 跑 5 实测）',
    'plugin.toggle 的 reply 要等整条激活链终局（含权限门等待）才返回——fireToggle 不 await，以 plugin:permissionRequest 广播帧与 UI 锚点为到达判据，promise 择机回收',
    '⑥ 断连窗口与重连竞速：ack 后 runtime 约 100ms 受控退出，重连快于点击时 submit 会送达——该步如实登记 uncovered，不降级断言',
  ]

  // strict 前置：run() 开头写（先于 session.create → pi spawn 时配置已在）
  const cfgDir = path.join(dataDir, 'agent', 'config')
  fs.mkdirSync(cfgDir, { recursive: true })
  fs.writeFileSync(path.join(cfgDir, 'permission-ext-config.json'), JSON.stringify({ mode: 'strict' }))
  ev.step({ step: 'permission.config', channel: 'C', exitCode: 0, stats: { mode: 'strict', at: 'before session.create' } })

  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'T3B-生命周期' }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await protocol.subscribe(sid)
  ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

  const opened = await openConnectedShell(ctx)
  const shell = opened.shell
  const sheetFacts = () =>
    shell.page.evaluate(() => ({
      openSheets: document.querySelectorAll('[data-testid="sheet-content"][data-state="open"]').length,
      formSection: document.querySelectorAll('[data-testid="form-sheet-form-section"]').length,
      dialogSection: document.querySelectorAll('[data-testid="form-sheet-dialog"]').length,
      permApprove: document.querySelectorAll('[data-testid="permission-sheet-approve"]').length,
      askBars: document.querySelectorAll('[data-testid="chat-ask-bar"]').length,
      permBars: document.querySelectorAll('[data-testid="chat-permission-bar"]').length,
      composer: document.querySelectorAll('[data-testid="mobile-composer"]').length,
      errorText: document.querySelector('[data-testid="mobile-error-bar-text"]')?.textContent ?? null,
    })).catch(() => null)
  const rowStatusOf = (rowSid) =>
    shell.page
      .locator(`[data-testid="session-row-${rowSid}"]`)
      .evaluate((el) => ({
        statusText: el.querySelector('[data-testid="session-row-status"]')?.textContent ?? null,
        dotAria: el.querySelector('[data-testid="session-row-status-dot"]')?.getAttribute('aria-label') ?? null,
      }))
      .catch(() => null)
  const fireToggle = (pluginId) => protocol.call('plugin.toggle', { pluginId, enabled: true }, { timeoutMs: 120_000 }).catch(() => null)
  const recycleToggle = (p) => p?.catch(() => null)

  try {
    ev.assert('A: 移动壳已连接并落会话列表', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    const entered = await pollFor(async () => {
      if ((await shell.page.locator(`[data-testid="session-row-${sid}"]`).count()) === 0) return false
      return openSessionByRow(shell.page, sid)
    }, { timeoutMs: 30_000 })
    ev.assert('A: 会话已点入聊天页（条/Sheet/Composer 并存断言的分区前提）', entered === true, {
      channel: 'A', expected: 'chat-screen 可见', actual: entered ? '在' : '30s 未现',
    })
    if (!opened.ok || !entered) {
      uncovered.push('后续断言未驱动：壳未落位或会话未切入')
      return { uncovered, gotchas }
    }

    // ── ① strict 审批 select dialog 与 Composer 并存 ──
    let since = protocol.events.length
    await protocol.send(sid, '执行一条需要审批的命令')
    const dialog1 = await pollVisible(shell, 'form-sheet-dialog', { timeoutMs: 60_000 })
    const facts1 = dialog1 ? await sheetFacts() : null
    ev.assert('A: ① dialog 与 Composer 并存（单读：dialog 可见 ∧ Composer 可见 ∧ 条可见——dialog 计入 askPending）', facts1?.dialogSection === 1 && facts1?.composer === 1 && facts1?.askBars === 1, {
      channel: 'A', expected: 'dialogSection=1 ∧ composer=1 ∧ askBars=1', actual: JSON.stringify(facts1 ?? { dialog1 }),
    })
    if (facts1?.dialogSection !== 1) {
      uncovered.push('① 未达成：strict 审批 dialog 未呈现')
      return { uncovered, gotchas }
    }
    await clickComposerAndType(shell, '并存起草草稿')
    // 起草可辻性受限如实记录：reka FocusScope 陷阱会把焦点拉回 Sheet 内（A23），modal 开启时
    // Composer 物理不可达（用户需先关 Sheet 再起草）——互斥面判据 = Composer 未被 dialog
    // 挂起隐藏（formPending 才隐藏，dialog 不在互斥面），可起草半不可辻不硬断言。
    const keyState1 = await shell.page.evaluate(() => ({
      send: document.querySelectorAll('[data-testid="mobile-composer-send"]').length,
      stop: document.querySelectorAll('[data-testid="mobile-composer-stop"]').length,
      composer: document.querySelectorAll('[data-testid="mobile-composer"]').length,
    })).catch(() => null)
    ev.assert('A: ① dialog 挂起时 Composer 未被隐藏（互斥面只许 formPending；发送/停止键态如实记录：回合在途时为停止键）', keyState1?.composer === 1 && keyState1?.stop === 1, {
      channel: 'A', expected: 'Composer 可见（stop 键在 = 回合在途如实记录）', actual: `keys=${JSON.stringify(keyState1)}`,
    })
    // 条 Enter 幂等开 Sheet：焦点移到条按 Enter，Sheet 仍开（openSheet('form') 幂等）
    await shell.page.locator('[data-testid="chat-ask-bar"]').first().focus()
    await shell.page.keyboard.press('Enter')
    await shell.page.waitForTimeout(0)
    const dialogStill1 = (await shell.page.locator('[data-testid="form-sheet-dialog"]').count()) > 0
    ev.assert('A: ① 条 Enter 幂等开 Sheet（Sheet 仍开，dialog 节不顶掉）', dialogStill1, {
      channel: 'A', expected: 'form-sheet-dialog 仍在', actual: dialogStill1 ? '在' : '消失',
    })
    await clickTestid(shell, 'form-sheet-dialog-option-Approve (once)')
    await clickTestid(shell, 'form-sheet-dialog-ok')
    const barGone1 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.dialogSection === 0 && f.askBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ① approve 后条消失、dialog 节收层', barGone1 !== null, {
      channel: 'A', expected: 'dialogSection=0 ∧ askBars=0', actual: JSON.stringify(barGone1),
    })
    const end1 = await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.assert('B: ① 回合收尾（DIALOG-DONE）', end1.type === 'message.complete', {
      channel: 'B', expected: 'message.complete', actual: `${end1.type} stop=${end1.payload?.stopReason ?? ''}`,
    })

    // ── ② 权限条与 Composer 并存（fixture 权限门；deny 不持久化 → 可复触）──
    let since2 = protocol.events.length
    const toggle2 = fireToggle(PLUGIN_ID)
    const permSheet2 = await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 30_000 })
    const facts2 = permSheet2 ? await sheetFacts() : null
    ev.assert('A: ② 权限门触发：PermissionSheet 自动弹 ∧ 待授权条在场', facts2?.permApprove === 1 && facts2?.permBars === 1, {
      channel: 'A', expected: 'permApprove=1 ∧ permBars=1', actual: JSON.stringify(facts2 ?? { permSheet2 }),
    })
    if (facts2?.permApprove !== 1) {
      uncovered.push('② 未达成：权限门未触发（fixture 扫描或 toggle 链断）')
      recycleToggle(toggle2)
      return { uncovered, gotchas }
    }
    await shell.page.keyboard.press('Escape')
    const facts2b = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 ? f : null
    }, { timeoutMs: 10_000 })
    ev.assert('A: ② Esc 后单读：条仍在 ∧ Composer 可见 ∧ askBars=0（权限不计入 askPending）', facts2b?.permBars === 1 && facts2b?.composer === 1 && facts2b?.askBars === 0, {
      channel: 'A', expected: 'permBars=1 ∧ composer=1 ∧ askBars=0', actual: JSON.stringify(facts2b),
    })
    await clickComposerAndType(shell, '权限挂起草稿')
    const sendEnabled2 = await isSendEnabled(shell)
    ev.assert('A: ② 权限挂起时 Composer 可起草可发送', sendEnabled2 === true, {
      channel: 'A', expected: 'mobile-composer-send 非 disabled', actual: `enabled=${String(sendEnabled2)}`,
    })
    await clickTestid(shell, 'chat-permission-bar')
    const reopen2 = await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 10_000 })
    ev.assert('A: ② 点条重开 PermissionSheet', reopen2, {
      channel: 'A', expected: 'permission-sheet-approve 可见', actual: reopen2 ? '可见' : '10s 未现',
    })
    await clickTestid(shell, 'permission-sheet-deny')
    const permGone2 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.permApprove === 0 && f.permBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ② deny 后条消失、Sheet 收层', permGone2 !== null, {
      channel: 'A', expected: 'permApprove=0 ∧ permBars=0', actual: JSON.stringify(permGone2),
    })
    recycleToggle(toggle2)

    // ── ③ form + permission 并发固定顺序（正反两序）──
    // 正序：ask 先到（strict 前置审批 dialog → approve → form 节）→ permission 后到不互顶
    since = protocol.events.length
    await protocol.send(sid, '正序：先问后授权')
    await approveStrictDialog(shell, ev, '③ 正序')
    const form3 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 60_000 })
    if (!form3) {
      uncovered.push('③ 正序未驱动：ask 表单未呈现')
      return { uncovered, gotchas }
    }
    const toggle3 = fireToggle(PLUGIN_ID)
    const permBar3 = await pollVisible(shell, 'chat-permission-bar', { timeoutMs: 30_000 })
    const facts3 = permBar3 ? await sheetFacts() : null
    const domOrder3 = await shell.page.evaluate(() => {
      const ask = document.querySelector('[data-testid="chat-ask-bar"]')
      const perm = document.querySelector('[data-testid="chat-permission-bar"]')
      if (!ask || !perm) return null
      return Boolean(ask.compareDocumentPosition(perm) & Node.DOCUMENT_POSITION_FOLLOWING)
    }).catch(() => null)
    const pending3 = await protocol.call('extension.getPendingRequests', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => null)
    ev.assert('A: ③ 正序不互顶（单读：Sheet 仍 form ∧ 双条可见 ∧ DOM 序 ask 先于 permission）∧ B: 协议口径（getPendingRequests 含 form requestId、permission 走广播不在快照）',
      facts3?.formSection === 1 && facts3?.permApprove === 0 && facts3?.askBars === 1 && facts3?.permBars === 1 && domOrder3 === true && countPending(pending3) >= 1, {
        channel: 'A/B', expected: 'formSection=1 ∧ permApprove=0 ∧ askBars=1 ∧ permBars=1 ∧ ask 先 ∧ pending≥1', actual: `facts=${JSON.stringify(facts3)} domAskFirst=${String(domOrder3)} pending=${countPending(pending3)}`,
      })
    await clickTestid(shell, 'form-sheet-option-Postgres')
    await clickTestid(shell, 'form-sheet-form-submit')
    const after3 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.askBars === 0 && f.openSheets === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ③ 正序提交后单读：条消失 ∧ 0 open sheet ∧ permission 条仍在（另一事件不自动弹）', after3?.permBars === 1, {
      channel: 'A', expected: 'askBars=0 ∧ openSheets=0 ∧ permBars=1', actual: JSON.stringify(after3),
    })
    await clickTestid(shell, 'chat-permission-bar')
    await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 10_000 })
    await clickTestid(shell, 'permission-sheet-deny')
    await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.permBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    recycleToggle(toggle3)
    const end3 = await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.assert('B: ③ 正序回合收尾（PARITY-DONE）', end3.type === 'message.complete', {
      channel: 'B', expected: 'message.complete', actual: `${end3.type} stop=${end3.payload?.stopReason ?? ''}`,
    })

    // 反序：permission 先到占 Sheet → ask 到达只出条 → deny 后 Sheet 关且 form 不自动弹 → 点条重开
    since = protocol.events.length
    const toggle3r = fireToggle(PLUGIN_ID)
    await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 30_000 })
    await protocol.send(sid, '反序：先授权后问')
    const askBar3r = await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 60_000 })
    const facts3r = askBar3r ? await sheetFacts() : null
    ev.assert('A: ③ 反序 ask 到达不顶掉（单读：Sheet 仍 permission ∧ 无 form 节 ∧ 条可见）', facts3r?.permApprove === 1 && facts3r?.formSection === 0 && facts3r?.askBars === 1, {
      channel: 'A', expected: 'permApprove=1 ∧ formSection=0 ∧ askBars=1', actual: JSON.stringify(facts3r ?? { askBar3r }),
    })
    await clickTestid(shell, 'permission-sheet-deny')
    const after3r = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 && f.permBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    ev.assert('A: ③ 反序拒绝后：Sheet 关且 form 不自动弹（单读 0 open sheet ∧ 条仍在）', after3r?.askBars === 1 && after3r?.formSection === 0, {
      channel: 'A', expected: 'openSheets=0 ∧ permBars=0 ∧ askBars=1 ∧ formSection=0', actual: JSON.stringify(after3r),
    })
    // 点条重开：strict 前置下先呈 ask_user 的审批 dialog，approve 后同槽推进到 ask 表单节
    await clickTestid(shell, 'chat-ask-bar')
    const reopen3r = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets >= 1 && (f.dialogSection === 1 || f.formSection === 1) ? f : null
    }, { timeoutMs: 10_000 })
    ev.assert('A: ③ 反序点条重开 FormSheet（strict 前置下先呈审批 dialog 节）', reopen3r?.dialogSection === 1, {
      channel: 'A', expected: 'dialogSection=1（或直接 formSection=1）', actual: JSON.stringify(reopen3r),
    })
    if (reopen3r?.dialogSection === 1) {
      await clickTestid(shell, 'form-sheet-dialog-option-Approve (once)')
      await clickTestid(shell, 'form-sheet-dialog-ok')
    }
    const form3r = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 30_000 })
    ev.assert('A: ③ 反序 approve 后 ask 表单节呈现（同槽推进）', form3r, {
      channel: 'A', expected: 'form-sheet-form-section 可见', actual: form3r ? '可见' : '30s 未现',
    })
    if (!form3r) {
      uncovered.push('③ 反序后半未驱动：表单未呈现')
      return { uncovered, gotchas }
    }
    await clickTestid(shell, 'form-sheet-option-Postgres')
    await clickTestid(shell, 'form-sheet-form-submit')
    await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.askBars === 0 && f.openSheets === 0 ? f : null
    }, { timeoutMs: 15_000 })
    recycleToggle(toggle3r)
    await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 }).catch(() => null)

    // ── ④ 仅权限挂起时不伪造会话归属 ──
    const toggle4 = fireToggle(PLUGIN_ID)
    await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 30_000 })
    await shell.page.keyboard.press('Escape')
    await pollFor(async () => (await shell.page.locator('[data-testid="sheet-content"]').count()) === 0, { timeoutMs: 10_000 })
    const back4 = await backToList(shell.page)
    // 行枚举取行根（testid 在行内 div[role=button] 上，li 无 testid；前缀选择器会误匹配
    // session-row-status 等子元素）。归属语义按 design G11 / A73 宿主裁决：permission
    // pending 归属 = 活跃会话（activeSessionId），活跃行显「待回答」同帧跟随、其余行不显
    // （acceptance ④ 原字面写于归属裁决前，按 design 实现改写，偏差登记汇报）。
    const rows4 = back4
      ? await shell.page.evaluate(() => {
          const roots = [...document.querySelectorAll('div[role="button"][data-testid^="session-row-"]')]
          return roots.map((el) => ({
            id: el.getAttribute('data-testid'),
            status: el.querySelector('[data-testid="session-row-status"]')?.textContent ?? '',
          }))
        }).catch(() => null)
      : null
    const activeRow4 = Array.isArray(rows4) ? rows4.find((r) => r.id === `session-row-${sid}`) : null
    const others4 = Array.isArray(rows4) ? rows4.filter((r) => r.id !== `session-row-${sid}`) : null
    ev.assert('A: ④ 仅权限挂起时：活跃会话行显「待回答」（条与 pill 同帧跟随）∧ 其余行均不含（不伪造归属）', activeRow4?.status?.includes('待回答') === true && Array.isArray(others4) && others4.every((r) => !r.status?.includes('待回答')), {
      channel: 'A', expected: '活跃行含「待回答」∧ 其余行不含', actual: JSON.stringify(rows4 ?? { back4 }),
    })
    await clickTestid(shell, `session-row-${sid}`)
    const chat4 = await pollVisible(shell, 'chat-screen', { timeoutMs: 20_000 })
    const facts4 = chat4 ? await sheetFacts() : null
    ev.assert('A: ④ 聊天页待授权条在场（权限挂起的呈现位 = 当前打开会话）', facts4?.permBars === 1, {
      channel: 'A', expected: 'permBars=1', actual: JSON.stringify(facts4 ?? { chat4 }),
    })
    await clickTestid(shell, 'chat-permission-bar')
    await pollVisible(shell, 'permission-sheet-approve', { timeoutMs: 10_000 })
    await clickTestid(shell, 'permission-sheet-deny')
    await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.permBars === 0 ? f : null
    }, { timeoutMs: 15_000 })
    recycleToggle(toggle4)

    // ── ⑤ abort 失效链 ──
    since = protocol.events.length
    await protocol.send(sid, '失效链载体提问')
    await approveStrictDialog(shell, ev, '⑤')
    const form5 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 60_000 })
    const bar5 = form5 ? await pollVisible(shell, 'chat-ask-bar', { timeoutMs: 10_000 }) : false
    ev.assert('A: ⑤ ask 挂起态就位（Sheet 开 ∧ 条在）', form5 && bar5, {
      channel: 'A', expected: 'formSection=1 ∧ askBars=1', actual: `form=${form5} bar=${bar5}`,
    })
    await protocol.call('message.abort', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => null)
    const facts5 = await pollFor(async () => {
      const f = await sheetFacts()
      return f && f.openSheets === 0 && f.askBars === 0 && f.errorText?.includes('请求已失效') ? f : null
    }, { timeoutMs: 20_000 })
    ev.assert('A: ⑤ abort 后单读：Sheet 收层 ∧ 条消失 ∧ 错误条「请求已失效」', facts5 !== null, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=0 ∧ error 含「请求已失效」', actual: JSON.stringify(facts5),
    })
    const cleared5 = await pollFor(async () => {
      const reply = await protocol.call('extension.getPendingRequests', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 15_000 })
    ev.assert('B: ⑤ 失效链后挂起表清空', cleared5 === true, {
      channel: 'B', expected: '0', actual: cleared5 ? '0' : '15s 未清',
    })
    const back5 = await backToList(shell.page)
    const row5 = back5 ? await rowStatusOf(sid) : null
    ev.assert('A: ⑤ 列表页首读行不含「待回答」（同一 evaluate）', row5 !== null && !row5.statusText?.includes('待回答') && !row5.dotAria?.includes('待回答'), {
      channel: 'A', expected: 'status 与 aria 均不含「待回答」', actual: JSON.stringify(row5 ?? { back5 }),
    })

    // ── ⑥ 提交未送达（置于末段；断连窗口内 submit）──
    const reenter6 = await enterSession(shell, sid)
    if (!reenter6) {
      uncovered.push('⑥ 未驱动：S1 未能重新点入聊天页')
      return { uncovered, gotchas }
    }
    since = protocol.events.length
    await protocol.send(sid, '未送达载体提问')
    await approveStrictDialog(shell, ev, '⑥')
    const form6 = await pollVisible(shell, 'form-sheet-form-section', { timeoutMs: 60_000 })
    if (!form6) {
      uncovered.push('⑥ 未驱动：ask 表单未呈现')
      return { uncovered, gotchas }
    }
    await clickTestid(shell, 'form-sheet-option-Postgres')
    // 受控重启：ack 帧类型 = runtime.restart.ack（REMOTE_RESTART_ACK_FRAME_TYPE）——缺
    // replyType 会让 call 空等 30s 错过整个断连窗口
    await protocol.call('runtime.restart', {}, { replyType: 'runtime.restart.ack', timeoutMs: 15_000 }).catch(() => null)
    // 断连落点（现行产品 ADR-0190）：WS 关闭 → failed 终态 → ConnectScreen 全屏接管
    //（无自动重连，恢复 = 刷新重走验身链，ws-client.ts:502-504 / ConnectScreen.vue:72）。
    // acceptance ⑥ 的 banner 字面写于自动重连期，按现行实现锚 shell-failed-screen；
    // Sheet 族挂载段在路由 template 之外（App.vue 根级常驻）→ failed 屏上 Sheet 仍在。
    const failed6 = await pollVisible(shell, 'shell-failed-screen', { timeoutMs: 30_000 })
    const facts6 = failed6 ? await sheetFacts() : null
    const submitDisabled6 = facts6 ? await isSubmitDisabled(shell) : null
    ev.assert('A: ⑥ 断连落点：failed 屏接管（shell-failed-screen）∧ Sheet 保留（根级常驻不闪删）；submit disabled 如实记录（预期 false——「对账中」挂起态远程形态不可达 A81）', failed6 && facts6?.openSheets >= 1, {
      channel: 'A', expected: 'failed 屏 ∧ openSheets≥1（disabled 如实记录非断言）', actual: `failed=${failed6} facts=${JSON.stringify(facts6)} submitDisabled=${String(submitDisabled6)}`,
    })
    if (failed6) {
      await clickTestid(shell, 'form-sheet-form-submit', { timeoutMs: 10_000 }).catch(() => {})
      const err6 = await pollVisible(shell, 'form-sheet-respond-error', { timeoutMs: 15_000 })
      const facts6b = await sheetFacts()
      ev.assert('A: ⑥ 未送达不假成功：respond-error 错误行可见 ∧ Sheet 保留（WS 非 OPEN → respond false，无「已提交回答」通知）', err6 && facts6b?.openSheets >= 1, {
        channel: 'A', expected: 'errRow=1 ∧ Sheet 保留', actual: `err=${err6} facts=${JSON.stringify(facts6b)}`,
      })
      if (!err6) {
        uncovered.push('⑥ 提交错误行未现（点击时 WS 已到非 OPEN 但 respond 路径未置失败态？）——如实登记，不降级断言')
      }
    } else {
      uncovered.push('⑥ failed 屏未现（断连落点未达终态）——如实登记')
    }

    // ── ⑦ supervisor 重启后恢复收敛（现行恢复路径 = 刷新重走验身链）──
    const { createProtocol } = await import('../scripts/lib/protocol.mjs')
    const info = ctx.instance.info()
    // 等 supervisor 重新拉起（端口复用；单次立即重启）——新协议连接可建即运行时已就绪
    let proto2 = null
    const protoReady = await pollFor(async () => {
      try {
        proto2 = await createProtocol({ dataDir, runtimePort: info.runtimePort })
        return true
      } catch {
        return false
      }
    }, { timeoutMs: 60_000, intervalMs: 1_000 })
    ev.assert('B: ⑦ supervisor 重新拉起（新协议连接可建，端口复用）', protoReady === true && proto2 !== null, {
      channel: 'B', expected: 'createProtocol 成功', actual: protoReady ? `port=${info.runtimePort}` : '60s 未就绪',
    })
    if (!protoReady || !proto2) {
      uncovered.push('⑦ 未驱动：runtime 未在 60s 内重新就绪')
      return { uncovered, gotchas }
    }
    // 刷新重走验身链（产品恢复路径）：URL 含 token query，reload 后自动重连落列表
    await shell.page.reload()
    const reconnected7 = await pollVisible(shell, 'screen-sessions', { timeoutMs: 60_000 })
    ev.assert('A: ⑦ 刷新重走验身链落会话列表（壳恢复）', reconnected7, {
      channel: 'A', expected: 'screen-sessions 可见', actual: reconnected7 ? '在' : '60s 未现',
    })
    const cleared7 = await pollFor(async () => {
      const reply = await proto2.call('extension.getPendingRequests', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => null)
      return reply !== null && countPending(reply) === 0
    }, { timeoutMs: 20_000 })
    ev.assert('B: ⑦ 协议挂起表为空（新实例对账事实源）', cleared7 === true, {
      channel: 'B', expected: '0', actual: cleared7 ? '0' : '20s 未清',
    })
    // 无僵尸三件：Sheet（fresh boot 无槽位）/ 条（重进后分区空）/ pill（行状态不含「待回答」）
    const zombieSheet7 = await shell.page.evaluate(() => document.querySelectorAll('[data-testid="sheet-content"][data-state="open"]').length).catch(() => null)
    const reenter7 = await enterSession(shell, sid)
    const facts7 = reenter7 ? await sheetFacts() : null
    ev.assert('A: ⑦ 无僵尸 Sheet/条：fresh boot 无 open sheet ∧ 重进后条消失（新实例挂起表空）', zombieSheet7 === 0 && facts7?.openSheets === 0 && facts7?.askBars === 0, {
      channel: 'A', expected: 'openSheets=0 ∧ askBars=0', actual: `preReloadSheets=${String(zombieSheet7)} facts=${JSON.stringify(facts7 ?? { reenter7 })}`,
    })
    const stream7 = await shell.page.locator('[data-testid="mobile-message-stream"]').innerText().catch(() => '')
    ev.assert('A: ⑦ 流内无「已提交回答」（NFR-11：请求失效不产生假成功；历史重灌后仍在）', !stream7.includes('已提交回答'), {
      channel: 'A', expected: '流内无「已提交回答」', actual: stream7.includes('已提交回答') ? '出现假成功通知' : '干净',
    })
    const back7 = await backToList(shell.page)
    const row7 = back7 ? await rowStatusOf(sid) : null
    ev.assert('A: ⑦ 列表页首读行不含「待回答」', row7 !== null && !row7.statusText?.includes('待回答') && !row7.dotAria?.includes('待回答'), {
      channel: 'A', expected: '均不含「待回答」', actual: JSON.stringify(row7 ?? { back7 }),
    })
    proto2.close()
  } finally {
    if (shell.pageErrors.length > 0) ev.attach('t3b-page-errors', shell.pageErrors.join('\n---\n'))
    await closeShell(shell)
    ev.step({ step: 'mobile.browser.close', channel: 'C', exitCode: 0, stats: {} })
  }

  log('done')
  return { uncovered, gotchas }
}

// ── 局部小工具 ────────────────────────────────────────────────────────────

async function enterSession(shell, sid, timeoutMs = 30_000) {
  const rowReady = await pollFor(async () => (await shell.page.locator(`[data-testid="session-row-${sid}"]`).count()) > 0, { timeoutMs })
  if (!rowReady) return false
  return openSessionByRow(shell.page, sid)
}

async function pollVisible(shell, testid, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const visible = await shell.page
      .locator(`[data-testid="${testid}"]`)
      .first()
      .isVisible()
      .catch(() => false)
    if (visible) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function isVisible(shell, testid) {
  return shell.page
    .locator(`[data-testid="${testid}"]`)
    .first()
    .isVisible()
    .catch(() => false)
}

async function clickTestid(shell, testid, { timeoutMs = 15_000 } = {}) {
  await shell.page.locator(`[data-testid="${testid}"]`).first().click({ timeout: timeoutMs })
}

async function isSendEnabled(shell) {
  return shell.page
    .locator('[data-testid="mobile-composer-send"]')
    .first()
    .evaluate((el) => {
      const btn = el.matches('button') ? el : el.querySelector('button')
      return btn ? !btn.disabled : null
    })
    .catch(() => null)
}

async function isSubmitDisabled(shell) {
  return shell.page
    .locator('[data-testid="form-sheet-form-submit"]')
    .first()
    .evaluate((el) => {
      const btn = el.matches('button') ? el : el.querySelector('button')
      return btn ? btn.disabled : null
    })
    .catch(() => null)
}

/** Composer 起草（焦点注入 + 键盘输入——Sheet 遮罩在物理层遮挡 Composer，点击不可达；
 *  起草能力断言走焦点通道，等价用户行为且不破坏 modal 互斥）。 */
async function clickComposerAndType(shell, text) {
  await shell.page
    .locator('[data-testid="mobile-composer"] [contenteditable="true"]')
    .first()
    .evaluate((el) => {
      el.focus()
      // 清残留草稿（幂等：多次调用不叠加）
      el.textContent = ''
      el.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
  await shell.page.keyboard.type(text, { delay: 10 })
}

/** strict 模式 ask_user 前置审批 select dialog 的显式应答（未出现即跳过——幂等）。 */
async function approveStrictDialog(shell, ev, label) {
  const shown = await pollVisible(shell, 'form-sheet-dialog', { timeoutMs: 20_000 })
  ev.step({ step: `strict-dialog.${label}`, channel: 'C', exitCode: shown ? 0 : 1, stats: { shown } })
  if (!shown) return
  await clickTestid(shell, 'form-sheet-dialog-option-Approve (once)')
  await clickTestid(shell, 'form-sheet-dialog-ok')
}

function countPending(reply) {
  const requests = reply?.requests ?? reply?.pending ?? []
  return Array.isArray(requests) ? requests.length : 0
}
