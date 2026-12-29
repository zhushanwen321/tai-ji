---
name: pr-cr-fix-merge
description: >-
  索引 skill：在 feature worktree 内先执行完整 PR 生命周期（pr-cr-fix：开 PR →
  门禁 → review → 修复 → push），push 完成后无缝衔接合并发布（merge：9 阶段
  合并 + Electron/npm 发布 + worktree 清理），一条链跑完。
  触发词："pr-cr-fix-merge"、"PR 完走后合并发布"、"review 完直接合并"、
  "一条龙合并发版"。
  不用于 只需要 PR 流程（用 pr-cr-fix）、只需要合并发布（用 merge）、
  或 npm 预发布（用 prerelease）。
---

# pr-cr-fix-merge

索引 skill：组合 [pr-cr-fix](../pr-cr-fix/SKILL.md) 与 [merge](../merge/SKILL.md)。
本文件不复制两个 skill 的任何流程内容；执行 = 按顺序各执行一遍两个 skill 本体。

## 执行顺序

**cwd = feature worktree 根目录**（`git rev-parse --show-toplevel`），全程在
当前 feature worktree 发起；merge 各阶段脚本自行操作 main worktree（其 SKILL
内的 cwd 隔离规则照抄执行）。

1. **第一段 pr-cr-fix**：按 `../pr-cr-fix/SKILL.md` 完整执行（pr-lifecycle workflow 3 个粗 step：
   `prepare` → `local-verify`（全部本地门禁、pre-ci-gate 确定性与全部修复/评审/简化 agent 归一、
   代码冻结）→ `pr-submit` 一次 push 定稿代码并开/更新 PR）。终点 = push 完成、远端 ref 与
   本地 HEAD 一致（默认 `remoteSynced=true`，主 agent 无需再 push）。zcode 环境走路径 2
   （CreateWorkflow + `<workspace>/.agents/skills/pr-cr-fix/workflows/pr-lifecycle.dwf.ts`）；
   pi 环境走路径 1（`workflow_run` 调 `<当前 worktree 根>/scripts/workflows/pr-lifecycle.js`
   绝对路径，参数放 `args`；`args.base` 必传——dev→main 传 `"main"`，已获 push 授权时不传
   `skipSteps: "pr-submit"` 让 workflow 在定稿后一次 push）。
2. **第二段 merge**：第一段终点即 merge 前置条件（feature 分支已有 PR）。zcode 环境走
   CreateWorkflow + `<workspace>/.agents/workflows/merge.dwf.ts`（`args.worktree` = 当前
   feature worktree 绝对路径），终态 `released` 后主 agent 承接 4N 人工段（若终态
   npmHandoff.detected = true）、3.7 真机 e2e 定夺与三节合并总结；`failed` /
   `needs-squash-approval` / `needs-human` 按终态 recovery 指引处置后恢复（优先读结构化
   `failure` 诊断；默认不带 `skipSteps` 全链幂等重发）。
   pi 环境用 `workflow_run` 调 `<当前 worktree 根>/scripts/workflows/merge.js` 绝对路径
   （`args` 内传 `worktree` = 当前 feature worktree 绝对路径），或按 `../merge/SKILL.md`
   人工兜底路径从阶段 0 开始执行。终点 = 阶段 7 清理完成 + 合并总结报告。

## 衔接约定

- 两段共用 remote `github`（GitHub）。第一段 push 后不做任何额外 git 操作
  （不切分支、不补 commit）直接进第二段——merge 阶段 0.5 自会做 commit 整理
- 授权语义：用户发起本 skill = 授权完整链路（含 PR push / 版本 tag push /
  Release 发布）；两个内建 skill 中仍需用户当场确认的点保持原样——merge
  阶段 3.7 烧真实 token 的 e2e 默认不跑，除非用户当场明确要求
- 冲突裁决：两个 skill 的关键约束同时生效；执行细节冲突时以 merge 侧为准
  （第二段操作 main worktree 与发布线，破坏面更大）
