import { readFileSync, mkdtempSync, unlinkSync, rmdirSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { batch, signals } from "./history.js";
import { harnessCatalog, harnessTranscript } from "./harness.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createBridge, modelArgs, visibleModels } from "./codex.js";
test("duplicate IDs across pages and archives keep one latest row, same titles remain independent",async ()=>{
  const row=(id,updatedAt,preview="同名")=>({id,updatedAt,preview});
  const rpc=async (_,p)=>p.archived ? {data:[row("a",3)]} : p.cursor ?
    {data:[row("a",2),row("b",1)]} :
    {data:[row("a",1,"旧标题"),row("a",3)],nextCursor:"two"};
  const list=await batch(rpc,{action:"list",archived:true});
  const codex=list.filter(t=>t.source!=="harness");
  assert.deepEqual(codex.map(t=>[t.id,t.updated,t.title,t.archived]),[
    ["a",3000,"同名",false],["b",1000,"同名",false]
  ]);
});
test("Codex exports selected conversations across pages without tools or reasoning", async t=>{
  const dir = mkdtempSync(join(tmpdir(),"od-export-"));
  let path;
  t.after(()=>{ if(path) unlinkSync(path); rmdirSync(dir); });
  const called = [];
  async function rpc(method, {cursor,threadId,archived,currentAccountOnly}) {
    if (method==="thread/list") {
      assert.equal(currentAccountOnly,true);
      assert.equal(archived,false);
      return {data:(cursor?["a","empty"]:["b","a"]).map(id=>({id,updatedAt:1000,preview:id})),nextCursor:cursor?null:"more"};
    }
    assert.equal(method,"thread/turns/list");
    called.push(threadId);
    if (threadId==="empty") return {data:[]};
    return {data:[{id:"turn",items:cursor ? [{type:"agentMessage",text:"答复"}] : [
      {type:"userMessage",content:[{type:"text",text:"用户原文"},{type:"image",url:"private"}]},
      {type:"reasoning",text:"private"},{type:"commandExecution",text:"private"}
    ]}],nextCursor:cursor?null:"last"};
  }
  await assert.rejects(batch(rpc,{action:"read",ids:["unknown"]},dir),/重新读取/);
  const result = await batch(rpc,{action:"export",ids:["a","empty"]},dir);
  path = result.path;
  assert.deepEqual(called,["a","a","empty"]);
  assert.equal(result.count,1);
  const raw=readFileSync(path,"utf8");
  assert.doesNotMatch(raw,/private/);
  const saved=JSON.parse(raw);
  assert.deepEqual(saved.skipped,["empty"]);
  assert.equal(saved.format,"only-decide/1");
  assert.deepEqual(saved.threads[0].messages.map(m=>m.text),["用户原文","答复"]);
});
test("model catalog exposes only visible names and flags reject injected arguments", () => {
  assert.deepEqual(
    visibleModels({
      models: [
        { slug: "a", visibility: "hide" },
        {
          slug: "b",
          visibility: "list",
          display_name: "Model B",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "bad" }],
          secret: "private",
        },
      ],
    }),
    [{ id: "b", label: "Model B", efforts: ["high"] }],
  );
  assert.deepEqual(modelArgs("gpt-6-luna"), ["--model", "gpt-6-luna"]);
  assert.deepEqual(modelArgs(""), []);
  assert.deepEqual(modelArgs("a", "high"), [
    "--model", "a", "-c", 'model_reasoning_effort="high"',
  ]);
  assert.throws(() => modelArgs("", "--help"));
  assert.throws(() => modelArgs("--help"));
  assert.throws(() => modelArgs("a b"));
});
import { jobRunner } from "./host.js";
test("aborting the UI wait leaves a single resumable worker and delivers once", async () => {
  let runs = 0,
    finish;
  const run = jobRunner(
    {
      run: async (id, cwd, data, signal) => {
        runs++;
        assert.equal(signal, undefined);
        return new Promise((r) => (finish = r));
      },
    },
    3,
  );
  const ctl = new AbortController(),
    agent = { session: { header: { id: "a", cwd: "D:\\tmp" } } };
  const start = await run({
    agent,
    rawInput: '{"background":true,"text":"test"}',
    signal: ctl.signal,
  });
  ctl.abort();
  assert.match(start.text, /^OD_WAIT /);
  const poll = {
    agent,
    rawInput: JSON.stringify({ wait: start.text.slice(8) }),
  };
  assert.deepEqual(await run(poll), start);
  assert.equal(
    (await run({ ...poll, agent: { session: { header: { id: "b" } } } })).kind,
    "error",
  );
  finish({ answer: "完成", thread: "abc" });
  assert.match((await run(poll)).text, /完成/);
  assert.equal(runs, 1);
});
import { createHash } from "node:crypto";

