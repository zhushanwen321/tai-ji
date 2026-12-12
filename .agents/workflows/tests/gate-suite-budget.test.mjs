// gate-suite-budget.test.mjs — pr-lifecycle gate-suite step 的耗时预算对账接线回归。
//
// 被测对象 = 单源 src/pr-lifecycle.shared.ts 里 gate-suite 段的原文（从「gate-suite 耗时预算
// 对账」辅助块起，到下一 phase 之前），整段切出、剥 TS 后在依赖全桩的环境里执行——不跑
// 完整 workflow（完整产物要到 gate-suite 须伪造 preflight / pr-submit 等全部前置步骤），
// 但被测代码与产物逐字同源，块作用域、轮次控制、修复任务书文案都是真实执行结果。
//
// 驱动方式：world.run 类依赖（runSh / runNode / existsViaNode / readJsonViaNode）与 agent
// 全部注入桩；每个用例断言 ① test-budget 终态读数 ② skippedSteps 披露 ③ 传给检查器的
// 参数 ④ 修复 agent 收到的任务书。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(WF, "src", "pr-lifecycle.shared.ts");

function loadTypescript() {
  try {
    return createRequire(import.meta.url)("typescript");
  } catch {
    return createRequire(import.meta.url)(join(homedir(), "Code", "zsw-skills", "node_modules", "typescript"));
  }
}

/** 从单源切出 gate-suite 段原文（辅助块 + step 本体）。 */
function extractGateSuiteSlice(source) {
  const start = source.indexOf("// ── gate-suite 耗时预算对账（复用本次 coverage 运行的 junit 与墙钟记录，不重跑测试）──");
  const end = source.indexOf('phase("条件评审修复循环");');
  assert.ok(start > 0, "单源缺 gate-suite 耗时预算对账辅助块（接线被移除或标记文案变了——同步本测试的切片锚点）");
  assert.ok(end > start, "单源缺 gate-suite 之后的 phase 边界（切片锚点失效）");
  return source.slice(start, end);
}

