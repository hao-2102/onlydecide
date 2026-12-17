import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID, randomBytes, createCipheriv, publicEncrypt } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { locate } from "./codex.js";
import { harnessCatalog, harnessTranscript } from "./harness.js";

// One short-lived local app server, no prompt, thread resume or model invocation.
export async function withHistory(run, signal) {
  const proc = spawn(locate(), ["app-server", "--listen", "stdio://"], {
    windowsHide: true, stdio: ["pipe","pipe","ignore"],
  });
  let id = 0, pending;
  function fail() { pending?.reject(Error("Codex 历史服务已退出，请检查桌面版及登录状态")); }
  proc.once("error", fail);
  proc.once("exit", fail);
  proc.stdin.on("error", fail);
  const lines = createInterface({ input: proc.stdout });
  lines.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== id || !pending || msg.method) return;
    if (msg.error) pending.reject(Error(msg.error.message));
    else pending.resolve(msg.result);
  });
  const stop = () => { proc.kill(); fail(); };
  signal?.addEventListener("abort", stop, { once: true });
  const send = (message) => proc.stdin.write(JSON.stringify(message) + "\n");
  async function rpc(method, params) {
    signal?.throwIfAborted();
    if (proc.exitCode !== null) throw Error("Codex 历史服务已关闭");
    const timer = setTimeout(stop, 30000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        send({ id: ++id, method, params });
      });
    } finally { clearTimeout(timer); pending = null; }
  }
  try {
    await rpc("initialize", { clientInfo: { name:"onlydecide", title:"Only Decide", version:"1.0.0" } });
    send({ method:"initialized", params:{} });
    return await run(rpc);
  } finally {
    signal?.removeEventListener("abort", stop);
    lines.close();
    proc.stdin.end();
    proc.kill();
  }
}

// 明确否定与放弃。宁可漏报，误报会让人不再相信推荐。
const reject = /不对|不行|不是我要|不满意|算了|我自己来|重做|还是不像|不够|太粗|没达到/;
// 粘贴回来的工具输出不是人的判断，按原样贴进来的 JSON 和日志不计入返工。
const pasted = /^\s*[[{]|^(?:Time sampled|Current runtime context|<system-reminder>)/;
// 催问进度说明上一版没到位，但不是对成果的否定。
const nudge = /^(?:好了吗|好了没|好了没有|完成了吗|搞定了吗|怎么样了|进度如何|还在吗)[？?。！!\s]*$/;
// Codex 时间戳是秒，Harness 是毫秒。按量级归一，两家共用。
const ms = (v) => (v > 1e11 ? v : v * 1000);

// 只看用户行为，不评价内容：回来几次、是否否定、是否隔了很久才回来。
export function signals(messages) {
  let rounds = 0, rework = 0, rejects = 0, gap = 0, delivered = false, last = 0;
  for (const m of messages) {
    if (m.role === "assistant") { delivered = true; last = ms(m.at || 0); continue; }
    if (pasted.test(m.text) || nudge.test(m.text.trim())) continue;
    rounds++;
    if (delivered) {
      rework++;
      if (last) gap = Math.max(gap, ms(m.at || 0) - last);
    }
    if (reject.test(m.text)) rejects++;
  }
  return { rounds, rework, rejects, gap: Math.round(gap / 3600000) };
}

async function* pages(rpc, method, params) {
  const seen = new Set();
  let cursor;
  do {
    const page = await rpc(method, { ...params, cursor });
    yield* page.data;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error("历史分页重复，请刷新");
    seen.add(cursor);
  } while (cursor);
}
const sources = ["vscode","cli","exec","appServer"];
export async function catalog(rpc, archived = false) {
  const result = new Map();
  for (const flag of archived ? [false,true] : [false]) {
    for await (const t of pages(rpc,"thread/list", {
      limit: 100, currentAccountOnly:true, sourceKinds:sources, archived:flag, sortKey:"updated_at",
    })) {
      // Codex can return multiple revisions of one thread even within a page.
      const updated = Math.max(t.updatedAt, t.recencyAt || 0)*1000;
      if (result.get(t.id)?.updated >= updated) continue;
      result.set(t.id,{
        id:t.id, source:"codex", archived:flag, updated,
        title: (t.name || t.title || t.preview || "未命名").replace(/\s+/g," ").slice(0,90),
      });
    }
  }
  return [...result.values()].sort((a,b)=>b.updated-a.updated);
}

export async function transcript(rpc, threadId) {
  const messages = [];
  // 页长 4 时一个会话要串行往返五次；放宽到 50 后通常一次取完。
  for await (const turn of pages(rpc, "thread/turns/list", {
    threadId, sortDirection:"asc", limit: 50, itemsView:"full",
  })) {
    for (const item of turn.items) {
      const user = item.type === "userMessage";
      if (!user && item.type !== "agentMessage") continue;
      const text = user ? item.content.filter(c=>c.type==="text").map(c=>c.text).join("\n") : item.text;
      if (!text?.trim()) continue;
      messages.push({role:user?"user":"assistant", text, at:turn.startedAt, turn:turn.id, phase:item.phase});
    }
  }
  return messages;
}

// The command log persists in Harness. Only the requesting view can decrypt the reply.
export function envelope(data, publicKey) {
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(gzipSync(JSON.stringify(data))),cipher.final(),cipher.getAuthTag()]);
  const wrapped = publicEncrypt({key:Buffer.from(publicKey,"base64"),format:"der",type:"spki",oaepHash:"sha256"},key);
  return [wrapped,iv,encrypted].map(x=>x.toString("base64")).join(".");
}

