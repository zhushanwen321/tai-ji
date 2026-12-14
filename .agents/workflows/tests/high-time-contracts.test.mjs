// dev-merge-gates / pr-lifecycle 共享源的高耗时修复契约锁（P0-4 / G2-3 / Cheap-First）。
// 覆盖四类历史事故的复发形态：漏传 base 吃进整条集成分支（2h12m）、撞锁无间隔空转 5 次、
// test-growth SKIP 自动复跑（ADR-0122 ⑦）、changeset/smoke 廉价门排在 5–8m quality-gates 之后。
// 形态：对共享源做结构断言（顺序 / 参数 / 分支存在）+ 对可抽出的纯函数做行为断言。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(WF, "src");
const DMG = readFileSync(join(SRC, "dev-merge-gates.shared.ts"), "utf8");
const PRL = readFileSync(join(SRC, "pr-lifecycle.shared.ts"), "utf8");

test("base 必填：dev-merge-gates 入口校验层缺 base 即 fail-fast，不再静默回退 merge-base(github/main, HEAD)", () => {
  assert.match(DMG, /参数 base 必填且须为非空 ref 名/);
  // 运行期回退逻辑已删：gates 阶段不再出现 merge-base github/main HEAD 回退
  assert.doesNotMatch(DMG, /const mb = await runSh\("git", \["merge-base", "github\/main", "HEAD"\]\);\s*\n\s*base = mb\.exitCode === 0 \? mb\.stdout\.trim\(\) : "main";/);
  // 校验先于任何门调用
  assert.ok(DMG.indexOf("参数 base 必填") < DMG.indexOf('[GATES_SCRIPT, "--side", "dev-merge"'));
});

test("base 必填：pr-lifecycle 入口校验层缺 base 即 fail-fast（不按分支名推断目标，2026-09-26 裁决）", () => {
  assert.match(PRL, /参数 base 必填（目标 dev 分支名或 "main"）/);
  assert.doesNotMatch(PRL, /const base = baseRaw !== "" \? baseRaw : "main";/);
  assert.doesNotMatch(PRL, /base=main 为缺省值/);
  // 不按分支名决策：base 校验不读 crFixBranch / git branch
  const block = PRL.slice(PRL.indexOf("const baseRaw ="), PRL.indexOf("const base = baseRaw;"));
  assert.doesNotMatch(block, /crFixBranch|branch/);
});

