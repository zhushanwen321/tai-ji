#!/usr/bin/env node
// build-workflows.mjs — workspace 双平台 workflow 脚本构建器（单源拼接路线）
//
// 源（workflows/src/）：
//   <name>.shared.ts      单源公共体（TS、zcode 原生形态；字面 agent( 调用 + ask<T> 泛型
//                         ——zcode GUI 泳道的编译期静态分析依赖字面 agent( 调用点，禁止
//                         包函数遮蔽）
//   <name>.zcode.tpl.ts   zcode 壳（frontmatter + 平台钩子（obsNow/obsAppend）+ @@STITCH@@）
//   <name>.pi.tpl.js      pi 壳（@pi-meta + shim（args/wfAgent/world/files/report/artifact/
//                         obsNow/obsAppend）+ @@STITCH@@）
// 公共观测层（O 区单一构建输入，安装 symlink）：
//   ~/.agents/scripts/workflow-observability.shared.ts
//   （= zsw 仓 workflows/src/observability.shared.ts 的安装副本）。shared 正文含
//   initObservation 调用点即视为已接入观测：构建时把公共层全文拼在业务正文之前
//   （obsCtx 为 let，业务顶层赋值依赖声明在前）；缺失 = 构建失败（不允许静默退回
//   无观测产物）。观测层只此一份，业务 shared 与壳禁止拷贝其副本。
// 产物（生成物，禁止手工维护）：
//   workflows/<name>.dwf.ts                    zcode 版（CreateWorkflow path 发起）
//   workflows/<name>.js                        pi 版（workflow 工具 action=run + 绝对路径）
//   例外：pr-lifecycle 的 zcode 产物落 .agents/skills/pr-cr-fix/workflows/pr-lifecycle.dwf.ts
//   （既有调用路径，改动会中断 SKILL.md 引用与发起方习惯）
//
// pi 管线（zcode 产物 = 壳 + 观测层 + shared 原文，零转换；pi 产物 = 壳 + 观测层 +
// shared 原生翻译）：
//   [原生翻译] 构建期 AST 切轨（E11）：.ask<T>( 全形态展开为恒信封 agent(opts) 派发点
//   （persona 前置 + SCHEMA_BY_KEY 取表 + $CTX?.model 透传 + 失败回 { __invalidAsk }），
//   句柄解析按 AST 词法作用域树（互斥分支同名 const 合法；同块内 let 声明-赋值唯一
//   配对；第二个 constructor 写点/动态句柄/未登记 schemaKey 构建 fail-fast，不退回
//   运行时 shim）。branch(...) 调用原样透传（pi 沙箱第 8 形参承接）；产物零 .ask()/
//   zero registerAskSchemas/零 legacy shim（桥已随原生切轨删除，恢复唯一方式 = 修源重建）
//   ② .ask<T>( → .ask("T", ：泛型参数值化保留作为翻译后残留的防回潮网（正常产物零 .ask）
//   ③ typescript.transpileModule 剥 TS（interface/as/非空!/类型谓词/泛型函数）
//
// 用法：node .agents/workflows/scripts/build-workflows.mjs [--check]
//   默认构建全部产物；--check 校验产物与重生成结果一致（pre-commit / CI 防改源忘构建）
//   typescript 解析顺序：env WORKFLOW_BUILD_TYPESCRIPT → node 解析链 →
//   ~/Code/zsw-skills 的 node_modules（构建期工具依赖，经 os.homedir() 动态推导）。
//
// 观测契约（O 区三源同步锚，构建时核对）：
//   observability.shared.ts（单一观测层）/ 本文件 OBS_EVENT_FIELDS、OBS_STAGES、OBS_STEPS /
//   ~/.agents/scripts/workflow-observe.mjs（workflow 外步骤记录命令）。改事件字段或
//   阶段词表必须三处同步。

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const WF = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(WF, "src");
// pr-lifecycle 的 zcode 产物保持既有调用路径（.agents/skills/pr-cr-fix/workflows/）
const PRL_ZCODE_OUT = join(WF, "..", "skills", "pr-cr-fix", "workflows", "pr-lifecycle.dwf.ts");
const NAMES = ["dev-merge-gates", "pr-lifecycle", "wait-until", "merge"];
const OUTS = {
  "dev-merge-gates": { zcode: join(WF, "dev-merge-gates.dwf.ts"), pi: join(WF, "dev-merge-gates.js") },
  "pr-lifecycle": { zcode: PRL_ZCODE_OUT, pi: join(WF, "pr-lifecycle.js") },
  "wait-until": { zcode: join(WF, "wait-until.dwf.ts"), pi: join(WF, "wait-until.js") },
  merge: { zcode: join(WF, "merge.dwf.ts"), pi: join(WF, "merge.js") },
};
// 显式登记公共体无 agent( 调用点的 workflow：纯机器检查型（参数化条件轮询，零 subagent），
// GUI 泳道无 subagent 通道可显示，构建器「无 agent 调用点 = 切分错误」断言对其不适用。
// 新增无 agent workflow 须在此登记并附理由，不静默豁免。
const NO_AGENT = new Set(["wait-until"]);

