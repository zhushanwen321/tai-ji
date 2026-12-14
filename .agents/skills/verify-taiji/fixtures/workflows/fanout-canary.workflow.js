/* @pi-meta
name: fanout-canary
description: verify-taiji mock-http 探针用最小 fan-out（N 路并发，各返回一个 canary 摘要）
phases: ["fan-out"]
parameters:
  type: object
  properties:
    tasks: { type: array, items: { type: string }, minItems: 1 }
    models: { type: array, items: { type: string } }
  required: [tasks]
*/
// 探针专用 workflow 脚本（最小可行）：Promise.all fan-out + 纯收集，不设 aggregate。
// 为什么成员必须回调 structured-output：workflow 模式下 structured-output 被重设计为
// 单参数合成工具（parameters 即权威 schema），成员不在终局调用它 = schema_deterministic 失败。
// 新引擎恒信封语义：agent() 恒 resolve { ok, value, error }——成功取 value，任一成员
// 失败即 throw（canary 场景 = 全成功预期，静默吞失败会假绿）。
// models（可选，fanout-partial 同款）：逐成员指定模型（AgentStepOpts.model，缺省回落
// run 级生效模型）——确定性失败注入 / per-model 游标隔离依赖逐成员指定。
const tasks = $ARGS.tasks;
const models = Array.isArray($ARGS.models) ? $ARGS.models : [];
if (!Array.isArray(tasks) || tasks.length === 0) {
  throw new Error('fanout-canary: tasks is required (non-empty string array)');
}
phase("fan-out");
const envelopes = await Promise.all(
  tasks.map((task, i) =>
    agent({
      prompt: task,
      schema: {
        type: "object",
        properties: { summary: { type: "string", description: "结果摘要" } },
        required: ["summary"],
      },
      ...(models[i] ? { model: models[i] } : {}),
      name: "canary-" + i,
    }),
  ),
);
const results = envelopes.map((raw, i) => {
  if (!raw || raw.ok !== true) {
    const err = raw && raw.error ? raw.error.code + ": " + raw.error.message : "agent() 无返回";
    throw new Error("fanout-canary member " + i + " failed: " + err);
  }
  return raw.value;
});
return { results };
