// build.test.mjs — 构建管线确定性测试：生成一致性 / --check 幂等 / 公共观测层单一构建
// 输入（缺失 fail-fast）/ 改写完整性 / 产物语法（按真实执行形态 = async 包装）/
// 本机绝对路径零字面。构建一律在临时 HOME（装好观测层副本）下执行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir, homedir as realHomedir } from "node:os";
import { fileURLToPath } from "node:url";
import { installObsScripts } from "./helpers/obs-home.mjs";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = join(WF, "scripts", "build-workflows.mjs");
const PRODUCTS = {
  "dev-merge-gates": {
    zcode: join(WF, "dev-merge-gates.dwf.ts"),
    pi: join(WF, "dev-merge-gates.js"),
  },
  "pr-lifecycle": {
    zcode: join(WF, "..", "skills", "pr-cr-fix", "workflows", "pr-lifecycle.dwf.ts"),
    pi: join(WF, "pr-lifecycle.js"),
  },
  "wait-until": {
    zcode: join(WF, "wait-until.dwf.ts"),
    pi: join(WF, "wait-until.js"),
  },
  merge: {
    zcode: join(WF, "merge.dwf.ts"),
    pi: join(WF, "merge.js"),
  },
};

// 临时测试 HOME：装观测层与 CLI 副本（安装契约形态）；typescript 经 env 显式传递
//（临时 HOME 下构建器的 ~/Code/zsw-skills fallback 会 miss）
function makeTestHome() {
  const home = mkdtempSync(join(tmpdir(), "wf-build-home-"));
  installObsScripts(home);
  const tsPath = zswTsPath();
  return { home, env: { ...process.env, HOME: home, WORKFLOW_BUILD_TYPESCRIPT: tsPath } };
}

import { createRequire } from "node:module";
import { homedir } from "node:os";

function runBuild(args, env) {
  return execFileSync(process.execPath, [BUILD, ...args], { encoding: "utf8", cwd: WF, env });
}

// 构建期 typescript 入口（显式 zsw 仓路径——node 解析链向上可能命中无关副本，不可控；
// 用进程真实 HOME（homedir()，非测试注入的 env.HOME）推导）
const zswTsPath = () => join(realHomedir(), "Code", "zsw-skills", "node_modules", "typescript");

test("构建幂等：临时 HOME（含观测层副本）下连续生成稳定，--check 全绿", () => {
  const { env } = makeTestHome();
  try {
    const out1 = runBuild([], env);
    assert.match(out1, /已生成|（一致）/);
    assert.match(out1, /观测契约：dev-merge-gates/);
    assert.match(out1, /观测契约：pr-lifecycle/);
    runBuild([], env);
    const chk = runBuild(["--check"], env);
    assert.match(chk, /（一致）/);
    assert.doesNotMatch(chk, /过期|不一致/);
  } finally {
    // 恢复真实 HOME 视角的产物（构建内容与 HOME 无关——公共层来源内容一致）
    runBuild([], process.env);
  }
});

