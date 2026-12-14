// 定向复跑契约锁（P1-1 ②）：两个 workflow 共享源的「门禁 FAIL → 修复 → 复跑」子循环
// 接入 gate-scope-map 定向复跑。锁定五条核心契约：
//   ① 两个共享源都调 gate-scope-map.mjs，且只在修复子循环内（round>1 分支）；
//   ② 首轮恒全量（quality-gates 调用不含 --only）；
//   ③ 回退形态（null / 解析失败 / 调用失败 / 空集 / 等于全量集）一律不传 --only；
//   ④ 传 --only 时同一调用仍显式含 --base；
//   ⑤ gate-scope-map 的 --failed / --from-sha / --base 三参数全透传。
// 另锁口径披露（任务第 4 条）与判定语义不变（MAX_GATE_ROUNDS / timeoutMs / SKIP 单次）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const DMG = readFileSync(join(WF, "src", "dev-merge-gates.shared.ts"), "utf8");
const PRL = readFileSync(join(WF, "src", "pr-lifecycle.shared.ts"), "utf8");

test("① 两源都在修复子循环内调 gate-scope-map.mjs（DMG=gates step 轮循环 round>1 分支；PRL=gateFixLoop 函数体）", () => {
  // dev-merge-gates：调用点唯一，位于 runStep("gates") 区间内，且带 round===1 / else 守卫
  const dmgCall = DMG.indexOf("await resolveOnlyScope(failGroups, fixFromSha, base)");
  assert.ok(dmgCall > 0, "dev-merge-gates 缺 resolveOnlyScope 复跑决策调用");
  const gatesStart = DMG.indexOf('await runStep("gates"');
  const gatesEnd = DMG.indexOf('phase("branch-review');
  assert.ok(gatesStart > 0 && gatesEnd > gatesStart, "gates step 区间锚失效");
  assert.ok(dmgCall > gatesStart && dmgCall < gatesEnd, "resolveOnlyScope 调用必须只在 gates 修复子循环内");
  assert.equal((DMG.match(/await resolveOnlyScope\(/g) || []).length, 1, "resolveOnlyScope 只许一个调用点（轮循环内）");
  const dmgGuard = DMG.slice(dmgCall - 300, dmgCall);
  assert.match(dmgGuard, /if \(round === 1\) \{/);
  assert.match(dmgGuard, /\} else \{/);

  // pr-lifecycle：调用点唯一，位于 gateFixLoop 函数体内，且带 onlyScope + round > 1 守卫
  const prlCall = PRL.indexOf("await resolveGateOnlyScope(failGroups, fixFromSha, onlyScope.base)");
  assert.ok(prlCall > 0, "pr-lifecycle 缺 resolveGateOnlyScope 复跑决策调用");
  const prlFnStart = PRL.indexOf("async function gateFixLoop<");
  const prlFnEnd = PRL.indexOf("// ══ cr-fix 内联主体", prlFnStart);
  assert.ok(prlFnStart > 0 && prlFnEnd > prlFnStart, "gateFixLoop 函数体区间锚失效");
  assert.ok(prlCall > prlFnStart && prlCall < prlFnEnd, "resolveGateOnlyScope 调用必须只在 gateFixLoop 修复子循环函数体内");
  assert.equal((PRL.match(/await resolveGateOnlyScope\(/g) || []).length, 1, "resolveGateOnlyScope 只许一个调用点");
  const prlGuard = PRL.slice(prlCall - 200, prlCall);
  assert.match(prlGuard, /if \(onlyScope !== undefined && round > 1\) \{/);
});

test("② 首轮恒全量：round===1 置 rerunOnly=null；quality-gates 全量分支调用不含 --only", () => {
  const first = DMG.indexOf("if (round === 1) {\n          rerunOnly = null;");
  assert.ok(first > 0, "缺首轮 rerunOnly=null 恒全量分支");
  // 三元双分支：全量分支无 --only，--only 只出现在定向分支（两分支都显式含 --side/--base/--json）
  assert.match(
    DMG,
    /rerunOnly === null\n\s+\? \[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--json"\]\n\s+: \[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--only", rerunOnly\.join\(","\), "--json"\]/,
  );
  // 首轮分支与复跑决策分支相邻构成完整守卫
  const block = DMG.slice(first, DMG.indexOf("const last = await runSh("));
  assert.match(block, /const scope = await resolveOnlyScope\(failGroups, fixFromSha, base\);/);
});

test("③ 回退形态不传 --only：调用失败 / 解析失败 / 空集 / 等于全量集 → only=null（DMG 披露清单、PRL log 披露）", () => {
  const dmgFn = DMG.slice(DMG.indexOf("async function resolveOnlyScope("), DMG.indexOf("// ── test-growth 门记录消费"));
  assert.ok(dmgFn.length > 0, "resolveOnlyScope 函数体锚失效");
  assert.match(dmgFn, /if \(r\.exitCode !== 0\) return fallback/);
  assert.match(dmgFn, /!Array\.isArray\(onlyRaw\)\) return fallback/);
  assert.match(dmgFn, /if \(joined\.length === 0\)/);
  assert.match(dmgFn, /if \(joined === ALL_GROUPS_TEXT\) return \{ only: null/);
  assert.match(dmgFn, /disclosures\.push\(\{ item: "gates", reason: `gate-scope-map 定向复跑决策回退全量/);

  const prlFn = PRL.slice(PRL.indexOf("async function resolveGateOnlyScope("), PRL.indexOf("// ── gate 修复子循环"));
  assert.ok(prlFn.length > 0, "resolveGateOnlyScope 函数体锚失效");
  assert.match(prlFn, /if \(r\.exitCode !== 0\) return fallback/);
  assert.match(prlFn, /!Array\.isArray\(onlyRaw\)\) return fallback/);
  assert.match(prlFn, /if \(joined\.length === 0\)/);
  assert.match(prlFn, /if \(joined === ALL_GROUPS_TEXT\) return \{ only: null/);
  assert.match(prlFn, /log\(`\[gate-fix\] gate-scope-map 定向复跑决策回退全量/);
});

test("④⑤ --only 分支同调用仍含 --base；gate-scope-map 的 --failed/--from-sha/--base/--json 全透传", () => {
  // 定向分支完整形态（--base 在 --only 之前，同一调用）
  assert.match(DMG, /\[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--only", rerunOnly\.join\(","\), "--json"\]/);
  assert.match(DMG, /\["scripts\/gate-scope-map\.mjs", "--failed", failedGroups\.join\(","\), "--from-sha", fromSha, "--base", base, "--json"\]/);
  assert.match(PRL, /\[GATE_SCOPE_MAP_SCRIPT, "--failed", failedGroups\.join\(","\), "--from-sha", fromSha, "--base", base, "--json"\]/);
  // prl 裁剪消费侧：only 判 null 才走全量（coverage 恒跑不受 only 影响；metrics/test-growth
  // 只在 only===null 或集内执行）
  const fg = PRL.indexOf('"final-gates（coverage → metrics → test-growth → pr-pre-merge --test-result');
  const fgEnd = PRL.indexOf("void out;", fg);
  const seg = PRL.slice(fg, fgEnd);
  assert.match(seg, /const met = only === null \|\| only\.includes\("metrics"\)/);
  assert.match(seg, /growthScriptPresent && \(only === null \|\| only\.includes\("test-growth"\)\)/);
});

test("口径披露：DMG 历轮摘要、PRL fixer 任务书与轮次耗尽文案都注明本轮是定向复跑（--only）还是全量", () => {
  assert.match(DMG, /复跑口径：\$\{rerunScopeText\}/);
  const prlLoop = PRL.slice(PRL.indexOf("async function gateFixLoop<"), PRL.indexOf("// ══ cr-fix 内联主体"));
  assert.match(prlLoop, /复跑口径：\$\{scopeText\}/);
  assert.match(prlLoop, /末轮复跑口径：\$\{lastScopeText\}/);
});

test("判定语义不变：MAX_GATE_ROUNDS 仍 3、quality-gates timeoutMs 仍 1_800_000、test-growth SKIP 单次披露块仍无门复跑", () => {
  assert.match(DMG, /const MAX_GATE_ROUNDS = 3;/);
  assert.match(PRL, /const MAX_GATE_ROUNDS = 3;/);
  // timeoutMs 仍钉在 quality-gates 调用（内嵌三元形态，收在 runSh 调用行窗口内供
  // workflow-cli-base-contract 锁识别）
  assert.match(DMG, /const last = await runSh\(\n\s+"node",\n\s+rerunOnly === null\n\s+\? \[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--json"\]\n\s+: \[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--only", rerunOnly\.join\(","\), "--json"\],\n\s+\{ timeoutMs: 1_800_000 \},\n\s+\);/);
  const skipBlock = DMG.slice(
    DMG.indexOf('if (rec.status === "SKIP") {'),
    DMG.indexOf("} else {", DMG.indexOf('if (rec.status === "SKIP") {')),
  );
  assert.doesNotMatch(skipBlock, /runSh\("node", \[GATES_SCRIPT/);
});

test("fromSha = fixer 提交前 HEAD；FAIL 门组名采集在 envGate 短路之后（环境态失败不烧 fixer 轮的语义不变）", () => {
  const collectAt = DMG.indexOf("failGroups = failGroupsOfJson(lastJson);");
  const shaAt = DMG.indexOf("fixFromSha = beforeSha;");
  assert.ok(collectAt > 0 && shaAt > collectAt, "failGroups 采集与 fixFromSha 锚定缺失或顺序不对");
  const segBetween = DMG.slice(collectAt, shaAt);
  assert.match(segBetween, /const beforeSha = await headShaNow\(\);/);
  // 采集在 runnerEnvFailGate 检查之后
  const gatesStart = DMG.indexOf('await runStep("gates"');
  const loopSeg = DMG.slice(gatesStart, DMG.indexOf('phase("branch-review'));
  const envAt = loopSeg.indexOf("const envGate = runnerEnvFailGate(lastJson);");
  assert.ok(envAt > 0 && envAt < loopSeg.indexOf("failGroups = failGroupsOfJson(lastJson);"), "failGroups 采集必须在 runnerEnvFailGate 短路检查之后");
  // prl：failedGates 自 runGate 返回值采集
  assert.match(PRL, /last\.failedGates\.filter\(\(g\) => typeof g === "string"\)/);
});

test("prl 只有 final-gates 重门启用 onlyScope；static-gate / final-gates 静态门 / gate-suite 三处恒全量（不接入注释在案）", () => {
  const fg = PRL.indexOf('"final-gates（coverage → metrics → test-growth → pr-pre-merge --test-result');
  const fgEnd = PRL.indexOf("void out;", fg);
  assert.match(PRL.slice(fg, fgEnd), /\{ base \},/, "final-gates 重门调用须传 onlyScope: { base }");
  assert.equal(
    (PRL.match(/不接入定向复跑（P1-1 ②）/g) || []).length,
    3,
    "static-gate / final-gates 静态门 / gate-suite 三处都须留恒全量原因注释",
  );
});
