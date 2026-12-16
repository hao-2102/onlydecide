import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID, randomBytes, createCipheriv, publicEncrypt } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { locate } from "./codex.js";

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
        id:t.id, archived:flag, updated,
        title: (t.name || t.title || t.preview || "未命名").replace(/\s+/g," ").slice(0,90),
      });
    }
  }
  return [...result.values()].sort((a,b)=>b.updated-a.updated);
}

export async function transcript(rpc, threadId) {
  const messages = [];
  for await (const turn of pages(rpc, "thread/turns/list", {
    threadId, sortDirection:"asc", limit: 4, itemsView:"full",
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

export async function batch(rpc, request, dir = join(homedir(),".only-decide","exports")) {
  const list = await catalog(rpc, request.archived === true);
  if (request.action === "list") return list;
  if (!Array.isArray(request.ids) || !request.ids.length) throw Error("请先选择对话");
  const selected = new Set(request.ids);
  const threads = list.filter(x=>selected.has(x.id));
  if (selected.size !== threads.length) throw Error("会话列表已变化，请重新读取");
  if (request.action === "read") {
    if (threads.length !== 1) throw Error("一次只能预览一条会话");
    return { ...threads[0], messages:await transcript(rpc,threads[0].id) };
  }
  if (request.action !== "export") throw Error("未知操作");
  await mkdir(dir,{recursive:true,mode:0o700});
  const path = join(dir,"codex-"+new Date().toISOString().slice(0,10)+"-"+randomUUID()+".json");
  const skipped = [];
  let count = 0;
  try {
    await writeFile(path,'{"format":"only-decide/1","source":"codex","threads":[\n',{flag:"wx",mode:0o600});
    for (const thread of threads) {
      let messages;
      try { messages = await transcript(rpc, thread.id); }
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
        const result = await withHistory(rpc=>batch(rpc,req),signal);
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