test("锁冲突一次上报即止：lockYields 计数与无间隔重试循环已删，error.lockOwner 自报持锁方", () => {
  assert.doesNotMatch(DMG, /lockYields/);
  assert.match(DMG, /if \(err\?\.lockConflict === true\) \{/);
  assert.match(DMG, /error\.lockOwner/);
  assert.match(DMG, /不自动重试、不盲等/);
  // 上报分支紧接 throw，没有 continue 回到循环
  const i = DMG.indexOf("if (err?.lockConflict === true) {");
  const slice = DMG.slice(i, i + 1200);
  assert.ok(slice.indexOf("throw new Error(") > 0 && !/continue;/.test(slice.slice(0, slice.indexOf("throw new Error("))), "锁冲突分支必须 throw 而非 continue");
});

test("test-growth SKIP 不自动复跑（ADR-0122 ⑦）：dev-merge-gates 单次披露；pr-lifecycle judgeGrowthGate 直接返回首判", () => {
  // dev-merge：SKIP 分支内无 --only test-growth 复跑调用
  const skipBlock = DMG.slice(DMG.indexOf('if (rec.status === "SKIP") {'), DMG.indexOf("} else {", DMG.indexOf('if (rec.status === "SKIP") {')));
  assert.doesNotMatch(skipBlock, /runSh\("node", \[GATES_SCRIPT/);
  assert.match(skipBlock, /不自动复跑/);
  // pr-lifecycle：judgeGrowthGate 不再二次调用
  const j = PRL.slice(PRL.indexOf("async function judgeGrowthGate("), PRL.indexOf("}", PRL.indexOf("async function judgeGrowthGate(")));
  assert.equal((j.match(/runGrowthGateOnce\(/g) || []).length, 1, "judgeGrowthGate 只调一次 runGrowthGateOnce");
  assert.doesNotMatch(PRL, /复跑一次仍 SKIP/);
});

test("Cheap-First（gates step 内）：存在性检查 → pi-extension-smoke → changeset-check → quality-gates 重门", () => {
  const gatesStart = DMG.indexOf('await runStep("gates"');
  const gatesEnd = DMG.indexOf('phase("branch-review');
  const g = DMG.slice(gatesStart, gatesEnd);
  const at = {
    exists: g.indexOf("existsViaNode(GATES_SCRIPT)"),
    smoke: g.indexOf('[SMOKE_SCRIPT, "--json"]'),
    changeset: g.indexOf('[CHANGESET_SCRIPT, "--base", base, "--json"]'),
    // 定向复跑（P1-1 ②）接入后 quality-gates 调用为三元双分支形态：锚取全量分支的
    // 显式 --base --json 形态（timeoutMs 语义由 high-time-only-rerun.test 锁定）
    quality: g.indexOf('[GATES_SCRIPT, "--side", "dev-merge", "--base", base, "--json"]'),
  };
  for (const [k, v] of Object.entries(at)) assert.ok(v > 0, `gates step 缺 ${k} 调用`);
  assert.ok(at.exists < at.smoke, "存在性检查先于 smoke");
  assert.ok(at.smoke < at.changeset, "smoke（秒级）先于 changeset");
  assert.ok(at.changeset < at.quality, "changeset（亚秒）先于 quality-gates（5–8m）——廉价门前置");
});

test("changeset-check 显式透传 --base；exit 1（无效声明）进起草修复子循环而非当工具错误抛出", () => {
  assert.match(DMG, /\[CHANGESET_SCRIPT, "--base", base, "--json"\]/);
  assert.doesNotMatch(DMG, /\[CHANGESET_SCRIPT, "--json"\]/);
  assert.match(DMG, /cs\.exitCode === 1 && csStatus === "fail"/);
  // 漏修点获批修复形态（结构化 ask + 返回值消费，不再裸两字符串 agent）：带明确 persona 的
  // 独立 repairer（不复用 drafter，契约 drop|fixed ≠ draft|no-release）+ 结果校验写入
  // csDraftedFiles 后才 continue；非法结果给可操作错误
  assert.match(DMG, /const csInvalidRepairer = agent\(\s*"dmg-changeset-draft",\s*"[^"]{20,}",\s*\);\s*const repairReport = await csInvalidRepairer\.ask<ChangesetRepairReport>\(/);
  assert.match(DMG, /无效声明修复第 \$\{round\} 轮/);
  assert.match(DMG, /repairAction !== "drop" && repairAction !== "fixed"/);
  assert.match(DMG, /repairFiles\.length === 0/);
  assert.match(DMG, /if \(!csDraftedFiles\.includes\(f\)\) csDraftedFiles\.push\(f\);/);
  // 仅 exit 2 与其他非 0/1 码才抛工具错
  const block = DMG.slice(DMG.indexOf("const cs = await runSh"), DMG.indexOf("let csJson"));
  assert.match(block, /cs\.exitCode === 2/);
  assert.match(block, /cs\.exitCode !== 0 && cs\.exitCode !== 1/);
});

test("失败摘要按门保留行数：test-growth 1000 行（逐包 CPU 比对表不被截掉定位信息），其余 30 行", () => {
  const fn = DMG.slice(DMG.indexOf("function gatesFailSummary("), DMG.indexOf("// ── test-growth 门记录消费"));
  assert.match(fn, /DETAIL_MAX_LINES/);
  assert.match(fn, /"test-growth": 1000/);
  assert.match(fn, /\?\? 30/);
});

test("两平台产物与共享源一致（重建后）", () => {
  // 产物是拼接生成的单文件脚本；关键契约文案必须出现在 pi 产物里（zcode 产物由 build 测试覆盖）
  const pi = readFileSync(join(WF, "dev-merge-gates.js"), "utf8");
  for (const marker of ["参数 base 必填且须为非空 ref 名", "不自动重试、不盲等", '"test-growth": 1000', "[CHANGESET_SCRIPT, \"--base\", base, \"--json\"]"]) {
    assert.ok(pi.includes(marker), `pi 产物缺契约标记：${marker}（改源后须 node scripts/build-workflows.mjs）`);
  }
  const prlPi = readFileSync(join(WF, "pr-lifecycle.js"), "utf8");
  for (const marker of ['参数 base 必填（目标 dev 分支名或 "main"）']) {
    assert.ok(prlPi.includes(marker), `pr-lifecycle pi 产物缺契约标记：${marker}`);
  }
  assert.doesNotMatch(prlPi, /复跑一次仍 SKIP/);
});