// ── 原生翻译对账锚（机器只读；权威清单 = 任务仓 run/agent-writepoint-reconciliation-r3.md）──
// EXPECTED_NATIVE_DISPATCH = 每个 .ask() 展开一个独立 agent(opts) 派发点的获批总数
// （24 = dev 9 + pr 10 + merge 5；pr 的 +1 来自 L1590 repairAgent 双 .ask() 展开，
// dev 的 9 含 L1215 漏修点补齐；wait-until 恒 0 不进翻译）。数量漂移 = 业务派发面变化，
// 须同步更新对账清单后再改这里。
const EXPECTED_NATIVE_DISPATCH = { "dev-merge-gates": 9, "pr-lifecycle": 10, merge: 5, "wait-until": 0 };
// constructor 写点（两字符串 agent(n, p) 形态）获批总数（23 = dev 9 + pr 9 + merge 5）。
const EXPECTED_CONSTRUCTOR_SITES = { "dev-merge-gates": 9, "pr-lifecycle": 9, merge: 5, "wait-until": 0 };
// branch 直通 shim 唯一份登记（裁决 ②：双壳各一份 (label, fn) => fn() 直通实现）。
// zcode 引擎原生注入 branch，壳级 shim 为声明拓扑占位；pi 引擎宿主名单不含 branch
// （script-syntax.ts WORKER_IIFE_HOST_DECLARED_NAMES 对账镜像），pi 壳 shim 即
// 语义本体。[HISTORICAL] 旧注释称「pi 侧 = 沙箱第 8 形参产物零本地声明」——实测
// pi worker 注入物为 { agent, parallel, pipeline, phase, log, $ARGS, $WORKSPACE,
// $BUDGET }，无 branch，产物缺声明直接运行期 ReferenceError（2026-12-14 实证）。
// 获批迁 branch 声明的 shared 对应双壳在此登记。
const BRANCH_SHELL_SHIM = new Set(["dev-merge-gates"]);
export const BRANCH_SHIM_LITERAL = "const branch = (label: string, fn: () => Promise<void> | void): Promise<void> | void => fn();";
export const PI_BRANCH_SHIM_LITERAL = "const branch = (label, fn) => fn();";
export const PI_BRANCH_VAR_SHIM_LITERAL = 'var branch = typeof branch !== "undefined" && branch ? branch : (label, fn) => fn();';
export const PI_CTX_VAR_SHIM_LITERAL = 'var $CTX = typeof $CTX !== "undefined" && $CTX ? $CTX : { model: void 0, thinkingLevel: void 0 };';

// ── 原生翻译原语（api.md §3 构建期翻译契约；库消费 = B15 探针 import）──

/** 基元 typeKey（不取 schema，成功返回文本；失败同样回 { __invalidAsk }）。 */
export const PRIMITIVE_TYPE_KEYS = new Set(["string", "number", "boolean", "unknown", "any", "void"]);

/** 派发点机器对账字面（产物内每个翻译展开点恰好一次）。 */
export const NATIVE_DISPATCH_MARK = "await agent({";

// ── O 区安装位（经 homedir() 动态推导，产物内无本机路径）──
const OBS_LAYER_PATH = join(homedir(), ".agents", "scripts", "workflow-observability.shared.ts");
const OBS_CLI_PATH = join(homedir(), ".agents", "scripts", "workflow-observe.mjs");

// ── 观测契约（O 区）：三源同步锚──
const OBS_EVENT_FIELDS = ["execution_id", "task_id", "skill", "stage", "step", "round", "attempt", "event", "timestamp", "sample_type"];
// 观测归属词表（initObservation 前两实参；统计按 skill/stage 筛选，引擎名不进事件）：
// skill = 业务所属 skill 名；stage = 业务所属流程阶段名（gates+branch-review =
// dev-merge-gates 承载的 dev-merge 两个流程阶段的连接标识；pr-lifecycle = pr-cr-fix 的
// 全链阶段）
const OBS_SKILLS = new Set(["dev-merge", "pr-cr-fix", "merge"]);
const OBS_STAGES = new Set(["gates+branch-review", "pr-lifecycle", "release"]);
// step 词表 = 串行步骤名（execution = 执行级边界事件；round 为直发轮次边界，不占打开槽；
// fix 在 merge 中同样以直发事件使用——rescue 轮次边界，避免与 withStage 的打开槽嵌套）
const OBS_STEPS = new Set([
  "execution", "gates", "branch-review", "review", "aggregate", "fix", "round",
  "preflight", "static-gate", "pr-meta", "pr-submit", "constraints",
  "gate-suite", "cr-fix", "simplify", "final-gates",
  "init", "squash-check", "premerge", "prune-devlink", "pr-merge",
  "post-merge-ci", "version-check", "e2e-select", "bump-release", "npm-detect",
  "notes", "verify", "gitcode-sync", "cleanup",
]);

// typescript 从安装环境解析（env 覆盖 → node 解析链 → ~/Code/zsw-skills node_modules）
function loadTypescript() {
  if (process.env.WORKFLOW_BUILD_TYPESCRIPT) {
    try {
      return createRequire(import.meta.url)(process.env.WORKFLOW_BUILD_TYPESCRIPT);
    } catch {
      throw new Error(`WORKFLOW_BUILD_TYPESCRIPT 指向的 typescript 不可用：${process.env.WORKFLOW_BUILD_TYPESCRIPT}——修正该环境变量或删除后走默认解析链`);
    }
  }
  try {
    return createRequire(import.meta.url)("typescript");
  } catch {
    // fallthrough
  }
  const zswTs = join(homedir(), "Code", "zsw-skills", "node_modules", "typescript");
  try {
    return createRequire(import.meta.url)(zswTs);
  } catch {
    throw new Error(
      "typescript 不可用（构建期依赖）：node 解析链与 " + zswTs + " 均未命中。" +
      "恢复动作：cd ~/Code/zsw-skills && pnpm install（该仓 devDependencies 含 typescript），或设 WORKFLOW_BUILD_TYPESCRIPT=<typescript 入口绝对路径> 后重跑本脚本",
    );
  }
}
const ts = loadTypescript();

const STITCH = /^\s*@@STITCH@@\s*$/;

// ── 拼接：标记行替换为 shared 全文（保持标记行缩进） ──
function stitch(template, shared) {
  const out = [];
  let replaced = 0;
  for (const line of template.split("\n")) {
    if (STITCH.test(line)) {
      replaced++;
      const indent = line.match(/^\s*/)[0];
      out.push(shared.split("\n").map((l) => (l === "" ? "" : indent + l)).join("\n"));
    } else {
      out.push(line);
    }
  }
  if (replaced !== 1) throw new Error(`模板应有恰好 1 个 @@STITCH@@ 标记行，实际 ${replaced}`);
  return out.join("\n");
}

// ── AST 工具（ts 编译器 API）：agent 调用点计数 + ask 泛型值化 ──
// 两者共享 createSourceFile；从节点坐标出发，字符串/模板/注释里的形似文本天然不可见
//（旧 lexSegments 词法分段器对嵌套模板字面量（^{commit} 形态）分段错位，是 merge.js
// L1349 调用点漏改的根因——阶段 1b 删除）。