// Codex 不可用时仍要能看到 Harness 历史，反之亦然。
// 目录缓存由调用方持有，生命周期跟着一次命令走，不做模块级全局。
async function merged(rpc, archived) {
  let codex = [];
  try { codex = await catalog(rpc, archived); } catch { /* 该来源暂不可用 */ }
  return [...codex, ...harnessCatalog()].sort((a,b)=>b.updated-a.updated);
}
const readThread = (rpc, t) =>
  t.source === "harness" ? harnessTranscript(t.id) : transcript(rpc, t.id);

export async function batch(rpc, request, dir = join(homedir(),".only-decide","exports"), memo = {}) {
  // 刷新列表必须重读；其余动作沿用刚才那份目录，scan 分批时不必每次重列。
  const list = request.action === "list" || !memo.rows
    ? (memo.rows = await merged(rpc, request.archived === true))
    : memo.rows;
  if (request.action === "list") return list;
  if (!Array.isArray(request.ids) || !request.ids.length) throw Error("请先选择对话");
  const selected = new Set(request.ids);
  const threads = list.filter(x=>selected.has(x.id));
  if (selected.size !== threads.length) throw Error("会话列表已变化，请重新读取");
  // 只回传数字，正文留在本机，省去加密通道的往返开销。
  if (request.action === "scan") {
    if (threads.length > 40) throw Error("一次最多分析 40 条");
    const result = [];
    // Harness 读本地文件，可以并发；Codex 走单条 stdio 通道，只能串行。
    const codex = threads.filter(t => t.source !== "harness");
    const local = threads.filter(t => t.source === "harness");
    const settled = await Promise.allSettled(local.map(async (thread) => {
      const messages = await readThread(rpc, thread);
      return messages.length ? { id: thread.id, ...signals(messages) } : null;
    }));
    for (const s of settled) if (s.status === "fulfilled" && s.value) result.push(s.value);
    for (const thread of codex) {
      try {
        const messages = await readThread(rpc, thread);
        if (messages.length) result.push({ id: thread.id, ...signals(messages) });
      } catch { /* 读不到就跳过，不影响其余条目 */ }
    }
    return result;
  }
  if (request.action === "read") {
    if (threads.length !== 1) throw Error("一次只能预览一条会话");
    return { ...threads[0], messages:await readThread(rpc,threads[0]) };
  }
  if (request.action !== "export") throw Error("未知操作");
  await mkdir(dir,{recursive:true,mode:0o700});
  const path = join(dir,"codex-"+new Date().toISOString().slice(0,10)+"-"+randomUUID()+".json");
  const skipped = [];
  let count = 0;
  try {
    await writeFile(path,'{"format":"only-decide/1","threads":[\n',{flag:"wx",mode:0o600});
    for (const thread of threads) {
      let messages;
      try { messages = await readThread(rpc, thread); }
      catch { skipped.push(thread.id); continue; }
      if (!messages.length) { skipped.push(thread.id); continue; }
      await writeFile(path,(count ? ",\n" : "") + JSON.stringify({...thread,messages}),{flag:"a"});
      count++;
    }
    if (!count) throw Error("未读到可导出的对话正文");
    await writeFile(path,'],"skipped":'+JSON.stringify(skipped)+'}',{flag:"a"});
    return {path,count,skipped};
  } catch (error) {
    if (error.code !== "EEXIST") await unlink(path).catch(()=>{});
    throw error;
  }
}

export function historyCommand() {
  const cache = new Map();
  // 目录跨调用复用，避免 scan 分批时反复重列。list 会刷新它。
  const memo = {};
  let running = false;
  return async ({rawInput,signal,agent})=>{
    try {
      const req = JSON.parse(rawInput);
      const id = agent.session.header.id;
      if (req.action === "next") {
        const cached = cache.get(req.ticket);
        if (!cached || cached.id !== id) throw Error("传输超时，请重试");
        return chunk(req.ticket);
      }
      if (running) throw Error("另一项导出正在执行");
      running = true;
      try {
        const result = await withHistory(rpc=>batch(rpc,req,undefined,memo),signal);
        const ticket = randomUUID();
        cache.set(ticket,{id,data:envelope(result,req.key)});
        setTimeout(()=>cache.delete(ticket),180000).unref();
        return chunk(ticket);
      } finally { running = false; }
    } catch (error) {
      return {kind:"error",text:"Codex 历史 · "+error.message.slice(0,160)};
    }
    function chunk(ticket) {
      const cached = cache.get(ticket);
      const part = cached.data.slice(0,24000);
      cached.data = cached.data.slice(part.length);
      if (!cached.data) cache.delete(ticket);
      return {kind:"success",text:JSON.stringify({part,next:cached.data ? ticket : null})};
    }
  };
}
