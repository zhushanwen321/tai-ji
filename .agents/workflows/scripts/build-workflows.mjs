#!/usr/bin/env node
// 薄壳（workspace 兼容入口）：pi 内置 workflow 已迁入仓内构建与打包，本脚本绝不在 .agents 生成 pi .js。
//
// 权威源与构建器（仓内）：
//   packages/subagent-core/workflows/project-src/
//   packages/subagent-core/scripts/build-project-workflows.mjs
//
// 行为：
//   默认：先跑仓内构建器生成 4 个 pi 产物（merge/pr-lifecycle/dev-merge-gates → scripts/workflows/<name>.js；
//         wait-until → packages/subagent-core/workflows/wait-until.js），
//         再把内存重生的 4 个 zcode .dwf.ts 同步到 zcode 既有加载位置。
//   --check：不写任何文件——校验仓内 4 个 pi 产物未过期 + 4 个 zcode .dwf.ts 与重生成结果一致。
//
// 仓内仓定位顺序：TAIJI_WORKFLOW_REPO_ROOT → 从 cwd 向上查找含仓内构建器的 worktree →
// workspace 下各 worktree（优先 main，其余按名称排序）。通常从目标 worktree 根执行即可精确命中该 worktree。

import { existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WF_DIR = resolve(SCRIPT_DIR, "..");
const AGENTS_ROOT = resolve(WF_DIR, "..");
const WORKSPACE_ROOT = resolve(AGENTS_ROOT, "..");
const REL_BUILDER = join("packages", "subagent-core", "scripts", "build-project-workflows.mjs");
const NAMES = ["dev-merge-gates", "merge", "pr-lifecycle", "wait-until"];
const ZCODE_TARGETS = {
  "dev-merge-gates": join(WF_DIR, "dev-merge-gates.dwf.ts"),
  merge: join(WF_DIR, "merge.dwf.ts"),
  "wait-until": join(WF_DIR, "wait-until.dwf.ts"),
  "pr-lifecycle": join(AGENTS_ROOT, "skills", "pr-cr-fix", "workflows", "pr-lifecycle.dwf.ts"),
};

function hasBuilder(dir) {
  return typeof dir === "string" && existsSync(join(dir, REL_BUILDER));
}

function findRepoRoot() {
  if (process.env.TAIJI_WORKFLOW_REPO_ROOT) {
    const envDir = resolve(process.env.TAIJI_WORKFLOW_REPO_ROOT);
    if (hasBuilder(envDir)) return envDir;
    throw new Error(`TAIJI_WORKFLOW_REPO_ROOT 下找不到 ${REL_BUILDER}：${envDir}`);
  }
  let cur = resolve(process.cwd());
  for (;;) {
    if (hasBuilder(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const siblings = readdirSync(WORKSPACE_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => join(WORKSPACE_ROOT, e.name))
    .sort((a, b) => {
      const am = a === join(WORKSPACE_ROOT, "main") ? 0 : 1;
      const bm = b === join(WORKSPACE_ROOT, "main") ? 0 : 1;
      return am !== bm ? am - bm : a.localeCompare(b);
    });
  for (const dir of siblings) {
    if (hasBuilder(dir)) return dir;
  }
  throw new Error(`未定位到含 ${REL_BUILDER} 的仓内 worktree——请从目标 worktree 目录内运行本脚本，或设 TAIJI_WORKFLOW_REPO_ROOT=<worktree 根>`);
}

const unknown = process.argv.slice(2).filter((a) => a !== "--check");
if (unknown.length > 0) {
  console.error(`未知参数：${unknown.join(" ")}（仅支持 --check）`);
  process.exit(2);
}
const check = process.argv.includes("--check");
const repoRoot = findRepoRoot();
const repoBuilder = join(repoRoot, REL_BUILDER);

const built = spawnSync(process.execPath, check ? [repoBuilder, "--check"] : [repoBuilder], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (built.status !== 0) process.exit(built.status ?? 1);

const { buildProjectWorkflows, piProductPath } = await import(pathToFileURL(repoBuilder).href);
const { zcode } = buildProjectWorkflows();
let dirty = 0;
for (const name of NAMES) {
  const target = ZCODE_TARGETS[name];
  const content = zcode[name];
  const existing = (() => { try { return readFileSync(target, "utf8"); } catch { return null; } })();
  if (existing === content) {
    console.log(`✓ zcode ${name}.dwf.ts（一致）`);
  } else if (check) {
    console.error(`✗ zcode ${name}.dwf.ts 与仓内重生成结果不一致：${target}——恢复：node .agents/workflows/scripts/build-workflows.mjs`);
    dirty++;
  } else {
    writeFileSync(target, content);
    console.log(`已同步 zcode ${target}`);
  }
}
console.log(`pi 产物位置（不在 .agents 生成）：\n  ${NAMES.map((n) => `${n}: ${piProductPath(n)}`).join("\n  ")}`);
if (dirty > 0) process.exit(1);
