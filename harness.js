import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { zstdDecompressSync } from "node:zlib";

// 每个事件一帧追加写入，Node 的同步解压只认第一帧，必须按帧魔数切分。
const MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

function frames(buf) {
  const at = [];
  for (let i = 0; i < buf.length - 3; i++)
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3])
      at.push(i);
  return at;
}

// 单帧解压失败就跳过，不影响其余事件。
function* events(file) {
  let buf;
  try { buf = readFileSync(file); } catch { return; }
  const at = frames(buf);
  for (let i = 0; i < at.length; i++) {
    const end = i + 1 < at.length ? at[i + 1] : buf.length;
    let text;
    try { text = zstdDecompressSync(buf.subarray(at[i], end)).toString("utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { yield JSON.parse(line); } catch { /* 半写入的帧，忽略 */ }
    }
  }
}

const textOf = (content) =>
  (content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

// 只有 source.kind 为 user 的才是人说的话。其余是系统注入：
// time-context、runtime-context、skill-catalog、user-approval、agent-message、subagent-settled、model-selection。
function userText(e) {
  if (e.type !== "user/message" || e.data?.source?.kind !== "user") return "";
  return textOf(e.data.content);
}

function assistantText(e) {
  if (e.type !== "assistant/message") return "";
  return textOf(e.data.message?.content);
}

const sessionsRoot = () => join(process.env.DSH_HOME || join(homedir(), ".dsh"), "sessions");

function sessionFiles(root = sessionsRoot()) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.name === "session.v4.jsonl.zstd") files.push(path);
    }
  };
  walk(root, 0);
  return files;
}

// 标题在文件前部，找到就停，不必解压整份会话。
export function harnessCatalog(root = sessionsRoot()) {
  const result = [];
  for (const file of sessionFiles(root)) {
    let title = "", head = null, updated = 0;
    try { updated = statSync(file).mtimeMs; } catch { continue; }
    for (const e of events(file)) {
      if (!head && e.type === "session") head = e;
      if (e.type === "session/title" && e.data?.title) { title = e.data.title; break; }
    }
    // 无标题的会话经核实全是空会话，没有可学内容。
    if (!title || !head?.id) continue;
    result.push({
      id: head.id,
      source: "harness",
      archived: false,
      updated,
      title: title.replace(/\s+/g, " ").trim().slice(0, 90),
    });
  }
  return result.sort((a, b) => b.updated - a.updated);
}

export function harnessTranscript(id, root = sessionsRoot()) {
  const file = sessionFiles(root).find((f) => f.includes(id));
  if (!file) throw Error("找不到该 Harness 会话，请刷新列表");
  const messages = [];
  for (const e of events(file)) {
    const user = userText(e), assistant = assistantText(e);
    const text = user || assistant;
    if (!text.trim()) continue;
    messages.push({ role: user ? "user" : "assistant", text, at: e.time, turn: e.seq });
  }
  return messages;
}
