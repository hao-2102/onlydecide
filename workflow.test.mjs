import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { envelope, signals } from "./history.js";
const source = readFileSync(new URL("./client.js", import.meta.url), "utf8");
const flush = () => new Promise((r) => setTimeout(r, 15));
function start(test, existing = [], learning, client = {}) {
  const { window: w } = new JSDOM("<body></body>", {
    url: "https://localhost",
    runScripts: "outside-only",
  });
  const dialogs = w.HTMLDialogElement.prototype;
  if (learning) {
    Object.defineProperty(w.crypto,"subtle",{value:crypto.subtle});
    Object.assign(w,{Blob,Response,DecompressionStream});
  }
  dialogs.close = function () {
    this.open = false;
  };
  dialogs.showModal = function () {
    this.open = true;
  };
  const reviews = [],
    judgments = [];
  const opened = [];
  const requests = [],
    files = new Map();
  let send,
    dispose,
    seq = 0,
    reviewGate = null;
  w.__ModuleLoader__ = {
    load(m) {
      m.factory(client.require).apply({
        effect(f) {
          dispose = f();
        },
        sessions: {
          create: async () => "work",
          list: { getSnapshot: () => ({current:"active"}) },
        },
        remote: {
          session: {
            create: async (...args) => {
              assert.equal(args.length, 1);
              return {
                ok: true,
                value: { sessionId: learning ? "learn-" + (++learning.seq) : "review-" + reviews.length },
              };
            },
            async *follow({ address }) {
              client.onFollow?.(address.sessionId);
              if (address.sessionId.startsWith("learn-")) {
                if (learning.hold) await new Promise((r) => (learning.release = r));
                const text = learning.judges
                  ? learning.judges.shift() ?? ""
                  : learning.answer;
                yield {type:"snapshot",records:[
                  {event:{type:"assistant/message",data:{message:{content:[{type:"text",text}]}}}},
                  {event:{type:"turn/end",data:{reason:"stop"}}},
                ]};
                return;
              }
              if (address.sessionId.startsWith("review-")) {
                if (reviewGate) {
                  const gate = reviewGate;
                  await gate;
                }
                yield {
                  type: "snapshot",
                  records: [
                    {
                      event: {
                        type: "command/run",
                        data: { commandId: "r", name: "od-codex" },
                      },
                    },
                    {
                      event: {
                        type: "command/done",
                        data: {
                          commandId: "r",
                          kind: "success",
                          text:
                            judgments.shift() ||
                            "【通过】\n表格三条记录与指定地区、预算相符。",
                        },
                      },
                    },
                  ],
                };
                return;
              }
              while (true) yield await new Promise((r) => (send = r));
            },
            prompt: async (req) => {
              if (learning?.judges && String(req.sessionId).startsWith("learn-"))
                (learning.prompts ??= []).push(req.content[0].text);
              else requests.push(req.content[0].text);
              return { ok: true };
            },
          },
          commands: {
            execute: async (id, cmd) => {
              if (cmd.startsWith("/od-history ")) {
                const q=JSON.parse(cmd.slice(12));
                learning.calls.push(q.action);
                const data=q.action==="list"?learning.rows.map(({id,title,updated})=>({id,title,updated}))
                  :q.action==="scan"?learning.rows.filter(x=>q.ids.includes(x.id)).map(x=>({id:x.id,...signals(x.messages||[])}))
                  :learning.rows.find(x=>x.id===q.ids[0]);
                return {ok:true,value:{result:{kind:"success",text:JSON.stringify({part:envelope(data,q.key)})}}};
              }
              if (cmd === "/od-models")
                return {
                  ok: true,
                  value: {
                    result: {
                      kind: "success",
                      text: JSON.stringify([
                        { id: "a", label: "A", efforts: ["high", "ultra"] },
                        { id: "b", label: "B", efforts: ["high"] },
                      ]),
                    },
                  },
                };
              if (id.startsWith("review-")) {
                reviews.push(JSON.parse(cmd.slice(10)));
                return { ok: true, value: true };
              }
              requests.push(JSON.parse(cmd.slice(10)));
              return { ok: true, value: true };
            },
          },
          desktopFiles: {
            open: async (req) => {
              opened.push({ ...req });
              return { ok: true, value: { opened: true } };
            },
          },
          workspaceFiles: {
            stat: async (id, p) =>
              files.has(p)
                ? { ok: true, value: files.get(p) }
                : { ok: false, error: { code: "workspace-file/not-found" } },
          },
        },
        ...client.context,
      });
    },
  };
  w.localStorage["only-decide.v1"] = JSON.stringify(existing);
  w.eval(source);
  test.after(() => {
    dispose();
    w.close();
  });
  const root = w.document.body.firstChild.shadowRoot,
    $ = (s) => root.querySelector(s);
  const state = () => JSON.parse(w.localStorage["only-decide.v1"])[0];
  const click = async (s) => {
    $(s).click();
    await flush();
  };
  const finish = async (answer, kind = "success", tool = "") => {
    const events =
      state().engine === "codex"
        ? [
            ["command/run", { commandId: "c", name: "od-codex" }],
            ["command/done", { commandId: "c", text: answer, kind }],
          ]
        : [
            ["turn/start"],
            ...(tool ? [["tool/call", { name: tool }], ["tool/result", {}]] : []),
            [
              "assistant/message",
              { message: { content: [{ type: "text", text: answer }] } },
            ],
            ["turn/end", { reason: "stop" }],
          ];
    for (const [type, data] of events) {
      send({ event: { type, data, seq: ++seq } });
      await flush();
    }
  };
  const emit = async (event) => {
    send({ event: { ...event, seq: ++seq } });
    await flush();
  };
  const holdReview = () => {
    let release;
    reviewGate = new Promise((r) => (release = r));
    return () => {
      const fn = release;
      reviewGate = null;
      fn();
    };
  };
  return { click, $, state, finish, files, opened, requests, reviews, judgments, emit, holdReview, window: w };
}

function chooseEngine($, id) {
  const engine = $("#engine");
  engine.value = id;
  engine.dispatchEvent(new engine.ownerDocument.defaultView.Event("change", { bubbles: true }));
}
function typeInto($, selector, value) {
  const el = $(selector);
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event("input", { bubbles: true }));
}
function sampleText(summary, checks = [], question = "方向可以吗？", notDone = "完整制作与最终文件", body = "两行模拟样例\n第二行") {
  return [
    "【待决策】",
    body,
    "样例摘要：" + summary,
    ...checks.map((x) => "拟沿用：" + x),
    "请判断：" + question,
    "未做：" + notDone,
  ].join("\n");
}
function changeSelect($, selector, value) {
  const el = $(selector);
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event("change", { bubbles: true }));
}
test("WorkBuddy uses an explicit project, keeps its thread and rejects stale answers", async (t) => {
  const { click, $, state, finish, requests, reviews } = start(t);
  await click("#entry");
  $("#task").value = "计算总数";
  chooseEngine($, "workbuddy");
  assert.ok($("#auto").disabled && $("#judge").disabled && $("#images").hidden);
  assert.ok($("#useProject").parentElement.hidden);
  await click("#send");
  assert.match($("#err").textContent, /目录/);
  assert.equal(requests.length, 0);
  $("#cwd").value = "D:\\测试 项目";
  await click("#send");
  const { tag, receipt } = state().desktopRuns.workbuddy;
  assert.ok(requests[0].includes(tag) && requests[0].includes(receipt));
  assert.match(requests[0], /D:\\测试 项目/);
  assert.match(requests[0], /WorkBuddy/);
  assert.equal(state().auto, false);
  const answer = "【待验收】总数 81\n核验 1：通过｜23+41+17\n局限：无\n";
  await finish(answer + receipt, "success", "cua_run_code");
  assert.equal(state().status, "待验收");
  assert.ok(!$("#body").textContent.includes(receipt));
  $("#reply textarea").value = "补充第二项";
  await click("#send");
  const next = state().desktopRuns.workbuddy;
  assert.equal(next.tag, tag);
  assert.notEqual(next.receipt, receipt);
  assert.match(requests[1], /必须找回原对话/);
  assert.match(requests[1], /补充第二项/);
  await finish(answer + receipt, "success", "cua");
  assert.equal(state().status, "受阻");
  assert.equal(requests.length, 2);
  await click("#readDesktop");
  assert.match(requests[2], /本轮只读取/);
  assert.doesNotMatch(requests[2], /补充第二项/);
  assert.ok(requests[2].includes(next.receipt));
  await finish(answer + "核验 2：通过｜第二项为 41\n" + next.receipt, "success", "cua");
  assert.equal(state().status, "待验收");
  assert.equal(reviews.length, 0);
});
test("Doubao text mode excludes cwd and prior results, requires actual desktop tool activity", async (t) => {
  const { click, $, state, finish, requests } = start(t, [{
    id: "work", engine: "harness", seq: 0, title: "写一行介绍",
    answer: "【受阻】历史内部记录", status: "受阻", log: [], cwd: "D:\\internal",
  }]);
  await click("#entry");
  chooseEngine($, "doubao");
  assert.equal($("#useProject").checked, false);
  $("#reply textarea").value = "改成口语";
  await click("#send");
  assert.match(requests[0], /豆包/);
  assert.doesNotMatch(requests[0], /internal|历史内部记录/);
  assert.match(requests[0], /只发送给定文字/);
  await finish("【待验收】测试\n" + state().desktopRuns.doubao.receipt);
  assert.equal(state().status, "受阻");
  assert.equal(requests.length, 1);
});
test("manual fallback matches the round and checks local deliverables without sending again", async (t) => {
  const { click, $, state, finish, requests, files } = start(t);
  await click("#entry");
  $("#task").value = "生成结果";
  $("#cwd").value = "D:\\work";
  chooseEngine($, "doubao");
  await click("#useProject");
  await click("#send");
  assert.match(requests[0], /核对目录 D:\\work/);
  await finish("【受阻】授权未完成");
  const { receipt } = state().desktopRuns.doubao;
  assert.ok($("#desktopPacket").value.endsWith(receipt));
  assert.ok($("#useProject").disabled);
  const report = "【待验收】[结果](./result.txt)\n核验 1：通过｜数据已逐条核对\n局限：无\n";
  $("#desktopReply").value = report + "OD-R-00000000";
  await click("#importDesktop");
  assert.equal(state().status, "受阻");
  files.set("result.txt", { version: 1, bytes: 3 });
  $("#desktopReply").value = report + receipt;
  await click("#importDesktop");
  assert.equal(state().status, "待验收");
  assert.equal(state().audit.files[0].path, "result.txt");
  assert.equal(requests.length, 1);
});
test("manual transfer skips the model and keeps the task tag across follow-ups", async (t) => {
  const { click, $, state, requests } = start(t);
  await click("#entry");
  $("#task").value = "写一句开场白";
  chooseEngine($, "doubao");
  await click("#manualDesktop");
  await click("#send");
  const { tag, receipt } = state().desktopRuns.doubao;
  assert.equal(state().status, "待转交");
  assert.ok($("#desktopPacket").closest("details").open);
  assert.ok(!$("#readDesktop"));
  $("#desktopReply").value = "【待决策】用什么语气？\n" + receipt;
  await click("#importDesktop");
  assert.equal(state().status, "待决策");
  $("#reply textarea").value = "亲切";
  await click("#send");
  assert.equal(state().desktopRuns.doubao.tag, tag);
  assert.notEqual(state().desktopRuns.doubao.receipt, receipt);
  assert.match($("#desktopPacket").value, /亲切/);
  assert.equal(requests.length, 0);
});
test("desktop automation cannot overlap across clients", async (t) => {
  const { click, $, requests } = start(t, [{
    id: "active", engine: "workbuddy", seq: 0, title: "进行中", running: true, log: [],
  }]);
  await click("#entry");
  await click("#add");
  $("#task").value = "生成文字";
  chooseEngine($, "doubao");
  await click("#send");
  assert.match($("#err").textContent, /已有桌面任务/);
  assert.equal(requests.length, 0);
});
test("new version replaces old paths, renders bold links and runs only the requested review model", async (t) => {
  const { click, $, state, files, requests, reviews } = start(t, [
    {
      id: "work",
      title: "交付",
      seq: 1,
      engine: "codex",
      judge: true,
      status: "需复核",
      answer: "【待验收】完成 V3\n**[压缩包](./V3.zip)**",
      log: [],
      required: ["V2.zip"],
      audit: {
        files: [{ path: "V3.zip", version: 2, bytes: 51 }],
        gaps: ["本轮遗漏此前交付链接 · V2.zip"],
      },
    },
  ]);
  files.set("V3.zip", { version: 2, bytes: 51 });
  await click("#entry");
  assert.equal($("#send").textContent, "只评审新版");
  assert.doesNotMatch($("#body").textContent, /V2|\[压缩包\]/);
  assert.equal($("#body article .asset").dataset.path, "V3.zip");
  await click("#pickModel");
  assert.equal($("#execModel").options.length, 3);
  $("#execModel").value = "a";
  $("#execModel").onchange();
  $("#execEffort").value = "ultra";
  $("#execEffort").onchange();
  $("#reviewEffort").value = "ultra";
  $("#reviewEffort").onchange();
  $("#reviewModel").value = "b";
  $("#reviewModel").onchange();
  assert.equal($("#reviewEffort").value, "");
  $("#reviewEffort").value = "high";
  $("#reviewEffort").onchange();
  assert.equal(state().effort, "ultra");
  await click("#pickModel");
  assert.equal(state().model, "a");
  await click("#send");
  assert.equal(reviews[0].model, "b");
  assert.equal(reviews[0].effort, "high");
  assert.equal(requests.length, 0);
  assert.equal(state().status, "待验收");
});
test("Codex model follows execution, resume, automatic repair and review", async (t) => {
  const { click, $, finish, requests, reviews } = start(t);
  await click("#entry");
  $("#task").value = "评估试卖";
  $("#engine").value = "codex";
  $("#engine").dispatchEvent(
    new ($("#engine").ownerDocument.defaultView.Event)("change"),
  );
  await click("#reloadModels");
  $("#execModel").value = "b";
  $("#execModel").onchange();
  $("#execEffort").value = "high";
  await click("#send");
  assert.equal(requests[0].model, "b");
  await finish("【待验收】缺证据");
  assert.equal(requests[1].model, "b");
  assert.equal(requests[0].effort, "high");
  assert.equal(requests[1].effort, "high");
  assert.equal(requests[1].resume, true);
  await finish(
    "【待验收】调研完成\n目的：评估试卖\n标杆：同类市场\n检视：核对三份报价\n核验 1：通过｜报价单比对\n局限：无",
  );
  assert.equal(reviews[0].model, "b");
});
test("a lost wait reconnects to the same worker without submitting another prompt", async (t) => {
  const { click, $, state, requests, finish } = start(t);
  await click("#entry");
  $("#task").value = "写一段摘要";
  $("#engine").value = "codex";
  $("#engine").onchange();
  await click("#send");
  assert.equal(requests[0].background, true);
  const ticket = "01234567-aaaa-bbbb-cccc-000000000001";
  await finish("OD_WAIT " + ticket);
  assert.equal(state().running, true);
  assert.equal(requests[1].wait, ticket);
  await finish("This operation was aborted", "error");
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(state().running, true);
  assert.equal(requests[2].wait, ticket);
  await finish("【待验收】摘要已完成\n核验 1：通过｜覆盖了三条要点\n局限：无");
  assert.equal(state().status, "待验收");
  assert.equal(requests.filter((x) => x.text).length, 1);
});
test("failed session creation retries only the review", async (t) => {
  const { click, state, requests, reviews } = start(t, [
    {
      id: "work",
      engine: "codex",
      bound: true,
      seq: -1,
      title: "样品",
      answer: "【待验收】已有成品",
      status: "需复核",
      verdict: {
        result: "无法核实",
        reason: "client api: session/create expected 1 argument(s), got 2",
      },
      log: [],
    },
  ]);
  await click("#entry");
  await click("#retryJudge");
  assert.equal(state().status, "待验收");
  assert.equal(requests.length, 0);
  assert.equal(reviews.length, 1);
});
test("interrupted project can be checked in its own directory without resubmitting", async (t) => {
  const { click, $, requests } = start(t, [
    {
      id: "work",
      engine: "codex",
      seq: 4,
      title: "D:\\work\\project\n做手机端",
      cwd: "D:\\old",
      error: "This operation was aborted",
      status: "受阻",
      log: [],
    },
  ]);
  await click("#entry");
  await click("#recover");
  assert.equal($("#cwd").value, "D:\\work\\project");
  assert.equal($("#mode").value, "read");
  assert.equal(requests.length, 0);
});
test("vague design starts with a small trial sample and shows editable proposed standards", async (t) => {
  const { click, $, requests, finish, state } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计一款品牌海报");
  assert.equal($("#startMode").value, "demo");
  assert.match($("#startReason").textContent, /方向|试做|小样/);
  await click("#send");
  assert.match(requests[0], /本轮处于试做阶段/);
  assert.match(requests[0], /拟沿用：/);
  await finish(
    "【待决策】\n海报主视觉两行样例\n样例摘要：标题旁展示主色与卖点\n拟沿用：每张保留一条有依据的推荐理由\n拟沿用：没有可靠记录时显示未知\n请判断：这两行能否决定先做哪张？\n未做：完整系列与真实素材",
  );
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.candidate.rev, state().rev);
  assert.match($("#body").textContent, /等你看样 · 第 1 版/);
  assert.match($("#trialChecks").textContent + $("#trialChecks").innerHTML, /没有可靠记录时显示未知/);
  assert.equal($("#accept").hidden, true);
  assert.equal(requests.length, 1);
});

test("trial Q&A keeps the sample and does not dispatch or bump the version", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, requests, finish, state } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计一款品牌海报");
  await click("#send");
  await finish(
    "【待决策】\n主视觉两行样例\n样例摘要：标题旁展示主色\n拟沿用：每条保留推荐理由\n请判断：方向可以吗？\n未做：完整系列",
  );
  const rev = state().rev, round = state().trial.round;
  const c = state().trial.candidate;
  learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "discuss", quote: "为什么", changes: [], reason: "先把信息主次分开确认。" }));
  typeInto($, "#reply textarea", "为什么把这条放前面？");
  await click("#send");
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(state().trial.round, round);
  assert.equal(state().rev, rev);
  assert.equal(state().trial.candidate.rev, c.rev);
  assert.match($("#trialReply").textContent, /先把信息主次分开确认/);
  assert.match(learning.prompts[0], /用户本轮原话/);
  assert.match(learning.prompts[0], /当前试做：第 1 版/);
});

