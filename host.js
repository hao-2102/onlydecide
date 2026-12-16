import { createBridge, localModels } from "./codex.js";
import { randomUUID } from "node:crypto";
import { historyCommand } from "./history.js";

// Keep the worker owned by the plugin. A lost UI request may only lose
// a wait, never start a second worker or cancel the first one.
export function jobRunner(bridge, interval = 45000) {
  const jobs = new Map();
  return async ({ agent, rawInput, signal }) => {
    try {
      const { id, cwd } = agent.session.header;
      const payload = JSON.parse(rawInput);
      if (!payload.background && !payload.wait) {
        const result = await bridge.run(id, cwd, payload, signal);
        return {
          kind: "success",
          text: result.answer + "\n\nCodex · " + result.thread,
        };
      }
      let job = jobs.get(id);
      if (payload.wait) {
        if (!job || job.token !== payload.wait)
          throw Error("原后台任务已结束或宿主已重启。请先核对现有成果。");
      } else {
        signal?.throwIfAborted();
        if (job && !job.finished) throw Error("本任务仍在执行，请勿重复提交");
        job = { token: randomUUID() };
        jobs.set(id, job);
        job.result = bridge
          .run(id, cwd, payload)
          .then(
            (result) => ({
              kind: "success",
              text: result.answer + "\n\nCodex · " + result.thread,
            }),
            (e) => ({ kind: "error", text: "Codex · " + e.message }),
          )
          .finally(() => {
            job.finished = true;
            setTimeout(() => {
              if (jobs.get(id) === job) jobs.delete(id);
            }, 600000).unref();
          });
        return { kind: "success", text: "OD_WAIT " + job.token };
      }
      let timer;
      try {
        return await Promise.race([
          job.result,
          new Promise((resolve) => {
            timer = setTimeout(
              () => resolve({ kind: "success", text: "OD_WAIT " + job.token }),
              interval,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { kind: "error", text: "Codex · " + e.message };
    }
  };
}

export const inject = ["commands"];
export function apply(ctx) {
  const bridge = createBridge();
  ctx.effect(() => () => bridge.dispose());
  ctx.commands.register({
    name: "od-history",
    description: "Only Decide · 导出本机 Codex 对话",
    recordInput: false,
    handler: historyCommand(),
  });
  ctx.commands.register({
    name: "od-models",
    description: "Only Decide · 读取本机 Codex 模型列表",
    recordInput: false,
    handler: async () => {
      try {
        return { kind: "success", text: JSON.stringify(localModels()) };
      } catch {
        return { kind: "error", text: "本机未找到 Codex 模型目录" };
      }
    },
  });
  ctx.commands.register({
    name: "od-codex",
    description: "Only Decide · 在本任务的 Codex 会话中执行",
    recordInput: false,
    handler: jobRunner(bridge),
  });
  ctx.commands.register({
    name: "od-stop",
    description: "Only Decide · 停止本任务的 Codex 调用",
    handler: ({ agent }) => {
      bridge.stop(agent.session.header.id);
      return { kind: "success", text: "已请求停止" };
    },
  });
}
