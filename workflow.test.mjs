import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
const source = readFileSync(new URL("./client.js", import.meta.url), "utf8");
const flush = () => new Promise((r) => setTimeout(r, 15));
function start(test, existing = []) {
  const { window: w } = new JSDOM("<body></body>", {
    url: "https://localhost",
    runScripts: "outside-only",
  });
  const dialogs = w.HTMLDialogElement.prototype;
  dialogs.close = function () {
    this.open = false;
  };
  dialogs.showModal = function () {
    this.open = true;
  };
  const reviews = [],
    judgments = [];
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
                value: { sessionId: "review-" + reviews.length },
              };
            },
            async *follow({ address }) {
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
              if (cmd === "/od-models")
                return {
                  ok: true,
                  value: {
                    result: {
                      kind: "success",
                      text: JSON.stringify([
                        { id: "a", label: "A" },
                        { id: "b", label: "B" },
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
  const finish = async (answer, kind = "success") => {
    const events =
      state().engine === "codex"
        ? [
            ["command/run", { commandId: "c", name: "od-codex" }],
            ["command/done", { commandId: "c", text: answer, kind }],
          ]
        : [
            ["turn/start"],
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
  return { click, $, state, finish, files, requests, reviews, judgments };
}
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
  $("#reviewModel").value = "b";
  $("#reviewModel").onchange();
  await click("#pickModel");
  assert.equal(state().model, "a");
  await click("#send");
  assert.equal(reviews[0].model, "b");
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
  await click("#send");
  assert.equal(requests[0].model, "b");
  await finish("【待验收】缺证据");
  assert.equal(requests[1].model, "b");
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
