import "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Agent, buildTools } from "../src/agent.ts";
import { DEFAULTS } from "../src/config.ts";
import { ctfPrompt } from "../src/ctf.ts";
import { stopSessions } from "../src/live.ts";
import { Store } from "../src/store.ts";
import { SESSION_TOOL } from "../src/session.ts";
import { call, config, FakeUi, mock, say, stream, tmp } from "./helpers.ts";

const cwd = tmp();
const run = (args: object, signal = new AbortController().signal) => SESSION_TOOL.run(args, { config: DEFAULTS, cwd, signal } as never);
const id = (s: string) => /\[сессия (s\d+)/.exec(s)![1]!;

test("сессия: ввод, ожидание текста, управляющие клавиши, завершение", async () => {
  const a = await run({ action: "start", command: "python3 -i -q", until: ">>> $" });
  const s = id(a);
  assert.match(await run({ action: "send", id: s, text: "x = 6*7; print('ответ', x)", until: ">>> $" }), /^ответ 42$/m);
  assert.match(await run({ action: "send", id: s, text: "import sys, os; print(os.isatty(0), os.get_terminal_size())" }), /True .*columns=200/);
  // Только новый вывод, прошлый не повторяется.
  assert.doesNotMatch(await run({ action: "send", id: s, text: "1+1" }), /ответ/);
  await run({ action: "send", id: s, text: "import time; time.sleep(60)", timeout_seconds: 0.3 });
  assert.match(await run({ action: "send", id: s, text: "\\x03", until: ">>> $" }), /KeyboardInterrupt/);
  assert.match(await run({ action: "send", id: s, text: "exit(3)", until: "НЕТ" }), /завершилась, код выхода 3/);
  await assert.rejects(run({ action: "send", id: s, text: "1" }), /уже завершилась/);
  await assert.rejects(run({ action: "read", id: "s999" }), /Нет сессии/);
});

test("сессия: байты доходят без искажений, stop убивает всех потомков", async () => {
  const s = id(await run({ action: "start", command: "stty raw -echo; echo готов; head -c 6 | od -An -tx1 | tr -d ' '; sleep 77.5 & sleep 77.5", until: "готов" }));
  assert.match(await run({ action: "send", id: s, text: "\\xff\\x00A\\\\é", enter: false, until: "ff" }), /ff00415cc3a9/);
  assert.equal(spawnSync("pgrep", ["-fc", "^sleep 77.5"], { encoding: "utf8" }).stdout.trim(), "2");
  await run({ action: "stop", id: s });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(spawnSync("pgrep", ["-fc", "^sleep 77.5"], { encoding: "utf8" }).stdout.trim(), "0");
  assert.equal(await run({ action: "list" }).then((x) => x.includes(s)), false);
});

async function agent(t: any, handlers: any[], patch = {}) {
  const api = await mock(t, handlers);
  const cfg = config(api.url, { profile: "ctf", approval: "never", ...patch });
  const store = new Store(":memory:");
  const dir = tmp();
  const session = store.createSession({ cwd: dir, model: cfg.model, profile: cfg.profile, engagement: null });
  const ui = new FakeUi();
  return { api, ui, dir, agent: new Agent({ config: cfg, store, session, ui, tools: await buildTools(cfg, cfg.profile) }) };
}
const live = () => new AbortController().signal;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("картинка из файла уходит модели с верным типом", async (t) => {
  const a = await agent(t, [call("view_image", { path: "a.png" }), say("вижу")]);
  writeFileSync(join(a.dir, "a.png"), png);
  await a.agent.run("что на картинке", live());
  const last = a.api.requests[1].messages.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
});

test("модель без картинок: запрос повторяется без неё, работа продолжается", async (t) => {
  const refuse = (res: any) => void res.writeHead(400).end('{"error":{"message":"image_url is not supported"}}');
  const a = await agent(t, [call("view_image", { path: "a.png" }), refuse, call("view_image", { path: "a.png" }), say("ок")]);
  writeFileSync(join(a.dir, "a.png"), png);
  assert.equal((await a.agent.run("x", live())).reason, "done");
  assert.match(a.api.requests[2].messages.at(-1).content, /не принимает картинки/);
  assert.match(a.api.requests[3].messages.at(-1).content, /zbarimg/);
  assert.ok(a.ui.log.some((l) => l.startsWith("notice") && l.includes("картинки")));
});

test("профиль ctf: модель видит, какие программы установлены", async (t) => {
  assert.match(await ctfPrompt(), /- pwn: есть .*; нет /);
  const a = await agent(t, [say("ок")]);
  await a.agent.run("x", live());
  assert.match(a.api.requests[0].messages[0].content, /Программы для CTF на этом компьютере/);
  assert.ok(a.api.requests[0].tools.some((x: any) => x.function.name === "session"));
});

test("долгая команда уходит в фон и дочитывается, остановка её завершает", async () => {
  const code = `import { CORE_TOOLS } from "./src/tools.ts"; import { SESSION_TOOL } from "./src/session.ts"; import { stopSessions } from "./src/live.ts"; import { DEFAULTS } from "./src/config.ts";
const c = { config: DEFAULTS, cwd: "/tmp", signal: new AbortController().signal };
const a = await CORE_TOOLS.find((t) => t.name === "shell").run({ command: "echo начало; sleep 2; echo конец; sleep 78.5" }, c);
const b = await SESSION_TOOL.run({ action: "read", id: /(s\\d+):/.exec(a)[1], until: "конец" }, c);
const d = await CORE_TOOLS.find((t) => t.name === "shell").run({ command: "sleep 9", timeout_seconds: 0.3 }, c);
stopSessions();
console.log(JSON.stringify([a, b, d]));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 15_000, env: { ...process.env, PURPLEX_BACKGROUND_SECONDS: "1" } });
  const [a, b, d] = JSON.parse(r.stdout || `["${r.stderr.slice(0, 300)}"]`);
  assert.match(a, /начало[^]*работает[^]*продолжает в фоне/);
  assert.match(b, /^конец/);
  assert.match(d, /остановлено по лимиту/);
  assert.equal(spawnSync("pgrep", ["-fc", "^sleep 78.5"], { encoding: "utf8" }).stdout.trim(), "0");
});

test.after(() => stopSessions());

test("ctf: напоминание пересмотреть план приходит на шагах 15, 35, 55", async () => {
  const { ctfPause } = await import("../src/ctf.ts");
  assert.deepEqual(Array.from({ length: 60 }, (_, i) => i + 1).filter((n) => ctfPause(n)), [15, 35, 55]);
});

test("ctf: на шаге 15 модель отвечает текстом, работа идёт дальше, отказ сервиса не мешает", async (t) => {
  const step = () => call("shell", { command: "true" });
  for (const refuse of [false, true]) {
    const plan = refuse ? (res: any) => void res.writeHead(400).end('{"error":{"message":"tool_choice"}}') : say("план<\n\n｜DSML｜ calls>");
    const api = await mock(t, [...Array.from({ length: 15 }, step), plan, step(), say("flag{x}")]);
    const c = config(api.url, { profile: "ctf", approval: "never" });
    const store = new Store(":memory:");
    const agent = new Agent({ config: c, store, session: store.createSession({ cwd, model: c.model, profile: "ctf", engagement: null }), ui: new FakeUi(), tools: await buildTools(c, "ctf") });
    assert.equal((await agent.run("реши", new AbortController().signal)).reason, "done");
    assert.deepEqual(api.requests.slice(14, 17).map((q) => q.tool_choice), ["auto", "none", "auto"]);
    assert.match(api.requests[15].messages.at(-1).content, /шаг 15/);
    assert.equal(/Выполняй этот план/.test(api.requests[16].messages.at(-1).content), !refuse);
    assert.equal(api.requests.length, 18);
    assert.doesNotMatch(JSON.stringify(api.requests[17]), /DSML/);
  }
});

test("вызов инструмента, присланный текстом: запрос повторяется, в историю он не попадает", async (t) => {
  const api = await mock(t, [say('<｜DSML｜tool_calls><｜DSML｜invoke name="shell">'), call("shell", { command: "true" }), say("готово")]);
  const c = config(api.url, { approval: "never" });
  const store = new Store(":memory:");
  const session = store.createSession({ cwd, model: c.model, profile: "general", engagement: null });
  const agent = new Agent({ config: c, store, session, ui: new FakeUi(), tools: await buildTools(c, "general") });
  assert.equal((await agent.run("сделай", new AbortController().signal)).reason, "done");
  assert.equal(api.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(store.history(session.id)), /DSML/);
});

test("ctf: сорванный план не обрывает работу", async (t) => {
  const api = await mock(t, [...Array.from({ length: 15 }, () => call("shell", { command: "true" })), say("<｜DSML｜ calls>"), say("план без вызовов"), call("shell", { command: "true" }), say("flag{x}")]);
  const c = config(api.url, { profile: "ctf", approval: "never" });
  const store = new Store(":memory:");
  const ui = new FakeUi();
  const agent = new Agent({ config: c, store, session: store.createSession({ cwd, model: c.model, profile: "ctf", engagement: null }), ui, tools: await buildTools(c, "ctf") });
  assert.equal((await agent.run("реши", new AbortController().signal)).reason, "done");
  assert.equal(api.requests.length, 19);
  assert.ok(ui.log.includes("flag{x}"));
});