// Exercise the actual event reducer without booting Electron.
const source = readFileSync(new URL("./client.js", import.meta.url), "utf8");
const feedback = runInNewContext(
  source.slice(source.indexOf("const esc ="), source.indexOf("const clock =")) +
    source.slice(
      source.indexOf("function localPath("),
      source.indexOf("const viewer ="),
    ) +
    ";feedback",
);
test("review shows the delivered preview and links without control metadata", () => {
  const html = feedback(
    "【待验收】\n**成品**\n![图](./东风缩览.png)\n- [套装](./小乔·东风.zip)\n[说明](D:/work/分享说明.txt)\n\nCodex · 00000000-0000-4000-8000-000000000001",
    "D:\\work",
  );
  assert.match(html, /<strong>成品<\/strong>/);
  assert.match(html, /class="preview" data-path="东风缩览.png"/);
  assert.match(html, /data-path="小乔·东风.zip"/);
  assert.match(html, /data-path="分享说明.txt"/);
  assert.doesNotMatch(html, /待验收|Codex/);
});
test("review never auto-loads remote images or turns untrusted markup into controls", () => {
  const html = feedback(
    "<img src=x> ![外链](https://example.org/a.png) [x](javascript:alert) ![越界](%2e%2e/a.png) [绝对路径](D:/other/a.png)",
    "D:/work",
  );
  assert.doesNotMatch(html, /<img|data-path|href="javascript/);
  assert.match(html, /&lt;img/);
});
const event = runInNewContext(
  source.slice(
    source.indexOf("function record("),
    source.search(/let alive\s*=/),
  ) + "; processEvent",
);
test("native approvals surface and clear", () => {
  const task = { seq: -1, log: [] };
  event(task, { seq: 1, type: "turn/start" });
  event(task, { seq: 2, type: "approval/asked" });
  assert.equal(task.status, "待决策");
  assert.equal(task.native, true);
  event(task, { seq: 3, type: "approval/decided" });
  assert.equal(task.status, "进行中");
  assert.equal(task.native, false);
});
test("Codex commands only accept their own completion and preserve binding", () => {
  const task = { seq: -1, log: [] };
  const step = (seq, type, data) => event(task, { seq, type, data });
  step(1, "command/run", { commandId: "a", name: "od-codex" });
  assert.equal(task.running, true);
  assert.equal(
    step(2, "command/done", { commandId: "b", text: "unrelated" }),
    false,
  );
  step(3, "command/done", {
    commandId: "a",
    text: "【待验收】一稿",
    kind: "success",
  });
  assert.equal(task.bound, true);
  assert.equal(task.status, "待验收");
  step(4, "command/run", { commandId: "c", name: "od-codex" });
  step(5, "command/done", { commandId: "c", text: "已停止", kind: "error" });
  assert.equal(task.bound, true);
  assert.equal(task.status, "受阻");
  assert.equal(task.running, false);
});
test("no accidental new thread, cross-task reuse or permission change", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const b = createBridge(dir);
  const file = join(
    dir,
    createHash("sha256").update("A").digest("hex") + ".json",
  );
  writeFileSync(
    file,
    JSON.stringify({
      thread: "01234567-aaaa-bbbb-cccc-000000000001",
      cwd: dir,
      write: false,
    }),
  );
  await assert.rejects(
    b.run("B", dir, { text: "x", resume: true }),
    /找不到绑定/,
  );
  await assert.rejects(
    b.run("A", dir, { text: "x", resume: true, write: true }),
    /授权/,
  );
  await assert.rejects(
    b.run("A", tmpdir(), { text: "x", resume: true }),
    /目录/,
  );
});
function run(answer, reason = "stop") {
  const t = { log: [], seq: -1 };
  for (const [i, [type, data]] of [
    ["turn/start", {}],
    ["tool/call", { name: "search" }],
    [
      "assistant/message",
      { message: { content: [{ type: "text", text: answer }] } },
    ],
    ["turn/end", { reason }],
  ].entries())
    event(t, { type, data, seq: i, time: 100 + i });
  return t;
}
test("classification and user acceptance remain separate", () => {
  for (const status of ["待验收", "待决策", "受阻"]) {
    const task = run("【" + status + "】反馈");
    assert.equal(task.status, status);
    assert.ok(!task.done);
    assert.equal(task.running, false);
  }
  assert.equal(run("无明确结论").status, "待查看");
  assert.equal(run("【待验收】", "aborted").status, "受阻");
});
test("replay does not duplicate progress, next round clears stale answer", () => {
  const t = run("【待决策】要扩大范围吗？");
  assert.equal(event(t, { seq: 3, type: "turn/end", data: {} }), false);
  event(t, { seq: 4, type: "turn/start" });
  assert.equal(t.answer, "");
  assert.equal(t.status, "进行中");
  assert.equal(t.log.length, 3);
});

