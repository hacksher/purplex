import "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cut, Editor, Keys, lineWidth, markdown, width, wrap, type Key } from "../src/term.ts";
import { Store } from "../src/store.ts";
import { Tui } from "../src/tui.ts";
import { config } from "./helpers.ts";

const text = (l: { t: string }[]) => l.map((s) => s.t).join("");

test("ширина, обрезка и перенос", () => {
  assert.equal(width("привет"), 6);
  assert.equal(width("漢字👍🏽e\u0301"), 7);
  assert.equal(text(cut([{ t: "a漢b" }], 0, 2)), "a ");
  assert.deepEqual(wrap([{ t: "раз два три" }], 7).map(text), ["раз два", "три"]);
  assert.deepEqual(wrap([{ t: "a".repeat(9) }], 4).map(text), ["aaaa", "aaaa", "a"]);
  for (const l of markdown("# H\n- пункт **важно** `код` и длинный хвост строки\n```sh\nnmap -sV 10.0.0.1 -oX очень-длинное-имя.xml\n```", 20)) assert.ok(lineWidth(l) <= 20, text(l));
});

test("таблицы Markdown", () => {
  const src = "до\n| Порт | Сервис |\n|---:|:---|\n| 22 | **ssh** |\n| 8080 | a\\|b |\nпосле";
  assert.deepEqual(markdown(src, 40).map(text), ["до", "Порт │ Сервис", "─────┼───────", "  22 │ ssh   ", "8080 │ a|b   ", "после"]);
  const long = "| Имя | Описание |\n|---|---|\n| x | очень длинное описание найденной уязвимости |";
  for (const w of [8, 14, 20, 30]) for (const l of markdown(long, w)) assert.ok(lineWidth(l) <= w, text(l));
  assert.equal(text(markdown("ps aux | grep x\nобычный текст", 40)[0]!), "ps aux | grep x");
});

test("клавиши: последовательности по частям, вставка, мышь, Esc", async () => {
  const got: Key[] = [];
  const k = new Keys((x) => got.push(x));
  for (const s of ["при", "\x1b", "[A", "\x1b[1;5C", "\x1b[200~a\r\nb", "\x03\x1b[201~", "\x1b[<64;5;5M", "\x1b\r", "\x03", "\r"]) k.feed(s);
  k.feed("\x1b");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(got, [{ name: "text", text: "при" }, { name: "up" }, { name: "right", ctrl: true }, { name: "paste", text: "a\nb\x03" }, { name: "wheelup" }, { name: "enter", alt: true }, { name: "c", ctrl: true }, { name: "enter" }, { name: "escape" }]);
});

test("редактор: строки, слова, вертикальное движение", () => {
  const e = new Editor();
  e.insert("один два\nтри");
  assert.deepEqual([e.layout(20).row, e.layout(20).col], [1, 3]);
  assert.ok(e.vertical(-1, 20));
  assert.equal(e.at, 3);
  assert.ok(!e.vertical(-1, 20));
  e.key({ name: "end" });
  e.key({ name: "w", ctrl: true });
  assert.equal(e.text, "один \nтри");
  e.set("👍🏽");
  e.key({ name: "backspace" });
  assert.equal(e.text, "");
  e.set("abcd");
  assert.deepEqual(e.layout(4).rows, ["abcd", ""]);
});

test("кадр всегда ровно по размеру терминала", async () => {
  const store = new Store(":memory:");
  const c = config("http://127.0.0.1:1", { profile: "security" });
  const session = store.createSession({ cwd: "/tmp", model: c.model, profile: "security", engagement: null });
  session.title = "Длинное название сессии 漢字 ".repeat(5);
  const call = { id: "1", type: "function" as const, function: { name: "shell", arguments: '{"command":"nmap\\t10.0.0.1"}' } };
  const t = new Tui({ config: c, store, session, version: "0", hello: "предупреждение ".repeat(10) }) as any;
  await t.open(session);
  const check = (what: string) => {
    for (const [w, h] of [[20, 6], [40, 10], [80, 24], [109, 30], [160, 50]] as const) {
      const f = t.render(w, h);
      assert.equal(f.lines.length, h, `${what} ${w}x${h}`);
      for (const l of f.lines) assert.equal(lineWidth(l), w, `${what} ${w}x${h}: ${text(l)}`);
      assert.ok(!f.lines.some((l: any) => /[\x00-\x1f]/.test(text(l))), what);
    }
  };
  check("старт");
  store.add(session.id, "message", { role: "user", content: "привет\t漢字 ".repeat(20) });
  store.add(session.id, "message", { role: "assistant", content: "# Ответ\n\x1b[2J" + "слово ".repeat(80), tool_calls: [call] });
  store.add(session.id, "message", { role: "tool", tool_call_id: "1", content: "строка\n".repeat(40) });
  await t.open(session);
  check("сессия");
  t.editor.set("/");
  check("подсказки");
  t.editor.set("много\n".repeat(30));
  check("ввод");
  await t.slash("approval");
  check("диалог");
  t.dialog = null;
  const answer = t.approve("shell", "echo 1\n".repeat(60), new AbortController().signal);
  t.render(80, 24);
  assert.match(t.render(80, 24).lines.map(text).join("\n"), /из 61, стрелки листают/);
  check("разрешение");
  t.key({ name: "right" });
  t.key({ name: "enter" });
  assert.equal(await answer, "always");
});

test("ошибка внутри интерфейса не завершает программу", async () => {
  const store = new Store(":memory:");
  const session = store.createSession({ cwd: "/", model: "mock:m", profile: "general", engagement: "default" } as any);
  const ui = new Tui({ config: config("http://127.0.0.1:9/v1"), store, session, version: "0", hello: "" }) as any;
  await ui.open(session);
  ui.fault(new Error("проверка"));
  assert.ok(ui.render(100, 30).lines.map(text).join("\n").includes("Ошибка Purplex: проверка"));
  let left = false;
  ui.finish = () => (left = true);
  ui.fault(Object.assign(new Error("write EIO"), { code: "EIO" }));
  assert.ok(left);
});
