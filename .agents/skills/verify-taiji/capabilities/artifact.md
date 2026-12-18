# artifact（评审台 / 产物桥 / 评论投递）能力速查

- 场景剧本：`scenarios/artifact-t1.mjs`（trunk 主干 T1）
- 仓内薄壳：`e2e/artifact-bench/artifact-trunk.mjs`
- 关键 RPC：`artifact.list` / `comment.list` / `comment.execute` / `comment.injectDeliveryReceipt`（非打包态测试钩子）
- 帧：`artifact.updated`（cause discovered/changed/reconfigured/removed）/ `artifact.present {key, sessionId}` / `comment.updated`
- 关键 testid 见 `docs/testing/testids-artifact.md`（`wfvz-overlay-artifact-pane` / `artifact-renderer-iframe` / `artifact-comment-mode` / `artifact-comment-draft-input`）
- 产物写入（faux 无变量替换）：剧本直写 `<dataDir>/ext-sessions/<sid>/artifacts/` 后 faux 发任意工具步骤（如 `bash echo trigger`）触发对账边沿