test("explicit natural-language approval starts full production using only effective standards", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, requests, finish, state } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计一款品牌海报");
  await click("#send");
  await finish(
    "【待决策】\n第二版样例\n样例摘要：标题旁展示主色\n拟沿用：每条保留推荐理由\n请判断：方向可以吗？\n未做：完整系列",
  );
  const c = state().trial.candidate;
  learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "就按这版做完，标题短一点", changes: ["标题短一点"], reason: "同意按当前样例完成完整版并修改标题" }));
  typeInto($, "#reply textarea", "就按这版做完，标题短一点");
  await click("#send");
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "full");
  assert.equal(state().trial.confirmed.quote, "就按这版做完，标题短一点");
  assert.deepEqual(state().trial.confirmed.changes, ["标题短一点"]);
  const prompt = requests[1];
  assert.match(prompt, /用户已在试做阶段确认第 1 版样例/);
  assert.match(prompt, /已确认样例标准（第 1 版）：每条保留推荐理由/);
  assert.match(prompt, /已确认样例标准（第 1 版）：标题短一点/);
  assert.doesNotMatch(prompt, /本轮处于试做阶段/);
  assert.equal(state().running, true);
  assert.match(state().progress, /正在按第 1 版制作完整版/);
  // 第一版建议与试做过程要求不进入逐项核验；确认后才能验收。
  assert.equal($("#accept").hidden, true);
});
test("manual review of a legacy delivery cannot trigger execution or acceptance", async (t) => {
  const { click, state, requests, reviews, judgments } = start(t, [
    {
      id: "work",
      engine: "codex",
      bound: true,
      seq: -1,
      title: "交付样品",
      answer: "【待验收】完成",
      status: "待验收",
      log: [],
    },
  ]);
  await click("#entry");
  judgments.push("【返工】交付里缺少可实际查看的样品");
  await click("#independent");
  assert.equal(requests.length, 0);
  assert.equal(reviews.length, 1);
  assert.equal(state().status, "需复核");
  assert.ok(!state().done);
});
test("explicit file requirement cannot disappear and disabled repair costs no extra request", async (t) => {
  const { click, $, state, finish, requests } = start(t);
  await click("#entry");
  $("#task").value = "调研成本";
  $("#criteria").value = "文件：报价.csv";
  $("#auto").checked = false;
  await click("#send");
  await finish(
    "【待验收】\n三份报价\n核验 1：通过｜报价单第三页\n核验 2：通过｜已写入报价表\n局限：无",
  );
  assert.equal(requests.length, 1);
  assert.equal(state().status, "需复核");
  assert.match($("#body").textContent, /报价.csv/);
  assert.ok($("#accept").hidden);
});
test("restore legacy receipt, no automatic request, review keeps original decision", async (t) => {
  const { click, $, requests, state, finish } = start(t, [
    {
      id: "work",
      engine: "codex",
      bound: true,
      write: false,
      seq: -1,
      title: "试卖",
      limits: "不发布",
      answer: "【待验收】样品",
      status: "待验收",
      log: [{ text: "我 · 暂时只出样" }],
    },
  ]);
  await click("#entry");
  assert.equal(requests.length, 0);
  assert.match($("#history").textContent, /只出样/);
  await click("#review");
  assert.match(requests[0].text, /暂时只出样/);
  assert.equal(requests[0].resume, true);
  await finish("【待验收】样品");
  assert.equal(requests.length, 1);
  assert.equal(state().status, "需复核");
});
test("switching engines carries decisions and constraints without previous reply text", async (t) => {
  const { click, $, finish, requests } = start(t);
  await click("#entry");
  $("#task").value = "找资料";
  $("#limits").value = "不能联系供应商";
  await click("#send");
  await finish("【待决策】\n问题：地区\n选项：江浙\n选项：华北");
  await click('[data-choice="1"]');
  await click("#send");
  await finish("【受阻】缺少本地价格表");
  $("#engine").value = "codex";
  $("#engine").onchange();
  $("#reply textarea").value = "先查公开信息";
  await click("#send");
  assert.equal(requests[2].resume, false);
  for (const phrase of ["不能联系供应商", "华北", "先查公开信息"])
    assert.ok(requests[2].text.includes(phrase));
  assert.equal(requests[2].text.includes("缺少本地价格表"), false);
});
test("two decisions, same thread, missing deliverable, repair, changed file blocks acceptance", async (t) => {
  const { click, $, state, finish, files, requests } = start(t);
  await click("#entry");
  $("#task").value = "评估试卖";
  $("#engine").value = "codex";
  $("#engine").onchange();
  $("#mode").value = "write";
  await click("#send");
  assert.equal(requests[0].resume, false);
  await finish(
    "【待决策】\n问题：预算？\n建议：先验证\n选项：零广告费\n选项：延后\n问题：渠道？\n选项：线下\n选项：线上",
  );
  await click('[data-q="0"]');
  assert.equal($("#send").disabled, true);
  await click('[data-q="1"][data-choice="1"]');
  assert.equal(requests.length, 1);
  await click("#send");
  assert.equal(requests[1].resume, true);
  assert.match(requests[1].text, /零广告费/);
  assert.match(requests[1].text, /线上/);
  const result =
    "【待验收】\n[测算](./试卖.csv)\n核验 1：通过｜核对三份报价\n核验 2：通过｜线上零投放\n局限：未发布\n目的：核对线上试卖成本\n标杆：同地区三份报价\n检视：核对表内三条记录均未计入广告";
  await finish(result);
  assert.equal(state().repaired, true);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].write, true);
  assert.equal(requests[2].resume, true);
  assert.match(requests[2].text, /试卖.csv/);
  files.set("试卖.csv", { bytes: 50, version: 1 });
  await finish(result);
  assert.equal(state().status, "待验收");
  files.set("试卖.csv", { bytes: 50, version: 2 });
  await click("#accept");
  assert.equal(state().status, "需复核");
  assert.ok(!state().done);
  assert.equal(requests.length, 3);
});
test("Harness incomplete evidence is retried only once, then corrected and accepted", async (t) => {
  const { click, $, state, finish, requests } = start(t);
  await click("#entry");
  $("#task").value = "调研";
  await click("#send");
  await finish("【待验收】完成");
  await finish("【待验收】还是缺证据");
  assert.equal(requests.length, 2);
  assert.equal(state().status, "需复核");
  assert.ok($("#accept").hidden);
  $("#reply textarea").value = "仅本地";
  await click("#send");
  await finish(
    "【待验收】\n完整结论\n核验 1：通过｜访谈记录第七页\n核验 2：通过｜仅本地查证\n局限：样本少\n目的：检验需求\n标杆：访谈原话与结论相符\n检视：第七页与第八页支持不同观点，已并列说明",
  );
  await click("#accept");
  assert.equal(state().done, true);
});
test("local instruction preserves quality, isolated review rejects false success and rechecks the revision", async (t) => {
  const { click, $, state, requests, reviews, judgments, finish, files } =
    start(t);
  await click("#entry");
  $("#task").value = "设计一套鼠标指针";
  changeSelect($, "#startMode", "direct");
  $("#engine").value = "codex";
  $("#engine").dispatchEvent(
    new ($("#engine").ownerDocument.defaultView.Event)("change"),
  );
  await click("#send");
  await finish("【待决策】需要确认风格");
  $("#reply textarea").value = "不够精细，要有表现力";
  await click("#send");
  await finish("【待决策】参考图从哪来");
  $("#reply textarea").value = "你自己去网上找";
  await click("#send");
  assert.match(requests[2].text, /2\. 用户决定或反馈.*表现力/);
  assert.doesNotMatch(requests[2].text, /3\. .*网上找/);
  files.set("a.png", { bytes: 500, version: 1 });
  const output =
    "【待验收】\n![预览](a.png)\n核验 1：通过｜图片已核对\n核验 2：通过｜像素完全一致\n目的：给玩家分享\n标杆：各状态一眼可辨\n检视：自报优秀\n局限：未安装";
  judgments.push(
    "【返工】同一张脸只变图标，表情缺少差异",
    "【通过】不同状态的表情和动作已有明确区别",
  );
  await finish(output);
  assert.equal(reviews[0].write, false);
  assert.equal(reviews[0].resume, false);
  assert.doesNotMatch(reviews[0].text, /自报优秀|像素完全一致/);
  assert.match(requests[3].text, /表情缺少差异/);
  assert.equal(state().running, true);
  files.set("a.png", { bytes: 600, version: 2 });
  await finish(output);
  assert.equal(reviews.length, 2);
  assert.equal(state().status, "待验收");
  assert.match($("#body").textContent, /独立评审/);
});
test("direction preview cannot be skipped, a premature 待验收 stays a trial sample", async (t) => {
  const { click, $, finish, state, reviews, requests } = start(t);
  await click("#entry");
  $("#task").value = "设计";
  changeSelect($, "#startMode", "demo");
  $("#auto").checked = false;
  await click("#send");
  assert.match(requests[0], /本轮处于试做阶段/);
  // 即使模型误报待验收，也不能进入验收、独立评审或返工。
  await finish("【待验收】全部完成\n样例摘要：一版草图\n拟沿用：保持当前方向\n请判断：方向可以吗？\n未做：完整制作");
  assert.notEqual(state().status, "待验收");
  assert.equal(state().trial.phase, "trial");
  assert.equal(reviews.length, 0);
  assert.match($("#body").textContent, /仍在试做，请确认方向/);
  assert.equal($("#accept").hidden, true);
});

test("desktop file cards use verified paths, separate reveal and never launch scripts", async (t) => {
  const { click, $, files, opened } = start(t, [{
    id: "work", title: "分享", seq: 1, status: "待查看", log: [],
    answer: "[分享版](质量/分享%20A.html) [表格](表.xlsx) [脚本](run.cmd) [越界](../x.html)",
  }]);
  await click("#entry");
  const path = "D:/项目/质量/分享 A.html";
  await click(".fileCard .asset");
  assert.match($("#err").textContent, /找不到文件/);
  files.set("质量/分享 A.html", { absolutePath: path });
  files.set("表.xlsx", { absolutePath: "D:/项目/表.xlsx" });
  files.set("run.cmd", { absolutePath: "D:/项目/run.cmd" });
  await click(".fileCard .asset");
  assert.equal($("#err").textContent, "");
  await click('[data-action="reveal"]');
  await click('[data-path="表.xlsx"]');
  await click('[data-path="run.cmd"]');
  assert.equal($('[data-path="../x.html"]'), null);
  assert.deepEqual(opened, [
    { path }, { path, action: "reveal" }, { path: "D:/项目/表.xlsx" },
    { path: "D:/项目/run.cmd", action: "reveal" },
  ]);
});

async function deepTask(t, goal = "分析市场数据报告") {
  const app = start(t);
  const { click, $ } = app;
  await click("#entry");
  $("#task").value = goal;
  $("#level").value = "深入";
  $("#engine").value = "codex";
  $("#engine").dispatchEvent(new ($("#engine").ownerDocument.defaultView.Event)("change"));
  await click("#send");
  return app;
}
const evidence = "【待验收】分析结果\n核验 1：通过｜抽查两份原始统计\n目的：辅助选择\n标杆：对比同类统计\n检视：交叉检验单位\n局限：无";

test("deep review fixes two distinct defects and rechecks without auto-accepting", async (t) => {
  const { requests, reviews, finish, judgments, state } = await deepTask(t);
  judgments.push("【返工】第二行混用不同统计单位，请统一", "【返工】末尾缺少关键假设的反例说明", "【通过】两处问题都已修正，能核实计算依据");
  await finish(evidence);
  await finish(evidence + "。");
  await finish(evidence + "。。");
  assert.equal(requests.length, 3);
  assert.equal(reviews.length, 3);
  assert.match(reviews[2].text, /抽查计算/);
  assert.match(reviews[2].text, /不同统计单位/);
  assert.match(requests[2].text, /关键假设/);
  assert.equal(state().status, "待验收");
  assert.ok(!state().done);
});

test("repeated rejection and explicit one-retry cap each stop the loop", async (t) => {
  for (const cap of [1, 2]) {
    const { click, $, finish, judgments, state, requests } = start(t);
    await click("#entry");
    $("#task").value = "调研";
    $("#level").value = "深入";
    $("#retryLimit").value = String(cap);
    $("#judge").checked = true;
    await click("#send");
    judgments.push("【返工】来源有冲突，需要重新核对", cap === 1 ?
      "【返工】仍需补全对照组样本量" : "【返工】来源有冲突，需要重新核对");
    await finish(evidence);
    await finish(evidence);
    assert.equal(requests.length, 2);
    assert.equal(state().status, "需复核");
    if (cap === 2) assert.match(state().audit.gaps.join(""), /停止自动返工/);
  }
});

test("late-stage blocker is reconsidered once, original decision is passed through", async (t) => {
  const { click, finish, judgments, reviews, requests, state } = await deepTask(t);
  await finish("【待决策】\n问题：交付阶段？\n选项：内部评阅\n选项：准备正式版");
  await click('[data-choice="0"]');
  await click("#send");
  judgments.push("【后续提醒】仅发布前需要核实，内部评阅稿已完成");
  await finish("【受阻】内部稿已完成，缺上线前核对资料");
  assert.equal(reviews[0].write, false);
  assert.match(reviews[0].text, /交付阶段？ → 内部评阅/);
  assert.match(requests[2].text, /禁止修改文件/);
  await finish("【受阻】仍无法确认当前数据");
  assert.equal(reviews.length, 1);
  assert.equal(state().status, "受阻");
});

test("real tradeoffs remain for the user", async (t) => {
  const { click, finish, judgments, requests, state, $ } = await deepTask(t);
  await finish("【待决策】先确认范围");
  $("#reply textarea").value = "国内市场";
  await click("#send");
  judgments.push("【待决策】新增样本范围会影响成本，需要用户决定");
  await finish("【待决策】\n问题：扩大样本？\n选项：是\n选项：否");
  assert.equal(requests.length, 2);
  assert.equal(state().status, "待决策");
  assert.ok($('[data-choice="0"]'));
});

test("only supported habits are suggested, saved by choice and isolated by directory", async (t) => {
  const { click, $, finish, state } = start(t);
  await click("#entry");
  $("#cwd").value = "D:/work";
  $("#cwd").onchange();
  $("#task").value = "整理记录，每次先写结论";
  await click("#send");
  await finish("【待决策】需要补充\n偏好：红色\n偏好依据：用红色标记");
  assert.equal($("#habits").childElementCount, 0);
  $("#reply textarea").value = "每次先写结论";
  await click("#send");
  await finish("【待验收】结论\n核验 1：通过｜整理完成\n核验 2：通过｜开头已写总结\n局限：无\n偏好：结论先行\n偏好依据：每次先写结论");
  assert.equal(state().habits.length, 1);
  await click("#accept");
  await click("#add");
  assert.equal($("#preference").value, "");
  await click("#habits button");
  assert.equal($("#preference").value, "结论先行");
  await click("#savePref");
  for (const [dir, value] of [["D:/other", ""], ["d:/WORK/", "结论先行"]]) {
    $("#cwd").value = dir;
    $("#cwd").onchange();
    assert.equal($("#preference").value, value);
  }
  await click("#forgetPref");
  $("#cwd").onchange();
  assert.equal($("#preference").value, "");
});

test("reusing a decision requires a real quote, and permissions never enter triage", async (t) => {
  for (const [question, quote, expected] of [
    ["范围是哪里？", "华北地区", 3],
    ["范围是哪里？", "华南地区", 2],
    ["是否授权发布？", "华北地区", 2],
  ]) {
    const { click, finish, judgments, reviews, requests, $ } = await deepTask(t);
    await finish("【待决策】确认范围");
    $("#reply textarea").value = "华北地区";
    await click("#send");
    judgments.push("【复用决定】原话“" + quote + "”已给出范围");
    await finish("【待决策】\n问题：" + question + "\n选项：确认\n选项：取消");
    assert.equal(requests.length, expected);
    assert.equal(reviews.length, question.includes("授权") ? 0 : 1);
  }
});

test("encoded file references collapse in old tasks without changing the stored prompt", async (t) => {
  const uri = "file:///D:/02%20%E4%BA%A7%E5%93%81/site/cycle.html";
  const title = "参考周期页面（" + uri + "）。继续打磨。";
  const { $, click, state, opened } = start(t, [{
    id: "work", title, quality: true, seq: 1, status: "待查看",
    answer: "资料 " + uri + "。", log: [{ text: title, at: 1 }], orders: [title],
    limits: '使用"D:\\02 产品设计\\02 测试\\旧版页面\\20261210 官网调整\\报表.xlsx"的数据',
  }]);
  await click("#entry");
  assert.doesNotMatch($("#list").textContent, /file:|%E4/);
  for (const id of ["basis", "brief", "body", "history", "log"]) {
    const ref = $("#" + id + " .pathRef");
    assert.equal(ref.firstElementChild.textContent, "cycle.html");
    assert.equal(ref.title, "D:/02 产品/site/cycle.html");
    assert.ok(ref.lastElementChild.hidden);
  }
  assert.match($("#basis").textContent, /继续打磨/);
  assert.equal($("#brief .note .pathRef").firstElementChild.textContent, "报表.xlsx");
  await click("#basis .pathRef");
  assert.equal($("#basis .pathRef").lastElementChild.hidden, false);
  await click("#basis .pathRef");
  assert.ok($("#basis .pathRef").lastElementChild.hidden);
  assert.equal(state().title, title);
  assert.deepEqual(opened, []);
});

test("new Codex jobs expose both permissions, default to automatic review and lock on send", async (t) => {
  for (const readOnly of [false, true]) {
    const { click, $, requests } = start(t);
    await click("#entry");
    assert.ok($("#permissions").hidden);
    $("#task").value = "整理已有记录";
    $("#engine").value = "codex";
    $("#engine").dispatchEvent(new ($("#engine").ownerDocument.defaultView.Event)("change"));
    assert.equal($("#permissions").hidden, false);
    assert.equal($('[data-mode="write"]').getAttribute("aria-pressed"), "true");
    if (readOnly) await click('[data-mode="read"]');
    await click("#send");
    assert.equal(requests[0].write, !readOnly);
    assert.ok($('[data-mode="write"]').disabled);
    assert.ok($('[data-mode="read"]').disabled);
    assert.equal($("#permissionBadge").textContent, readOnly ? "只读" : "自动审批");
  }
});

test("blocked read-only job prepares an editable, independent automatic-approval draft", async (t) => {
  const old = {
    id: "original", title: "分析首页", engine: "codex", write: false, bound: true,
    cwd: "D:/stats", criteria: "列出表格", limits: "不外发", orders: ["分省统计"],
    model: "a", effort: "high", reviewModel: "b", reviewEffort: "high",
    status: "受阻", answer: "【受阻】approval request failed", log: [], seq: 5,
  };
  const { click, $, requests, state } = start(t, [old]);
  await click("#entry");
  await click("#retryApproval");
  assert.equal(requests.length, 0);
  assert.equal(state().write, false);
  assert.equal($("#cwd").value, old.cwd);
  assert.equal($("#task").value, old.title);
  assert.equal($("#mode").value, "write");
  assert.equal($("#execModel").value, "a");
  assert.equal($("#reviewEffort").value, "high");
  await click("#send");
  assert.equal(state().previousSession, old.id);
  assert.notEqual(state().id, old.id);
  assert.equal(requests[0].resume, false);
  assert.equal(requests[0].write, true);
  assert.equal(requests[0].effort, "high");
  for (const text of [old.title, old.limits, old.criteria, ...old.orders])
    assert.ok(requests[0].text.includes(text));
});

