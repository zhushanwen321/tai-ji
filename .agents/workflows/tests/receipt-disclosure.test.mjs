// G2-2 门禁收据协议——workflow 共享源 + merge skill pre-merge-check 的接线契约锁。
// 锁五件事：
//   ① pr-lifecycle 的 workflow 层绿锚双轨已删（gateSuiteAnchorUsable / gate-suite-result
//      产物不再出现）：同 HEAD 复用职责归收据协议读侧（当前接了读侧的只有 quality-gates.mjs /
//      pr-pre-merge.sh；coverage・metrics 等门只写不读），workflow 层按「不复用、照跑」保守处理，注释在案；
//   ② pr-lifecycle 门输出中的收据提示行（receipt reused / receipt miss / 收据未写）经
//      receiptNoteLines 原样透传进披露文案（gate-suite 绿收敛 log + final-gates onPass
//      log），只透传不判定（判定权威 = exit code 与产物 JSON）；
//   ③ dev-merge-gates 解析 quality-gates --json 的 gates[].reused，按门名记末态并在
//      收敛时聚合成一行披露（复用 N 门），无 reused 命中零变化；
//   ④ merge skill pre-merge-check.sh 的 lint 步接收据读侧：check exit 0 → 复用跳过；
//      exit 1 → 照跑、通过后 write；exit 2 → 照跑并 stderr 一行；其余步骤不接；
//   ⑤ pr-cr-fix coverage-gate.py 的收据写入点均受 `not only` 守卫：--packages 探针窄跑
//      不写收据（窄结论的六要素与全量 run 全等，写了就会被窄结论顶替全量门）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const DMG = readFileSync(join(WF, "src", "dev-merge-gates.shared.ts"), "utf8");
const PRL = readFileSync(join(WF, "src", "pr-lifecycle.shared.ts"), "utf8");
const PREMERGE = readFileSync(join(WF, "..", "skills", "merge", "scripts", "pre-merge-check.sh"), "utf8");
const COVERAGE_PY = readFileSync(join(WF, "..", "skills", "pr-cr-fix", "scripts", "coverage-gate.py"), "utf8");

// final-gates step 区间（含重门 gateFixLoop 调用与 onPass 回调）
function finalGatesSegment() {
  const start = PRL.indexOf('"final-gates（coverage → metrics → test-growth → pr-pre-merge --test-result');
  const end = PRL.indexOf("void out;", start);
  assert.ok(start > 0 && end > start, "final-gates step 区间锚失效（gate 标题文案变了须同步本测试）");
  return PRL.slice(start, end);
}

test("① prl 绿锚双轨已删：源文本不再含 gateSuiteAnchorUsable / gate-suite-result / GATE_SUITE_RESULT", () => {
  assert.doesNotMatch(PRL, /gateSuiteAnchorUsable/);
  assert.doesNotMatch(PRL, /gate-suite-result/);
  assert.doesNotMatch(PRL, /GATE_SUITE_RESULT/);
});

