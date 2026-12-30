#!/usr/bin/env node
// 薄壳（workspace 兼容入口）：pi workflow 单平台构建（zcode 双平台产物已随多引擎退役删除）。
// 全部构建逻辑在仓内单入口构建器，本脚本只做仓定位 + 转发，绝不在 .agents 生成任何产物。
//
// 权威源与构建器（仓内）：
//   packages/subagent-core/workflows/project-src/（+ workflows/src/）
//   packages/subagent-core/scripts/build-workflows.mjs（单入口：merge / pr-lifecycle / wait-until / review-fix-loop）
//
// 行为：默认生成 4 个 pi 产物（merge/pr-lifecycle → scripts/workflows/<name>.js；
//       wait-until/review-fix-loop → packages/subagent-core/workflows/<name>.js）。
//       --check 透传（产物过期即非 0 退出，拦漂移）。
//
// 仓内仓定位顺序：TAIJI_WORKFLOW_REPO_ROOT → 从 cwd 向上查找含仓内构建器的 worktree →
// workspace 下各 worktree（优先 main，其余按名称排序）。通常从目标 worktree 根执行即可精确命中该 worktree。

import { existsSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WF_DIR = resolve(SCRIPT_DIR, "..");
const AGENTS_ROOT = resolve(WF_DIR, "..");
const WORKSPACE_ROOT = resolve(AGENTS_ROOT, "..");
const REL_BUILDER = join("packages", "subagent-core", "scripts", "build-workflows.mjs");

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

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--check");
if (unknown.length > 0) {
  console.error(`未知参数：${unknown.join(" ")}（仅支持 --check）`);
  process.exit(2);
}
const repoRoot = findRepoRoot();
const repoBuilder = join(repoRoot, REL_BUILDER);

const built = spawnSync(process.execPath, [repoBuilder, ...args], {
  cwd: repoRoot,
  stdio: "inherit",
});
process.exit(built.status ?? (built.error ? 1 : 0));
