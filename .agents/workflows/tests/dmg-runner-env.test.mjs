// dmg-runner-env.test.mjs — dev-merge-gates runner 环境态失败短路的回归。
//
// 被测对象 = 单源 src/dev-merge-gates.shared.ts 里 runner 环境态检测块的原文
//（RUNNER_ENV_FAIL_RES 特征正则 + runnerEnvFailGate / runnerEnvNeedsHumanError 两函数），
// 切出、剥 TS 后执行——与产物逐字同源（构建器从 src 拼接产物）。failGateRecords 等
// 上游小助手在切片外，测试内以同语义桩复刻（断言焦点 = 特征匹配与门名提取本身）。
//
// 接线断言：短路调用点必须位于 gate fixer 派发（dmg-gate-fix-r）之前——每轮 FAIL
// 判定后、fixer 发起前，含最后一轮（MAX_GATE_ROUNDS break 之前）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(WF, "src", "dev-merge-gates.shared.ts");

function loadTypescript() {
  try {
    return createRequire(import.meta.url)("typescript");
  } catch {
    return createRequire(import.meta.url)(join(homedir(), "Code", "zsw-skills", "node_modules", "typescript"));
  }
}

/** 从单源切出 runner 环境态检测块（特征正则 + 检测/短路文案两函数）。 */
function extractRunnerEnvSlice(source) {
  const start = source.indexOf("const RUNNER_ENV_FAIL_RES = [");
  const end = source.indexOf("/** HEAD sha（机械防放宽的区间基线");
  assert.ok(start > 0, "单源缺 runner 环境态特征正则（短路接线被移除——同步本测试的切片锚点）");
  assert.ok(end > start, "单源缺检测块结束锚点（headShaNow 注释漂移）");
  return source.slice(start, end);
}

/** 切片剥 TS 后执行，返回 { runnerEnvFailGate, runnerEnvNeedsHumanError }。 */
async function loadRunnerEnvFns() {
  const ts = loadTypescript();
  const slice = extractRunnerEnvSlice(readFileSync(SHARED, "utf8"));
  const js = ts.transpileModule(slice, { compilerOptions: { target: "es2022" } }).outputText;
  // 切片外上游助手：与 src 原实现同语义的桩复刻（原型见 shared.ts 终态收集面 / gates 辅助区）
  const tailLines = (text, n) => {
    const lines = String(text || "").trimEnd().split("\n");
    return lines.length <= n ? String(text || "").trimEnd() : lines.slice(-n).join("\n");
  };
  const nonEmptyStr = (x) => (typeof x === "string" && x.trim() !== "" ? x.trim() : "");
  const isRecord = (x) => typeof x === "object" && x !== null;
  const failGateRecords = (json) =>
    Array.isArray(json?.gates)
      ? json.gates.filter((g) => isRecord(g) && g.status === "FAIL")
      : [];
  const fn = new Function(
    "tailLines",
    "nonEmptyStr",
    "failGateRecords",
    `${js}\nreturn { runnerEnvFailGate, runnerEnvNeedsHumanError };`,
  );
  return fn(tailLines, nonEmptyStr, failGateRecords);
}

const FAIL_GATE = (detail) => ({ verdict: "fail", gates: [{ name: "test-suite:unit", status: "FAIL", detail }] });

test("结构接线：三特征正则 + 短路调用点先于 fixer 派发且含最后一轮", () => {
  const src = readFileSync(SHARED, "utf8");
  for (const marker of [
    "\\[unit\\] 挂死兜底触发：",
    "\\[unit\\] CPU 超预算：",
    "\\[unit\\] CPU 核算不可判定",
    "runnerEnvFailGate(lastJson)",
  ]) {
    assert.ok(src.includes(marker), `单源缺 runner 环境态接线：${marker}`);
  }
  const shortCircuit = src.indexOf("const envGate = runnerEnvFailGate(lastJson)");
  const fixerDispatch = src.indexOf("dmg-gate-fix-r${round}");
  assert.ok(shortCircuit > 0, "单源缺短路调用点");
  assert.ok(fixerDispatch > shortCircuit, "短路必须先于 gate fixer 派发（不烧 fixer 轮）");
  // 最后一轮覆盖：短路检查必须位于每轮 break 之前（循环内、break 语句之前）
  // gates step 内有三个 MAX_GATE_ROUNDS 循环（smoke / changeset / quality-gates，Cheap-First 序），
  // 定位 quality-gates 那一个：以 GATES_SCRIPT 全量调用为锚，而不是第一个 for
  const loopSlice = src.slice(src.lastIndexOf("for (let round = 1; round <= MAX_GATE_ROUNDS; round++)", src.indexOf('[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--json"]')), src.indexOf("// 机械防放宽基线：fixer 发起前锁 HEAD"));
  const breakAt = loopSlice.indexOf("if (round === MAX_GATE_ROUNDS) break;");
  const envAt = loopSlice.indexOf("const envGate = runnerEnvFailGate(lastJson)");
  assert.ok(breakAt > envAt && envAt > 0, "短路检查必须在 MAX_GATE_ROUNDS break 之前（最后一轮 FAIL 也短路）");
});

test("行为：CPU 超预算特征行命中，返回门名", async () => {
  const { runnerEnvFailGate } = await loadRunnerEnvFns();
  const gate = FAIL_GATE(
    "[unit] 全部包收尾\n[unit] CPU 核算 801.2s / 预算 707s（树 CPU = 锚点 505s × 余量 1.4，负载无关判定）→ fail\n[unit] CPU 超预算：性能门禁失败——修复方向 = 让测试更快/更少；调大 CPU_BUDGET_SECONDS 须用户裁决，不允许换绿灯",
  );
  assert.equal(runnerEnvFailGate(gate), "test-suite:unit");
});

test("行为：挂死兜底与撕裂态特征行命中", async () => {
  const { runnerEnvFailGate } = await loadRunnerEnvFns();
  assert.equal(
    runnerEnvFailGate(FAIL_GATE("[unit] 挂死兜底触发：墙钟 600.0s ≥ hang 600s，已杀掉全部子进程判失败（仅挂死兜底，与 CPU 性能判定无关）")),
    "test-suite:unit",
  );
  assert.equal(runnerEnvFailGate(FAIL_GATE("[unit] CPU 核算不可判定（有包被终止，报告缺失）/ 已收到部分 300.0s / 预算 707s")), "test-suite:unit");
});

test("行为：普通断言失败与 PASS 门不误报", async () => {
  const { runnerEnvFailGate } = await loadRunnerEnvFns();
  assert.equal(
    runnerEnvFailGate(FAIL_GATE("FAIL  src/composables/__tests__/useChat.test.ts > 发送消息 > 断言失败\nexpected 1 to be 2")),
    null,
  );
  assert.equal(runnerEnvFailGate({ verdict: "pass", gates: [{ name: "test-suite:unit", status: "PASS", detail: "[unit] CPU 超预算：" }] }), null);
  assert.equal(runnerEnvFailGate(FAIL_GATE("")), null);
  assert.equal(runnerEnvFailGate(null), null);
});

test("行为：短路文案含处置指引（重跑复现 / CPU 预算登记处）", async () => {
  const { runnerEnvNeedsHumanError } = await loadRunnerEnvFns();
  const err = runnerEnvNeedsHumanError("test-suite:unit", "[unit] CPU 超预算：性能门禁失败");
  assert.match(err.message, /runner 环境态/);
  assert.match(err.message, /test-suite:unit/);
  assert.match(err.message, /CPU_BUDGET_SECONDS/);
});