/** 依赖全桩的执行器：deps 见各用例；返回 { gates, skippedSteps, calls } 或抛错。 */
async function runGateSuite(deps) {
  const ts = loadTypescript();
  const slice = extractGateSuiteSlice(readFileSync(SHARED, "utf8"));
  const harnessTs = `
async function __harness(deps) {
  const { runSh, existsViaNode, runNode, readJsonViaNode, readCoverageJson, coverageFixContext, coveragePctOf, sharedSrcArgs, log, step, agent, dirtyWorktree, gates, skippedSteps, prReviewDir, base, baseHash, crFixBranch, porcelainPath } = deps;
  const shq = (s) => "'" + s.replace(/'/g, "'\\\\''") + "'";
  const tailLines = (text, n) => String(text || "").trimEnd().split("\\n").slice(-n).join("\\n");
  const READ_METRICS_SLIM = "slim";
  // 与单源 preamble 常量区对齐的切片注入（切片按标记提取不含声明区——常量漂移时
  // 与单源同步更新，值失配会让防放宽断言对不上真实门行为）
  const GROWTH_SNAPSHOT_REL = "scripts/test-growth-snapshot.json";
  const WRITE_FILE =
    "require('fs').mkdirSync(require('path').dirname(process.argv[1]),{recursive:true});require('fs').writeFileSync(process.argv[1],process.argv[2])";
${slice}
  return { gates, skippedSteps };
}
return __harness;
`;
  const js = ts.transpileModule(harnessTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const harness = new Function(js)();
  return harness(deps);
}

// ── test-growth 门桩应答组装（quality-gates --only test-growth --json 形态）──
const growthResponse = (status, detail, exitCode) => ({
  exitCode,
  stdout: JSON.stringify({ verdict: exitCode === 0 ? "pass" : "fail", gates: [{ name: "test-growth", status, detail }] }),
  stderr: "",
});
const GROWTH_PASS = growthResponse("PASS", "", 0);

const COVERAGE_JSON = {
  verdict: "pass",
  packages: { "packages/renderer": { status: "OK" } },
  timing: { total_wall_seconds: 78, packages: { "packages/renderer": { wall_seconds: 74 } } },
};
const METRICS_JSON = { verdict: "pass", fail: [], warn: [], timing: { total_wall_seconds: 11 } };

/** 组装一轮 gate-suite 的桩环境。gateExit / checker / growth / registry / gitLog 按用例注入。 */
function makeDeps({
  registryExists = true,
  coverageExit = 0,
  metricsExit = 0,
  checker,
  growth,
  growthScripts = true,
  gitLog,
  dirtyAfterAgent = "",
  coverageJson = COVERAGE_JSON,
  metricsJson = METRICS_JSON,
} = {}) {
  const calls = { checker: [], growth: [], agent: [], snapshotCommits: [], log: [] };
  let round = 0;
  return {
    calls,
    gates: { coverage: null, metrics: null, premerge: null, testBudget: null, testGrowth: null },
    skippedSteps: [],
    prReviewDir: "/tmp/prl-selftest-review",
    base: "main",
    baseHash: "basehash",
    crFixBranch: "feat-x",
    log: (line) => calls.log.push(line),
    step: async (_id, fn) => fn(),
    sharedSrcArgs: async () => [],
    coverageFixContext: async () => "coverage 上下文桩",
    coveragePctOf: () => null,
    readCoverageJson: async () => coverageJson,
    dirtyWorktree: async () => (calls.agent.length > 0 ? dirtyAfterAgent : ""),
    // 三个存在性探测：耗时预算登记 + test-growth 门脚本两件套
    existsViaNode: async (path) => {
      if (path === "scripts/test-budgets.json") return registryExists;
      if (path === "scripts/test-growth-gate.mjs" || path === "scripts/quality-gates.mjs") return growthScripts;
      return false;
    },
    readJsonViaNode: async (path) => (String(path).endsWith("metrics.json") ? metricsJson : null),
    // porcelain 行 → 路径（与单源 porcelainPath 同构的桩；防放宽工作区通道消费）
    porcelainPath: (line) => {
      let p = String(line).slice(3).trim().replace(/^"|"$/g, "");
      const arrow = p.indexOf(" -> ");
      if (arrow >= 0) p = p.slice(arrow + 4).trim().replace(/^"|"$/g, "");
      return p;
    },
    // 两道 gate：coverage-gate / metrics-gate 的包装命令（runGateCapped → bash -c 脚本）；
    // git 桩：rev-parse 供防放宽区间基线，log 供快照触及核查（gitLog 注入违规形态）
    runSh: async (cmd, args) => {
      if (cmd === "git") {
        const sub = String(args?.[0] ?? "");
        if (sub === "rev-parse") return { exitCode: 0, stdout: "fakeheadsha0000", stderr: "" };
        if (sub === "log") {
          calls.snapshotCommits.push(args);
          return gitLog ? gitLog(args) : { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const script = String(args?.[1] ?? "");
      if (script.includes("coverage-gate.py")) {
        round += 1;
        const exitCode = typeof coverageExit === "function" ? coverageExit(round) : coverageExit;
        return { exitCode, stdout: `coverage round ${round}`, stderr: "" };
      }
      if (script.includes("metrics-gate.py")) return { exitCode: metricsExit, stdout: "metrics ok", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "selftest-mock: 命令不可用" };
    },
    // node 调用（runNode）按目标路由：check-slow-tests → checker（既有断言通道）；
    // quality-gates（--only test-growth）→ growth 桩（缺省恒 PASS）
    runNode: async (args) => {
      const target = String(args?.[0] ?? "");
      if (target.endsWith("quality-gates.mjs")) {
        calls.growth.push(args);
        return growth ? growth(calls.growth.length) : GROWTH_PASS;
      }
      // 只把 check-slow-tests.mjs 记为 checker 调用：gate-suite 还会用 node -e 写绿锚产物
      //（gate-suite-result.json，2026-12-04 同 HEAD 复用），那不是耗时对账
      if (!target.endsWith("check-slow-tests.mjs")) return { exitCode: 0, stdout: "", stderr: "" };
      calls.checker.push(args);
      return checker ? checker(args, calls.checker.length) : { exitCode: 0, stdout: JSON.stringify({ verdict: "pass", lines: [] }), stderr: "" };
    },
    agent: (name, persona) => ({
      ask: async (prompt) => {
        calls.agent.push({ name, persona, prompt });
        return "fixed";
      },
    }),
  };
}

test("接线存在：单源 gate-suite 段含检查器调用、注册表常量与修复任务书约束", () => {
  const slice = extractGateSuiteSlice(readFileSync(SHARED, "utf8"));
  assert.match(slice, /const TEST_BUDGETS_REGISTRY = "scripts\/test-budgets\.json"/);
  assert.match(slice, /runNode\(\["scripts\/check-slow-tests\.mjs", "--budgets", \.\.\.argv\]\)/);
  assert.match(slice, /禁止抬高任何超时或预算数字/);
  assert.match(slice, /用例必须真实执行/);
  // test-growth 门接线（F1'）：quality-gates 定向消费 + needs-human 协议 + 放宽禁令 + 机械防放宽
  assert.match(slice, /runNode\(\["scripts\/quality-gates\.mjs", "--side", "pr-cr-fix", "--base", baseRef, "--only", "test-growth", "--json"\]\)/);
  assert.match(slice, /NEEDS_HUMAN_RE/);
  assert.match(slice, /禁止执行 test-growth 门的 --accept \/ --calibrate 参数/);
  assert.match(slice, /guardGrowthSnapshot\(beforeSha\)/);
  // 判定读结构字段 verdict，不在输出文本上搜证据（防回潮门禁同款约束）
  assert.doesNotMatch(slice, /stdout\.(includes|indexOf|match)\(/);
});

test("登记缺失 → 跳过对账：不调检查器，终态 test-budget=skip 且 skippedSteps 披露原因", async () => {
  const deps = makeDeps({ registryExists: false });
  const out = await runGateSuite(deps);
  assert.deepEqual(deps.calls.checker, []);
  assert.equal(out.gates.testBudget, "skip");
  assert.equal(out.skippedSteps.length, 1);
  assert.equal(out.skippedSteps[0].step, "gate-suite/test-budget");
  assert.match(out.skippedSteps[0].reason, /scripts\/test-budgets\.json 不存在：耗时预算未登记，跳过对账/);
  assert.match(deps.calls.log.join("\n"), /test-budget=skip/);
});

test("登记在位且预算内 → PASS：复用本次 coverage 的 junit 与 timing，参数按插桩口径组装，不派修复 agent", async () => {
  const deps = makeDeps({
    checker: () => ({ exitCode: 0, stdout: JSON.stringify({ verdict: "pass", lines: ["  PASS  packages/renderer  52.2s / 预算 78.3s"] }), stderr: "" }),
  });
  const out = await runGateSuite(deps);
  assert.equal(out.gates.testBudget, "pass");
  assert.equal(out.skippedSteps.length, 0);
  assert.equal(deps.calls.agent.length, 0);
  const argv = deps.calls.checker[0];
  assert.equal(argv[0], "scripts/check-slow-tests.mjs");
  assert.equal(argv[1], "--budgets");
  assert.equal(argv[2], "scripts/test-budgets.json");
  assert.deepEqual(argv.slice(3), [
    "--tier", "coverage", "--json",
    "--junit", "packages/renderer/test-results/vitest-junit.xml",
    "--gate", "coverage-gate", "--wall-seconds", "78", "--ran-package", "packages/renderer",
    "--gate", "metrics-gate", "--wall-seconds", "11",
  ]);
  assert.match(deps.calls.log.join("\n"), /test-budget=pass/);
});

test("超预算 → FAIL 进既有修复子循环：任务书带超限明细、junit 最慢清单与正面修法约束；修好后下一轮收敛", async () => {
  const deps = makeDeps({
    checker: (_args, n) => ({
      exitCode: n === 1 ? 1 : 0,
      stdout: JSON.stringify(n === 1
        ? {
            verdict: "fail",
            lines: ["  FAIL  packages/renderer  99s / 预算 78.3s（超出 26%；判定量 = junit 套件时间总和）"],
            packages: [{ key: "packages/renderer", status: "fail", top: { suites: [{ name: "src/a.test.ts", seconds: 9 }], cases: [{ classname: "src/a.test.ts", name: "case 1", seconds: 3 }] } }],
          }
        : { verdict: "pass", lines: [] }),
      stderr: "",
    }),
  });
  const out = await runGateSuite(deps);
  assert.equal(deps.calls.agent.length, 1, "失败轮派一次修复 agent，下一轮预算内即收敛");
  const prompt = deps.calls.agent[0].prompt;
  assert.match(prompt, /^\s*gate-suite 第 1 轮验证失败（增量覆盖率 \+ 结构度量两道 gate \+ 耗时预算门禁/m);
  assert.match(prompt, /耗时预算超限/);
  assert.match(prompt, /FAIL  packages\/renderer  99s \/ 预算 78\.3s/);
  assert.match(prompt, /最慢套件：src\/a\.test\.ts 9s/);
  assert.match(prompt, /最慢用例：src\/a\.test\.ts > case 1 3s/);
  assert.match(prompt, /1\. 让测试本身变快：mock 重组件子树/);
  assert.match(prompt, /2\. 禁止抬高任何超时或预算数字/);
  assert.match(prompt, /3\. 禁止删有效测试或放宽断言换速度；用例必须真实执行/);
  assert.equal(out.gates.testBudget, "pass");
  assert.match(deps.calls.log.join("\n"), /第 2 轮收敛/);
});

test("连续超预算 → 轮次耗尽抛错，错误里带末轮耗时预算明细（budget 跨轮作用域可用）", async () => {
  const deps = makeDeps({
    checker: () => ({ exitCode: 1, stdout: JSON.stringify({ verdict: "fail", lines: ["  FAIL  packages/renderer  99s / 预算 78.3s"] }), stderr: "" }),
  });
  await assert.rejects(runGateSuite(deps), (err) => {
    assert.match(err.message, /耗时预算门禁，末轮对账：\s*FAIL  packages\/renderer  99s \/ 预算 78\.3s/);
    assert.match(err.message, /经 3 轮修复仍未通过/);
    return true;
  });
  // 3 轮上限 = 2 个修复会话（既有预算语义不变）
  assert.equal(deps.calls.agent.length, 2);
});

test("coverage 测试红的那轮不对账（测试红的 junit 不代表真实耗时）：任务书不含耗时预算段；转绿后才对账", async () => {
  const deps = makeDeps({
    coverageExit: (round) => (round === 1 ? 1 : 0), // 首轮 coverage 红，修复后转绿
    checker: () => ({ exitCode: 1, stdout: JSON.stringify({ verdict: "fail", lines: ["  FAIL  x"] }), stderr: "" }),
  });
  await assert.rejects(runGateSuite(deps), (err) => {
    // 首轮（coverage 红）不调检查器；第二轮 coverage 绿才对账 → 检查器判 fail → 再派修复 → 第三轮仍 fail 耗尽
    assert.match(err.message, /耗时预算门禁，末轮对账：\s*FAIL  x/);
    return true;
  });
  assert.equal(deps.calls.agent.length, 2);
  assert.doesNotMatch(deps.calls.agent[0].prompt, /耗时预算超限/, "coverage 红的那轮任务书不含耗时预算段");
  assert.match(deps.calls.agent[1].prompt, /耗时预算超限/, "coverage 转绿后的那轮才带耗时预算段");
});

test("检查器工具错误（exit 2 / 输出不可解析）→ 抛错不重试，不进修复子循环", async () => {
  const toolError = makeDeps({ checker: () => ({ exitCode: 2, stdout: "", stderr: "耗时预算登记文件结构非法" }) });
  await assert.rejects(runGateSuite(toolError), /test-budgets 检查器工具错误（exit 2，不自动重试）/);
  assert.equal(toolError.calls.agent.length, 0);

  const garbage = makeDeps({ checker: () => ({ exitCode: 0, stdout: "not json", stderr: "" }) });
  await assert.rejects(runGateSuite(garbage), /test-budgets 检查器输出不可解析/);
  assert.equal(garbage.calls.agent.length, 0);
});

test("gate 产物缺 timing 节（旧版 gate 脚本）→ 无证据可对账，skip 并披露", async () => {
  const deps = makeDeps({
    coverageJson: { verdict: "pass", packages: {} },
    metricsJson: { verdict: "pass", fail: [], warn: [] },
  });
  const out = await runGateSuite(deps);
  assert.equal(deps.calls.checker.length, 0);
  assert.equal(out.gates.testBudget, "skip");
  assert.match(out.skippedSteps[0].reason, /缺 timing 节/);
});

// ══ test-growth 增长快照门接线（修补方案 v2 F1'/F5'.1；P0-1 标准通道接入）══

test("test-growth FAIL → 进既有修复子循环：任务书带门明细与放宽禁令，修复后复跑转 PASS 收敛", async () => {
  const deps = makeDeps({
    growth: (n) => (n === 1 ? growthResponse("FAIL", "[test-growth-gate] status=FAIL\npackages/renderer wallSeconds +1.2s 超 0.5s 棘轮", 1) : GROWTH_PASS),
  });
  const out = await runGateSuite(deps);
  assert.equal(deps.calls.agent.length, 1, "growth FAIL 轮派一次修复 agent，复跑转 PASS 收敛");
  const prompt = deps.calls.agent[0].prompt;
  assert.match(prompt, /增长快照门超限明细/);
  assert.match(prompt, /wallSeconds \+1\.2s 超 0\.5s 棘轮/);
  assert.match(prompt, /5\. 禁止执行 test-growth 门的 --accept \/ --calibrate 参数，禁止修改 scripts\/test-growth-snapshot\.json/);
  assert.equal(out.gates.testGrowth, "pass");
  assert.ok(deps.calls.snapshotCommits.length >= 1, "修复 agent 后执行快照触及核查（git log 区间）");
  assert.match(deps.calls.log.join("\n"), /test-growth=pass/);
});

test("test-growth needs-human → 短路交人工：不派修复 agent，错误含裁决与校准指引", async () => {
  const deps = makeDeps({
    growth: () => growthResponse("FAIL", "首见包 packages/newpkg 无基线\nneeds-human: 需人工裁决是否登记基线\n[test-growth-gate] status=FAIL", 1),
  });
  await assert.rejects(runGateSuite(deps), (err) => {
    assert.match(err.message, /test-growth 门 FAIL 且需人工裁决（needs-human）/);
    assert.match(err.message, /needs-human: 需人工裁决是否登记基线/);
    assert.match(err.message, /校准轮/);
    return true;
  });
  assert.equal(deps.calls.agent.length, 0, "needs-human 短路不烧 fixer 轮");
});

test("test-growth SKIP → 门未执行独立披露，不自动复跑（v3 已退役负载型 SKIP；ADR-0122 ⑦ 内核不建自动重试）：不当 PASS，不阻塞其余门放行", async () => {
  const deps = makeDeps({ growth: () => growthResponse("SKIP", "status=SKIP 快照未校准（machineClass=PENDING-CALIBRATION）", 0) });
  const out = await runGateSuite(deps);
  assert.equal(deps.calls.agent.length, 0);
  assert.equal(deps.calls.growth.length, 1, "SKIP = 静态前置不满足，复跑无语义收益——只调一次");
  assert.equal(out.gates.testGrowth, "skip（门未执行，已披露）");
  const skipEntry = out.skippedSteps.find((s) => s.step === "gate-suite/test-growth");
  assert.ok(skipEntry, "SKIP 应有 skippedSteps 独立披露");
  assert.match(skipEntry.reason, /门未执行，不当 PASS 处理/);
  assert.match(deps.calls.log.join("\n"), /test-growth=skip（门未执行，已披露）/);
});

test("test-growth 门脚本缺失（旧分支）→ 披露跳过，不调门脚本", async () => {
  const deps = makeDeps({ growthScripts: false });
  const out = await runGateSuite(deps);
  assert.equal(deps.calls.growth.length, 0);
  const skipEntry = out.skippedSteps.find((s) => s.step === "gate-suite/test-growth");
  assert.ok(skipEntry);
  assert.match(skipEntry.reason, /不存在（旧分支未含门脚本 commit）/);
  assert.equal(out.gates.testGrowth, "未执行（门脚本缺失，已披露）");
});

test("机械防放宽：修复提交触及快照（非校准 subject）→ workflow 失败", async () => {
  const deps = makeDeps({
    growth: (n) => (n === 1 ? growthResponse("FAIL", "wallSeconds 超限", 1) : GROWTH_PASS),
    gitLog: () => ({ exitCode: 0, stdout: "fix: gate-suite round 1\n", stderr: "" }),
  });
  await assert.rejects(runGateSuite(deps), (err) => {
    assert.match(err.message, /增长快照防放宽触发：修复 agent 的提交修改了 scripts\/test-growth-snapshot\.json/);
    assert.match(err.message, /违规提交 subject：fix: gate-suite round 1/);
    assert.match(err.message, /校准轮/);
    return true;
  });
});

test("机械防放宽：校准 subject（chore(test): calibrate growth snapshot）放行", async () => {
  const deps = makeDeps({
    growth: (n) => (n === 1 ? growthResponse("FAIL", "wallSeconds 超限", 1) : GROWTH_PASS),
    gitLog: () => ({ exitCode: 0, stdout: "chore(test): calibrate growth snapshot\n", stderr: "" }),
  });
  const out = await runGateSuite(deps);
  assert.equal(out.gates.testGrowth, "pass");
  assert.equal(deps.calls.agent.length, 1);
});

test("机械防放宽：修复 agent 留下未提交快照改动（工作区通道）→ workflow 失败", async () => {
  const deps = makeDeps({
    growth: (n) => (n === 1 ? growthResponse("FAIL", "wallSeconds 超限", 1) : GROWTH_PASS),
    dirtyAfterAgent: " M scripts/test-growth-snapshot.json",
  });
  await assert.rejects(runGateSuite(deps), (err) => {
    assert.match(err.message, /增长快照防放宽触发：修复 agent 在工作区留下了未提交的 scripts\/test-growth-snapshot\.json 改动/);
    return true;
  });
  assert.equal(deps.calls.agent.length, 1);
});
