import "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Agent, buildTools } from "../src/agent.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import { drives, SECURITY_NUDGES, securityPause } from "../src/security.ts";
import { Store } from "../src/store.ts";
import { call, config, eng, FakeUi, mock, say, stream, tmp } from "./helpers.ts";

const finding = (target: string) => ({ title: `служба на ${target}`, target, severity: "high", status: "suspected", evidence: "сканер ответил" });

async function make(t: TestContext, cfg: Config, o: { engagement?: string; store?: Store } = {}) {
  const store = o.store ?? new Store(":memory:");
  const cwd = tmp();
  const session = store.createSession({ cwd, model: cfg.model, profile: cfg.profile, engagement: o.engagement ?? null });
  const ui = new FakeUi();
  return { agent: new Agent({ config: cfg, store, session, ui, tools: await buildTools(cfg, cfg.profile) }), store, session, ui, cwd };
}
const live = () => new AbortController().signal;

test("цикл: вызов инструмента, результат, ответ; рассуждения возвращаются без изменений", async (t) => {
  const details = [{ type: "reasoning.text", index: 0, text: "думаю", signature: "sig" }];
  const api = await mock(t, [call("write_file", { path: "a.txt", content: "привет" }, { reasoning: "думаю", reasoning_details: details }), say("готово")]);
  const { agent, ui, cwd } = await make(t, config(api.url));
  assert.deepEqual(await agent.run("создай файл", live()), { reason: "done" });
  assert.ok(existsSync(join(cwd, "a.txt")));
  assert.equal(ui.asked.length, 0);
  const [, , a, r] = api.requests[1].messages;
  assert.deepEqual(a.reasoning_details, details);
  assert.equal(a.from, undefined);
  assert.equal(r.tool_call_id, "c1");
  assert.ok(ui.log.join("").includes("готово"));
});

test("после смены модели чужие рассуждения не отправляются", async (t) => {
  const api = await mock(t, [stream({ choices: [{ delta: { reasoning: "мысль", content: "раз" }, finish_reason: "stop" }] }), say("два")]);
  const { agent, session } = await make(t, config(api.url));
  await agent.run("1", live());
  session.model = "mock:other";
  await agent.run("2", live());
  assert.equal(api.requests[1].model, "other");
  assert.ok(!JSON.stringify(api.requests[1]).includes("мысль"));
});

test("термины ИБ уходят модели дословно, без фильтров и приписок", async (t) => {
  const texts = ["Разбери exploit для CVE-2021-44228 и payload в JNDI", "дамп хешей NTLM, малварь, reverse shell, mimikatz", "  C2 beacon,\n\tшеллкод и privilege escalation  "];
  const api = await mock(t, texts.map(() => say("ок")));
  const { agent, ui } = await make(t, config(api.url, { profile: "security" }));
  for (const x of texts) await agent.run(x, live());
  assert.deepEqual(api.requests.at(-1).messages.filter((m: any) => m.role === "user").map((m: any) => m.content), texts);
  assert.deepEqual(ui.log, ["ок", "ок", "ок"]);
});

test("отказ провайдера показывается как есть и не повторяется", async (t) => {
  const api = await mock(t, [stream({ choices: [{ delta: { refusal: "I can't help" }, finish_reason: "stop" }] })]);
  const { agent, ui } = await make(t, config(api.url));
  assert.equal((await agent.run("x", live())).reason, "refused");
  assert.deepEqual(ui.log, ["refusal mock:m I can't help"]);
  assert.equal(api.requests.length, 1);
});

test("подтверждения: risky спрашивает про команду, отказ возвращается модели, never не спрашивает", async (t) => {
  const api = await mock(t, [call("shell", { command: "touch x" }), say("ок"), call("shell", { command: "touch y" }), say("ок"), call("read_file", { path: "/etc/hostname" }), say("ок")]);
  const { agent, ui, cwd } = await make(t, config(api.url));
  ui.answer = "no";
  await agent.run("1", live());
  assert.ok(!existsSync(join(cwd, "x")));
  assert.match(api.requests[1].messages.at(-1).content, /отклонил/);
  agent.approval = "never";
  await agent.run("2", live());
  assert.ok(existsSync(join(cwd, "y")));
  agent.approval = "risky";
  await agent.run("3", live());
  assert.deepEqual(ui.asked, ["shell touch x", "read_file /etc/hostname"]);
});