test("① prl final-gates 按「不复用、照跑」保守处理：决策注释在案，锚读回复用分支不复活", () => {
  const seg = finalGatesSegment();
  assert.match(seg, /不复用、照跑/);
  assert.match(seg, /const cov = await runGateCapped\("coverage-final"/, "复用删除后 coverage 退回无条件的原路径实跑");
  assert.doesNotMatch(seg, /读数复用/);
});

test("② prl 收据行透传：receiptNoteLines 在案，gate-suite 绿收敛与 final-gates onPass 两处披露都接", () => {
  // 字面行过滤只服务披露组装（非判定路径——判定权威 = exit code 与产物 JSON）
  assert.match(PRL, /const RECEIPT_LINE_RE = \/receipt reused\|receipt miss\|收据未写\//);
  // 助手必须定义在 gate-suite 切片区内（gate-suite-budget 自测 harness 只注入切片内符号）
  const gsStart = PRL.indexOf("// ── gate-suite 耗时预算对账");
  const gsEnd = PRL.indexOf('phase("条件评审修复循环");');
  assert.ok(gsStart > 0 && gsEnd > gsStart, "gate-suite 切片锚失效");
  const gs = PRL.slice(gsStart, gsEnd);
  assert.match(gs, /const receiptNoteLines = /, "receiptNoteLines 必须定义在 gate-suite 切片区内");
  assert.match(gs, /receiptNoteLines\(cov\.stdout, cov\.stderr/, "gate-suite 绿收敛 log 须透传 coverage/metrics 输出中的收据行");
  const seg = finalGatesSegment();
  assert.match(seg, /receiptNoteLines\(res\.stdout, res\.stderr\)/, "final-gates onPass 须透传门输出中的收据行");
});

test("③ dmg 收据复用聚合：gates[].reused === true 按门名记末态，收敛时聚合成一行披露", () => {
  assert.match(DMG, /function noteGateReuse\(/);
  assert.match(DMG, /g\.reused === true/);
  // 每轮 parseGatesJson 之后紧跟一次末态记录（FAIL 轮也更新，「曾复用后实跑」不误报）
  const parseAt = DMG.indexOf("const lastJson = parseGatesJson(last.stdout);");
  const recAt = DMG.indexOf("noteGateReuse(lastJson, gatesReused);");
  assert.ok(parseAt > 0 && recAt > parseAt, "noteGateReuse 必须在每轮 parseGatesJson 之后调用");
  assert.equal((DMG.match(/noteGateReuse\(lastJson, gatesReused\)/g) || []).length, 1, "noteGateReuse 只许一个调用点（轮循环内）");
  // 收敛披露：聚合行并入全绿 log 与披露清单；无 reused 命中零变化（reuseLine 空串守卫）
  assert.match(DMG, /复用 \$\{reusedNames\.length\} 门（\$\{reusedNames\.join\("、"\)\}）/);
  assert.match(DMG, /if \(reuseLine !== ""\) disclosures\.push\(\{ item: "gates", reason: reuseLine \}\)/);
  assert.match(DMG, /log\(`\[gates\] quality-gates 全绿（base=\$\{base\}\）\$\{reuseLine === "" \? "" : `；\$\{reuseLine\}`\}`\)/);
});

test("④ pre-merge-check.sh lint 步接收据读侧：check→复用跳过；照跑通过后 write；exit 2 照跑并 stderr", () => {
  assert.match(PREMERGE, /node scripts\/gate-receipts\.mjs check --gate lint --mode full --json/);
  assert.match(PREMERGE, /node scripts\/gate-receipts\.mjs write --gate lint --mode full --json/);
  assert.match(PREMERGE, /↷ lint reused \(receipt\)/);
  // check 退出码三分支：0 复用 / 2 工具错误照跑 + stderr 一行 / 1 照跑（缺省分支，无额外文案）
  assert.match(PREMERGE, /lint_receipt_state=0 \|\| lint_receipt_state=\$\?/);
  assert.match(PREMERGE, /-eq 2.*\n.*收据读侧跳过，照跑 lint/, "exit 2 须 stderr 一行后照跑");
  // 其余步骤不接（typecheck/test 已走 quality-gates 自动复用；build 保留直跑）
  assert.doesNotMatch(PREMERGE, /check --gate build/);
  assert.equal((PREMERGE.match(/gate-receipts\.mjs check/g) || []).length, 1, "收据 check 只接 lint 一处");
});

test("⑤ coverage-gate.py 收据写入点均受 not only 守卫：--packages 探针窄跑不写收据", () => {
  const lines = COVERAGE_PY.split("\n");
  const sites = lines.flatMap((l, i) => /^\s*write_gate_receipt\(/.test(l) ? [i] : []);
  assert.ok(sites.length >= 2, `coverage 写入点应至少两处（无 src 改动 pass 分支 + main 收尾），实际 ${sites.length}`);
  for (const i of sites) {
    const guard = lines[i - 1].trim();
    assert.match(guard, /not only/, `写入点 L${i + 1} 的前一行须是 not only 守卫，实际："${guard}"`);
  }
});
