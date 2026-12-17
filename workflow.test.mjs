import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { envelope, signals } from "./history.js";
const source = readFileSync(new URL("./client.js", import.meta.url), "utf8");
const flush = () => new Promise((r) => setTimeout(r, 15));
function start(test, existing = [], learning) {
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
    seq = 0;
  w.__ModuleLoader__ = {
    load(m) {
      m.factory().apply({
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
              if (address.sessionId.startsWith("learn-")) {
                yield {type:"snapshot",records:[
                  {event:{type:"assistant/message",data:{message:{content:[{type:"text",text:learning.answer}]}}}},
                  {event:{type:"turn/end",data:{reason:"stop"}}},
                ]};
                return;
              }
              if (address.sessionId.startsWith("review-")) {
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
              requests.push(req.content[0].text);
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
  return { click, $, state, finish, files, opened, requests, reviews, judgments };
}

function chooseEngine($, id) {
  const engine = $("#engine");
  engine.value = id;
  engine.dispatchEvent(new engine.ownerDocument.defaultView.Event("change", { bubbles: true }));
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
test("vague design starts with sample, confirmed direction unlocks full delivery", async (t) => {
  const { click, $, requests, finish, state } = start(t);
  await click("#entry");
  $("#task").value = "设计一款品牌海报";
  await click("#send");
  assert.match(requests[0], /本轮只做方向校准/);
  await finish(
    "【待决策】\n问题：优先突出什么？\n建议：先传达品牌\n选项：品牌\n选项：促销\n偏好：简洁",
  );
  await click('[data-choice="0"]');
  await click("#send");
  assert.doesNotMatch(requests[1], /本轮只做方向校准/);
  assert.match(requests[1], /优先突出什么？ → 品牌/);
  assert.equal(state().preference, "");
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
test("switching engines carries decisions, earlier constraints and previous evidence", async (t) => {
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
  for (const phrase of [
    "不能联系供应商",
    "华北",
    "先查公开信息",
    "缺少本地价格表",
  ])
    assert.ok(requests[2].text.includes(phrase));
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
test("direction preview cannot be skipped, Harness does not share by default", async (t) => {
  const { click, $, finish, state, reviews, requests } = start(t);
  await click("#entry");
  $("#task").value = "设计";
  $("#sample").checked = true;
  $("#auto").checked = false;
  await click("#send");
  assert.match(requests[0], /本轮只做方向校准/);
  await finish("【待验收】全部完成");
  assert.equal(state().status, "需复核");
  assert.equal(reviews.length, 0);
  assert.match($("#body").textContent, /方向样例/);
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
