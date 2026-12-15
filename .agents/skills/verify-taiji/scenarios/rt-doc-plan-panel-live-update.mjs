/**
 * rt-doc-plan-panel-live-update —— realtime-file-refresh P6（preview 枝，[D5 用户裁决回写]
 * 用户裁决 E 纳入）：doc tab 的 SKILL.md 与 plan tab 的 docs 正文在面板打开期间随外部改动就地更新。
 *
 * 驱动（acceptance.md P6，两段顺序执行——DrawerPanel 按 activeTab v-if 重建面板，非激活面板
 * 不在订阅态，E9 的「面板打开期间」语义按激活 tab 逐段验证）：
 * - doc 段：临时仓库 cwd 内项目级 skill（.taiji/skills/demo-skill/SKILL.md）→ composer '/demo-skill'
 *   浮层选中插 chip → 发送 → 用户气泡 skill badge 点击 → drawer doc tab（command-doc-content）；
 *   经 config.setSkillDirs 把仓库 skill 目录注册进 discovery（settings.skills 兜底源解析
 *   sourcePath——'/skill:' 虚拟命令的路径解析链，CommandDocPanel.command 首分支）。
 *   外部改写 SKILL.md → 正文就地更新（含新标记行），期间 command-doc-loading 不出现。
 * - plan 段：faux 编排 plan(action='enter') → bash 写产物 → plan(action='register-doc') →
 *   drawer plan tab（plan-docs-content）→ 外部改写 plan.md → 正文就地更新、plan-docs-loading 不出现。
 * - B 通道：file.read 请求带 ifNoneMatch、回执 etag 变化。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, watchWsFrames, waitFileChanged, writeFile,
  pickCommandFromPopover, clickSkillBadge, FRAME_WAIT_MS,
} from './lib/rt-lib.mjs'

const SKILL_V1 = [
  '---',
  'name: demo-skill',
  'description: rt p6 demo skill for live doc reload',
  '---',
  '',
  '# demo-skill doc',
  '',
  'doc-v1-marker alpha',
  'second doc line',
].join('\n')

function waitFileChangedSync(protocol, sid, predicate, since) {
  return protocol.waitFor(
    (e) => e.type === 'file:changed' && e.payload?.sessionId === sid && predicate(e.payload),
    { sessionId: sid, since, timeoutMs: FRAME_WAIT_MS },
  )
}

export const meta = {
  id: 'rt-doc-plan-panel-live-update',
  priority: 'P1',
  title: 'realtime-file-refresh P6：doc / plan 面板正文随外部改动就地更新（零 loading 不清空）',
  covers: ['workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 600,
  faux: {
    responses: [
      { text: 'doc chip sent', stopReason: 'stop' },
      { toolCalls: [{ name: 'plan', args: { action: 'enter', requirement: 'rt p6 docs realtime' } }], stopReason: 'toolUse' },
      { toolCalls: [{ name: 'bash', args: { command: "mkdir -p .tmp/plans/rt-p6-docs-realtime && printf '%b' '# rt p6 plan\\nplan-v1-marker bravo\\nplan second line\\n' > .tmp/plans/rt-p6-docs-realtime/plan.md" } }], stopReason: 'toolUse' },
      { toolCalls: [{ name: 'plan', args: { action: 'register-doc', fileName: 'plan.md' } }], stopReason: 'stop' },
    ],
  },
  provable: [
    'doc 段：外部改写 SKILL.md 后 command-doc-content 含新标记行；期间 command-doc-loading 不出现（A）',
    'plan 段：外部改写 plan.md 后 plan-docs-content 含新标记行；期间 plan-docs-loading 不出现（A）',
    'B 通道：两面 file.read 请求带 ifNoneMatch、回执 etag 变化且 notModified 非真（B）',
  ],
  notProvable: [
    '两 tab 同帧并发的面板行为（DrawerPanel 按 activeTab v-if 重建面板，非激活面板不在订阅态——「面板打开期间」按激活 tab 逐段验证）',
    'cwd 外文档（用户级 skill 目录）无事件由 F9 动作边沿补偿——本 case 的两份文档都在 cwd 内',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const skillRel = '.taiji/skills/demo-skill/SKILL.md'
  const repo = makeTempRepo('rt-p6', { files: { 'README.md': '# rt\n', [skillRel]: SKILL_V1 } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p6-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'p6.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    // 注册仓库 skill 目录进 discovery（settings.skills 的兜底解析源）；绝对路径按 project scope 原样保留
    await protocol.call('config.setSkillDirs', {
      dirs: [{ path: path.join(repo.cwd, '.taiji', 'skills'), enabled: true, scope: 'project' }],
    }, { timeoutMs: 30_000 })
    ev.step({ step: 'p6.setSkillDirs', channel: 'B', exitCode: 0, stats: { dir: path.join(repo.cwd, '.taiji', 'skills') } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)

    // ── doc 段：slash 浮层选 skill 插 chip → 发送 → 气泡 badge 打开 doc tab ──
    await pickCommandFromPopover(ui, '/demo-skill', 'demo-skill')
    const cur0 = protocol.events.length
    await ui.press('Enter')
    await protocol.waitTurnEnd(sid, { since: cur0, timeoutMs: 60_000 })
    await clickSkillBadge(ui, 'demo-skill')
    await ui.expectVisible('testid=command-doc-content', { timeoutMs: 30_000 })
    await ui.expectText('testid=command-doc-content', 'doc-v1-marker alpha', { timeoutMs: 10_000 })
    ev.assert('A: doc tab 打开且正文 = SKILL.md v1（command-doc-content 新 testid 在场）', true, { channel: 'A', expected: 'doc-v1-marker alpha', actual: '可见' })
    await ev.shot(page, 'p6-doc-before')

    const ws = await watchWsFrames(page)
    let wsCursor = ws.cursor()
    let evtCursor = protocol.events.length

    // 全程观测：重读期间任一 loading testid 进入 DOM 即置位（N-23 静默重读不得闪 loading）；
    // 给正文根节点打标记（节点身份保持 = 不重挂）
    await page.evaluate(() => {
      window.__rtLoadingSeen = false
      window.__rtLoadingObserver = new MutationObserver(() => {
        if (document.querySelector('[data-testid="command-doc-loading"], [data-testid="plan-docs-loading"]')) window.__rtLoadingSeen = true
      })
      window.__rtLoadingObserver.observe(document.body, { childList: true, subtree: true })
      const el = document.querySelector('[data-testid="command-doc-content"]')
      if (el) el.dataset.rtMark = 'p6-doc-node'
    })

    // 外部改写 SKILL.md（cwd 内 → watcher 事件）
    writeFile(repo.cwd, skillRel, SKILL_V1.replace('doc-v1-marker alpha', 'doc-v2-marker ALPHA-CHANGED'))
    ev.step({ step: 'p6.external-rewrite-skill', channel: 'C', exitCode: 0, stats: { onDisk: fs.readFileSync(path.join(repo.cwd, skillRel), 'utf8').includes('doc-v2-marker') } })
    await waitFileChangedSync(protocol, sid, (p) => p.changes?.some((c) => c.path === skillRel), evtCursor)

    await ui.expectText('testid=command-doc-content', 'doc-v2-marker ALPHA-CHANGED', { timeoutMs: 30_000 })
    ev.assert('A: doc 正文就地更新为新内容', true, { channel: 'A', expected: 'doc-v2-marker', actual: '可见' })
    const docLoadingSeen = await page.evaluate(() => window.__rtLoadingSeen === true)
    const docMarked = await page.evaluate(() => document.querySelector('[data-testid="command-doc-content"]')?.dataset?.rtMark === 'p6-doc-node')
    ev.assert('A: doc 重读期间 command-doc-loading 从未出现（MutationObserver 全程观测）、零失败态（N-23：静默路径不清空正文）',
      docLoadingSeen === false && (await page.locator('[data-testid="command-doc-loading"]').count()) === 0 && (await page.locator('[data-testid="command-doc-load-failed"]').count()) === 0,
      { channel: 'A', expected: 'observer=false / 0 / 0', actual: `observer=${String(docLoadingSeen)} / ${await page.locator('[data-testid="command-doc-loading"]').count()} / ${await page.locator('[data-testid="command-doc-load-failed"]').count()}` })
    ev.assert('A: doc tab 不重挂（command-doc-content 节点身份保持 + 恒 1）', docMarked && (await page.locator('[data-testid="command-doc-content"]').count()) === 1, {
      channel: 'A', expected: '标记仍在 / 1', actual: `${String(docMarked)} / ${await page.locator('[data-testid="command-doc-content"]').count()}`,
    })
    await ev.shot(page, 'p6-doc-after')

    // B（doc）：重读带 ifNoneMatch、回执 etag 变化
    // 路径形态归一：CommandDocPanel 的 skillPath 来自 settings.skills.sourcePath（绝对路径）
    const isSkillFrame = (f) => typeof f.payload?.path === 'string' && (f.payload.path === skillRel || f.payload.path.endsWith('/' + skillRel) || f.payload.path.endsWith('SKILL.md'))
    const skillSends = ws.since(wsCursor).sentFrames('file.read').filter(isSkillFrame)
    const skillRecvs = ws.since(wsCursor).receivedFrames('file.read:result').filter(isSkillFrame)
    ev.assert('B: doc 面重读带 ifNoneMatch、回执 etag 变化且 notModified 非真',
      skillSends.some((f) => typeof f.payload.ifNoneMatch === 'string' && f.payload.ifNoneMatch.length > 0) &&
      skillRecvs.some((f) => f.payload.notModified !== true && typeof f.payload.etag === 'string'),
      { channel: 'B', expected: 'ifNoneMatch 在场 + 新 etag', actual: `sends=${skillSends.length} recvs=${skillRecvs.length}` })

    // ── plan 段：faux 驱动 plan enter → bash 写产物 → register-doc ──
    const cur1 = protocol.events.length
    await ui.type('[data-testid="composer-box"] [role="textbox"]', 'drive plan docs for p6', { timeoutMs: 15_000 })
    await ui.press('Enter')
    await protocol.waitTurnEnd(sid, { since: cur1, timeoutMs: 120_000 })
    await ui.click('testid=drawer-tab-plan', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=plan-docs-content', { timeoutMs: 30_000 })
    await ui.expectText('testid=plan-docs-content', 'plan-v1-marker bravo', { timeoutMs: 10_000 })
    ev.assert('A: plan tab 打开且 docs 正文 = plan.md v1（register-doc 种入）', true, { channel: 'A', expected: 'plan-v1-marker bravo', actual: '可见' })
    await ev.shot(page, 'p6-plan-before')

    // 定位 plan 产物路径（slug 目录由 enter 派生；含 v1 标记的 plan.md 即目标）
    const plansRoot = path.join(repo.cwd, '.tmp', 'plans')
    const planCandidates = fs.readdirSync(plansRoot).map((d) => path.join(plansRoot, d, 'plan.md')).filter((p) => {
      try { return fs.readFileSync(p, 'utf8').includes('plan-v1-marker bravo') } catch { return false }
    })
    if (planCandidates.length !== 1) throw new Error(`plan.md 定位失败（${planCandidates.length} 个候选）: ${planCandidates.join(', ')}`)
    const planAbs = planCandidates[0]
    const planRel = path.relative(repo.cwd, planAbs)

    // 外部改写 plan.md（plan tab 激活中）：重置观测位（plan tab 初次加载允许 loading）+ 打节点标记
    await page.evaluate(() => {
      window.__rtLoadingSeen = false
      const el = document.querySelector('[data-testid="plan-docs-content"]')
      if (el) el.dataset.rtMark = 'p6-plan-node'
    })
    wsCursor = ws.cursor()
    evtCursor = protocol.events.length
    writeFile(repo.cwd, planRel, fs.readFileSync(planAbs, 'utf8').replace('plan-v1-marker bravo', 'plan-v2-marker BRAVO-CHANGED'))
    ev.step({ step: 'p6.external-rewrite-plan', channel: 'C', exitCode: 0, stats: { onDisk: fs.readFileSync(planAbs, 'utf8').includes('plan-v2-marker') } })
    await waitFileChangedSync(protocol, sid, (p) => p.changes?.some((c) => c.path === planRel), evtCursor)

    await ui.expectText('testid=plan-docs-content', 'plan-v2-marker BRAVO-CHANGED', { timeoutMs: 30_000 })
    ev.assert('A: plan 正文就地更新为新内容', true, { channel: 'A', expected: 'plan-v2-marker', actual: '可见' })
    const planLoadingSeen = await page.evaluate(() => window.__rtLoadingSeen === true)
    const planMarked = await page.evaluate(() => document.querySelector('[data-testid="plan-docs-content"]')?.dataset?.rtMark === 'p6-plan-node')
    ev.assert('A: plan 重读期间 plan-docs-loading 从未出现（MutationObserver 全程观测）、零失败态',
      planLoadingSeen === false && (await page.locator('[data-testid="plan-docs-loading"]').count()) === 0 && (await page.locator('[data-testid="plan-docs-error"]').count()) === 0,
      { channel: 'A', expected: 'observer=false / 0 / 0', actual: `observer=${String(planLoadingSeen)} / ${await page.locator('[data-testid="plan-docs-loading"]').count()} / ${await page.locator('[data-testid="plan-docs-error"]').count()}` })
    ev.assert('A: plan tab 不重挂（plan-docs-content 节点身份保持 + 恒 1）', planMarked && (await page.locator('[data-testid="plan-docs-content"]').count()) === 1, {
      channel: 'A', expected: '标记仍在 / 1', actual: `${String(planMarked)} / ${await page.locator('[data-testid="plan-docs-content"]').count()}`,
    })
    await ev.shot(page, 'p6-plan-after')

    // B（plan）：重读带 ifNoneMatch、回执 etag 变化
    const planSends = ws.since(wsCursor).sentFrames('file.read').filter((f) => typeof f.payload?.path === 'string' && f.payload.path.endsWith('plan.md'))
    const planRecvs = ws.since(wsCursor).receivedFrames('file.read:result').filter((f) => typeof f.payload?.path === 'string' && f.payload.path.endsWith('plan.md'))
    ev.assert('B: plan 面重读带 ifNoneMatch、回执 etag 变化且 notModified 非真',
      planSends.some((f) => typeof f.payload.ifNoneMatch === 'string' && f.payload.ifNoneMatch.length > 0) &&
      planRecvs.some((f) => f.payload.notModified !== true && typeof f.payload.etag === 'string'),
      { channel: 'B', expected: 'ifNoneMatch 在场 + 新 etag', actual: `sends=${planSends.length} recvs=${planRecvs.length}` })
    ev.step({ step: 'p6.ws-counts', channel: 'B', exitCode: 0, stats: { skillSends: skillSends.length, planSends: planSends.length } })
    await ws.stop()
  } finally {
    repo.cleanup()
  }
  log('p6: 全部断言通过')
  return { uncovered, gotchas }
}
