import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  unlinkSync,
  rmdirSync,
  realpathSync,
} from "node:fs";
import { join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const effortLevels = new Set([
  "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
]);
export function visibleModels(catalog) {
  return catalog.models
    .filter(
      (m) =>
        m.visibility === "list" &&
        typeof m.slug === "string" &&
        modelId.test(m.slug),
    )
    .sort((a, b) => a.priority - b.priority)
    .map((m) => ({
      id: m.slug,
      efforts: (m.supported_reasoning_levels ?? [])
        .map((level) => level.effort)
        .filter((value) => effortLevels.has(value)),
      label: typeof m.display_name === "string" ? m.display_name : m.slug,
    }));
}
export function localModels() {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  return visibleModels(
    JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8")),
  );
}
export function modelArgs(model, effort = "") {
  const args = [];
  if (effort !== "") {
    if (!effortLevels.has(effort)) throw Error("Codex 思考强度无效");
    args.push("-c", 'model_reasoning_effort="' + effort + '"');
  }
  if (model == null || model === "") return args;
  if (typeof model !== "string" || !modelId.test(model))
    throw Error("Codex 模型 ID 格式无效");
  return ["--model", model, ...args];
}
const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
export function locate() {
  if (process.platform !== "win32") return "codex";
  const path = execFileSync(
    join(system, "WindowsPowerShell/v1.0/powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 12000 },
  ).trim();
  if (path && existsSync(join(path, "app/resources/codex.exe")))
    return join(path, "app/resources/codex.exe");
  throw Error("未找到 Codex 桌面版，请检查安装。");
}
function environment() {
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (
      /^(OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/i.test(
        k,
      )
    )
      delete env[k];
  if (process.platform === "win32" && !env.HTTPS_PROXY) {
    try {
      const query = (name) =>
        execFileSync(
          join(system, "reg.exe"),
          [
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            "/v",
            name,
          ],
          { windowsHide: true, encoding: "utf8" },
        ).trim();
      if (query("ProxyEnable").endsWith("0x1")) {
        const p = query("ProxyServer").match(
          /(?:^|\s)((?:localhost|127\.0\.0\.1):\d+)$/,
        );
        if (p) env.HTTP_PROXY = env.HTTPS_PROXY = "http://" + p[1];
      }
    } catch {}
  }
  return env;
}
export function createBridge(dir = join(homedir(), ".only-decide", "codex")) {
  const jobs = new Map();
  function stop(id) {
    jobs.get(id)?.abort();
  }
  async function run(id, cwd, req, signal) {
    if (!id || typeof id !== "string" || !req.text?.trim())
      throw Error("缺少任务 ID 或说明");
    if (jobs.has(id)) throw Error("此任务正在执行，请等待本轮结束");
    const ctl = new AbortController(),
      abort = () => ctl.abort();
    jobs.set(id, ctl);
    signal?.addEventListener("abort", abort, { once: true });
    let temp, proc, timer;
    const images = [];
    try {
      signal?.throwIfAborted();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const key = createHash("sha256").update(id).digest("hex");
      const path = join(dir, key + ".json");
      const old = existsSync(path)
        ? JSON.parse(readFileSync(path, "utf8"))
        : null;
      if (req.resume && !old)
        throw Error("找不到绑定的 Codex 会话，已停止以避免丢失上下文");
      if (old && !uuid.test(old.thread)) throw Error("会话绑定损坏");
      const write = req.write === true;
      if (!cwd || !isAbsolute(cwd)) throw Error("请指定有效工作目录");
      cwd = realpathSync(cwd);
      if (old && (old.cwd !== cwd || old.write !== write))
        throw Error("工作目录或授权与原会话不同");
      const model = modelArgs(req.model, req.effort);
      const exe = locate(),
        env = environment();
      const opts = { env, cwd: homedir(), windowsHide: true, timeout: 10000 };
      const auth = spawnSync(exe, ["login", "status"], {
        ...opts,
        encoding: "utf8",
      });
      if (
        auth.status !== 0 ||
        !/Logged in using ChatGPT/.test(auth.stdout + auth.stderr)
      )
        throw Error("请先在 Codex 使用 ChatGPT 登录");
      const args = [
        "exec",
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--json",
        ...(write ? ["--approve-for-me"] : ["--sandbox", "read-only"]),
      ];
      if (old) args.push("resume", old.thread);
      args.push(...model);
      if (req.images?.length) {
        if (req.images.length > 4) throw Error("每次最多四张图片");
        temp = mkdtempSync(join(tmpdir(), "od-img-"));
        for (const data of req.images) {
          const match = /^data:image\/(png|jpeg|webp);base64,/.exec(data);
          if (!match || data.length > 12000000)
            throw Error("图片格式或大小不支持");
          const img = join(temp, images.length + "." + match[1]);
          writeFileSync(
            img,
            Buffer.from(data.slice(match[0].length), "base64"),
            { mode: 0o600 },
          );
          images.push(img);
          args.push("-i", img);
        }
      }
      args.push("-");
      proc = spawn(exe, args, {
        cwd,
        env,
        windowsHide: true,
        signal: ctl.signal,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exit = new Promise((resolve, reject) => {
        proc.once("error", reject);
        proc.once("close", resolve);
      });
      exit.catch(() => {});
      timer = setTimeout(abort, 30 * 60 * 1000);
      proc.stderr.resume();
      proc.stdin.on("error", () => {});
      proc.stdin.end(req.text);
      let answer = "",
        error = "",
        thread,
        complete = false;
      for await (const line of createInterface({ input: proc.stdout })) {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.type === "thread.started") {
          thread = e.thread_id;
          if (!uuid.test(thread) || (old && thread !== old.thread))
            throw Error("Codex 会话 ID 不一致，已中止");
          if (!old)
            writeFileSync(path, JSON.stringify({ thread, cwd, write }), {
              flag: "wx",
              mode: 0o600,
            });
        }
        if (e.type === "item.completed" && e.item?.type === "agent_message")
          answer = e.item.text;
        if (e.type === "turn.completed") complete = true;
        if (e.type === "turn.failed") error = e.error?.message;
      }
      const code = await exit;
      if (ctl.signal.aborted) throw Error("已停止或超时");
      if (code || !thread || !complete || !answer)
        throw Error(
          error?.slice(0, 350) || "Codex 没有完成本轮，请检查登录、网络和额度",
        );
      return { answer, thread };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      jobs.delete(id);
      if (proc && proc.exitCode === null) proc.kill();
      for (const f of images)
        try {
          unlinkSync(f);
        } catch {}
      if (temp)
        try {
          rmdirSync(temp);
        } catch {}
    }
  }
  return {
    run,
    stop,
    dispose() {
      for (const c of jobs.values()) c.abort();
    },
  };
}
