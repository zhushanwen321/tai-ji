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
// pi 管线（zcode 产物 = 壳 + 观测层 + shared 原文，零转换）：
//   [阶段 1b] pi 引擎原生支持两字符串 agent 链式签名，旧①（代码区 agent( → wfAgent( 词法
//   改写）整体退役——壳的 wfAgent 适配层同步删除，schema 经壳顶层 registerAskSchemas 注入
//   引擎注册表
//   ② .ask<T>( → .ask("T", ：泛型参数值化为 typeKey 字符串，pi 引擎据此查 registerAskSchemas
//      注册表。用 TypeScript 编译器 API 定位（CallExpression.typeArguments）——旧词法分段器
//      会被嵌套模板字面量代码区（如 git rev-parse v${v}^{commit}）扰乱分段致调用点漏改
//      （merge.js L1349 事故）；AST 版从节点坐标出发，字符串/模板/注释里的形似文本天然不可见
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
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
function checkPiArtifactSyntax(name, piOut) {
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

// O 区单一构建输入（安装 symlink；缺失 = 构建失败，给安装恢复动作）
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
  const piShared = stripTs(sharedFull);
  const zcOut = stitch(zcTpl, sharedFull);
  const piOut = stitch(piTpl, piShared);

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