test("公共观测层缺失：构建 fail-fast 并给安装恢复动作（不允许静默退回无观测产物）", () => {
  const home = mkdtempSync(join(tmpdir(), "wf-build-nolayer-"));
  const tsPath = zswTsPath();
  const env = { ...process.env, HOME: home, WORKFLOW_BUILD_TYPESCRIPT: tsPath };
  try {
    const r = spawnSync(process.execPath, [BUILD], { encoding: "utf8", cwd: WF, env });
    assert.notEqual(r.status, 0, "公共层缺失时构建必须失败");
    const out = `${r.stderr}${r.stdout}`;
    assert.match(out, /公共观测层缺失/);
    assert.match(out, /恢复动作/);
    assert.match(out, /workflow-observability\.shared\.ts/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("四个产物全部存在且非空", () => {
  for (const name of Object.keys(PRODUCTS)) {
    for (const [, path] of Object.entries(PRODUCTS[name])) {
      const c = readFileSync(path, "utf8");
      assert.ok(c.length > 10_000, `${path} 应为完整产物（实际 ${c.length} 字节）`);
    }
  }
});

// frontmatter YAML 可解析形态断言（CreateWorkflow / workflow 工具发起时才解析，
// 构建与 vm 执行都不碰——wait-until 的 description 曾因含 {"type":...} 花括号被
// YAML 当流式映射解析而 invalid_yaml 崩溃，真实发起才暴露）。零依赖结构断言：
// zcode frontmatter（/* zcode-workflow */ 块）与 pi @pi-meta（/* @pi-meta */ 块）内
// 的 description 行值不得以 { 开头（流式映射起点）或含 : {" 紧凑映射嵌套形态。
test("frontmatter description 无流式映射形态（发起时 YAML 可解析）", () => {
  const blocks = (src) => {
    const out = [];
    const re = /\/\* (?:zcode-workflow|@pi-meta)\n([\s\S]*?)\*\//g;
    for (const m of src.matchAll(re)) out.push(m[1]);
    return out;
  };
  for (const name of Object.keys(PRODUCTS)) {
    for (const [, path] of Object.entries(PRODUCTS[name])) {
      const src = readFileSync(path, "utf8");
      for (const block of blocks(src)) {
        for (const line of block.split("\n")) {
          const m = /^(\s*(?:description|summary)\s*:\s*)(.*)$/.exec(line);
          if (!m) continue;
          const value = m[2];
          assert.ok(!value.startsWith("{"), `${path} frontmatter description 值以 { 开头（YAML 流式映射，invalid_yaml）：${line.trim().slice(0, 80)}`);
          assert.ok(!/:\s*\{"/.test(value), `${path} frontmatter description 含 : {" 紧凑映射嵌套（invalid_yaml）：${line.trim().slice(0, 80)}`);
        }
      }
    }
  }
});

test("--check 拦截产物篡改：改产物后 --check 失败，重建后恢复", () => {
  const { env } = makeTestHome();
  const p = PRODUCTS["dev-merge-gates"].pi;
  const orig = readFileSync(p, "utf8");
  try {
    writeFileSync(p, orig + "\n// selftest tamper\n");
    let failed = false;
    try {
      runBuild(["--check"], env);
    } catch {
      failed = true;
    }
    assert.equal(failed, true, "--check 应对产物篡改报非零");
  } finally {
    writeFileSync(p, orig);
  }
  runBuild(["--check"], env);
});

test("pi 产物原生签名完整性：shared 字面 agent( 调用点原样保留（引擎原生链式签名），wfAgent 适配层已退役", () => {
  for (const name of Object.keys(PRODUCTS)) {
    const pi = readFileSync(PRODUCTS[name].pi, "utf8");
    // 阶段 1b：壳 shim 与 shared 正文都不再有 wfAgent（引擎原生两字符串签名 + registerAskSchemas）
    assert.equal((pi.match(/(?<![\w.$])wfAgent\(/g) ?? []).length, 0, `${name} pi 产物不应再有 wfAgent(`);
    if (name === "wait-until") continue; // NO_AGENT 登记：零 agent workflow
    const agentCount = (pi.match(/(?<![\w.$])agent\(/g) ?? []).length;
    assert.ok(agentCount >= 3, `${name} pi 产物应含原生 agent( 调用点（实际 ${agentCount}）`);
    assert.match(pi, /registerAskSchemas\(SCHEMA_BY_KEY\);/, `${name} 壳顶层应注册 schema 表（引擎注册表注入单点）`);
    // 旧壳适配层的 callSpec 单发派发不应残留
    assert.equal((pi.match(/await agent\(callSpec\)/g) ?? []).length, 0, `${name} pi 产物不应残留壳 callSpec 派发形态`);
  }
});

test("pi 产物 ask 泛型值化（AST 改写②）：模板字面量代码区（^{commit} 形态）不受干扰，泛型全部值化，notes-draft 原生签名直呼", () => {
  const merge = readFileSync(PRODUCTS.merge.pi, "utf8");
  // V1-5：notes-draft 两字符串构造点原样保留——不再需要改写即正确（旧改写①的词法分段器
  // 对嵌套模板字面量 ^{commit} 分段错位，曾致本行漏改成裸 agent( 运行时 a.ask TypeError）
  assert.match(merge, /const a = agent\("notes-draft",/);
  // 泛型值化：代码区零 .ask< 残留（注释里的说明性文字除外）；NotesDraft/RescueReport 已值化
  const codeOnly = merge.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.equal((codeOnly.match(/\.ask</g) ?? []).length, 0, "merge.js 代码区不应残留未值化的 .ask<");
  assert.ok(merge.includes('.ask("NotesDraft", '), "NotesDraft 泛型应值化为 typeKey 实参");
  assert.ok(merge.includes('.ask("RescueReport", '), "RescueReport 泛型应值化为 typeKey 实参");
  // ^{commit} 模板字面量代码区完好（git rev-parse 的 tag 解析验证脚本）
  assert.ok(merge.includes("^{commit}"), "git rev-parse ^{commit} 模板字面量应原样保留");
});

test("两平台产物语法有效（按真实执行形态 = async 函数体包装后解析）", () => {
  const ts = createRequire(import.meta.url)(zswTsPath());
  const dir = mkdtempSync(join(tmpdir(), "wf-syntax-"));
  try {
    for (const name of Object.keys(PRODUCTS)) {
      for (const [platform, path] of Object.entries(PRODUCTS[name])) {
        let code = readFileSync(path, "utf8");
        if (platform === "zcode") {
          code = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
        }
        const wrapped = "async function __wrap__() {\n" + code + "\n}";
        const f = join(dir, `${name}-${platform}.mjs`);
        writeFileSync(f, wrapped);
        execFileSync(process.execPath, ["--check", f]);
      }
    }
  } finally {
    for (const f of ["dev-merge-gates-zcode", "dev-merge-gates-pi", "pr-lifecycle-zcode", "pr-lifecycle-pi"]) {
      try { rmSync(join(dir, `${f}.mjs`)); } catch { /* 已清理 */ }
    }
  }
});

test("产物不含本机绝对路径字面（workspace 约定）", () => {
  const home = process.env.HOME ?? "";
  for (const name of Object.keys(PRODUCTS)) {
    for (const [, path] of Object.entries(PRODUCTS[name])) {
      const c = readFileSync(path, "utf8");
      assert.ok(!c.includes(home + "/"), `${path} 不得含本机绝对路径字面`);
    }
  }
});

test("公共观测层以单一来源拼入两侧产物（obsCtx/obsBegin 定义在业务正文之前；壳不含观测层副本）", () => {
  // wait-until 是构建器显式登记的未接观测 workflow（零 agent 纯机器检查，无阶段归属），
  // 不含观测层，按登记例外（构建器 checkObservationContract 同款跳过语义）
  const OBS_EXEMPT = new Set(["wait-until"]);
  for (const name of Object.keys(PRODUCTS)) {
    if (OBS_EXEMPT.has(name)) continue;
    for (const [, path] of Object.entries(PRODUCTS[name])) {
      const c = readFileSync(path, "utf8");
      const initPos = c.indexOf("function initObservation");
      const ctxPos = c.indexOf("let obsCtx");
      const bizPos = c.indexOf('obsCtx = initObservation("');
      assert.ok(initPos > 0 && ctxPos >= 0, `${path} 应含拼入的公共观测层`);
      assert.ok(bizPos > ctxPos, `${path} 业务正文应在观测层之后（obsCtx let 声明先于赋值）`);
    }
  }
});