function parseSharedAst(src) {
  return ts.createSourceFile("shared.ts", src, ts.ScriptTarget.Latest, /* setParentNodes */ true);
}

/** 代码中 callee 为裸标识符 agent 的调用点数（含两字符串构造点与对象分支）。
 *  消费：① shared 零调用点断言（NO_AGENT 登记面）；② 观测层零调用点断言（观测层不派 agent）。 */
function countAgentCalls(src) {
  const sf = parseSharedAst(src);
  let count = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent") count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** constructor 写点数（两字符串 agent(n, p) 形态；对账锚 EXPECTED_CONSTRUCTOR_SITES）。 */
export function countConstructorSites(src) {
  const sf = parseSharedAst(src);
  let count = 0;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" &&
      node.arguments.length === 2 &&
      node.arguments.every((a) => ts.isStringLiteral(a) || ts.isTemplateExpression(a) || ts.isNoSubstitutionTemplateLiteral(a))
    ) count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** 从 pi 壳提取 SCHEMA_BY_KEY 登记键集（AST 属性名；壳无表 = 空集，wait-until 形态）。 */
export function extractSchemaKeys(piTpl) {
  const sf = parseSharedAst(piTpl);
  const keys = [];
  const visit = (node) => {
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === "SCHEMA_BY_KEY" && d.initializer !== undefined && ts.isObjectLiteralExpression(d.initializer)) {
          for (const p of d.initializer.properties) {
            if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) keys.push(p.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

// ── 原生 AST 翻译（E11；api.md §3 语义表的唯一实现）──
// 展开语义：h.ask<T>(prompt) → 局部 IIFE——
//   raw = await agent({ name, prompt: persona + "\n\n" + prompt, schema: SCHEMA_BY_KEY["T"], model: $CTX.model })
//   raw.ok === true → raw.value；否则 { __invalidAsk: "<code>: <message>" }
// persona 前置、model 透传（$CTX?.model = workflow2 沙箱 ctx 的 run 级模型 override，
// 未 override 时 undefined = agent() 引擎 fallback 链自动补齐主会话模型）、
// 每次独立派发（无 reuse）；基元类型/无泛型 ask 不带 schema。
// 句柄解析：AST 词法作用域树（互斥分支块/兄弟函数同名声明是不同绑定；同块内 let 无
// 初始化声明与唯一后续赋值配对）。任何静态不可判定形态 fail-fast，不退回运行时 shim。

/** ask 调用点定位（callee 属性名 === "ask"）。 */
function isAskCall(node) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ask";
}

/** agent(n, p) 两实参形态（字面名/persona 表达式均可，原样重发到派发点）。 */
function isAgentConstructorCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" && node.arguments.length === 2;
}

/** 词法作用域宿主节点（块级作用域引入点）。 */
function isScopeOwner(node) {
  return ts.isSourceFile(node) || ts.isBlock(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCaseClause(node);
}

function scopeOwnerOf(node) {
  let cur = node;
  while (cur !== undefined) {
    if (isScopeOwner(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

/**
 * 词法解析标识符到唯一定变量声明节点（沿作用域宿主链由内向外逐层查；同层多个同名声明
 * 返回 "ambiguous"）。只认 const/let VariableDeclaration；参数/函数名遮蔽形态解析不到
 * 变量声明即返回 undefined（调用方 fail-fast，不猜）。
 */
function ownerChainOf(node) {
  const chain = [];
  let cur = node;
  while (cur !== undefined) {
    const owner = scopeOwnerOf(cur);
    if (owner === undefined) break;
    chain.push(owner);
    cur = owner.parent;
  }
  return chain;
}

function resolveVariableDeclaration(sf, idNode) {
  const wanted = idNode.text;
  for (const owner of ownerChainOf(idNode)) {
    const hits = [];
    const visit = (node) => {
      if (node !== owner && isScopeOwner(node)) return; // 不跨作用域宿主下钻
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === wanted) {
        if (scopeOwnerOf(node.parent) === owner) hits.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(owner);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return "ambiguous";
  }
  return undefined;
}

/**
 * pi 原生翻译：ask 全形态 → 恒信封 agent(opts) 派发 + 句柄 constructor 语句消除。
 * @returns 翻译后源文（TS 语法兼容，后续 stripTs 剥类型）；形态不在契约内 throw。
 */
export function translateNativeAsk(src, schemaKeys, name, opts = {}) {
  const sf = parseSharedAst(src);
  const fail = (line, why) => {
    throw new Error(`${name}: 原生翻译 fail-fast（L${line + 1}）：${why}——修 shared 源后重建；不退回运行时 shim`);
  };
  const textOf = (node) => src.slice(node.getStart(sf), node.getEnd());

  const edits = [];
  const consumedBindings = new Map(); // declNode -> { handleName, ctorCall }

  const resolveSchemaFor = (typeText, line) => {
    if (typeText === undefined) return "";
    if (!/^[A-Za-z_$][\w$]*$/.test(typeText)) fail(line, `ask 类型参数复杂形态（${typeText.slice(0, 40)}）——仅支持标识符/关键字 typeKey`);
    if (PRIMITIVE_TYPE_KEYS.has(typeText)) return "";
    if (schemaKeys.includes(typeText)) return `, schema: SCHEMA_BY_KEY[${JSON.stringify(typeText)}]`;
    fail(line, `ask<${typeText}> 未登记 schemaKey（pi 壳 SCHEMA_BY_KEY 缺条目；非基元未注册不静默降级为散文）`);
  };

  const namePersonaOf = (ctorCall, line) => {
    if (!isAgentConstructorCall(ctorCall)) fail(line, `句柄 constructor 非 agent(n, p) 两字符串形态，无法静态翻译`);
    return { nameText: textOf(ctorCall.arguments[0]), personaText: textOf(ctorCall.arguments[1]) };
  };

  const visit = (node) => {
    if (isAskCall(node)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
      const receiver = node.expression.expression;
      let nameText;
      let personaText;
      if (ts.isIdentifier(receiver)) {
        const decl = resolveVariableDeclaration(sf, receiver);
        if (decl === undefined) fail(line, `ask 接收方 ${receiver.text} 解析不到词法绑定的 const/let 声明（动态句柄或参数遮蔽）`);
        if (decl === "ambiguous") fail(line, `ask 接收方 ${receiver.text} 同层作用域存在多个同名声明，绑定不唯一`);
        let entry = consumedBindings.get(decl);
        if (entry === undefined) {
          let ctorCall;
          if (decl.initializer !== undefined) {
            if (!isAgentConstructorCall(decl.initializer)) fail(line, `句柄 ${receiver.text} 初始化器非 agent(n, p) constructor 形态`);
            ctorCall = decl.initializer;
            // 初始化器已带 constructor：同绑定再出现赋值写点 = 第二 constructor，构建红
            const secondWrite = findAssignmentToBinding(decl);
            if (secondWrite !== undefined) fail(line, `句柄 ${receiver.text} 同一词法绑定存在第二个 constructor 写点（初始化器 + 赋值）`);
          } else {
            // let h: Agent; + 唯一后续 h = agent(...) 同块配对
            const assigns = collectAssignmentsToBinding(decl);
            if (assigns.length === 0) fail(line, `无初始化声明 ${receiver.text} 无同块赋值可配对（声明-赋值不能唯一配对）`);
            if (assigns.length > 1) fail(line, `无初始化声明 ${receiver.text} 存在 ${assigns.length} 个赋值写点，不能唯一配对`);
            const assign = assigns[0];
            if (!ts.isExpressionStatement(assign.parent)) fail(line, `声明-赋值写点宿主非独立语句（${receiver.text}）——形态契约外`);
            if (scopeOwnerOf(assign) !== scopeOwnerOf(decl.parent)) fail(line, `声明-赋值配对跨块（${receiver.text}）——仅支持同一块内配对`);
            ctorCall = assign.right;
            edits.push(removalEditOf(assign.parent)); // 赋值语句（ExpressionStatement）
          }
          entry = { handleName: receiver.text, ctorCall };
          consumedBindings.set(decl, entry);
          edits.push(removalEditOf(getDeclarationStatement(decl))); // constructor 声明语句
        }
        ({ nameText, personaText } = namePersonaOf(entry.ctorCall, line));
      } else if (isAgentConstructorCall(receiver)) {
        ({ nameText, personaText } = namePersonaOf(receiver, line)); // 直接链式 agent(n, p).ask(...)
      } else {
        fail(line, `ask 接收方既非词法句柄也非直接 agent(n, p) 链式调用，无法静态翻译`);
      }

      // typeKey 与实参形态：.ask<T>(prompt) / .ask(prompt) /（防回潮网）.ask("Key", prompt)
      let typeText;
      let schemaSnippet;
      let promptText;
      if (node.typeArguments !== undefined && node.typeArguments.length > 0) {
        if (node.typeArguments.length !== 1) fail(line, `ask 类型参数 > 1 个`);
        typeText = src.slice(node.typeArguments[0].getStart(sf), node.typeArguments[0].getEnd());
        if (node.arguments.length !== 1) fail(line, `带 typeKey 的 ask 实参必须恰为 1 个（prompt）`);
        promptText = textOf(node.arguments[0]);
      } else if (node.arguments.length === 2 && ts.isStringLiteral(node.arguments[0])) {
        typeText = node.arguments[0].text;
        promptText = textOf(node.arguments[1]);
      } else if (node.arguments.length === 1) {
        promptText = textOf(node.arguments[0]);
      } else {
        fail(line, `ask 实参形态不在契约内（${node.arguments.length} 参；支持 .ask<T>(prompt) / .ask(prompt) / .ask("Key", prompt)）`);
      }
      schemaSnippet = resolveSchemaFor(typeText, line);

      const replacement = `(async () => {\n  const __wfAskPromptArg = (${promptText});\n` +
        `  const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\\n") : __wfAskPromptArg;\n` +
        `  const __wfAskRaw = await agent({ name: ${nameText}, prompt: ${personaText} + "\\n\\n" + __wfAskPrompt + "\\n\\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。"${schemaSnippet}, model: $CTX.model });\n` +
        `  return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };\n})()`;
      edits.push({ start: node.getStart(sf), end: node.getEnd(), text: replacement });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // 句柄残余消费检查：除声明名/ask 接收方/赋值左值外的同名标识符中，凡词法解析到同一
  // 绑定的引用 = ask 之外的用法，消除 constructor 后会悬空——fail-fast，不做静默内联。
  // （同名标识符必须先解析再计数：短名 a 等在文件其他作用域的同名声明是不同绑定，不属本句柄。）
  for (const [decl, entry] of consumedBindings) {
    const declLine = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line;
    let leftover = 0;
    const sweep = (node) => {
      if (ts.isIdentifier(node) && node.text === entry.handleName) {
        const p = node.parent;
        const isDeclName = p !== undefined && ts.isVariableDeclaration(p) && p.name === node;
        const isAskReceiver = p !== undefined && ts.isPropertyAccessExpression(p) && p.expression === node;
        const isAssignLhs = p !== undefined && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === node;
        if (!isDeclName && !isAskReceiver && !isAssignLhs) {
          const resolved = resolveVariableDeclaration(sf, node);
          if (resolved === decl) leftover++;
        }
      }
      ts.forEachChild(node, sweep);
    };
    sweep(sf);
    if (leftover > 0) fail(declLine, `句柄 ${entry.handleName} 存在 ask 之外的消费点（${leftover} 处）——消除 constructor 后会悬空`);
  }

  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  // 翻译后自证：零 .ask 残留 + 零两字符串 agent 残留 + 派发点数对账
  const residualAsk = [];
  const sfOut = parseSharedAst(out);
  const sweep2 = (node) => {
    if (isAskCall(node)) residualAsk.push(sfOut.getLineAndCharacterOfPosition(node.getStart(sfOut)).line + 1);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" && node.arguments.length === 2) {
      residualAsk.push(`L${sfOut.getLineAndCharacterOfPosition(node.getStart(sfOut)).line + 1} 两字符串 agent 残留`);
    }
    ts.forEachChild(node, sweep2);
  };
  sweep2(sfOut);
  if (residualAsk.length > 0) throw new Error(`${name}: 翻译后仍有 ask/两字符串 agent 残留（${residualAsk.slice(0, 5).join("; ")}）——翻译器覆盖缺口，修翻译器而非产物`);
  const dispatchCount = out.split(NATIVE_DISPATCH_MARK).length - 1;
  const expectedDispatch = opts.expectedDispatch ?? EXPECTED_NATIVE_DISPATCH[name];
  if (dispatchCount !== expectedDispatch) {
    throw new Error(`${name}: 原生派发点数 ${dispatchCount} ≠ 获批对账值 ${expectedDispatch}（权威清单 run/agent-writepoint-reconciliation-r3.md；业务派发面变化须先同步清单；合成 fixture 经 opts.expectedDispatch 显式给定）`);
  }
  return out;
}

/** 句柄赋值写点收集（左值解析到同一声明节点的 h = ... 赋值）。 */
function collectAssignmentsToBinding(decl) {
  const handleName = decl.name.text;
  const hits = [];
  const sweep = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && node.left.text === handleName) {
      if (resolveVariableDeclarationChecked(node.left, decl)) hits.push(node);
    }
    ts.forEachChild(node, sweep);
  };
  sweep(decl.getSourceFile());
  return hits;
}

function findAssignmentToBinding(decl) {
  return collectAssignmentsToBinding(decl)[0];
}

/** 赋值左值是否解析到指定声明节点（消歧：同一名字的其他同名声明不算）。 */
function resolveVariableDeclarationChecked(idNode, decl) {
  const sf = idNode.getSourceFile();
  const resolved = resolveVariableDeclaration(sf, idNode);
  return resolved === decl;
}

/** 变量声明所在的完整语句节点（VariableStatement）。 */
function getDeclarationStatement(decl) {
  let cur = decl;
  while (cur !== undefined && !ts.isVariableStatement(cur)) cur = cur.parent;
  if (cur === undefined) throw new Error("句柄声明不在 VariableStatement 内（形态契约破坏）");
  return cur;
}

/** 语句级删除编辑（吞分号与其后单个换行，避免删除后堆积空行）。 */
function removalEditOf(statement) {
  return { start: statement.getStart(), end: trimStatementEnd(statement), text: "" };
}

function trimStatementEnd(statement) {
  const src = statement.getSourceFile().getFullText();
  let end = statement.getEnd();
  if (src[end] === ";") end++;
  if (src[end] === "\n") end++;
  return end;
}

const skipWs = (src, i) => {
  while (i < src.length && /\s/.test(src[i])) i++;
  return i;
};

/**
 * pi 管线 ②：`.ask<T>(` → `.ask("T", `（泛型参数值化为 typeKey 字符串）。
 * 仅处理 callee 为 ask 属性访问且带单类型参数的调用点；多参/非标识符类型参数 fail-fast
 *（方言不收——静默透传会让 transpile 剥掉泛型后 ask 丢失 typeKey 实参，schema 静默失效）。
 */
function rewriteAskGenerics(src) {
  const sf = parseSharedAst(src);
  const edits = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.typeArguments !== undefined && node.typeArguments.length > 0) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "ask") {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        // 单类型参数且源文本为单标识符形态（含 string/number 等关键字——ask<string> 的
        // "string" 是合法 typeKey，注册表不命中即散文返回，与旧正则版语义一致）
        const typeName = node.typeArguments.length === 1
          ? src.slice(node.typeArguments[0].getStart(sf), node.typeArguments[0].getEnd())
          : "";
        if (!/^[A-Za-z_$][\w$]*$/.test(typeName)) {
          throw new Error(`.ask<...> 仅支持单个标识符/关键字类型参数（L${pos.line + 1}）——多参/复杂类型形态请改为显式字符串 typeKey`);
        }
        // AST 不直接暴露标点位置：从 callee 末尾按源文本定位 <T> 与 (（节点间只可能有空白）
        const lt = skipWs(src, callee.getEnd());
        if (src[lt] !== "<") {
          throw new Error(`ask 调用点源文本形态异常（callee 后缺 <，L${pos.line + 1}）`);
        }
        const gt = src.indexOf(">", lt);
        const paren = skipWs(src, gt + 1);
        if (gt < 0 || src[paren] !== "(") {
          throw new Error(`ask 泛型区间扫描失败（缺 > 或 (，L${pos.line + 1}）`);
        }
        // 从后往前应用：插入在 paren+1（paren > gt ≥ lt，降序后先插入后删除，偏移不互相干扰）
        edits.push({ start: paren + 1, end: paren + 1, text: `"${typeName}", ` });
        edits.push({ start: lt, end: gt + 1, text: "" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

// ── pi 管线 ①：代码区 agent( → wfAgent(（词法安全，字符串/注释/正则内不动） ──
// ── pi 管线：产物语法闸（宿主预声明名对账）──
// 返回 null = 通过或跳过（skip 文案的三个分支：仓根定位失败 / 引擎源缺失 / 锚失配之前两
// 种——形态上「跳过检查」不得记 dirty，否则 .agents symlink 共享形态（cwd 为 workspace
// 根实体，非仓内）下构建必然假红；锚失配属真异常仍返回错误串）。
export function checkPiArtifactSyntax(name, piOut) {
  let root;
  try {
    root = execSync("git rev-parse --show-toplevel", { cwd: process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    console.error(`  ${name}: 构建闸无法定位仓根（cwd 非仓内，如 .agents symlink 形态）——pi 产物语法闸跳过，请在仓内 cwd 构建以启用该闸`);
    return null;
  }
  const syntaxSrcPath = join(root, "packages", "subagent-core", "src", "orchestration", "script-syntax.ts");
  let namesSrc;
  try {
    namesSrc = readFileSync(syntaxSrcPath, "utf8");
  } catch {
    console.error(`  ${name}: 构建闸无法读引擎保留名清单（${syntaxSrcPath}）——该分支未含 subagent-core，跳过检查`);
    return null;
  }
  const m = namesSrc.match(/WORKER_IIFE_HOST_DECLARED_NAMES = \[([\s\S]*?)\] as const/);
  if (!m) {
    return "构建闸锚失配：script-syntax.ts 的 WORKER_IIFE_HOST_DECLARED_NAMES 形态变了——同步本闸提取器（engine-sync）";
  }
  const names = [...m[1].matchAll(/"([\w$]+)"/g)].map((x) => x[1]);
  if (names.length === 0) {
    return "构建闸提取保留名为 0——提取器与引擎源形态失配（engine-sync）";
  }
  const hostDecls = names.map((n) => `const ${n} = null;`).join("\n");
  try {
    new Function(`(async () => {\n${hostDecls}\n${piOut} })();`);
    return null;
  } catch (err) {
    return `pi 产物语法闸红（顶层声明撞宿主预声明名或语法错，宿主名单 ${names.length} 名）：${err instanceof Error ? err.message : String(err)}`;
  }
}

// ── pi 管线 ②③：ask 泛型值化（AST）+ transpile 剥 TS ──
function stripTs(sharedTs) {
  const pre = rewriteAskGenerics(sharedTs);
  const { outputText, diagnostics } = ts.transpileModule(pre, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  const errs = (diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errs.length > 0) {
    throw new Error("TS 剥离诊断失败：" + errs.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")).join("; "));
  }
  return outputText;
}

// ── 产物恒定检查：本机绝对路径字面不得进产物（workspace 约定；os.homedir() 动态推导除外） ──
function assertNoLocalPath(product, rel) {
  const home = homedir();
  if (product.includes(home + "/")) {
    throw new Error(`${rel} 含本机绝对路径字面（${home}/...）——workspace 约定禁止；引用位置改用 ~/.agents/... 占位或运行时 os.homedir() 推导`);
  }
}

// ── 观测契约核对（构建期门禁）：stage/step 词表、事件字段（对照单一观测层）、execution
//    级边界与终态统一补记出口在场、两侧产物步骤调用点与 shared 一致、ID 安全规则与
//    workflow-observe.mjs 字面一致。未接入的 workflow 显式说明跳过（不静默漏检） ──
function checkObservationContract(name, shared, obsLayer, zcOut, piOut, obsCli, errors) {
  // 双实参提取（调用形态固定为两个字面量）：组 1 = skill、组 2 = stage
  const stageHits = [...shared.matchAll(/initObservation\("([^"]+)",\s*"([^"]+)"/g)];
  if (stageHits.length === 0) {
    console.log(`  观测契约：${name} 未接入观测（无 initObservation 调用点）——跳过观测维度（产物一致性检查照常）`);
    return;
  }
  const stageSet = new Set(stageHits.map((m) => m[2]));
  for (const m of stageHits) {
    if (!OBS_SKILLS.has(m[1])) errors.push(`${name}: 观测 skill「${m[1]}」不在词表（合法：${[...OBS_SKILLS].join("/")}）——skill=业务所属 skill 名，不是引擎/workflow 名`);
  }
  // 字面提取优先；字面为零且源内定义 STEP_IDS 字面数组（step wrapper 统一
  // withStage(id, ...) 变量透传形态）时回退解析该数组——观测步骤词表核对不空转
  const stepExtractor = (text) => {
    const literal = [...text.matchAll(/\b(?:obsBegin|withStage)\("([A-Za-z0-9-]+)"/g)].map((m) => m[1]);
    if (literal.length > 0) return literal.sort();
    const arr = text.match(/const STEP_IDS = \[([^\]]*)\]/);
    if (arr !== null) return [...arr[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((m) => m[1]).sort();
    return [];
  };
  const sharedSteps = stepExtractor(shared);
  for (const st of stageSet) {
    if (!OBS_STAGES.has(st)) errors.push(`${name}: 观测 stage「${st}」不在词表（合法：${[...OBS_STAGES].join("/")}）——新阶段先登记 OBS_STAGES`);
  }
  for (const s of sharedSteps) {
    if (!OBS_STEPS.has(s)) errors.push(`${name}: 观测 step「${s}」不在词表（合法：${[...OBS_STEPS].join("/")}）——新步骤名先登记 OBS_STEPS`);
  }
  if (!sharedSteps.includes("execution") && !/obsEmit\("execution"/.test(shared)) {
    errors.push(`${name}: 观测已接入但无 execution 级边界事件（obsEmit("execution", ...)）——每次执行的 JSONL 须有执行级 start/end`);
  }
  if (!/obsCloseExecution\(/.test(shared)) {
    errors.push(`${name}: 观测已接入但无终态统一补记出口（obsCloseExecution 调用点）——异常/终态离开时打开中的 step 与 execution 缺 end 配对`);
  }
  for (const f of OBS_EVENT_FIELDS) {
    if (!obsLayer.includes(f)) errors.push(`${name}: 观测事件契约缺字段 ${f}（三源同步：observability.shared.ts / build-workflows OBS_EVENT_FIELDS / workflow-observe.mjs）`);
  }
  // ID 安全规则一致（公共层 obsSafeId 与 CLI safeId 同一正则字面——漂移即两套语义）
  const idRule = (text) => (text.match(/\/\^[^\n/]*\{\d+,\d+\}\$\//) ?? [])[0];
  const sharedIdRule = idRule(obsLayer);
  const cliIdRule = idRule(obsCli);
  if (sharedIdRule !== cliIdRule) {
    errors.push(`观测 ID 安全规则漂移：observability.shared.ts 的 obsSafeId（${sharedIdRule || "未提取"}）≠ workflow-observe.mjs 的 safeId（${cliIdRule || "未提取"}）——两处须同一正则字面（路径穿越防线单一语义）`);
  }
  const zcSteps = stepExtractor(zcOut);
  const piSteps = stepExtractor(piOut);
  const sameSet = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  if (!sameSet(sharedSteps, zcSteps)) errors.push(`${name}: zcode 产物的观测步骤调用点（${zcSteps.join(",") || "无"}）与 shared（${sharedSteps.join(",") || "无"}）不一致`);
  if (!sameSet(sharedSteps, piSteps)) errors.push(`${name}: pi 产物的观测步骤调用点（${piSteps.join(",") || "无"}）与 shared（${sharedSteps.join(",") || "无"}）不一致——pi 改写/TS 剥离管线不应影响观测调用点`);
  if (errors.length === 0) {
    const skillSet = new Set(stageHits.map((m) => m[1]));
    console.log(`  观测契约：${name} skill=${[...skillSet].join("/")} stage=${[...stageSet].join("/")} steps=${sharedSteps.join("/")}（两侧调用点一致，字段齐全，ID 规则与 CLI 一致）`);
  }
}

const check = process.argv.includes("--check");
let dirty = 0;

async function runBuild() {
const obsLayer = (() => {
  try {
    return readFileSync(OBS_LAYER_PATH, "utf8");
  } catch {
    throw new Error(
      `公共观测层缺失：${OBS_LAYER_PATH}——观测层是单一构建输入，缺失时不得生成无观测产物。` +
      "恢复动作：确认 zsw 技能仓已安装（~/.agents/scripts/workflow-observability.shared.ts 为 zsw 仓 workflows/src/observability.shared.ts 的安装 symlink；ln -s <zsw 仓>/skills/self/dev-workflow/workflows/src/observability.shared.ts ~/.agents/scripts/workflow-observability.shared.ts）后重跑",
    );
  }
})();
const obsCli = (() => {
  try {
    return readFileSync(OBS_CLI_PATH, "utf8");
  } catch {
    throw new Error(
      `观测记录命令缺失：${OBS_CLI_PATH}——构建器核对 ID 安全规则与 CLI 的一致性依赖该文件。` +
      "恢复动作：ln -s <zsw 仓>/scripts/workflow-observe.mjs ~/.agents/scripts/workflow-observe.mjs 后重跑",
    );
  }
})();

for (const name of NAMES) {
  const sharedPath = join(SRC, `${name}.shared.ts`);
  const zcTplPath = join(SRC, `${name}.zcode.tpl.ts`);
  const piTplPath = join(SRC, `${name}.pi.tpl.js`);
  let shared, zcTpl, piTpl;
  try {
    shared = readFileSync(sharedPath, "utf8");
    zcTpl = readFileSync(zcTplPath, "utf8");
    piTpl = readFileSync(piTplPath, "utf8");
  } catch (e) {
    console.error(`✗ ${name}: 源缺失（${e.message.split("\n")[0]}）——三件套（shared/zcode.tpl/pi.tpl）必须齐备`);
    dirty++;
    continue;
  }

  // O 区观测层拼接：shared 正文含 initObservation 调用点 → 观测层全文前置
  const obsPatched = /initObservation\(/.test(shared);
  // 观测层常量注入（B-1 跨仓产物过期防线 + 观测层拼接契约；obsPatched 的 workflow 才注入）：
  //   OBS_LAYER_SHA256 = 观测层源内容 sha256——产物 setup 首步运行时现算安装位源文件
  //   hash 与之比对，不一致终止（观测层源已更新而产物未重建的守卫；报错与恢复动作在
  //   业务 shared 文案）；
  //   SKILL_VERSION = 观测层 obsEmit 消费的溯源常量（拼接契约：观测层只经构建器消费，
  //   产物缺该常量 = 观测启用即 ReferenceError）。zsw 侧构建器取所属技能 frontmatter
  //   version；taiji 侧 workflow 无版本次权威源，取 <workflow 名>-<shared 源 sha256
  //   前 8 位> 作产物溯源标记（确定性，源变则值变）。行内不放反引号/插值，pi 词法改写
  //   与 TS 剥离均按普通代码行透传
  const injectLines = obsPatched
    ? `const OBS_LAYER_SHA256 = "${createHash("sha256").update(obsLayer).digest("hex")}"; // 构建注入：公共观测层安装位源（~/.agents/scripts/workflow-observability.shared.ts）内容 sha256，setup 首步现算比对\n` +
      `const SKILL_VERSION = "${name}-${createHash("sha256").update(shared).digest("hex").slice(0, 8)}"; // 构建注入：观测层 skill_version 溯源常量（taiji 无 frontmatter 版本源，取 shared 源 hash 前 8 位）\n`
    : "";
  const sharedFull = obsPatched ? `${obsLayer}\n${injectLines}${shared}` : shared;

  const agentCalls = countAgentCalls(shared);
  if (agentCalls === 0 && !NO_AGENT.has(name)) {
    throw new Error(`${name}: 公共体未发现 agent( 调用点——切分错误或调用点被遮蔽（纯机器检查型 workflow 须在 NO_AGENT 显式登记）`);
  }
  const agentCallsFull = countAgentCalls(sharedFull);
  if (agentCallsFull !== agentCalls) {
    throw new Error(`${name}: 观测层中出现 agent( 调用点（不应发生——观测层不派 agent）`);
  }
  // constructor 写点对账（两字符串 agent(n, p) 获批总数；漂移 = 业务派发面变化，
  // 权威清单 run/agent-writepoint-reconciliation-r3.md，23 = dev 9 + pr 9 + merge 5）
  const ctorCount = countConstructorSites(shared);
  if (ctorCount !== EXPECTED_CONSTRUCTOR_SITES[name]) {
    throw new Error(`${name}: constructor 写点数 ${ctorCount} ≠ 获批对账值 ${EXPECTED_CONSTRUCTOR_SITES[name]}（权威清单 run/agent-writepoint-reconciliation-r3.md）`);
  }
  // 构建期原生 AST 翻译（E11）：ask 全形态 → 恒信封 agent(opts) 派发；句柄按 AST 词法
  // 作用域树解析；静态不可判定 fail-fast；派发点数对账在翻译器内逐名强制
  const piNative = translateNativeAsk(sharedFull, extractSchemaKeys(piTpl), name);
  const piShared = stripTs(piNative);
  const zcOut = stitch(zcTpl, sharedFull);
  const piOut = stitch(piTpl, piShared);

  // branch 双壳对账（裁决 ② → workflow2 终态修订 → 2026-12-16 双引擎兼容修订）：
  // zcode 引擎不注入 branch，zcode 壳自带直通 shim（BRANCH_SHELL_SHIM 登记面）；
  // pi 侧两代引擎注入面分叉：新 workflow2 沙箱形参注入 branch（顶层 const/let shim 撞
  // 保留名 SyntaxError，B15），旧沙箱无注入（无声明运行期 ReferenceError，2026-12-16
  // 实证 TaiJi 捆绑旧版 pi-subagent-workflow 跑 dev-merge-gates 报 branch is not
  // defined）——pi 壳统一发 var 兼容形态（var 重声明形参合法 + typeof 探测落 shim），
  // 旧 const 形态恒禁。
  const shimCount = zcOut.split(BRANCH_SHIM_LITERAL).length - 1;
  const shimWant = BRANCH_SHELL_SHIM.has(name) ? 1 : 0;
  if (shimCount !== shimWant) {
    throw new Error(`${name}: zcode 壳 branch 直通 shim 份数 ${shimCount} ≠ 登记值 ${shimWant}（BRANCH_SHELL_SHIM 登记面；双壳各只有一份直通实现）`);
  }
  {
    // pi 产物 branch shim 双形态对账（2026-12-16 修订）：
    // - 旧 const 直通形态（PI_BRANCH_SHIM_LITERAL）恒禁——新引擎同作用域重声明保留名 = SyntaxError（B15）
    // - 新 var 兼容形态（PI_BRANCH_VAR_SHIM_LITERAL）对登记 BRANCH_SHELL_SHIM 的名恒要求恰一份——
    //   var 重声明宿主形参合法（新引擎注入值保留），旧引擎无注入时 typeof 探测落 shim（两代同构）
    const piShimCount = piOut.split(PI_BRANCH_SHIM_LITERAL).length - 1;
    if (piShimCount !== 0) {
      throw new Error(`${name}: pi 产物旧 const branch shim 份数 ${piShimCount} ≠ 0（新引擎同作用域重声明保留名 SyntaxError；用 PI_BRANCH_VAR_SHIM_LITERAL 的 var 形态）`);
    }
    if (BRANCH_SHELL_SHIM.has(name)) {
      const piVarShimCount = piOut.split(PI_BRANCH_VAR_SHIM_LITERAL).length - 1;
      if (piVarShimCount !== 1) {
        throw new Error(`${name}: pi 产物 var branch 兼容 shim 份数 ${piVarShimCount} ≠ 1（双引擎兼容 shim 登记面；shared 用 branch() 的名必须带）`);
      }
    }
    {
      // $CTX 同款对账（全部 pi 产物恒一份）：ask 翻译在 model 位发 $CTX.model，旧沙箱无注入
      // 即 ReferenceError——var shim 对新引擎（注入保留）与旧引擎（落默认 undefined）同构。
      const piCtxShimCount = piOut.split(PI_CTX_VAR_SHIM_LITERAL).length - 1;
      if (piCtxShimCount !== 1) {
        throw new Error(`${name}: pi 产物 $CTX 兼容 shim 份数 ${piCtxShimCount} ≠ 1（全部 pi 产物恒一份；ask 翻译 model 位依赖）`);
      }
    }
  }

  // 构建期语法闸（pi 产物）：拼「宿主预声明假段 + 产物」过 new Function——产物顶层
  // 声明撞宿主名在写盘前红，不再等运行期（2026-11-30 前移；此前坏产物静默落盘）。
  // 保留名名单现读本 worktree 引擎源码（script-syntax.ts 清单是 builder 宿主段的对账
  // 镜像，单测互查保证同步）——零副本：引擎改名单本闸自动跟随。仓定位 = cwd 的 git
  // toplevel（多 worktree 各有全量源码）。注意宿主实际运行名单以运行中宿主版本为准，
  // 引擎升级后重启宿主前，运行期闸（script-syntax 派发期检查）仍守旧名单一侧。
  const piSyntaxErr = checkPiArtifactSyntax(name, piOut);
  if (piSyntaxErr) {
    console.error(`✗ ${name}: ${piSyntaxErr}`);
    dirty++;
    continue;
  }

  // 观测契约核对（构建期门禁）
  const obsErrors = [];
  checkObservationContract(name, shared, obsLayer, zcOut, piOut, obsCli, obsErrors);
  if (obsErrors.length > 0) {
    for (const e of obsErrors) console.error(`✗ ${e}`);
    dirty += obsErrors.length;
    continue;
  }

  const targets = [
    [OUTS[name].zcode, zcOut],
    [OUTS[name].pi, piOut],
  ];
  for (const [path, content] of targets) {
    const rel = path.startsWith(WF) ? path.slice(WF.length + 1) : path;
    assertNoLocalPath(content, rel);
    const existing = (() => { try { return readFileSync(path, "utf8"); } catch { return null; } })();
    if (existing === content) {
      console.log(`✓ ${rel}（一致）`);
    } else if (check) {
      console.error(`✗ ${rel} 与重生成结果不一致（产物过期）——恢复动作：node .agents/workflows/scripts/build-workflows.mjs`);
      dirty++;
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      console.log(`已生成 ${rel}`);
    }
  }
}

if (check && dirty > 0) {
  console.error(`\n${dirty} 个问题。恢复动作：node .agents/workflows/scripts/build-workflows.mjs`);
  process.exit(1);
}

// 文字匹配断言防回潮门禁（同 zsw-skills 仓同名脚本）：单源判定路径禁新增字面匹配，
// 保留区命中以基线登记（含归类标签）。构建与 --check 任一入口都跑
{
  const { spawnSync } = await import("node:child_process");
  const gate = spawnSync(process.execPath, [new URL("./check-no-text-assertion.mjs", import.meta.url).pathname], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  process.stdout.write(gate.stdout ?? "");
  if (gate.status !== 0) {
    process.stderr.write(gate.stderr ?? "");
    console.error("防回潮门禁未过（处置说明见上方输出）。");
    process.exit(1);
  }
}
}

// 库形态（B15 探针 import 翻译原语）不执行构建主流程；CLI 形态才跑。入口判定用
// realpath 对齐：.agents 是全 worktree 共享 symlink，argv[1] 可能以 symlink 词义路径
// 传入而 import.meta.url 是 realpath（Node ESM 默认解 symlink）——字面比较会吞掉仓内
// cwd 的合法 CLI 入口（语法闸因此静默不执行）。
const isCliEntry = (() => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isCliEntry) {
  await runBuild();
}