async function waitForUI(fn) {
  for(let i=0;i<200;i++) {
    if(fn()) return;
    await flush();
  }
  assert.fail("没有收到预期界面状态");
}
const lesson = {
  rule:"在结论前后给出可追踪的依据",test:"逐个核对来源和统计区间",
  tags:"分析,调研",except:"纯翻译",evidence:"请注明样本区间",
};
test("case study uses Harness, must be enabled and never transmits original material to a task",async t=>{
  const {click,$,requests,state}=start(t,[],{seq:0,answer:JSON.stringify({
    summary:"标注了来源与样本区间",rules:[lesson]
  })});
  await click("#entry");await click("#experience");await click('[data-tab="cases"]');
  $("#exampleTitle").value="一份简报";
  $("#exampleBody").value="范例原文ABC";
  await click('[data-exp="saveCase"]');
  assert.equal(requests.length,0);
  await click('[data-exp="studyCase"]');
  assert.match(requests[0],/范例原文ABC/);
  assert.match($("#experienceBody").textContent,/待确认 1/);
  await click('[data-exp="toggle"]');
  await click("#expClose");
  $("#task").value="分析行业样本";
  await click("#send");
  assert.equal(state().standards.length,1);
  assert.ok(requests[1].includes(lesson.test));
  assert.doesNotMatch(requests[1],/范例原文ABC|请注明样本区间/);
});
test("history shows a repeated ID once and selects same-title threads separately",async t=>{
  const id=crypto.randomUUID(),updated=Date.now()-12*86400000;
  const row={id,updated,title:"同名"};
  const {click,$}=start(t,[],{seq:0,calls:[],rows:[
    {...row,title:"旧标题",updated:updated-1000},row,row,{...row,id:crypto.randomUUID()}
  ]});
  await click("#entry");await click("#experience");await click('[data-tab="history"]');
  await waitForUI(()=>$("[data-thread]"));
  assert.equal($("#expCount").textContent,"已选 0 / 2");
  assert.doesNotMatch($("#historyRows").textContent,/旧标题/);
  await click("[data-thread]");
  assert.equal($("#historyRows").querySelectorAll(":checked").length,1);
  assert.equal($("#expCount").textContent,"已选 1 / 2");
  await click('[data-exp="select"]');
  assert.equal($("#expCount").textContent,"已选 2 / 2");
  await click('[data-exp="select"]');
  assert.equal($("#expCount").textContent,"已选 0 / 2");
});
test("encrypted catalog filters recent threads, only selected text reaches Harness, invented quotes are ignored",async t=>{
  const id=crypto.randomUUID();
  const data={seq:0,calls:[],rows:[
    {id,title:"历史会话",updated:Date.now()-11*86400000,messages:[
      {role:"user",text:"请注明样本区间。 A@example.org"}, {role:"assistant",text:"最终交付已完成"}
    ]},
    {id:crypto.randomUUID(),title:"活跃任务",updated:Date.now(),messages:[]},
  ],answer:JSON.stringify({outcome:"已实际采用",outcomeQuote:"用户很满意",summary:"已交付，未确认",rules:[lesson,{...lesson,rule:"无依据",evidence:"最终交付已完成"}]})};
  const {click,$,requests,state}=start(t,[],data);
  await click("#entry");await click("#experience");await click('[data-tab="history"]');
  await waitForUI(()=>$("[data-thread]"));
  assert.doesNotMatch($("#historyRows").textContent,/活跃任务/);
  await click("[data-thread]");
  assert.equal(requests.length,0);
  await click("#expLearn");
  await waitForUI(()=>$('[data-exp="toggle"]'));
  assert.deepEqual(data.calls,["list","scan","read"]);
  assert.match(requests[0],/请注明样本区间/);
  assert.doesNotMatch(requests[0],/A@example.org/);
  assert.match($("#experienceBody").textContent,/可能已采用/);
  assert.doesNotMatch($("#experienceBody").textContent,/无依据/);
  const result=$("[data-result]");
  assert.equal(result.selectedOptions[0].textContent,"AI · 可能已采用");
  result.value="已复制或截图采用";
  result.dispatchEvent(new result.ownerDocument.defaultView.Event("change",{bubbles:true}));
  await click('[data-tab="history"]');
  await click("#expLearn");
  await waitForUI(()=>$("[data-result]"));
  assert.equal($("[data-result]").value,"已复制或截图采用");
  assert.match(requests[1],/已复制或截图采用/);
  await click("#expClose");
  $("#task").value="分析市场";
  await click("#send");
  assert.equal(state().standards.length,0);
  assert.doesNotMatch(requests[2],/逐个核对来源和统计区间/);
});
test("imported JSON previews locally and hides progress without revisiting original threads",async t=>{
  const data={seq:0,calls:[],rows:[],answer:JSON.stringify({outcome:"明确认可",outcomeQuote:"这个可以",summary:"认可",rules:[]})};
  const {click,$,requests}=start(t,[],data);
  await click("#entry");await click("#experience");await click('[data-tab="history"]');
  await waitForUI(()=>$("#historyRows").textContent.includes("没有匹配"));
  const imported={format:"only-decide/1",source:"codex",threads:[{
    id:crypto.randomUUID(),updated:Date.now(),title:"本机导入",
    messages:[{role:"user",text:"请给一份清单"},{role:"assistant",phase:"commentary",text:"进度消息"},
      {role:"assistant",text:"最终结果"},{role:"user",text:"这个可以"}]
  }]};
  const file=$("#expImport");
  Object.defineProperty(file,"files",{value:[{text:async()=>JSON.stringify(imported)}]});
  file.dispatchEvent(new file.ownerDocument.defaultView.Event("change",{bubbles:true}));
  await waitForUI(()=>$("[data-thread]"));
  await click("[data-thread]");await click("#expPreview");
  assert.equal($("#expExport").disabled,true);
  assert.match($("#expDetail").textContent,/最终结果/);
  assert.doesNotMatch($("#expDetail").textContent,/进度消息/);
  assert.equal(requests.length,0);
  await click("#expLearn");
  await waitForUI(()=>$("[data-result]"));
  assert.deepEqual(data.calls,["list"]);
  assert.doesNotMatch(requests[0],/进度消息/);
  assert.equal($("[data-result]").selectedOptions[0].textContent,"AI · 明确认可");
});
test("recommendation surfaces rework and rejection with reasons, never auto-selects",async t=>{
  const stale=Date.now()-12*86400000;
  const data={seq:0,calls:[],rows:[
    {id:crypto.randomUUID(),title:"反复返工",updated:stale,messages:[
      {role:"user",text:"做个海报",at:1700000000},
      {role:"assistant",text:"初稿",at:1700003600},
      {role:"user",text:"不对",at:1700007200},
      {role:"assistant",text:"第二版",at:1700010800},
      {role:"user",text:"还是不像",at:1700014400},
      {role:"assistant",text:"第三版",at:1700018000},
      {role:"user",text:"可以",at:1700021600},
    ]},
    {id:crypto.randomUUID(),title:"一次通过",updated:stale,messages:[
      {role:"user",text:"做个表格",at:1700000000},
      {role:"assistant",text:"完成",at:1700003600},
    ]},
  ],answer:JSON.stringify({outcome:"结果未知",summary:"无",rules:[]})};
  const {click,$}=start(t,[],data);
  await click("#entry");await click("#experience");await click('[data-tab="history"]');
  await waitForUI(()=>$("#historyRows").textContent.includes("返工 3 次"));
  assert.equal($("#historyRows").querySelectorAll("[data-thread]").length,2);
  assert.equal($("#historyRows").querySelectorAll(":checked").length,0);
  assert.match($("#historyRows").textContent,/返工 3 次/);
  assert.match($("#historyRows").textContent,/否定 2 次/);
  assert.doesNotMatch($("#historyRows").textContent,/返工 0 次/);
  await click("#expPick");
  assert.equal($("#historyRows").querySelectorAll("[data-thread]").length,1);
  assert.match($("#historyRows").textContent,/反复返工/);
  assert.doesNotMatch($("#historyRows").textContent,/一次通过/);
  assert.equal($("#historyRows").querySelectorAll(":checked").length,0);
  assert.match($("#experienceBody").textContent,/推荐依据返工次数/);
  await click("#expPick");
  assert.equal($("#historyRows").querySelectorAll("[data-thread]").length,2);
});

test("start-mode auto suggestions cover simple fixes, explicit demo, rules and creative batches without changing review settings", async (t) => {
  const { click, $ } = start(t);
  await click("#entry");
  typeInto($, "#task", "把这份说明里的错别字改一下");
  assert.equal($("#startMode").value, "direct");
  typeInto($, "#task", "只做一个 Demo");
  assert.equal($("#startMode").value, "direct");
  typeInto($, "#task", "梳理退款结算规则，跨月退款算哪个月");
  assert.equal($("#startMode").value, "brief");
  assert.match($("#startReason").textContent, /口径|规则/);
  typeInto($, "#task", "设计一套品牌海报和配套视觉");
  assert.equal($("#startMode").value, "demo");
  assert.match($("#startReason").textContent, /小样|方向/);
  typeInto($, "#task", "改进工作经验里的历史推荐，让我一眼就知道哪段对话最值得复盘");
  assert.equal($("#startMode").value, "demo");
  const level = $("#level").value, judge = $("#judge").checked;
  changeSelect($, "#startMode", "brief");
  assert.match($("#startReason").textContent, /手动/);
  assert.equal($("#level").value, level);
  assert.equal($("#judge").checked, judge);
  // 手选与文字明显冲突时提示核对
  typeInto($, "#task", "先给我看，确认后再做");
  assert.doesNotMatch($("#startReason").textContent, /不一致/);
  changeSelect($, "#startMode", "direct");
  assert.match($("#startReason").textContent, /不一致/);
  assert.equal($("#level").value, level);
});

test("manual brief respects lightweight level and trial never checks final files or calls review", async (t) => {
  const { click, $, state, requests, reviews, finish } = start(t);
  await click("#entry");
  $("#task").value = "撰写年度调研报告";
  $("#criteria").value = "文件：报告.pdf";
  changeSelect($, "#level", "轻量");
  changeSelect($, "#startMode", "brief");
  $("#judge").checked = false;
  await click("#send");
  assert.match(requests[0], /起步方式：先看说明/);
  assert.match(requests[0], /边界输入/);
  assert.equal(state().trial.kind, "brief");
  assert.equal(state().level, "轻量");
  await finish(
    sampleText("口径说明", ["按正常输入口径处理"], "这个口径可以吗？", "完整报告与 报告.pdf"),
  );
  await flush();
  assert.equal(state().trial.phase, "trial");
  assert.notEqual(state().status, "需复核");
  assert.notEqual(state().status, "待验收");
  assert.equal(state().audit?.gaps?.length || 0, 0);
  assert.equal(requests.length, 1);
  assert.equal(reviews.length, 0);
  assert.equal($("#accept").hidden, true);
  assert.doesNotMatch($("#body").textContent, /缺核验依据|缺少交付链接/);
});

test("selecting a trial option continues trial without a judge call", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, state, requests, finish } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(
    "【待决策】\n模拟样例\n问题：先看哪版方向？\n建议：品牌优先\n选项：品牌\n选项：促销\n样例摘要：主视觉样例\n拟沿用：保留主色\n请判断：方向可以吗？\n未做：整套",
  );
  await flush();
  assert.equal(state().trial.candidate.checks[0], "保留主色");
  await click('[data-choice="1"]');
  await click("#send");
  assert.equal(learning.prompts.length, 0);
  assert.equal(requests.length, 2);
  assert.equal(state().trial.round, 2);
  assert.match(requests[1], /本轮处于试做阶段/);
  assert.match(requests[1], /先看哪版方向？ → 促销/);
  assert.deepEqual(state().orders || [], []);
  assert.equal(state().trial.confirmed, null);
});

test("Ctrl+Enter sends trial feedback through the trial-only path without entering orders", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const app = start(t, [], learning);
  const { click, $, state, requests, finish, window: w } = app;
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(sampleText("标题样例", ["标题旁展示采用状态"], "这版方向可以吗？"));
  await flush();
  const c = state().trial.candidate;
  learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "revise_trial", quote: "再换个例子", changes: [], reason: "用户要求继续试做" }));
  typeInto($, "#reply textarea", "先别做整套，再换个例子看看");
  $("#reply textarea").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
  await flush();
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.round, 2);
  assert.equal(state().trial.confirmed, null);
  assert.deepEqual(state().orders || [], []);
  assert.match(requests[1], /本轮处于试做阶段/);
  assert.match(requests[1], /先别做整套，再换个例子看看/);
  assert.equal(requests[1].includes("照这个把整个列表做完"), false);
  assert.match(learning.prompts[0], /标题旁展示采用状态/);
  assert.match(learning.prompts[0], /这版方向可以吗？/);
  assert.match(learning.prompts[0], /先别做整套，再换个例子看看/);
});

test("v1 rejected, v2 approved with a change, rapid double click sends exactly one full delegation", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, state, requests, finish } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(sampleText("第一版", ["第1版建议：按返工次数排序", "每条保留推荐理由"], "第一版方向可以吗？"));
  await flush();
  let c = state().trial.candidate;
  learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "revise_trial", quote: "换个例子", changes: [], reason: "否定第一版" }));
  typeInto($, "#reply textarea", "还是不对，换个例子");
  await click("#send");
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(state().trial.round, 2);
  await finish(sampleText("第二版", ["标题旁能看出是否采用"], "这版标题和排序可以吗？"));
  await flush();
  c = state().trial.candidate;
  learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "就按这版做完，标题短一点", changes: ["标题短一点"], reason: "认可第二版并要求标题更短" }));
  typeInto($, "#reply textarea", "就按这版做完，标题短一点");
  $("#send").click();
  $("#send").click();
  await flush();
  await flush();
  assert.equal(requests.length, 3);
  assert.equal(state().trial.phase, "full");
  assert.equal(state().trial.confirmed.round, 2);
  assert.deepEqual(state().trial.confirmed.checks, ["标题旁能看出是否采用", "标题短一点"]);
  const fullPrompt = requests[2];
  assert.match(fullPrompt, /已确认样例标准（第 2 版）：标题旁能看出是否采用/);
  assert.match(fullPrompt, /已确认样例标准（第 2 版）：标题短一点/);
  assert.doesNotMatch(fullPrompt, /第1版建议：按返工次数排序/);
  assert.doesNotMatch(fullPrompt, /还是不对，换个例子/);
  const fullDispatches = requests.filter((x) => typeof x === "string" && !x.includes("本轮处于试做阶段"));
  assert.equal(fullDispatches.length, 1);
  assert.match(learning.prompts[1], /这版标题和排序可以吗？/);
  assert.match(learning.prompts[1], /标题旁能看出是否采用/);
});

async function openTrial(t, question = "这版方向可以吗？", checks = ["保留理由"]) {
  const learning = { seq: 0, judges: [], prompts: [] };
  const app = start(t, [], learning);
  await app.click("#entry");
  typeInto(app.$, "#task", "设计品牌海报");
  await app.click("#send");
  await app.finish(sampleText("样例摘要", checks, question));
  await waitForUI(() => app.state().trial?.candidate?.rev === app.state().rev);
  return { ...app, learning };
}

test("short affirmative follows the previous question scope; partial or hold wording cannot start full", async (t) => {
  const local = await openTrial(t, "这版标题这样写可以吗？");
  local.learning.judges.push(JSON.stringify({ candidateRev: local.state().trial.candidate.rev, intent: "clarify", quote: "可以", changes: [], reason: "只认可标题，还是按这版做完整版？" }));
  typeInto(local.$, "#reply textarea", "可以");
  await local.click("#send");
  await flush();
  assert.equal(local.requests.length, 1);
  assert.equal(local.state().trial.phase, "trial");
  assert.equal(local.state().trial.round, 1);
  assert.equal(local.state().trial.reply.intent, "clarify");
  assert.match(local.$("#trialReply").textContent, /只认可标题/);
  assert.match(local.learning.prompts[0], /这版标题这样写可以吗？/);
  assert.match(local.learning.prompts[0], /上一问范围/);

  const full = await openTrial(t, "按这版把剩余 20 条全部做完吗？");
  full.learning.judges.push(JSON.stringify({ candidateRev: full.state().trial.candidate.rev, intent: "start_full", quote: "可以", changes: [], reason: "上一问明确询问全量开工" }));
  typeInto(full.$, "#reply textarea", "可以");
  await full.click("#send");
  await flush();
  assert.equal(full.requests.length, 2);
  assert.equal(full.state().trial.phase, "full");
  assert.equal(full.state().trial.confirmed.quote, "可以");

  const guard = await openTrial(t, "这版方向可以吗？");
  const rev = guard.state().trial.candidate.rev;
  guard.learning.judges.push(JSON.stringify({ candidateRev: rev, intent: "start_full", quote: "可以", changes: [], reason: "错误判为开工" }));
  typeInto(guard.$, "#reply textarea", "可以，但先别做");
  await guard.click("#send");
  await flush();
  assert.equal(guard.requests.length, 1);
  assert.equal(guard.state().trial.phase, "trial");
  assert.equal(guard.state().trial.confirmed, null);
  assert.match(guard.state().trial.judgeError, /并未同意/);
  assert.equal(guard.$("#reply textarea").value, "可以，但先别做");

  guard.learning.judges.push(JSON.stringify({ candidateRev: rev, intent: "start_full", quote: "可以", changes: [], reason: "错误判为开工" }));
  typeInto(guard.$, "#reply textarea", "这里可以，其他地方我还没看");
  await guard.click("#send");
  await flush();
  assert.equal(guard.requests.length, 1);
  assert.equal(guard.state().trial.phase, "trial");
  assert.equal(guard.state().trial.confirmed, null);
  assert.equal(guard.$("#reply textarea").value, "这里可以，其他地方我还没看");
});