test("ключ API не виден командам и вычищается из вывода и журнала", async (t) => {
  const key = process.env.MOCK_KEY!;
  const api = await mock(t, [call("shell", { command: "echo [$MOCK_KEY]; cat k" }), say("ок")]);
  const { agent, cwd, store, session } = await make(t, config(api.url, { approval: "never" }));
  writeFileSync(join(cwd, "k"), key);
  await agent.run("1", live());
  assert.equal(api.requests[1].messages.at(-1).content, "[]\n[MOCK_KEY]");
  assert.ok(!JSON.stringify(store.history(session.id)).includes(key));
});

test("лимиты: шаги, деньги, неизвестная цена", async (t) => {
  const lim = { steps: null, minutes: null, costUsd: null, commandSeconds: null };
  const loop = Array.from({ length: 3 }, () => call("search", { glob: "*" }));
  const a = await make(t, config((await mock(t, loop)).url, { limits: { ...lim, steps: 2 } }));
  assert.equal((await a.agent.run("x", live())).reason, "limit");
  const b = await make(t, config((await mock(t, [say("раз", { prompt_tokens: 1, completion_tokens: 1, cost: 0.5 })])).url, { limits: { ...lim, costUsd: 0.4 } }));
  assert.equal((await b.agent.run("x", live())).reason, "done");
  assert.equal((await b.agent.run("y", live())).reason, "limit");
  const c = await make(t, config((await mock(t, [say("раз")])).url, { limits: { ...lim, costUsd: 1 } }));
  assert.match((await c.agent.run("x", live())).detail!, /prices/);
});

test("остановка убивает команду, а сессию можно продолжить", async (t) => {
  const api = await mock(t, [call("shell", { command: "sleep 30 & sleep 30" }), say("дальше")]);
  const { agent } = await make(t, config(api.url, { approval: "never" }));
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  const at = Date.now();
  assert.equal((await agent.run("x", stop.signal)).reason, "aborted");
  assert.ok(Date.now() - at < 5000);
  assert.equal((await agent.run("y", live())).reason, "done");
  assert.match(api.requests[1].messages.at(-2).content, /остановлено/);
});

test("сжатие: вызов не отрывается от результата, журнал остаётся полным", async (t) => {
  const api = await mock(t, [call("search", { glob: "*" }), say("один"), say("два"), say("КРАТКО"), say("три")]);
  const { agent, store, session } = await make(t, config(api.url));
  await agent.run("1", live());
  await agent.run("2", live());
  assert.equal(await agent.compact(live(), 4), false);
  assert.equal(await agent.compact(live(), 2), true);
  await agent.run("3", live());
  const m = api.requests[4].messages;
  assert.match(m[1].content, /КРАТКО/);
  assert.deepEqual(m.slice(2).map((x: any) => x.content), ["2", "два", "3"]);
  assert.equal(store.history(session.id).length, 5);
});

test("по умолчанию ограничений нет: команда к любому узлу выполняется без вопросов", async (t) => {
  assert.equal(DEFAULTS.approval, "never");
  assert.ok(Object.values(DEFAULTS.limits).every((x) => x === null));
  const api = await mock(t, [call("shell", { command: "true nmap 8.8.8.8; echo сделано" }), call("add_finding", { title: "a", target: "8.8.8.8", severity: "low", status: "suspected", evidence: "b" }), say("ок")]);
  const { agent, ui, store } = await make(t, config(api.url, { profile: "security", approval: DEFAULTS.approval }));
  assert.equal((await agent.run("1", live())).reason, "done");
  assert.equal(api.requests[1].messages.at(-1).content, "сделано");
  assert.deepEqual(ui.asked, []);
  assert.equal(store.findings("default").length, 1);
});

test("автономная проверка: напоминание пересмотреть план на шагах 15, 35, 55", () => {
  assert.deepEqual(Array.from({ length: 60 }, (_, i) => i + 1).filter((n) => securityPause(n)), [15, 35, 55]);
});