test("file URI display tolerates broken escapes and never activates decoded HTML", () => {
  const html = feedback("参考 (file:///D:/a%ZZ/%3Cimg%20onerror%3Dx%3E.txt)。");
  assert.match(html, /&lt;img onerror=x&gt;.txt/);
  assert.doesNotMatch(html, /<img|data-path|href=/);
  assert.match(html, /\)。/);
});
test("signals count rework, rejection and long pauses from the user's own turns",()=>{
  const base=1700000000, hour=3600;
  const turns=[
    {role:"user",text:"做一份报价",at:base},
    {role:"assistant",text:"初稿",at:base+hour},
    {role:"user",text:"不对，价格要含税",at:base+2*hour},
    {role:"assistant",text:"已改",at:base+3*hour},
    {role:"user",text:"还是不像我要的",at:base+4*hour},
    {role:"assistant",text:"第三版",at:base+5*hour},
    {role:"user",text:"可以",at:base+5*hour+72*hour},
  ];
  assert.deepEqual(signals(turns),{rounds:4,rework:3,rejects:2,gap:72});
});
test("signals ignore assistant text and treat a single clean delivery as no signal",()=>{
  assert.deepEqual(signals([
    {role:"user",text:"做一份报价",at:1700000000},
    {role:"assistant",text:"不对，我重做",at:1700003600},
  ]),{rounds:1,rework:0,rejects:0,gap:0});
  assert.deepEqual(signals([]),{rounds:0,rework:0,rejects:0,gap:0});
});
test("scan returns numbers only, skips unreadable threads and caps the batch",async ()=>{
  const ids=Array.from({length:41},(_,i)=>"t"+i);
  const rpc=async (method,p)=>{
    if(method==="thread/list") return {data:ids.map(id=>({id,updatedAt:1,preview:id}))};
    if(p.threadId==="t1") throw Error("gone");
    return {data:[{id:"turn",startedAt:1700000000,items:[
      {type:"userMessage",content:[{type:"text",text:"重做"}]},
      {type:"agentMessage",text:"好了"},
    ]}]};
  };
  const out=await batch(rpc,{action:"scan",ids:ids.slice(0,3)});
  assert.deepEqual(out.map(x=>x.id),["t0","t2"]);
  assert.deepEqual(out[0],{id:"t0",rounds:1,rework:0,rejects:1,gap:0});
  assert.ok(out.every(x=>!("messages" in x)));
  await assert.rejects(batch(rpc,{action:"scan",ids}),/最多分析 40 条/);
});
test("harness sessions split zstd frames, keep only human turns and skip empty ones",()=>{
  const dir=mkdtempSync(join(tmpdir(),"od-dsh-"));
  const sess=join(dir,"--D-work--","session-11111111-2222-3333-4444-555555555555");
  mkdirSync(sess,{recursive:true});
  const frame=(o)=>zstdCompressSync(Buffer.from(JSON.stringify(o)+"\n"));
  // 一帧一个事件，模拟追加写入；最后补半帧验证容错。
  const parts=[
    frame({type:"session",id:"session-11111111-2222-3333-4444-555555555555",cwd:"D://work",createdAt:1}),
    frame({type:"session/title",seq:2,time:2,data:{title:"  合并   来源  "}}),
    frame({type:"user/message",seq:3,time:1700000000000,data:{source:{kind:"user"},content:[{type:"text",text:"做一份报价"}]}}),
    frame({type:"assistant/message",seq:4,time:1700000001000,data:{turn:1,message:{content:[{type:"reasoning",text:"思考过程"},{type:"text",text:"初稿"}]}}}),
    frame({type:"user/message",seq:5,time:1700000002000,data:{source:{kind:"runtime-context"},content:[{type:"text",text:"Current runtime context."}]}}),
    frame({type:"user/message",seq:6,time:1700000003000,data:{source:{kind:"user"},content:[{type:"text",text:"不对"}]}}),
    Buffer.from([0x28,0xb5,0x2f,0xfd,0x00]),
  ];
  writeFileSync(join(sess,"session.v4.jsonl.zstd"),Buffer.concat(parts));
  const empty=join(dir,"--D-empty--","session-99999999-2222-3333-4444-555555555555");
  mkdirSync(empty,{recursive:true});
  writeFileSync(join(empty,"session.v4.jsonl.zstd"),frame({type:"session",id:"session-99999999-2222-3333-4444-555555555555",cwd:"D://empty"}));

  const list=harnessCatalog(dir);
  assert.equal(list.length,1);
  assert.deepEqual([list[0].id,list[0].source,list[0].title,list[0].archived],[
    "session-11111111-2222-3333-4444-555555555555","harness","合并 来源",false,
  ]);
  const messages=harnessTranscript(list[0].id,dir);
  assert.deepEqual(messages.map(m=>[m.role,m.text]),[
    ["user","做一份报价"],["assistant","初稿"],["user","不对"],
  ]);
  assert.equal(messages[0].at,1700000000000);
  assert.deepEqual(signals(messages),{rounds:2,rework:1,rejects:1,gap:0});
  rmSync(dir,{recursive:true,force:true});
});
test("scan reuses the listed catalog and reads a thread in one page",async ()=>{
  let listCalls=0,turnCalls=0,seenLimit=0;
  const rpc=async (method,p)=>{
    if(method==="thread/list"){listCalls++;return {data:[{id:"a",updatedAt:1000,preview:"甲"}]};}
    turnCalls++;seenLimit=p.limit;
    return {data:[{id:"t1",startedAt:1700000000,items:[
      {type:"userMessage",content:[{type:"text",text:"做报价"}]},
      {type:"agentMessage",text:"初稿"},
    ]}]};
  };
  const memo={};
  await batch(rpc,{action:"list"},undefined,memo);
  assert.equal(listCalls,1);
  await batch(rpc,{action:"scan",ids:["a"]},undefined,memo);
  await batch(rpc,{action:"scan",ids:["a"]},undefined,memo);
  assert.equal(listCalls,1,"分批扫描不应反复重列目录");
  assert.equal(turnCalls,2);
  assert.ok(seenLimit>=50,"页长过小会串行往返多次");
  const fresh={};
  await batch(rpc,{action:"list"},undefined,fresh);
  assert.equal(listCalls,2,"刷新列表必须重读");
});


test("archived task ignores late session events",()=>{
  const task={archivedAt:1,seq:5,status:"受阻",log:[]};
  assert.equal(event(task,{seq:6,type:"turn/start"}),false);
  assert.equal(task.seq,5);assert.equal(task.status,"受阻");
});