test("pause, malformed, stale and sample-quoted judgments retain the candidate until a valid retry", async (t) => {
  const app = await openTrial(t);
  const c = app.state().trial.candidate;
  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "pause", quote: "先放放", changes: [], reason: "" }));
  typeInto(app.$, "#reply textarea", "先放放");
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.state().trial.paused, true);
  assert.equal(app.state().trial.reply.intent, "pause");
  assert.equal(app.state().trial.round, 1);
  assert.equal(app.$("#reply textarea").value, "");

  app.learning.judges.push("这不是 JSON");
  typeInto(app.$, "#reply textarea", "换个更简洁的例子");
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 1);
  assert.match(app.state().trial.judgeError, /格式|判读/);
  assert.equal(app.$("#reply textarea").value, "换个更简洁的例子");
  assert.equal(app.state().trial.candidate.rev, c.rev);

  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev - 1, intent: "revise_trial", quote: "换个更简洁的例子", changes: [], reason: "" }));
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 1);
  assert.match(app.state().trial.judgeError, /旧版本/);
  assert.equal(app.$("#reply textarea").value, "换个更简洁的例子");

  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "样例摘要", changes: [], reason: "引用了样例字段" }));
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 1);
  assert.match(app.state().trial.judgeError, /原话/);
  assert.equal(app.state().trial.phase, "trial");
  assert.equal(app.$("#reply textarea").value, "换个更简洁的例子");

  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "revise_trial", quote: "换个更简洁的例子", changes: [], reason: "继续试做" }));
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 2);
  assert.equal(app.state().trial.round, 2);
  assert.equal(app.state().trial.candidate, null);
  assert.equal(app.state().trial.history.at(-1).rev, c.rev);
  assert.ok(app.state().trial.feedback.includes("换个更简洁的例子"));
  assert.equal(app.$("#reply textarea").value, "");
});

test("judging shows progress and can be stopped without losing input", async (t) => {
  const app = await openTrial(t);
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "revise_trial", quote: "换个例子", changes: [], reason: "" }));
  app.learning.hold = true;
  typeInto(app.$, "#reply textarea", "换个例子");
  await app.click("#send");
  await waitForUI(() => typeof app.learning.release === "function");
  assert.match(app.$("#body").textContent, /正在理解反馈/);
  assert.equal(app.$("#stop").hidden, false);
  assert.equal(app.$("#stop").textContent, "停止判读");
  await app.click("#stop");
  app.learning.release();
  await flush();
  await flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.state().trial.round, 1);
  assert.equal(app.state().trial.phase, "trial");
  assert.equal(app.$("#reply textarea").value, "换个例子");
  assert.match(app.state().trial.judgeError, /已停止|超时/);
});

test("sample files are verified, changed files block confirmation until re-confirmed", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, state, requests, finish, files } = start(t, [], learning);
  files.set("样例.png", { bytes: 100, version: 1 });
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(sampleText("一张模拟样图", ["保留样图布局"], "这版布局可以吗？", "全套与真实素材", "![样例](./样例.png)\n这是模拟样例内容"));
  await waitForUI(() => state().trial?.candidate?.files?.length === 1);
  assert.deepEqual(state().trial.candidate.files[0].path, "样例.png");
  assert.equal(state().trial.candidate.files[0].version, 1);
  files.set("样例.png", { bytes: 120, version: 2 });
  learning.judges.push(JSON.stringify({ candidateRev: state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "确认" }));
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.match(state().trial.judgeError, /变化|重新/);
  assert.equal($("#reply textarea").value, "照这版做完");
  assert.equal(state().trial.candidate.files[0].version, 2);
  learning.judges.push(JSON.stringify({ candidateRev: state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "重新查看后确认" }));
  await click("#send");
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "full");
  assert.equal(state().trial.confirmed.checks[0], "保留样图布局");
});

test("file-only sample with a missing link asks for a sample replacement instead of starting full", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, state, requests, finish } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(sampleText("样图说明", ["保留布局"], "这版可以吗？", "全套", "![缺失](./missing.png)"));
  await waitForUI(() => (state().trial?.candidate?.gaps?.length || 0) > 0);
  assert.match(state().trial.candidate.gaps.join(""), /不存在|为空|缺少/);
  assert.match($("#body").textContent, /补样|不存在|为空/);
  learning.judges.push(JSON.stringify({ candidateRev: state().trial.candidate.rev, intent: "start_full", quote: "做完", changes: [], reason: "误判开工" }));
  typeInto($, "#reply textarea", "做完");
  await click("#send");
  await flush();
  // 只看到问题/空链接时，回答后继续出样，不视为开工，也不留作确认。
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.equal(state().trial.round, 2);
  assert.match(requests[1], /本轮处于试做阶段/);
  assert.ok(state().trial.feedback.includes("做完"));
});

test("native tool approval inside a trial never triggers start or confirmation", async (t) => {
  const { click, $, state, requests, emit, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  assert.equal(requests.length, 1);
  await emit({ type: "approval/asked" });
  assert.equal(state().native, true);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.match($("#body").textContent, /请在原会话回答/);
  await emit({ type: "approval/decided" });
  await finish(sampleText("样例摘要", ["保留理由"], "方向可以吗？"));
  await waitForUI(() => state().trial.candidate);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.equal(requests.length, 1);
});

test("switching to Codex during a trial lets Codex judge the reply and carries only confirmed text forward", async (t) => {
  const { click, $, state, requests, reviews, judgments, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish(sampleText("样例摘要", ["保留理由"], "这版方向可以吗？"));
  await waitForUI(() => state().trial?.candidate?.rev === state().rev);
  const c = state().trial.candidate;
  changeSelect($, "#engine", "codex");
  judgments.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].text, /试做反馈判读员/);
  assert.equal(reviews[0].write, false);
  assert.equal(reviews[0].resume, false);
  const full = requests[1];
  assert.equal(full.write, true);
  assert.equal(full.resume, false);
  assert.match(full.text, /已确认样例标准（第 1 版）：保留理由/);
  assert.doesNotMatch(full.text, /两行模拟样例/);
  assert.doesNotMatch(full.text, /未做：完整制作/);
  assert.equal(state().engine, "codex");
});

test("WorkBuddy manual relay keeps trial stage and adds one manual judge round without calling any model", async (t) => {
  const { click, $, state, requests, reviews, finish } = start(t);
  await click("#entry");
  $("#task").value = "整理历史清单";
  $("#cwd").value = "D:/work";
  changeSelect($, "#startMode", "demo");
  chooseEngine($, "workbuddy");
  await click("#manualDesktop");
  await click("#send");
  assert.equal(requests.length, 0);
  assert.equal(state().status, "待转交");
  assert.equal(state().trial.phase, "trial");
  const first = state().desktopRuns.workbuddy;
  assert.ok(first && first.receipt);
  assert.match($("#desktopPacket").value, /本轮处于试做阶段/);
  assert.ok($("#desktopPacket").value.endsWith(first.receipt));
  // 贴回试做执行结果
  $("#desktopReply").value =
    sampleText("手动样例摘要", ["手动保留理由"], "这版可以吗？") + "\n" + first.receipt;
  await click("#importDesktop");
  await waitForUI(() => state().trial?.candidate?.summary === "手动样例摘要");
  assert.notEqual(state().status, "待验收");
  // 用户自然语言回复 → 生成单独判读包，不调用模型
  typeInto($, "#reply textarea", "就按这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.judgeRelay);
  assert.equal(requests.length, 0);
  assert.equal(reviews.length, 0);
  assert.equal(state().status, "待转交");
  const relay = state().trial.judgeRelay;
  assert.match(relay.receipt, /^OD-JR-/);
  const judgePacket = $("#trialJudgePacket").value;
  assert.match(judgePacket, /试做反馈判读员/);
  assert.match(judgePacket, /就按这版做完/);
  assert.doesNotMatch(judgePacket, /D:.work/);
  // 判读回合不能当成交付导入：执行包入口隐藏，专用判读入口拒绝错误回执
  assert.equal($("#desktopReply"), null);
  assert.equal($("#importDesktop"), null);
  const c = state().trial.candidate;
  const decision = { candidateRev: c.rev, intent: "start_full", quote: "就按这版做完", changes: [], reason: "确认按这版完成" };
  $("#trialJudgeReply").value = JSON.stringify(decision) + "\nOD-R-wrong";
  await click("#importTrialJudge");
  await flush();
  assert.match($("#err").textContent, /末行|完整判读回复/);
  assert.equal(state().trial.phase, "trial");
  assert.equal(requests.length, 0);
  // 贴回判读决定 → 才生成下一轮完整制作委派包（新回执、同对话标签）
  $("#trialJudgeReply").value = JSON.stringify(decision) + "\n" + relay.receipt;
  await click("#importTrialJudge");
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(requests.length, 0);
  assert.equal(reviews.length, 0);
  const next = state().desktopRuns.workbuddy;
  assert.equal(next.tag, first.tag);
  assert.notEqual(next.receipt, first.receipt);
  assert.equal(state().status, "待转交");
  assert.equal(state().trial.confirmed.checks[0], "手动保留理由");
  const packet = $("#desktopPacket").value;
  assert.match(packet, /用户已确认第 1 版样例/);
  assert.match(packet, /已确认样例标准（第 1 版）：手动保留理由/);
  assert.ok(packet.endsWith(next.receipt));
  // 旧回执失效
  $("#desktopReply").value = "【待验收】x\n" + first.receipt;
  await click("#importDesktop");
  assert.match($("#err").textContent, /末行/);
  await finish("【待验收】占位");
});

test("Doubao text mode trial keeps paths out and manual feedback uses a relay with zero model calls", async (t) => {
  const { click, $, state, requests, reviews, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  $("#cwd").value = "D:/secret";
  chooseEngine($, "doubao");
  assert.equal($("#useProject").checked, false);
  await click("#send");
  assert.equal(requests.length, 1);
  const sent = requests[0];
  assert.match(sent, /本轮处于试做阶段/);
  assert.doesNotMatch(sent, /D:.secret/);
  assert.doesNotMatch(sent, /\.only-decide\/trial/);
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("豆包样例", ["保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  assert.equal(state().trial.phase, "trial");
  $("#manualDesktop").checked = true;
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.judgeRelay);
  assert.equal(requests.length, 1);
  assert.equal(reviews.length, 0);
  assert.equal(state().status, "待转交");
  assert.doesNotMatch(state().trial.judgeRelay.packet, /D:.secret/);
  assert.match($("#trialJudgePacket").value, /照这版做完/);
});

test("Doubao auto trial judge labels the turn as judgment, validates once and dispatches execution with a new receipt", async (t) => {
  const { click, $, state, requests, reviews, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  assert.equal(requests.length, 1);
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 0);
  const judgePrompt = requests[1];
  assert.match(judgePrompt, /判读转交/);
  assert.doesNotMatch(judgePrompt, /D:.secret/);
  assert.equal(state().running, true);
  assert.equal(state().trial.phase, "trial");
  const aj = state().trial.autoJudge;
  assert.match(judgePrompt, new RegExp(aj.receipt));
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" });
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(state().trial.confirmed.checks[0], "自动保留理由");
  assert.equal(requests.length, 3);
  const newRun = state().desktopRuns.doubao;
  assert.notEqual(newRun.receipt, receipt);
  assert.equal(state().trial.autoJudge, undefined);
  await finish("【待验收】占位");
});

test("read-only blocked task transferred to a new delegation preserves confirmed phase and standards", async (t) => {
  const source = {
    id: "original", title: "分析首页", engine: "codex", write: false, bound: true,
    cwd: "D:/stats", criteria: "列出表格", limits: "不外发", orders: ["分省统计"],
    model: "a", effort: "high", reviewModel: "b", reviewEffort: "high",
    status: "受阻", answer: "【受阻】approval request failed", log: [], seq: 5,
    trial: {
      kind: "demo", phase: "full", round: 1,
      candidate: { rev: 1, summary: "旧样例", checks: ["保留理由"], question: "", notDone: "", files: [], gaps: [] },
      feedback: [], confirmed: {
        round: 1, rev: 1, kind: "demo", summary: "旧样例", checks: ["保留理由"], limits: [],
        body: "旧样例正文", quote: "照这版做完", changes: [], reason: "", directions: [],
        input: "照这版做完", at: 1, engine: "codex", history: [],
      },
    },
  };
  const { click, $, state, requests } = start(t, [source]);
  await click("#entry");
  await click("#retryApproval");
  assert.equal($("#startMode").value, "direct");
  assert.match($("#startReason").textContent, /沿用原任务已确认/);
  await click("#send");
  assert.equal(requests.length, 1);
  assert.notEqual(state().id, "original");
  assert.equal(state().trial.phase, "full");
  assert.deepEqual(state().trial.confirmed.checks, ["保留理由"]);
  for (const text of ["分析首页", "列出表格", "不外发", "分省统计", "已确认样例标准（第 1 版）：保留理由"])
    assert.ok(requests[0].text.includes(text), text);
  assert.equal(source.trial.confirmed.checks.length, 1);
});

test("legacy sample task resumes as trial with its saved reply; directionsSet-only task does not fabricate confirmation", async (t) => {
  const legacy = {
    id: "work", engine: "harness", title: "旧样例任务", sample: true, seq: 1,
    status: "待验收", answer: sampleText("旧摘要", ["旧标准"], "旧问题"), log: [],
  };
  const { click, $, state, requests } = start(t, [legacy]);
  await click("#entry");
  await waitForUI(() => state().trial?.candidate);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.candidate.summary, "旧摘要");
  assert.deepEqual(state().trial.candidate.checks, ["旧标准"]);
  assert.notEqual(state().status, "待验收");
  assert.equal(requests.length, 0);
  assert.equal($("#accept").hidden, true);
  assert.match($("#body").textContent, /等你看样 · 第 1 版/);

  const directions = {
    id: "work", engine: "harness", title: "旧方向任务", directionsSet: true, seq: 1,
    status: "待决策", answer: "旧回复", log: [],
  };
  const app2 = start(t, [directions]);
  await app2.click("#entry");
  await flush();
  assert.equal(app2.state().trial.phase, "full");
  assert.equal(app2.state().trial.confirmed, null);
  assert.doesNotMatch(app2.$("#body").textContent, /等你看样/);
  typeInto(app2.$, "#reply textarea", "补充一条");
  await app2.click("#send");
  assert.equal(app2.requests.length, 1);
  assert.doesNotMatch(app2.requests[0], /本轮处于试做阶段/);
  assert.doesNotMatch(app2.requests[0], /已确认样例标准/);
  assert.equal(app2.state().trial.confirmed, null);
});

test("accepted trial task can be reopened for fine-tuning and keeps confirmed standards", async (t) => {
  const app = await openTrial(t, "这版方向可以吗？", ["保留理由"]);
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  await app.click("#send");
  await waitForUI(() => app.state().trial?.phase === "full");
  await app.finish(
    "【待验收】\n清单完成\n核验 1：通过｜目标已核对\n核验 2：通过｜保留理由\n目的：确认海报方向\n标杆：同类品牌海报\n检视：核对样例与交付\n局限：无",
  );
  await waitForUI(() => app.state().status === "待验收");
  await app.click("#accept");
  await waitForUI(() => app.state().done === true);
  await app.click("#accept");
  assert.equal(app.state().done, false);
  typeInto(app.$, "#reply textarea", "补充两条理由示例");
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 3);
  assert.match(app.requests[2], /已确认样例标准（第 1 版）：保留理由/);
  assert.match(app.requests[2], /补充两条理由示例/);
  assert.deepEqual(app.state().trial.confirmed.checks, ["保留理由"]);
});

test("localStorage save failure rolls back confirmation and keeps input without dispatching", async (t) => {
  const app = await openTrial(t, "这版可以吗？", ["保留理由"]);
  const c = app.state().trial.candidate;
  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  Object.defineProperty(app.window.Storage.prototype, "setItem", {
    configurable: true,
    value() { throw new Error("quota"); },
  });
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.state().trial.phase, "trial");
  assert.equal(app.state().trial.confirmed, null);
  assert.equal(app.$("#reply textarea").value, "照这版做完");
  assert.match(app.$("#trialJudgeError").textContent, /保存失败/);
  assert.match(app.$("#err").textContent, /空间不足|保存/);
  assert.equal(app.$("#accept").hidden, true);
});

test("standards edited or deleted in the trial card are saved as drafts and used at confirmation", async (t) => {
  const app = await openTrial(t, "这版可以吗？", ["标准一", "标准二"]);
  assert.equal(app.requests.length, 1);
  const first = app.$('[data-check="0"]');
  first.value = "标准一改";
  first.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  await app.click('[data-del-check="1"]');
  assert.equal(app.requests.length, 1);
  assert.deepEqual(app.state().trial.candidate.checks, ["标准一改"]);
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 2);
  assert.equal(app.state().trial.confirmed.checks.length, 1);
  assert.equal(app.state().trial.confirmed.checks[0], "标准一改");
});

test("new hard limits from revise feedback persist across the next draft and are not duplicated in checks", async (t) => {
  const app = await openTrial(t, "这版可以吗？", ["旧标准"]);
  const c = app.state().trial.candidate;
  app.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "revise_trial", quote: "再换个例子，只用模拟数据", changes: [], limits: ["只用模拟数据"], reason: "换例并新增硬限制" }));
  typeInto(app.$, "#reply textarea", "再换个例子，只用模拟数据");
  await app.click("#send");
  await flush();
  assert.equal(app.requests.length, 2);
  assert.deepEqual(app.state().trial.limits, ["只用模拟数据"]);
  assert.match(app.requests[1], /本次限制（从提出时起始终生效）：\n- 只用模拟数据/);
  await app.finish(sampleText("新样例", ["只用模拟数据", "新标准"], "新方向可以吗？"));
  await waitForUI(() => app.state().trial.candidate.rev === app.state().rev);
  assert.deepEqual(app.state().trial.limits, ["只用模拟数据"]);
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  await app.click("#send");
  await flush();
  assert.equal(app.state().trial.phase, "full");
  assert.deepEqual(app.state().trial.confirmed.limits, ["只用模拟数据"]);
  assert.deepEqual(app.state().trial.confirmed.checks, ["新标准"]);
  assert.match(app.requests[2], /已确认试做限制：只用模拟数据/);
  assert.match(app.requests[2], /已确认样例标准（第 2 版）：新标准/);
  assert.equal((app.requests[2].match(/只用模拟数据/g) || []).length >= 1, true);
});

test("missing evidence for a confirmed standard is flagged with its number and blocks acceptance", async (t) => {
  const app = await openTrial(t, "这版可以吗？", ["保留理由"]);
  await app.click("#auto");
  assert.equal(app.state().auto, false);
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  await app.click("#send");
  await waitForUI(() => app.state().trial?.phase === "full");
  await app.finish(
    "【待验收】\n结果完成\n核验 1：通过｜目标已核对\n目的：确认海报方向\n标杆：同类品牌海报\n检视：只核对目标\n局限：无",
  );
  await waitForUI(() => app.state().status === "需复核");
  assert.match(app.state().audit.gaps.join(""), /要求 2|缺核验依据/);
  assert.equal(app.requests.length, 2);
  assert.match(app.$("#body").textContent, /核验 2 缺口/);
  assert.match(app.$("#body").textContent, /缺核验依据/);
  assert.equal(app.$("#accept").hidden, true);
});