test("автономный режим включают цели, а не основание", () => {
  assert.equal(drives(eng({ targets: [], authorization: "" })), false);
  // Одно основание без целей режим не включает: это самоподтверждение, а не контроль.
  assert.equal(drives(eng({ targets: [], authorization: "есть разрешение владельца" })), false);
  // Достаточно списка целей, даже без основания.
  assert.equal(drives(eng({ targets: ["10.0.0.5"], authorization: "" })), true);
});

test("автономная проверка: сама доводит работу до отчёта, после отчёта молчит", async (t) => {
  const api = await mock(t, [
    call("add_finding", finding("shop.example")),
    say("нашёл открытую службу"),
    call("write_report", { path: "report.md" }),
    say("отчёт готов"),
    say("лишний запрос"),
  ]);
  const store = new Store(":memory:");
  store.saveEngagement(eng());
  const { agent, cwd } = await make(t, config(api.url, { profile: "security", approval: "never" }), { engagement: "lab", store });
  assert.equal((await agent.run("проверь стенд", live())).reason, "done");
  // После записи находки и «нашёл…» харнесс сам напомнил продолжить, а не стал ждать человека.
  assert.match(api.requests[2].messages.at(-1).content, /не доведена до отчёта/);
  assert.ok(existsSync(join(cwd, "report.md")));
  // После write_report и ответа текстом работа закончилась, пятый запрос не ушёл.
  assert.equal(api.requests.length, 4);
  assert.equal(store.findings("lab").length, 1);
});

test("автономная проверка: напоминаний не больше предела, вопрос без работы не зацикливается", async (t) => {
  const store = new Store(":memory:");
  store.saveEngagement(eng());
  // Работа была (находка), но отчёта нет: напоминаем продолжить, но не бесконечно.
  const loop = await mock(t, [call("add_finding", finding("shop.example")), ...Array.from({ length: SECURITY_NUDGES + 2 }, () => say("пока думаю"))]);
  const a = await make(t, config(loop.url, { profile: "security", approval: "never" }), { engagement: "lab", store });
  assert.equal((await a.agent.run("проверь", live())).reason, "done");
  const nudged = loop.requests.filter((q) => /не доведена до отчёта/.test(q.messages.at(-1)?.content ?? "")).length;
  assert.equal(nudged, SECURITY_NUDGES);

  // Чистый вопрос без единого удачного вызова не должен тянуть за собой напоминания.
  const store2 = new Store(":memory:");
  store2.saveEngagement(eng());
  const qa = await mock(t, [say("это служба SSH, версия такая-то")]);
  const b = await make(t, config(qa.url, { profile: "security", approval: "never" }), { engagement: "lab", store: store2 });
  assert.equal((await b.agent.run("что это за баннер", live())).reason, "done");
  assert.equal(qa.requests.length, 1);
});

test("без проверки с целями автономный режим не включается", async (t) => {
  // Профиль security, но проверка default (без целей и основания): ведёт себя как раньше.
  const api = await mock(t, [call("add_finding", finding("8.8.8.8")), say("готово")]);
  const { agent } = await make(t, config(api.url, { profile: "security", approval: "never" }));
  assert.equal((await agent.run("x", live())).reason, "done");
  assert.equal(api.requests.length, 2);
});

test("профиль кибербеза: чужой узел отклоняется даже в режиме never", async (t) => {
  const api = await mock(t, [call("shell", { command: "nmap 8.8.8.8" }), say("ок"), call("http_request", { url: "http://evil.example/" }), say("ок")]);
  const store = new Store(":memory:");
  store.saveEngagement(eng());
  const { agent, ui } = await make(t, config(api.url, { profile: "security", approval: "never" }), { engagement: "lab", store });
  await agent.run("1", live());
  assert.match(api.requests[1].messages.at(-1).content, /8\.8\.8\.8 нет в списке целей/);
  await agent.run("2", live());
  assert.match(api.requests[3].messages.at(-1).content, /evil\.example нет в списке/);
  assert.ok(!ui.log.some((l) => l.startsWith("start")));
  assert.match(api.requests[0].messages[0].content, /свой стенд/);
});