test("independent review receives confirmed sample and standards; a rejected delivery still needs user acceptance", async (t) => {
  const { click, $, state, requests, reviews, judgments, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "codex");
  await click("#send");
  assert.equal(requests.length, 1);
  await finish(sampleText("样例摘要", ["保留理由"], "这版方向可以吗？"));
  await waitForUI(() => state().trial?.candidate?.rev === state().rev);
  await click("#auto");
  assert.equal(state().auto, false);
  judgments.push(JSON.stringify({ candidateRev: state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(requests.length, 2);
  judgments.push("【返工】做反了：没有按确认标准保留理由");
  await finish("【待验收】\n结果完成\n核验 1：通过｜目标已核对\n核验 2：通过｜保留理由\n目的：确认方向\n标杆：同类海报\n检视：核对保留理由\n局限：无");
  await waitForUI(() => state().status === "需复核");
  assert.equal(reviews.length, 2);
  assert.match(reviews[1].text, /已确认样例与标准/);
  assert.match(reviews[1].text, /保留理由/);
  assert.match(reviews[1].text, /样例摘要/);
  assert.match(reviews[1].text, /有效要求/);
  assert.ok(state().audit.gaps.join("").includes("做反了"));
  assert.ok(!state().done);
  assert.equal($("#accept").hidden, true);
  assert.match($("#body").textContent, /做反了/);
});

test("editing or deleting a confirmed standard records change history and updates effective criteria", async (t) => {
  const app = await openTrial(t, "这版可以吗？", ["保留理由"]);
  await app.click("#auto");
  app.learning.judges.push(JSON.stringify({ candidateRev: app.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], reason: "同意" }));
  typeInto(app.$, "#reply textarea", "照这版做完");
  await app.click("#send");
  await waitForUI(() => app.state().trial?.phase === "full");
  await app.finish("【待验收】\n完成\n核验 1：通过｜目标已核对\n核验 2：通过｜保留理由\n目的：确认方向\n标杆：同类海报\n检视：核对保留理由\n局限：无");
  await waitForUI(() => app.state().status === "待验收");
  const input = app.$('[data-confirm-check="0"]');
  assert.ok(input);
  input.value = "新标准";
  input.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await flush();
  assert.deepEqual(app.state().trial.confirmed.checks, ["新标准"]);
  assert.deepEqual(app.state().trial.confirmed.history.at(-1).from, "保留理由");
  assert.deepEqual(app.state().trial.confirmed.history.at(-1).to, "新标准");
  await app.click('[data-del-confirm="0"]');
  assert.deepEqual(app.state().trial.confirmed.checks, []);
  assert.equal(app.state().trial.confirmed.history.at(-1).action, "删除标准");
  assert.equal(app.state().trial.confirmed.history.at(-1).from, "新标准");
});

test("repeated negative feedback suggests switching, and 先试一版 starts a trial while preserving prior results", async (t) => {
  const { click, $, state, requests, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "计算报价合计");
  assert.equal($("#startMode").value, "direct");
  $("#auto").checked = false;
  await click("#send");
  const done = "【待验收】\n合计已算出\n核验 1：通过｜三行金额相加\n局限：无";
  await finish(done);
  typeInto($, "#reply textarea", "不对，这版不行");
  await click("#send");
  await finish(done);
  typeInto($, "#reply textarea", "还是不对，重做");
  await click("#send");
  await flush();
  assert.equal(requests.length, 3);
  await finish(done);
  await waitForUI(() => $("#switchTrialHint"));
  assert.match($("#switchTrialHint").textContent, /先试一版/);
  typeInto($, "#reply textarea", "先试一版");
  await click("#send");
  await flush();
  assert.equal(requests.length, 4);
  assert.match(requests[3], /本轮处于试做阶段/);
  assert.doesNotMatch(requests[3], /合计已算出/);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.round, 1);
  assert.equal(state().trial.kind, "demo");
});

test("natural 先停下 in a full task pauses without dispatching and next feedback resumes", async (t) => {
  const { click, $, state, requests, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "计算报价合计");
  await click("#send");
  await finish("【待验收】\n合计已算出\n核验 1：通过｜三行金额相加\n局限：无");
  const before = requests.length;
  typeInto($, "#reply textarea", "先停下");
  await click("#send");
  await flush();
  assert.equal(requests.length, before);
  assert.equal(state().paused, true);
  assert.equal($("#reply textarea").value, "");
  assert.match($("#pausedNote").textContent, /保留当前成果|不会自动回滚/);
  typeInto($, "#reply textarea", "改成含税合计");
  await click("#send");
  await flush();
  assert.equal(requests.length, before + 1);
  assert.equal(state().paused, false);
});

async function reply03(a, text, intent, changes = [], reason = "按用户原话执行") {
  const candidateRev = a.state().trial.candidate.rev;
  a.learning.judges.push(JSON.stringify({ candidateRev, intent, quote: text, changes, reason }));
  typeInto(a.$, "#reply textarea", text);
  await a.click("#send");
  await flush();
}

test("修复03-1 改成黑色后不能沿用白色证据验收", async t => {
  const a = await openTrial(t, "继续吗？", ["背景用白色"]);
  if (a.$("#auto").checked) await a.click("#auto");
  await reply03(a, "按这版做完", "start_full");
  await a.finish("【待验收】\n海报成品\n核验 1：通过｜已核对海报\n核验 2：通过｜已使用白色背景\n目的：演示\n标杆：同类海报\n检视：背景为白色\n局限：无");
  await waitForUI(() => a.state().status === "待验收");
  const field = '[data-confirm-check="0"]';
  typeInto(a.$, field, "背景必须为黑色");
  a.$(field).dispatchEvent(new a.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(a.state().trial.confirmed.checks[0], "背景必须为黑色");
  await a.click("#accept");
  assert.ok(!a.state().done, "旧版证据仍可以通过验收");
  assert.doesNotMatch(a.$("#confirmedCompare")?.textContent || "", /通过｜已使用白色背景/);
});

for (const manual of [true, false]) {
  test("修复03-2 豆包纯文字不带上个执行方的结果 manual=" + manual, async t => {
    const a = start(t, [{ id:"work", engine:"harness", seq:0, status:"待查看",
      title:"写一行简介", log:[], cwd:"D://example",
      answer:"上轮独有标记ABC [资料](内部材料/下季度.txt)" }]);
    await a.click("#entry");
    chooseEngine(a.$, "doubao");
    a.$("#manualDesktop").checked = manual;
    typeInto(a.$, "#reply textarea", "先试一版");
    await a.click("#send");
    const packet = manual ? a.$("#desktopPacket").value : a.requests[0];
    assert.match(packet, /写一行简介/);
    assert.doesNotMatch(packet, /上轮独有标记ABC|内部材料/);
  });
}

test("修复03-3 不要直接做完应先出样", async t => {
  const a = start(t);
  await a.click("#entry");
  typeInto(a.$, "#task", "不要直接做完，先给我看一个小样，确认后再批量做");
  await a.click("#send");
  assert.equal(a.state().trial?.phase, "trial");
  assert.match(a.requests[0], /本轮处于试做阶段/);
});

test("修复03-4 第二次判断必须收到最新澄清问题", async t => {
  const a = await openTrial(t, "标题可用吗？");
  await reply03(a, "可以", "clarify", [], "是否照这版做完余下20张？");
  await reply03(a, "是", "start_full");
  assert.match(a.learning.prompts[1], /上一问原文[^\n]*是否照这版做完余下20张/);
});

test("修复03-5 位置和内容要求应同时生效", async t => {
  const a = await openTrial(t, "继续吗？", ["标题必须包含品牌名"]);
  await reply03(a, "照这版做完，标题必须居中", "start_full", ["标题必须居中"]);
  assert.deepEqual(a.state().trial.confirmed.checks, ["标题必须包含品牌名", "标题必须居中"]);
});

test("修复03-6 受阻说明不能变成可确认样例", async t => {
  const a = start(t);
  await a.click("#entry");
  typeInto(a.$, "#task", "设计品牌海报");
  await a.click("#send");
  await a.finish("【受阻】无法读取参考资料，请补充文件。");
  assert.equal(a.state().status, "受阻");
  assert.ok(!a.state().trial.candidate, "首轮没有实际样例");
});

test("修复03-7 切到新执行方应带已确认的纯文字方向", async t => {
  const a = start(t);
  await a.click("#entry");
  typeInto(a.$, "#task", "设计品牌海报");
  await a.click("#send");
  await a.finish(sampleText("靠右排列三张产品图", []));
  changeSelect(a.$, "#engine", "codex");
  const quote = "照这版做完";
  a.judgments.push(JSON.stringify({ candidateRev:a.state().trial.candidate.rev,
    intent:"start_full", quote, changes:[], reason:"按这版制作" }));
  typeInto(a.$, "#reply textarea", quote);
  await a.click("#send");
  await waitForUI(() => a.requests.length === 2);
  assert.match(a.requests[1].text, /靠右排列三张产品图/);
  assert.doesNotMatch(a.requests[1].text, /两行模拟样例/);
});

test("修复03-8 超长手动判读包保留回执或允许编辑重试", async t => {
  const a = await openTrial(t);
  chooseEngine(a.$, "doubao");
  a.$("#manualDesktop").checked = true;
  const text = "照这版做完" + "内容".repeat(3100) + "末尾要求不排序";
  typeInto(a.$, "#reply textarea", text);
  await a.click("#send");
  const r = a.state().trial.judgeRelay;
  if (r) {
    assert.ok(r.packet.includes(r.receipt), "判读包缺少回执");
    assert.ok(r.packet.includes(text), "用户原话被截断");
  } else {
    assert.equal(a.$("#reply textarea").value, text);
    assert.match(a.$("#err").textContent, /过长|超长|精简|缩短/);
  }
});

test("start intent parses negation and order clauses", async (t) => {
  for (const [text, expect] of [
    ["不要直接做完，先给我看一个小样，确认后再批量做", "demo"],
    ["先确认退款口径，再出整份报表", "brief"],
    ["不用先给我看，直接做完", "direct"],
    ["先给我看说明，确认后直接做完", "brief"],
    ["只做一个 Demo，不继续开发", "direct"],
  ]) {
    const a = start(t);
    await a.click("#entry");
    typeInto(a.$, "#task", text);
    assert.equal(a.$("#startMode").value, expect, text);
  }
});

test("normal changes during revise become next-draft standards, not hard limits", async (t) => {
  const a = await openTrial(t, "继续吗？", ["旧标准"]);
  await reply03(a, "再换个例子，标题改短", "revise_trial", ["标题改短"]);
  assert.deepEqual(a.state().trial.limits, []);
  assert.equal(a.state().trial.candidate, null);
  assert.match(a.requests[1], /本轮对拟沿用标准的修改/);
  assert.match(a.requests[1], /新增：标题改短/);
  await a.finish(sampleText("新样例", [], "新方向可以吗？"));
  await waitForUI(() => a.state().trial.candidate?.rev === a.state().rev);
  assert.deepEqual(a.state().trial.candidate.checks, ["旧标准", "标题改短"]);
  assert.deepEqual(a.state().trial.limits, []);
  await reply03(a, "照这版做完", "start_full");
  await flush();
  assert.equal(a.state().trial.phase, "full");
  assert.deepEqual(a.state().trial.confirmed.checks, ["旧标准", "标题改短"]);
  assert.deepEqual(a.state().trial.confirmed.limits, []);
});

test("explicit replace uses a stable target id and quote while default changes append", async (t) => {
  const a = await openTrial(t, "继续吗？", ["标题必须包含品牌名", "背景用白色"]);
  const ids = a.state().trial.candidate.checkIds;
  assert.equal(ids.length, 2);
  await reply03(a, "照这版做完，把背景用白色改成黑色", "start_full", [
    { op: "replace", targetId: ids[1], text: "背景必须为黑色", quote: "把背景用白色改成黑色" },
  ]);
  await waitForUI(() => a.state().trial.phase === "full");
  assert.deepEqual(a.state().trial.confirmed.checks, ["标题必须包含品牌名", "背景必须为黑色"]);
  assert.equal(a.state().trial.confirmed.history.at(-1).action, "替换标准");
  assert.equal(a.state().trial.confirmed.history.at(-1).from, "背景用白色");
  assert.equal(a.state().trial.confirmed.history.at(-1).to, "背景必须为黑色");

  const b = await openTrial(t, "继续吗？", ["标题必须包含品牌名"]);
  await reply03(b, "把标题改成居中", "start_full", [
    { op: "replace", targetId: "missing-id", text: "标题居中", quote: "把标题改成居中" },
  ]);
  await flush();
  assert.equal(b.requests.length, 1);
  assert.equal(b.state().trial.phase, "trial");
  assert.equal(b.state().trial.confirmed, null);
  assert.deepEqual(b.state().trial.candidate.checks, ["标题必须包含品牌名"]);
  assert.match(b.$("#trialReply").textContent, /替换哪一条|保留原标准/);

  const c = await openTrial(t, "继续吗？", ["标题必须包含品牌名"]);
  const id = c.state().trial.candidate.checkIds[0];
  await reply03(c, "标题改成居中，再改成右对齐", "start_full", [
    { op: "replace", targetId: id, text: "标题居中", quote: "标题改成居中" },
    { op: "replace", targetId: id, text: "标题右对齐", quote: "再改成右对齐" },
  ]);
  await flush();
  assert.equal(c.requests.length, 1);
  assert.equal(c.state().trial.confirmed, null);
  assert.deepEqual(c.state().trial.candidate.checks, ["标题必须包含品牌名"]);
  assert.match(c.$("#trialReply").textContent, /互相矛盾|矛盾/);
});

test("editing standards while a judgment is pending discards the stale judgment", async (t) => {
  const a = await openTrial(t, "继续吗？", ["旧标准"]);
  a.learning.judges.push(JSON.stringify({ candidateRev: a.state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" }));
  a.learning.hold = true;
  typeInto(a.$, "#reply textarea", "照这版做完");
  await a.click("#send");
  await waitForUI(() => typeof a.learning.release === "function");
  const field = a.$('[data-check="0"]');
  field.value = "判读中改的新标准";
  field.dispatchEvent(new a.window.Event("input", { bubbles: true }));
  a.learning.release();
  await flush();
  await flush();
  assert.equal(a.requests.length, 1);
  assert.equal(a.state().trial.phase, "trial");
  assert.equal(a.state().trial.confirmed, null);
  assert.match(a.state().trial.judgeError, /编辑|丢弃/);
  assert.deepEqual(a.state().trial.candidate.checks, ["判读中改的新标准"]);
  assert.equal(a.$("#reply textarea").value, "照这版做完");
});

test("reverting a draft never bumps requirements; failed save keeps the draft and blocks acceptance", async (t) => {
  const a = await openTrial(t, "继续吗？", ["背景用白色"]);
  if (a.$("#auto").checked) await a.click("#auto");
  await reply03(a, "照这版做完", "start_full");
  await a.finish("【待验收】\n成品\n核验 1：通过｜目标\n核验 2：通过｜白色背景\n目的：演示\n标杆：同类\n检视：白色背景\n局限：无");
  await waitForUI(() => a.state().status === "待验收");
  const rev = a.state().requirementsRev;
  const field = () => a.$('[data-confirm-check="0"]');
  typeInto(a.$, '[data-confirm-check="0"]', "背景用黑色");
  assert.equal(a.$("#accept").disabled, true);
  typeInto(a.$, '[data-confirm-check="0"]', "背景用白色");
  field().dispatchEvent(new a.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(a.state().requirementsRev, rev);
  assert.equal(a.state().trial.confirmed.checks[0], "背景用白色");
  assert.equal(a.state().stale || false, false);
  assert.equal(a.state().status, "待验收");

  const original = a.window.Storage.prototype.setItem;
  Object.defineProperty(a.window.Storage.prototype, "setItem", {
    configurable: true,
    value() { throw new Error("quota"); },
  });
  typeInto(a.$, '[data-confirm-check="0"]', "背景用黑色");
  field().dispatchEvent(new a.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(a.state().trial.confirmed.checks[0], "背景用白色");
  assert.equal(a.state().requirementsRev, rev);
  assert.equal(a.state().stale || false, false);
  assert.equal(a.state().status, "待验收");
  assert.equal(field().value, "背景用黑色");
  assert.equal(a.$("#accept").disabled, true);
  assert.match(a.$("#err").textContent, /无法保存|保留/);
  Object.defineProperty(a.window.Storage.prototype, "setItem", {
    configurable: true,
    value: original,
  });
});

test("changing a confirmed standard invalidates old evidence and 按新标准复核 gets fresh itemized proof before acceptance", async (t) => {
  const a = await openTrial(t, "继续吗？", ["背景用白色"]);
  if (a.$("#auto").checked) await a.click("#auto");
  await reply03(a, "照这版做完", "start_full");
  await a.finish("【待验收】\n海报成品\n核验 1：通过｜已核对海报\n核验 2：通过｜已使用白色背景\n目的：演示\n标杆：同类海报\n检视：背景为白色\n局限：无");
  await waitForUI(() => a.state().status === "待验收");
  const beforeRev = a.state().requirementsRev;
  typeInto(a.$, '[data-confirm-check="0"]', "背景必须为黑色");
  a.$('[data-confirm-check="0"]').dispatchEvent(new a.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(a.state().requirementsRev, beforeRev + 1);
  assert.equal(a.state().status, "需复核");
  assert.equal(a.state().stale, true);
  assert.equal(a.state().audit, null);
  assert.equal(a.state().delivery, null);
  assert.equal(a.requests.length, 2);
  assert.ok(a.$("#previousRecord").textContent.includes("旧自检通过"));
  assert.ok(a.$("#staleRequirements").textContent.includes("标准已更新"));
  await a.click("#reaudit");
  await waitForUI(() => a.requests.length === 3);
  const prompt = a.requests[2];
  assert.match(prompt, /评分|复核已有成果/);
  assert.match(prompt, /已确认样例标准（第 1 版）：背景必须为黑色/);
  await a.finish("【待验收】\n复核完成\n核验 1：通过｜目标仍一致\n核验 2：通过｜背景为黑色\n目的：演示\n标杆：同类海报\n检视：已核对背景为黑色\n局限：无");
  await waitForUI(() => a.state().audit?.requirementsRev === a.state().requirementsRev && a.state().status === "待验收");
  assert.match(a.$("#confirmedCompare").textContent, /通过｜背景为黑色/);
  assert.doesNotMatch(a.$("#confirmedCompare").textContent, /已使用白色背景/);
  await a.click("#accept");
  await waitForUI(() => a.state().done === true);
});

test("deleting the first confirmed standard cannot reuse its old number evidence", async (t) => {
  const a = await openTrial(t, "继续吗？", ["第一条", "第二条"]);
  if (a.$("#auto").checked) await a.click("#auto");
  await reply03(a, "照这版做完", "start_full");
  await a.finish("【待验收】\n成品\n核验 1：通过｜目标\n核验 2：通过｜第一条证据\n核验 3：通过｜第二条证据\n目的：演示\n标杆：同类\n检视：两条\n局限：无");
  await waitForUI(() => a.state().status === "待验收");
  await a.click('[data-del-confirm="0"]');
  assert.deepEqual(a.state().trial.confirmed.checks, ["第二条"]);
  assert.equal(a.state().status, "需复核");
  assert.doesNotMatch(a.$("#confirmedCompare").textContent, /第一条证据|第二条证据/);
  assert.equal(a.requests.length, 2);
  await a.click("#reaudit");
  await waitForUI(() => a.requests.length === 3);
  assert.match(a.requests[2], /已确认样例标准（第 1 版）：第二条/);
  assert.doesNotMatch(a.requests[2], /第一条/);
  await a.finish("【待验收】\n复核\n核验 1：通过｜目标\n核验 2：通过｜第二条新证据\n目的：演示\n标杆：同类\n检视：一条\n局限：无");
  await waitForUI(() => a.state().audit?.requirementsRev === a.state().requirementsRev && a.state().status === "待验收");
  assert.match(a.$("#confirmedCompare").textContent, /第二条新证据/);
  await a.click("#accept");
  await waitForUI(() => a.state().done === true);
});

test("legacy confirmed task without delivery snapshot is unbound and requires re-check", async (t) => {
  const legacy = {
    id: "work", engine: "harness", seq: 5, title: "旧任务", status: "待验收", log: [],
    answer: "【待验收】\n旧交付\n核验 1：通过｜旧证据一\n核验 2：通过｜旧证据二\n局限：无",
    trial: {
      kind: "demo", phase: "full", round: 1,
      candidate: { rev: 1, summary: "旧方向", checks: ["背景用白色"], checkIds: ["chk-old"], question: "", notDone: "", files: [], gaps: [] },
      feedback: [], confirmed: {
        round: 1, rev: 1, kind: "demo", summary: "旧方向", checks: ["背景用白色"], checkIds: ["chk-old"], limits: [],
        body: "旧样例", quote: "照这版", changes: [], reason: "", directions: [], input: "照这版", at: 1, engine: "harness", history: [],
      },
    },
  };
  const { click, $, state, requests } = start(t, [legacy]);
  await click("#entry");
  await flush();
  assert.equal(state().status, "需复核");
  assert.equal(state().legacyUnbound, true);
  assert.equal(requests.length, 0);
  assert.match($("#confirmedCompare").textContent, /旧版证据未绑定，请按当前标准复核/);
  assert.equal($('[data-confirm-check="0"]').value, "背景用白色");
  assert.doesNotMatch($("#confirmedCompare").textContent, /旧证据一|旧证据二/);
  assert.ok($("#reaudit"));
  assert.equal($("#accept").hidden, true);
});

test("late independent review result is discarded after requirement edit", async (t) => {
  const app = start(t);
  const { click, $, state, requests, reviews, judgments, finish } = app;
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "codex");
  await click("#send");
  assert.equal(requests.length, 1);
  await finish(sampleText("样例摘要", ["保留理由"], "这版可以吗？"));
  await waitForUI(() => state().trial?.candidate?.rev === state().rev);
  if ($("#auto").checked) await click("#auto");
  judgments.push(JSON.stringify({ candidateRev: state().trial.candidate.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" }));
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 1);
  const release = app.holdReview();
  judgments.push("【通过】已查看，符合要求");
  await finish("【待验收】\n成品\n核验 1：通过｜目标\n核验 2：通过｜保留理由\n目的：演示\n标杆：同类\n检视：保留理由\n局限：无");
  await waitForUI(() => reviews.length === 2);
  const beforeRev = state().requirementsRev;
  typeInto($, '[data-confirm-check="0"]', "背景必须为黑色");
  app.$('[data-confirm-check="0"]').dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(state().requirementsRev, beforeRev + 1);
  release();
  await flush();
  await flush();
  assert.equal(state().status, "需复核");
  assert.ok(!state().verdict);
  assert.ok(!state().audit);
  assert.ok(!state().done);
  assert.deepEqual(state().trial.confirmed.checks, ["背景必须为黑色"]);
});

test("first Codex trial error then 重试 continues trial without intent judgment", async (t) => {
  const { click, $, state, requests, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "codex");
  await click("#send");
  assert.equal(requests.length, 1);
  await finish("boom", "error");
  assert.equal(state().status, "受阻");
  assert.ok(!state().trial.candidate);
  typeInto($, "#reply textarea", "重试");
  await click("#send");
  await flush();
  assert.equal(requests.length, 2);
  assert.match(requests[1].text, /本轮处于试做阶段/);
  assert.doesNotMatch(requests[1].text, /试做反馈判读员/);
  assert.equal(state().trial.round, 1);
  await finish(sampleText("重试样例", ["重试后标准"], "可以吗？"));
  await waitForUI(() => state().trial.candidate?.rev === state().rev);
  assert.deepEqual(state().trial.candidate.checks, ["重试后标准"]);
  assert.equal(state().trial.round, 1);
});

test("old good sample is history only after a failed revision; retry continues the same round", async (t) => {
  const a = await openTrial(t, "继续吗？", ["旧好标准"]);
  await reply03(a, "换个例子", "revise_trial");
  assert.equal(a.state().trial.candidate, null);
  assert.equal(a.state().trial.round, 2);
  assert.deepEqual(a.state().trial.history.at(-1).checks, ["旧好标准"]);
  await a.finish("【受阻】暂时无法读取资料");
  await flush();
  assert.equal(a.state().status, "受阻");
  assert.equal(a.state().trial.candidate, null);
  assert.equal(a.state().trial.round, 2);
  assert.ok(!a.state().trial.syncedRev || a.state().trial.syncedRev !== a.state().rev);
  typeInto(a.$, "#reply textarea", "重试");
  await a.click("#send");
  await flush();
  assert.equal(a.requests.length, 3);
  assert.match(a.requests[2], /本轮处于试做阶段/);
  assert.doesNotMatch(a.requests[2], /试做反馈判读员/);
  assert.equal(a.state().trial.round, 2);
  await a.finish(sampleText("新好样例", ["新标准"], "新方向可以吗？"));
  await waitForUI(() => a.state().trial.candidate?.rev === a.state().rev);
  assert.deepEqual(a.state().trial.candidate.checks, ["新标准"]);
  const c = a.state().trial.candidate;
  a.learning.judges.push(JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" }));
  typeInto(a.$, "#reply textarea", "照这版做完");
  await a.click("#send");
  await waitForUI(() => a.state().trial.phase === "full");
  assert.deepEqual(a.state().trial.confirmed.checks, ["新标准"]);
});

test("blocked trial restarts without auto-sync and can retry once", async (t) => {
  const task = {
    id: "work", engine: "harness", seq: -1, title: "设计品牌海报", status: "受阻",
    error: "boom", answer: "【受阻】暂时失败", log: [],
    trial: { kind: "demo", phase: "trial", round: 1, candidate: null, feedback: [], confirmed: null, limits: [], syncedRev: undefined },
  };
  const { click, $, state, requests, finish } = start(t, [task]);
  await click("#entry");
  await flush();
  assert.equal(requests.length, 0);
  assert.ok(!state().trial.candidate);
  assert.equal(state().status, "受阻");
  typeInto($, "#reply textarea", "重试");
  await click("#send");
  await flush();
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0], /试做反馈判读员/);
  await finish(sampleText("恢复样例", ["恢复标准"], "可以吗？"));
  await waitForUI(() => state().trial.candidate?.rev === state().rev);
  assert.deepEqual(state().trial.candidate.checks, ["恢复标准"]);
});

test("manual WorkBuddy import of a blocked reply creates no candidate and retry opens a new packet", async (t) => {
  const { click, $, state, requests } = start(t);
  await click("#entry");
  $("#task").value = "设计品牌海报";
  $("#cwd").value = "D:/work";
  changeSelect($, "#startMode", "demo");
  chooseEngine($, "workbuddy");
  await click("#manualDesktop");
  await click("#send");
  assert.equal(requests.length, 0);
  const first = state().desktopRuns.workbuddy;
  assert.equal(state().status, "待转交");
  $("#desktopReply").value = "【受阻】缺少资料\n" + first.receipt;
  await click("#importDesktop");
  await flush();
  assert.equal(state().status, "受阻");
  assert.ok(!state().trial.candidate);
  assert.equal(requests.length, 0);
  typeInto($, "#reply textarea", "资料在项目里，重试");
  await click("#send");
  await flush();
  assert.equal(requests.length, 0);
  assert.equal(state().status, "待转交");
  assert.notEqual(state().desktopRuns.workbuddy.receipt, first.receipt);
  assert.equal(state().trial.round, 1);
  assert.ok(!state().trial.candidate);
  assert.match($("#desktopPacket").value, /本轮处于试做阶段/);
});

test("desktop read-only retrieval recovers a trial sample without resending and syncs it once", async (t) => {
  const { click, $, state, requests, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  assert.equal(requests.length, 1);
  const receipt = state().desktopRuns.doubao.receipt;
  await finish("样例正文但缺少回执", "success", "cua_run_code");
  await flush();
  assert.equal(state().status, "受阻");
  assert.ok(!state().trial.candidate);
  assert.ok($("#readDesktop"));
  await click("#readDesktop");
  await flush();
  assert.equal(requests.length, 2);
  assert.match(requests[1], /只读取上次结果|绝对禁止输入/);
  await finish(sampleText("取回样例", ["取回标准"], "可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial.candidate?.rev === state().rev);
  assert.deepEqual(state().trial.candidate.checks, ["取回标准"]);
  assert.equal(requests.length, 2);
});

test("auto desktop judge rejection keeps candidate and input; only read-back can recover and dispatch once", async (t) => {
  const { click, $, state, requests, reviews, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  assert.equal(requests.length, 2);
  const aj = state().trial.autoJudge;
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" });
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\nOD-JR-wrong" }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.autoJudgeFailure);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.deepEqual(state().trial.candidate.checks, ["自动保留理由"]);
  assert.equal($("#reply textarea").value, "照这版做完");
  assert.equal(state().running, false);
  assert.match($("#autoJudgeFailure").textContent, /回执不符|自动判读未完成/);
  assert.ok($("#readAutoJudge") && $("#switchManualJudge"));
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 0);
  await click("#readAutoJudge");
  await waitForUI(() => state().trial?.autoJudge?.recovering);
  assert.equal(requests.length, 3);
  assert.match(requests[2], /只读取上次判读结果|绝对禁止再次输入/);
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.phase === "full");
  assert.deepEqual(state().trial.confirmed.checks, ["自动保留理由"]);
  assert.equal(requests.length, 4);
  assert.equal(state().trial.autoJudge, undefined);
  assert.equal(state().trial.autoJudgeFailure, undefined);
  await finish("【待验收】占位");
});

test("auto desktop judge missing tool record can switch to manual relay, cancel and reject old receipts", async (t) => {
  const { click, $, state, requests, reviews, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  const aj = state().trial.autoJudge;
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" });
  await emit({ type: "turn/start" });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.autoJudgeFailure);
  assert.match(state().trial.autoJudgeFailure.reason, /缺少桌面工具记录/);
  assert.equal(requests.length, 2);
  await click("#switchManualJudge");
  await waitForUI(() => state().trial?.judgeRelay);
  assert.equal(state().status, "待转交");
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 0);
  const relay1 = state().trial.judgeRelay;
  assert.notEqual(relay1.receipt, aj.receipt);
  assert.match($("#trialJudgePacket").value, /照这版做完/);
  await click("#cancelTrialJudge");
  assert.equal(state().trial.judgeRelay, undefined);
  assert.equal(state().status, "待决策");
  assert.equal($("#reply textarea").value, "照这版做完");
  assert.deepEqual(state().trial.candidate.checks, ["自动保留理由"]);
  await finish("【待验收】占位");
});

test("manual relay cancel, wrong receipt and duplicate import never switch phase or dispatch", async (t) => {
  const a = await openTrial(t, "继续吗？", ["保留理由"]);
  chooseEngine(a.$, "doubao");
  a.$("#manualDesktop").checked = true;
  typeInto(a.$, "#reply textarea", "照这版做完");
  await a.click("#send");
  await waitForUI(() => a.state().trial?.judgeRelay);
  assert.equal(a.requests.length, 1);
  const relay1 = a.state().trial.judgeRelay;
  const c = a.state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" });
  a.$("#trialJudgeReply").value = decision + "\nOD-JR-wrong";
  await a.click("#importTrialJudge");
  await flush();
  assert.match(a.$("#err").textContent, /末行|完整判读回复/);
  assert.equal(a.state().status, "待转交");
  assert.equal(a.state().trial.judgeRelay.receipt, relay1.receipt);
  assert.equal(a.state().trial.phase, "trial");
  a.$("#trialJudgeReply").value = decision + "\n" + relay1.receipt;
  await a.click("#importTrialJudge");
  await waitForUI(() => a.state().trial?.phase === "full");
  assert.equal(a.state().trial.confirmed.checks[0], "保留理由");
  assert.equal(a.requests.length, 1);
  assert.equal(a.state().status, "待转交");
  assert.ok(a.state().desktopRuns.doubao?.receipt);
  assert.equal(a.state().trial.judgeRelay, undefined);
});

test("cross-engine judge and execution packets keep confirmed direction and current words but drop old reply, body, history and paths", async (t) => {
  const pre = {
    id: "work", engine: "harness", seq: -1, status: "待查看", title: "写一行简介", cwd: "D:/example",
    log: [], feedback: ["历史反馈HIST"], answer: "旧回复OLD [资料](内部材料/下季度.txt)",
  };
  const { click, $, state, requests, finish, emit, window: w } = start(t, [pre]);
  await click("#entry");
  typeInto($, "#reply textarea", "先试一版");
  await click("#send");
  assert.equal(requests.length, 1);
  await finish(sampleText("合法方向SUM", ["合法标准KEEP"], "这版可以吗？", "完整系列", "临时正文BODY\n补充行"));
  await waitForUI(() => state().trial?.candidate);
  changeSelect($, "#engine", "doubao");
  assert.equal($("#manualDesktop").checked, false);
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  const judgeOuter = requests[1];
  assert.match(judgeOuter, /写一行简介/);
  assert.match(judgeOuter, /照这版做完/);
  for (const bad of ["合法方向SUM", "合法标准KEEP", "历史反馈HIST", "临时正文BODY", "内部材料", "下季度", "D:/example", "旧回复OLD"])
    assert.equal(judgeOuter.includes(bad), false, "judge leaked " + bad);
  const aj = state().trial.autoJudge;
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "start_full", quote: "照这版做完", changes: [], limits: [], reason: "同意" });
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.phase === "full");
  assert.equal(requests.length, 3);
  const exec = requests[2];
  assert.match(exec, /合法方向SUM/);
  assert.match(exec, /合法标准KEEP/);
  assert.match(exec, /照这版做完/);
  for (const bad of ["临时正文BODY", "历史反馈HIST", "内部材料", "下季度", "D:/example", "旧回复OLD"])
    assert.equal(exec.includes(bad), false, "execution leaked " + bad);
});

test("manual relay save failure does not wait; persisted relay restores waiting with zero calls and can be cancelled", async (t) => {
  const a = await openTrial(t, "继续吗？", ["保留理由"]);
  chooseEngine(a.$, "doubao");
  a.$("#manualDesktop").checked = true;
  typeInto(a.$, "#reply textarea", "照这版做完");
  const original = a.window.Storage.prototype.setItem;
  Object.defineProperty(a.window.Storage.prototype, "setItem", {
    configurable: true,
    value() { throw new Error("quota"); },
  });
  await a.click("#send");
  await flush();
  assert.equal(a.state().trial.judgeRelay, undefined);
  assert.equal(a.$("#reply textarea").value, "照这版做完");
  assert.match(a.$("#trialJudgeError").textContent, /保存失败|手动判读等待/);
  Object.defineProperty(a.window.Storage.prototype, "setItem", {
    configurable: true,
    value: original,
  });
  await a.click("#send");
  await waitForUI(() => a.state().trial?.judgeRelay);
  const saved = JSON.parse(JSON.stringify(a.state()));
  const receipt = saved.trial.judgeRelay.receipt;

  const b = start(t, [saved]);
  await b.click("#entry");
  await flush();
  assert.equal(b.requests.length, 0);
  assert.equal(b.state().status, "待转交");
  assert.equal(b.state().trial.judgeRelay.receipt, receipt);
  assert.match(b.$("#trialJudgePacket").value, /照这版做完/);
  assert.ok(b.$("#trialJudgePacket").value.includes(receipt));
  await b.click("#cancelTrialJudge");
  assert.equal(b.state().trial.judgeRelay, undefined);
  assert.equal(b.$("#reply textarea").value, "照这版做完");
  assert.equal(b.requests.length, 0);
  assert.equal(b.state().trial.phase, "trial");
});

test("stopping an auto judge keeps candidate and input and ignores the trailing abort event", async (t) => {
  const { click, $, state, requests, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "照这版做完");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  assert.equal(requests.length, 2);
  assert.equal($("#stop").hidden, false);
  await click("#stop");
  await waitForUI(() => state().trial?.autoJudgeFailure);
  assert.match(state().trial.autoJudgeFailure.reason, /已停止/);
  assert.deepEqual(state().trial.candidate.checks, ["自动保留理由"]);
  assert.equal($("#reply textarea").value, "照这版做完");
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "trial");
  await emit({ type: "turn/end", data: { reason: "abort" } });
  await flush();
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.equal(requests.length, 2);
});

test("auto judge discuss only updates the interface and keeps the sample", async (t) => {
  const { click, $, state, requests, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "为什么这样排？");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  assert.equal(requests.length, 2);
  const aj = state().trial.autoJudge;
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "discuss", quote: "为什么这样排？", changes: [], limits: [], reason: "先说明排序依据。" });
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.reply?.intent === "discuss");
  assert.equal(requests.length, 2);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.round, 1);
  assert.deepEqual(state().trial.candidate.checks, ["自动保留理由"]);
  assert.equal(state().status, "待决策");
  assert.equal(state().desktopRuns.doubao.receipt, receipt);
  assert.equal(state().trial.autoJudge, undefined);
  assert.match($("#trialReply").textContent, /先说明排序依据/);
});

test("auto judge revise dispatches a new trial execution round once with a new desktop receipt", async (t) => {
  const { click, $, state, requests, finish, emit } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  chooseEngine($, "doubao");
  await click("#send");
  const receipt = state().desktopRuns.doubao.receipt;
  await finish(sampleText("自动样例", ["自动保留理由"], "这版可以吗？") + "\n" + receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial?.candidate);
  typeInto($, "#reply textarea", "换个例子");
  await click("#send");
  await waitForUI(() => state().trial?.autoJudge);
  const aj = state().trial.autoJudge;
  const c = state().trial.candidate;
  const decision = JSON.stringify({ candidateRev: c.rev, intent: "revise_trial", quote: "换个例子", changes: [], limits: [], reason: "继续试做" });
  await emit({ type: "turn/start" });
  await emit({ type: "tool/call", data: { name: "cua_run_code" } });
  await emit({ type: "tool/result", data: {} });
  await emit({ type: "assistant/message", data: { message: { content: [{ type: "text", text: decision + "\n" + aj.receipt }] } } });
  await emit({ type: "turn/end", data: { reason: "stop" } });
  await waitForUI(() => state().trial?.round === 2 && requests.length === 3);
  assert.equal(state().trial.candidate, null);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  const next = state().desktopRuns.doubao;
  assert.notEqual(next.receipt, receipt);
  await finish(sampleText("第二版自动样例", ["新自动标准"], "新方向可以吗？") + "\n" + next.receipt, "success", "cua_run_code");
  await waitForUI(() => state().trial.candidate?.rev === state().rev);
  assert.deepEqual(state().trial.candidate.checks, ["新自动标准"]);
});

test("question-only trial sample continues producing a new sample without calling intent judgment or starting full", async (t) => {
  const learning = { seq: 0, judges: [], prompts: [] };
  const { click, $, state, requests, finish } = start(t, [], learning);
  await click("#entry");
  typeInto($, "#task", "设计品牌海报");
  await click("#send");
  await finish("【待决策】\n请判断：标题可以吗？\n未做：完整列表");
  await waitForUI(() => state().trial?.candidate);
  assert.ok(state().trial.candidate.gaps.length > 0);
  typeInto($, "#reply textarea", "可以");
  await click("#send");
  await flush();
  assert.equal(learning.prompts.length, 0);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /本轮处于试做阶段/);
  assert.equal(state().trial.round, 2);
  assert.equal(state().trial.phase, "trial");
  assert.equal(state().trial.confirmed, null);
  assert.equal(state().trial.candidate, null);
});

test("reloading after a standard edit keeps evidence stale and makes no automatic call", async (t) => {
  const a = await openTrial(t, "继续吗？", ["背景用白色"]);
  if (a.$("#auto").checked) await a.click("#auto");
  await reply03(a, "照这版做完", "start_full");
  await a.finish("【待验收】\n成品\n核验 1：通过｜目标\n核验 2：通过｜已使用白色背景\n目的：演示\n标杆：同类\n检视：背景为白色\n局限：无");
  await waitForUI(() => a.state().status === "待验收");
  typeInto(a.$, '[data-confirm-check="0"]', "背景必须为黑色");
  a.$('[data-confirm-check="0"]').dispatchEvent(new a.window.Event("change", { bubbles: true }));
  await flush();
  const saved = JSON.parse(JSON.stringify(a.state()));
  const b = start(t, [saved]);
  await b.click("#entry");
  await flush();
  assert.equal(b.requests.length, 0);
  assert.equal(b.state().status, "需复核");
  assert.equal(b.state().stale, true);
  assert.equal(b.state().legacyUnbound || false, false);
  assert.match(b.$("#staleRequirements").textContent, /标准已更新/);
  assert.match(b.$("#confirmedCompare").textContent, /背景必须为黑色|尚未核验/);
  assert.doesNotMatch(b.$("#confirmedCompare").textContent, /已使用白色背景/);
  assert.ok(b.$("#previousRecord").textContent.includes("旧自检通过"));
  await b.click("#reaudit");
  await waitForUI(() => b.requests.length === 1);
  assert.match(b.requests[0], /已确认样例标准（第 1 版）：背景必须为黑色/);
});

async function sendRetest(a,text) {
  typeInto(a.$,"#reply textarea",text);
  await a.click("#send");
  await flush();
}
async function finishRetest(a) {
  const aj=a.state().trial.autoJudge;
  const text=JSON.stringify({candidateRev:aj.candidateRev,intent:"start_full",
    quote:aj.input,changes:[],limits:[],reason:"同意"})+"\n"+aj.receipt;
  await a.emit({type:"turn/start"});
  await a.emit({type:"tool/call",data:{name:"cua_run_code"}});
  await a.emit({type:"tool/result",data:{}});
  await a.emit({type:"assistant/message",data:{message:{content:[{type:"text",text}]}}});
  await a.emit({type:"turn/end",data:{reason:"stop"}});
  await flush();
}

test("复验03-A 后台判读只用原任务设置并保留前台草稿", async t=>{
  const b={id:"other",title:"B任务",engine:"doubao",status:"待查看",cwd:"D:/b",
    seq:0,log:[],preference:"B任务独有偏好XYZ",useProject:true,
    desktopRuns:{doubao:{project:true,tag:"OD-fake"}}};
  const a=start(t,[b]);
  await a.click("#entry");
  await a.click("#add");
  typeInto(a.$,"#task","设计品牌海报");
  a.$("#cwd").value="D:/a";
  chooseEngine(a.$,"doubao");
  await a.click("#send");
  const run=a.state().desktopRuns.doubao;
  assert.equal(run.project,false);
  await a.finish(sampleText("模拟",["保留理由"])+"\n"+run.receipt,"success","cua_run_code");
  await sendRetest(a,"照这版做完");
  await a.click('[data-id="other"]');
  typeInto(a.$,"#reply textarea","B的未发送草稿");
  await finishRetest(a);
  assert.equal(a.state().trial.phase,"full");
  assert.equal(a.state().desktopRuns.doubao.project,false);
  assert.doesNotMatch(a.requests.at(-1),/B任务独有偏好XYZ|D:\/a/);
  assert.equal(a.$("#reply textarea").value,"B的未发送草稿");
});

test("复验03-B 跨端手动判读重启后仍是零自动调用",async t=>{
  const a=await openTrial(t);
  chooseEngine(a.$,"doubao");
  a.$("#manualDesktop").checked=true;
  await sendRetest(a,"照这版做完");
  const saved=a.state(), relay=saved.trial.judgeRelay;
  const b=start(t,[saved]);
  await b.click("#entry");
  b.$("#trialJudgeReply").value=JSON.stringify({candidateRev:relay.candidateRev,
    intent:"start_full",quote:relay.input,changes:[],limits:[],reason:"同意"})+"\n"+relay.receipt;
  await b.click("#importTrialJudge");
  assert.equal(b.requests.length,0);
  assert.equal(b.state().manualDesktop,true);
  assert.equal(b.state().status,"待转交");
  assert.ok(b.$("#desktopPacket"));
});

test("复验03-C 首次切换桌面客户端不能要求找回不存在的会话",async t=>{
  const a=await openTrial(t);
  chooseEngine(a.$,"doubao");
  assert.ok(!a.state().desktopRuns?.doubao);
  await sendRetest(a,"照这版做完");
  const msg=a.requests.at(-1);
  assert.doesNotMatch(msg,/沿用原对话：检查当前窗口/);
  assert.match(msg,/新建空白 AI 对话/);
});

test("复验03-D 纯文字正式包不夹带样例链接",async t=>{
  const a=await openTrial(t,"采用这个样式吗？",["布局保留两列","参考 [示例](内部材料/原样.txt) 的字体"]);
  chooseEngine(a.$,"doubao");
  await sendRetest(a,"照这版做完");
  await finishRetest(a);
  assert.match(a.requests.at(-1),/布局保留两列/);
  assert.doesNotMatch(a.requests.at(-1),/内部材料|原样\.txt/);
});

test("复验03-E 解释阶段收到的硬限制也必须生效",async t=>{
  const a=await openTrial(t,"标题可以吗？");
  const quote="为什么是这样？只用模拟数据";
  a.learning.judges.push(JSON.stringify({candidateRev:a.state().trial.candidate.rev,
    intent:"discuss",quote,changes:[],limits:["只用模拟数据"],reason:"演示用"}));
  await sendRetest(a,quote);
  await reply03(a,"按这版做完","start_full");
  assert.ok(a.state().trial.confirmed.limits.includes("只用模拟数据"));
  assert.match(a.requests.at(-1),/只用模拟数据/);
});

test("复验03-F 再次试做不能复活已经替换的标准",async t=>{
  const a=await openTrial(t,"标题是否合适？",["标题居中"]);
  await reply03(a,"把标题居中改为标题靠左，照这版做完","start_full",
    [{op:"replace",targetId:a.state().trial.candidate.checkIds[0],text:"标题靠左",quote:"把标题居中改为标题靠左"}]);
  assert.deepEqual(a.state().trial.confirmed.checks,["标题靠左"]);
  await a.finish("【待决策】请确认其他内容");
  await sendRetest(a,"回到试做");
  await a.finish(sampleText("试做版",[]));
  await reply03(a,"照这版做完","start_full");
  assert.deepEqual(a.state().trial.confirmed.checks,["标题靠左"]);
});

test("复验03-G 样例二选一的简短肯定必须澄清",async t=>{
  const a=await openTrial(t,"标题加粗还是变红？");
  await reply03(a,"可以","start_full");
  assert.equal(a.requests.length,1);
  assert.equal(a.state().trial.reply.intent,"clarify");
});

test("首次桌面判读把编号写进目标对话，执行和下轮判读沿用，保留新草稿", async t => {
  const a = await openTrial(t);
  chooseEngine(a.$, "doubao");
  await sendRetest(a, "照这版做完");
  const aj = a.state().trial.autoJudge;
  assert.ok(aj.packet.includes(aj.tag));
  typeInto(a.$, "#reply textarea", "下一轮再讨论字体");
  await finishRetest(a);
  const run = a.state().desktopRuns.doubao;
  assert.equal(run.tag, aj.tag);
  assert.notEqual(run.receipt, aj.receipt);
  assert.match(a.requests.at(-1), /必须找回原对话/);
  assert.ok(a.requests.at(-1).includes(aj.tag));
  assert.equal(a.$("#reply textarea").value, "下一轮再讨论字体");
  await a.finish("【待决策】是否保留其他内容？\n" + run.receipt, "success", "cua_run_code");
  await sendRetest(a, "回到试做");
  await a.finish(sampleText("第二版", []) + "\n" + a.state().desktopRuns.doubao.receipt, "success", "cua_run_code");
  await sendRetest(a, "这版可以，做完吧");
  assert.equal(a.state().trial.autoJudge.tag, aj.tag);
  assert.match(a.requests.at(-1), /沿用原对话/);
});

test("纯文字手动接力清理路径，保留编号、正文和本地证据", async t => {
  const a = await openTrial(t, "这版可以吗？", [
    "沿用 [示例](内部资料/合同(样例).pdf) 的字体",
    "参考 D:\\私有项目\\演示 1.png，保留两栏",
    "参考 附件目录/材料.csv，表头加粗",
  ]);
  chooseEngine(a.$, "doubao");
  a.$("#manualDesktop").checked = true;
  await sendRetest(a, "照这版做完");
  const r = a.state().trial.judgeRelay;
  assert.doesNotMatch(r.packet, /内部资料|私有项目|附件目录/);
  a.$("#trialJudgeReply").value = JSON.stringify({ candidateRev:r.candidateRev,
    intent:"start_full", quote:r.input, changes:[], limits:[], reason:"同意" }) + "\n" + r.receipt;
  await a.click("#importTrialJudge");
  const packet = a.$("#desktopPacket").value;
  assert.doesNotMatch(packet, /内部资料|私有项目|附件目录|材料\.csv|演示 1/);
  assert.match(packet, /2\. .*示例 的字体/);
  assert.match(packet, /3\. .*保留两栏/);
  assert.match(packet, /4\. .*表头加粗/);
  assert.match(a.state().trial.confirmed.checks[0], /内部资料/);
  assert.equal(a.requests.length, 1);
});

test("暂停和澄清携带的限制跨轮生效，短回复只认可局部时不启动", async t => {
  const a = await openTrial(t, "这个标题可以吗？");
  await reply03(a, "可以", "start_full");
  assert.equal(a.state().trial.phase, "trial");
  assert.equal(a.state().trial.reply.intent, "clarify");
  for (const [intent, quote, limit] of [
    ["pause","暂停一下，禁止上传","禁止上传"],
    ["clarify","只用模拟数据，是否继续稍后再说","只用模拟数据"],
  ]) {
    a.learning.judges.push(JSON.stringify({candidateRev:a.state().trial.candidate.rev,
      intent, quote, limits:[limit], changes:[], reason:"收到"}));
    await sendRetest(a, quote);
  }
  assert.equal(a.requests.length, 1);
  await reply03(a, "照这版做完", "start_full");
  assert.deepEqual(a.state().trial.confirmed.limits, ["禁止上传","只用模拟数据"]);
});

test("回到试做后模型重复旧标准也不能恢复已删除的要求", async t => {
  const a = await openTrial(t, "继续吗？", ["标题居中","保留品牌名"]);
  await reply03(a,"照这版做完","start_full");
  const keptId = a.state().trial.confirmed.checkIds[1];
  await a.finish("【待决策】请确认细节");
  await a.click('[data-del-confirm="0"]');
  await sendRetest(a,"回到试做");
  await a.finish(sampleText("第二版", ["标题居中","使用短句"]));
  assert.deepEqual(a.state().trial.candidate.checks, ["保留品牌名","使用短句"]);
  assert.equal(a.state().trial.candidate.checkIds[0], keptId);
});

test("纯文字模式不把必交文件变成文字交付，允许先试做", async t => {
  const a = start(t);
  await a.click("#entry");
  typeInto(a.$, "#task", "写简短说明");
  chooseEngine(a.$, "doubao");
  typeInto(a.$, "#criteria", "文件：内部目录/客户清单.csv");
  changeSelect(a.$, "#startMode", "direct");
  await a.click("#send");
  assert.equal(a.requests.length, 0);
  assert.match(a.$("#err").textContent, /无法交付指定文件/);
  changeSelect(a.$, "#startMode", "demo");
  await a.click("#send");
  assert.doesNotMatch(a.requests[0], /内部目录|客户清单/);
  const run = a.state().desktopRuns.doubao;
  await a.finish(sampleText("本轮示例") + "\n" + run.receipt, "success", "cua_run_code");
  await sendRetest(a, "照这版做完");
  await finishRetest(a);
  assert.equal(a.requests.length, 2);
  assert.equal(a.state().trial.phase, "trial");
  assert.match(a.state().trial.judgeError, /无法交付指定文件/);
  assert.equal(a.state().criteria, "文件：内部目录/客户清单.csv");
});

// The workbench can run in a Harness panel or as a dialog on older clients.
function workspaceClient() {
  const rows = [
    { workspaceId: "alpha", title: "文档", path: "D:/a", sessionIds: ["chat"] },
    { workspaceId: "beta", title: "文档", path: "D:/b", sessionIds: ["other"] },
  ];
  const byId = {
    chat: { id: "chat", retainedBy: { mainView: 1 }, cwd: "D:/before", projectionValues: { workingDirectory: "D:/a" } },
    other: { id: "other", cwd: "D:/b" },
  };
  const created = [], opened = [];
  const context = {
    get: key => key === "workspaces" ? { list: { getSnapshot: () => ({ items: rows }) } } : undefined,
    sessions: {
      list: { getSnapshot: () => ({ byId, current: "other" }) },
      create: async opts => { created.push({ ...opts }); return "work"; },
    },
    uiWorkspace: {
      openSession: id => { opened.push(id); },
      pickDirectory: async () => "D:/chosen",
    },
  };
  return { context, rows, byId, created, opened };
}
function priorTask(id, props = {}) {
  return { id, title: "任务 " + id, status: "待查看", log: [], engine: "harness", time: Date.now(), seq: 0, ...props };
}

test("首屏只需写目标，点击示例、切换起步方式和补充要求都不自动执行", async t => {
  const { $, click, requests } = start(t);
  await click("#entry");
  assert.ok($("#rail").hidden);
  assert.ok($("#requirements").hidden && $("#folder").hidden && !$("#settings").open);
  assert.equal($("#task").getRootNode().activeElement, $("#task"));
  await click("#send");
  assert.equal($("#task").getAttribute("aria-invalid"), "true");
  for (const [i, mode] of ["direct", "demo", "brief"].entries()) {
    typeInto($, "#task", "");
    await click('[data-example="' + i + '"]');
    assert.ok($("#task").value);
    assert.equal($("#startMode").value, mode);
    assert.equal($('#startChoices [aria-pressed=true]').dataset.start, mode);
  }
  await click('[data-start="direct"]');
  typeInto($, "#task", "不要直接做完，先给我看个小样");
  assert.match($("#startReason").textContent, /不一致/);
  await click("#autoStart");
  assert.equal($("#startMode").value, "demo");
  await click("#requirementsToggle");
  typeInto($, "#criteria", "文件：报告.pdf");
  await click("#requirementsToggle");
  assert.equal($("#requirementsToggle").getAttribute("aria-expanded"), "false");
  assert.match($("#requirementsToggle").textContent, /已加要求/);
  assert.equal(requests.length, 0);
});

test("按当前会话的实际目录选中工作区，提交时用 ID 新建，任务仍可打开原会话", async t => {
  const client = workspaceClient();
  // Matching folders alone cannot identify a workspace.
  client.rows.unshift({ workspaceId: "mirror", path: "D:/a", sessionIds: [] });
  const { $, click, requests, state } = start(t, [], null, client);
  await click("#entry");
  assert.equal($("#cwd").value, "D:/a");
  assert.equal($("#workspaceSelect").value, "alpha");
  await click("#dirToggle");
  changeSelect($, "#workspaceSelect", "beta");
  assert.equal($("#cwd").value, "D:/b");
  assert.match($("#dirToggle").title, /D:\/b/);
  typeInto($, "#task", "总结这个项目的说明");
  await click("#send");
  assert.deepEqual(client.created, [{ workspaceId: "beta" }]);
  assert.equal(state().cwd, "D:/b");
  assert.equal(requests.length, 1);
  await click("#open");
  assert.deepEqual(client.opened, ["work"]);
  assert.equal($("#board").open, false);
});

test("Harness 目录选择器支持取消和手填覆盖，异步结果不会覆盖更新后的路径", async t => {
  const client = workspaceClient();
  const { click, $ } = start(t, [], null, client);
  await click("#entry");
  await click("#dirToggle");
  client.context.uiWorkspace.pickDirectory = async () => null;
  await click("#browse");
  assert.equal($("#cwd").value, "D:/a");
  let resolve;
  client.context.uiWorkspace.pickDirectory = () => new Promise(r => { resolve = r; });
  await click("#browse");
  typeInto($, "#cwd", "D:/manual");
  resolve("D:/stale");
  await flush();
  assert.equal($("#cwd").value, "D:/manual");
  client.context.uiWorkspace.pickDirectory = async () => "D:/chosen";
  await click("#browse");
  typeInto($, "#task", "D:/different\n整理文档");
  await click("#send");
  assert.deepEqual(client.created, [{ cwd: "D:/chosen" }]);
});

test("工作区被移动时不静默改目录，不发消息，可以重新选择后继续", async t => {
  const client = workspaceClient();
  const { click, $, requests } = start(t, [], null, client);
  await click("#entry");
  typeInto($, "#task", "整理文档");
  client.rows[0].path = "D:/changed";
  await click("#send");
  assert.equal(client.created.length + requests.length, 0);
  assert.match($("#err").textContent, /工作区已变更/);
  assert.equal($("#folder").hidden, false);
  assert.equal($("#draft").inert, false);
  changeSelect($, "#workspaceSelect", "beta");
  await click("#send");
  assert.deepEqual(client.created, [{ workspaceId: "beta" }]);
  assert.equal(requests.length, 1);
});

test("切换任务和会话保留原草稿、验收条件和手动选择，换目录需明确操作", async t => {
  const client = workspaceClient();
  const { $, click, requests } = start(t, [priorTask("previous")], null, client);
  await click("#entry");
  await click("#add");
  typeInto($, "#task", "未完成的目标");
  await click("#requirementsToggle");
  typeInto($, "#criteria", "完整的交付清单");
  await click('[data-start="brief"]');
  await click('[data-id="previous"]');
  typeInto($, "#reply textarea", "只属于上一项的意见");
  client.byId.chat.retainedBy.mainView = 0;
  await click("#add");
  assert.equal($("#task").value, "未完成的目标");
  assert.equal($("#criteria").value, "完整的交付清单");
  assert.equal($("#startMode").value, "brief");
  assert.equal($("#cwd").value, "D:/a");
  assert.equal($("#folderContext").hidden, false);
  await click("#folderContext button");
  assert.equal($("#cwd").value, "D:/b");
  assert.equal($("#workspaceSelect").value, "beta");
  await click('[data-id="previous"]');
  assert.equal($("#reply textarea").value, "只属于上一项的意见");
  assert.equal(requests.length, 0);
});

test("任务列表按目标、目录和状态查询，窄屏抽屉可用 Escape 收起", async t => {
  const { $, click, window: w } = start(t, [
    priorTask("done", { title: "写一份周报", done: true, status: "已验收" }),
    priorTask("live", { title: "访谈复盘", running: true, status: "进行中", cwd: "D:/Research" }),
    priorTask("waiting", { title: "看一下进度", native: true, running: true, status: "待决策" }),
  ]);
  await click("#entry");
  assert.match($("#entry").textContent, /1/);
  assert.match($("#open").textContent, /会话处理/);
  assert.ok($("#reply").hidden);
  await click("#railToggle");
  assert.ok($("#workspace").inert);
  typeInto($, "#search", "research");
  assert.equal($("#list").childElementCount, 1);
  assert.ok($('[data-id="live"]'));
  await click('[data-filter="已验收"]');
  assert.match($("#list").textContent, /没找到/);
  typeInto($, "#search", "周报");
  assert.ok($('[data-id="done"]'));
  $("#search").dispatchEvent(new w.KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
  assert.equal($("#workspace").inert, false);
  await click('[data-filter="等我处理"]');
  typeInto($, "#search", "");
  assert.ok($('[data-id="waiting"]'));
  assert.equal($("#list").childElementCount, 1);
});

test("Ctrl + Enter 只在输入完成后提交，试做期间不提前问用户，标准可按需展开", async t => {
  const { click, $, window: w, requests, finish } = start(t);
  await click("#entry");
  typeInto($, "#task", "设计一套海报");
  const send = isComposing => $("#task").dispatchEvent(new w.KeyboardEvent("keydown", {
    key: "Enter", ctrlKey: true, bubbles: true, isComposing,
  }));
  send(true);
  await flush();
  assert.equal(requests.length, 0);
  send(false);
  await flush();
  assert.equal(requests.length, 1);
  assert.equal($("#trialCard"), null);
  assert.doesNotMatch($("#body").textContent, /等你看样/);
  await finish(sampleText("试做一张", ["蓝色背景"]));
  await waitForUI(() => $('[data-check="0"]'));
  assert.ok(!$("#editTrial").open);
  await click("#editTrial summary");
  await click("#trialAddCheck");
  assert.ok($("#editTrial").open && $('[data-check="1"]'));
  assert.equal(requests.length, 1);
});

test("收起设置仍显示桌面操作、外发与 Codex 权限，恢复 Harness 时清除提示", async t => {
  const { $, click, requests } = start(t);
  await click("#entry");
  chooseEngine($, "codex");
  assert.match($("#sendNotice").textContent, /修改工作区/);
  await click('[data-mode="read"]');
  assert.match($("#sendNotice").textContent, /只读模式/);
  chooseEngine($, "workbuddy");
  assert.match($("#sendNotice").textContent, /占用前台/);
  await click("#manualDesktop");
  assert.match($("#sendNotice").textContent, /复制到/);
  chooseEngine($, "harness");
  assert.equal($("#sendNotice").textContent, "");
  assert.equal(requests.length, 0);
});

test("Harness 原生入口、侧栏计数、会话返回和 /decide 使用同一个工作台", async t => {
  const client = workspaceClient();
  const entries = new Map(), command = new Map(), disposers = [];
  // Mount just the panel ref. Real rendering belongs to the desktop shell.
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useSyncExternalStore: (_subscribe, read) => read(),
  };
  client.require = id => id === "react" ? React : null;
  Object.assign(client.context, {
    inject(_keys, setup) { setup(this); },
    slots: {
      inject(_key, setup) { const release = setup(); disposers.push(release); return release; },
      register(options, view) {
        entries.set(options.name, { options, view });
        return () => entries.delete(options.name);
      },
    },
    commandUi: { register(c) { command.set(c.name, c); return () => command.delete(c.name); } },
    layout: { selectPanel: () => {} },
  });
  const tasks = [priorTask("waiting"), priorTask("other", { status: "进行中", running: true })];
  const { $, click, requests, window: w } = start(t, tasks, null, client);
  const mount = w.document.createElement("div");
  w.document.body.append(mount);
  const ref = entries.get("main").view().props.ref;
  client.context.layout.selectPanel = id => ref(id ? mount : null);
  assert.ok($("#entry").hidden);
  assert.equal(entries.get("sidebar.panellist").options.id, entries.get("main").options.key);
  assert.equal(entries.get("sidebar.panellist.trailing").view({wide:true}).children[0], 1);
  const back = entries.get("conversation.session.header.utilities").view;
  assert.equal(back({ sessionId: "unrelated" }), null);
  back({ sessionId: "other" }).props.onClick();
  assert.ok($("#board").open);
  assert.equal($("#taskHeading").textContent, "任务 other");
  await click("#close");
  assert.equal($("#board").open, false);
  const ui = command.get("decide").ui;
  assert.equal(ui.kind, "popupSelect");
  const session = { sessionId: "other" };
  const options = await ui.options(session);
  assert.deepEqual(Array.from(options, x => x.id), ["linked", "new", "tasks"]);
  ui.onSelect(options[1], session);
  assert.ok($("#task"));
  assert.equal($("#cwd").value, "D:/b");
  assert.equal(client.created.length + requests.length, 0);
  typeInto($, "#task", "继续写草稿");
  await click("#close");
  ui.onSelect(options[2], session);
  assert.equal($("#railToggle").getAttribute("aria-expanded"), "true");
  assert.equal($("#task").value, "继续写草稿");
  await click("#railClose");
  await click("#close");
  disposers.at(-1)();
  assert.equal(entries.size, 0);
  assert.equal($("#entry").hidden, false);
  await click("#entry");
  assert.equal($("#board").open, true);
});

test("验收只有一个主操作，输入修改意见后不能误点通过", async t => {
  const { click, $, finish, requests, state } = start(t);
  await click("#entry");
  typeInto($, "#task", "计算 23 加 41");
  await click("#send");
  await finish("【待验收】结果是 64\n核验 1：通过｜23 + 41 = 64\n局限：无");
  assert.equal($("#accept").hidden, false);
  assert.equal($("#send").hidden, true);
  typeInto($, "#reply textarea", "补充计算步骤");
  assert.ok($("#accept").hidden && $("#accept").disabled);
  assert.equal($("#send").textContent, "提交修改");
  assert.equal($("#send").hidden, false);
  typeInto($, "#reply textarea", "");
  assert.equal($("#accept").hidden, false);
  await click("#accept");
  assert.equal(state().done, true);
  assert.equal(requests.length, 1);
});

test("最新澄清比原样例问题优先，旧问题可展开回看", async t => {
  const task = priorTask("work", {
    rev: 1, status: "待决策", answer: sampleText("第一稿", ["标题简短"]),
    trial: {
      phase: "trial", kind: "demo", round: 1, syncedRev: 1,
      candidate: { rev: 1, checks: ["标题简短"], checkIds: ["one"], question: "按这版做完吗？" },
      reply: { intent: "clarify", text: "你希望修改标题还是整封邮件？" },
    },
  });
  const { $, click } = start(t, [task]);
  await click("#entry");
  assert.match($("#trialReply").textContent, /标题还是整封邮件/);
  assert.equal($("#trialReply").closest("details"), null);
  assert.equal($("#trialQuestion").closest("details").id, "editTrial");
  assert.equal($("#editTrial").open, false);
  assert.match($("#reply textarea").placeholder, /追问/);
});

test("原生授权、提问分别显示，引导去原会话且准确清除角标", async t => {
  const { click, $, emit, requests } = start(t);
  await click("#entry");
  typeInto($, "#task", "整理资料");
  await click("#send");
  await emit({ type: "approval/asked" });
  assert.match($("#list").textContent, /等待授权/);
  assert.match($("#entry").textContent, /1/);
  await emit({ type: "approval/decided" });
  assert.doesNotMatch($("#entry").textContent, /1/);
  await emit({ type: "tool/call", data: { name: "ask_user_question" } });
  assert.match($("#list").textContent, /等待回答/);
  assert.ok($("#send").hidden && $("#reply").hidden);
  await emit({ type: "tool/result", data: {} });
  assert.ok(!$("#reply").hidden);
  assert.equal(requests.length, 1);
});

test("project rules require explicit scope and reason, then stay disabled until enabled", async t=>{
  const {click,$,window:w}=start(t);
  await click("#entry"); await click("#experience");
  await click('[data-exp="addRule"]');
  $("#ruleEditor [name=kind]").value="principle";
  $("#ruleEditor [name=rule]").value="重要承诺以前先核实";
  $("#ruleEditor [name=test]").value="核对实际状态";
  await click('[data-exp="saveRule"]');
  assert.match($("#experienceStatus").textContent,/工作目录/);
  $("#ruleEditor [name=cwd]").value="D:/work";
  await click('[data-exp="saveRule"]');
  assert.match($("#experienceStatus").textContent,/取舍理由/);
  $("#ruleEditor [name=reason]").value="防止不兑现承诺";
  $("#ruleEditor [name=priority]").value="high";
  await click('[data-exp="saveRule"]');
  const get=()=>JSON.parse(w.localStorage["only-decide.v1.experience.1"]).rules[0];
  assert.equal(get().enabled,false);
  assert.equal(get().kind,"principle");
  assert.equal(get().priority,"high");
  await click('[data-exp="toggle"]');
  assert.equal(get().enabled,true);
});

async function projectPolicy(t, dir) {
  const a=start(t);
  const {click,$}=a;
  await click("#entry"); await click("#experience");
  for(const r of [
    {kind:"goal",rule:"每周降低错误承诺率",test:"抽查原始订单"},
    {kind:"principle",rule:"尚未核实的状态不能变为确定承诺",reason:"保护客户信任",test:"核对当前状态和依据",priority:"high"},
    {kind:"standard",rule:"普通交付保留来源",test:"检查来源"},
  ]) {
    await click('[data-exp="addRule"]');
    for(const [k,v] of Object.entries(r)) $("#ruleEditor [name="+k+"]").value=v;
    if(r.kind!=="standard") $("#ruleEditor [name=cwd]").value="D:/work";
    await click('[data-exp="saveRule"]');
    await click('[data-exp="toggle"]');
  }
  await click("#expClose");
  $("#cwd").value=dir; $("#cwd").onchange();
  $("#task").value="分析订单记录，直接做完";
  changeSelect($,"#startMode","direct");
  changeSelect($,"#level","深入");
  chooseEngine($,"codex");
  await click("#send");
  return a;
}
test("matching project principles become an evidence row, goals remain directional and old standards work",async t=>{
  const a=await projectPolicy(t,"d:\\WORK\\");
  assert.equal(a.state().standards.length,3);
  assert.match(JSON.stringify(a.requests[0]),/项目原则/);
  assert.match(JSON.stringify(a.requests[0]),/每周降低错误承诺率/);
  assert.match(JSON.stringify(a.requests[0]),/未运行的检查不得写通过/);
  const rows=a.state().delivery.rows;
  assert.ok(rows.some(r=>r.id.startsWith("policy-")&&r.text.includes("保护客户信任")));
  assert.ok(!rows.some(r=>r.text.includes("每周降低错误承诺率")));
});
test("project policies never cross workspace boundary; ordinary experiences still match",async t=>{
  const a=await projectPolicy(t,"D:/other");
  assert.equal(a.state().standards.length,1);
  assert.match(JSON.stringify(a.requests[0]),/普通交付保留来源/);
  assert.doesNotMatch(JSON.stringify(a.requests[0]),/每周降低错误承诺率|保护客户信任/);
  assert.ok(!a.state().delivery.rows.some(r=>r.id.startsWith("policy-")));
});
test("editing a policy during execution cannot change the frozen evidence and independent review",async t=>{
  const a=await projectPolicy(t,"D:/work"), {click,$,state,finish,reviews,window:w}=a;
  const before=JSON.stringify(state().delivery);
  await click("#experience");
  const rules=JSON.parse(w.localStorage["only-decide.v1.experience.1"]).rules;
  const id=rules.find(r=>r.kind==="principle").id;
  await click('[data-ref="'+id+'"] [data-exp="editRule"]');
  $("#ruleEditor [name=rule]").value="新规则只用于后续派发";
  await click('[data-exp="saveRule"]');
  await click("#expClose");
  assert.equal(JSON.stringify(state().delivery),before);
  const rows=state().delivery.rows;
  await finish("【待验收】完成\n"+rows.map(r=>"核验 "+r.n+"：通过｜实际检查").join("\n")+"\n目的：内部核对\n标杆：已有规则\n检视：核对原记录\n局限：无");
  await waitForUI(()=>reviews.length>0);
  assert.match(reviews[0].text,/尚未核实的状态不能变为确定承诺/);
  assert.doesNotMatch(reviews[0].text,/新规则只用于后续派发/);
  assert.ok(!state().done);
});

test("missing project principle evidence cannot be accepted even when the main goal is reported done",async t=>{
  const a=await projectPolicy(t,"D:/work");
  const policy=a.state().delivery.rows.find(r=>r.id.startsWith("policy-"));
  assert.ok(policy);
  await a.finish("【待验收】完成\n核验 1：通过｜结果已整理\n目的：内部分析\n标杆：现有要求\n检视：查看结果\n局限：无");
  assert.notEqual(a.state().status,"待验收");
  assert.ok(!a.state().done);
  assert.ok(a.$("#accept")?.hidden ?? true);
});

test("task archive hides it from active list and pending count, preserves data and restores without submission", async t=>{
  const calls=[];
  const original=priorTask("archive-me",{title:"需要核对的任务",status:"受阻",answer:"已有成果",orders:["保留决定"],log:[{at:Date.now(),text:"已有日志"}]});
  const a=start(t,[original],undefined,{onFollow:id=>calls.push(id)});
  const {click,$,window:w,state,requests}=a;
  await click("#entry");
  assert.equal($("#archiveTask").disabled,false);
  await click("#archiveTask");
  assert.ok(state().archivedAt);
  assert.equal(state().status,"受阻");
  assert.deepEqual(state().orders,["保留决定"]);
  assert.equal($('[data-id="archive-me"]'),null);
  assert.doesNotMatch($("#entry").textContent,/· 1/);
  await click('[data-filter="已归档"]');
  assert.ok($('[data-id="archive-me"]'));
  assert.match($("#body").textContent,/已有成果|已有日志/);
  assert.equal($("footer").hidden,true);
  assert.ok($("#restoreTask")&&!$("#restoreTask").hidden);
  await click("#restoreTask");
  assert.equal(state().archivedAt,undefined);
  assert.equal(state().status,"受阻");
  assert.ok($('[data-id="archive-me"]'));
  assert.equal(requests.length,0);
  assert.equal(calls.filter(x=>x==="archive-me").length,2);
});
test("archived tasks are ignored on reload; archived filter and search still work",async t=>{
  const calls=[];
  const a=start(t,[
    priorTask("old",{archivedAt:Date.now(),status:"待验收",title:"历史报价",answer:"完整交付"}),
    priorTask("active",{done:true,title:"当前任务"})
  ],undefined,{onFollow:id=>calls.push(id)});
  await a.click("#entry");
  assert.equal(a.$('[data-id="old"]'),null);
  assert.equal(calls.length,0);
  await a.click('[data-filter="已归档"]');
  assert.ok(a.$('[data-id="old"]'));
  typeInto(a.$,"#search","不存在");
  assert.equal(a.$('[data-id="old"]'),null);
  typeInto(a.$,"#search","报价");
  assert.ok(a.$('[data-id="old"]'));
  assert.equal(a.requests.length,0);
  assert.equal(a.reviews.length,0);
});
test("deleting a delegation requires confirmation and never calls the host or deletes the source",async t=>{
  const a=start(t,[priorTask("delete-me",{status:"受阻"})]);
  await a.click("#entry");
  let warning="";
  a.window.confirm=txt=>{warning=txt;return false;};
  await a.click("#deleteTask");
  assert.equal(a.state().id,"delete-me");
  assert.match(warning,/原 Harness\/Codex 会话和项目文件仍保留/);
  a.window.confirm=()=>true;
  await a.click("#deleteTask");
  assert.deepEqual(JSON.parse(a.window.localStorage["only-decide.v1"]),[]);
  assert.equal(a.requests.length,0);
  assert.ok(a.$("#task"));
});
test("active and awaiting-native tasks cannot be archived or deleted",async t=>{
  for(const props of [{running:true,status:"进行中"},{native:true,status:"待决策"},{wait:"pending",status:"受阻"}]){
    const a=start(t,[priorTask("running",props)]);
    await a.click("#entry");
    assert.ok(a.$("#archiveTask").disabled);
    assert.ok(a.$("#deleteTask").disabled);
    await a.click("#archiveTask");
    await a.click("#deleteTask");
    assert.equal(a.state().archivedAt,undefined);
  }
});
test("failed archive or delete save keeps the current task intact",async t=>{
  const a=start(t,[priorTask("save-me",{status:"受阻"})]);
  await a.click("#entry");
  Object.defineProperty(a.window.Storage.prototype,"setItem",{configurable:true,value(){throw Error("quota");}});
  await a.click("#archiveTask");
  assert.equal(a.state().archivedAt,undefined);
  assert.ok(a.$('[data-id="save-me"]'));
  a.window.confirm=()=>true;
  await a.click("#deleteTask");
  assert.equal(a.state().id,"save-me");
  assert.ok(a.$('[data-id="save-me"]'));
  assert.match(a.$("#err").textContent,/空间不足/);
});
