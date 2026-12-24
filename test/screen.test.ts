import "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Agent, buildTools } from "../src/agent.ts";
import { wireMessages } from "../src/llm.ts";
import { checkScreen, keyList, keyName, readCoords, Screen } from "../src/screen.ts";
import { Store } from "../src/store.ts";
import { call, config, FakeUi, mock, say, tmp } from "./helpers.ts";

test("экран: клавиши и подсказки, когда режим недоступен", () => {
  assert.equal(keyName("Ctrl+Enter"), "ctrl+Return");
  assert.equal(keyName("ctrl+C"), "ctrl+c");
  assert.equal(keyName("esc"), "Escape");
  assert.equal(keyName("f5"), "F5");
  assert.equal(keyName("+"), "plus");
  assert.equal(keyName("ctrl++"), "ctrl+plus");
  assert.equal(keyName("ctrl+-"), "ctrl+minus");
  assert.throws(() => keyName("a;b"));
  assert.deepEqual(keyList("ctrl shift s"), ["ctrl+shift+s"]);
  assert.deepEqual(keyList("ctrl + a Delete"), ["ctrl+a", "Delete"]);
  assert.deepEqual(keyList("ctrl++ shift+Tab Tab ctrl"), ["ctrl+plus", "shift+Tab", "Tab", "ctrl"]);
});

test("экран: диагностика называет причину", async () => {
  const ok = async (cmd: string) => ({ code: 0, output: cmd === "xdotool" ? "1600 900" : cmd === "python3" ? "ready" : "Virtual core pointer" });
  const last = async (o: object) => (await checkScreen({ env: { DISPLAY: ":0" }, installed: () => true, run: ok, root: false, ...o })).at(-1)!;
  assert.match((await last({ env: {} })).detail, /DISPLAY=:0/);
  assert.match((await last({ env: { WSL_DISTRO_NAME: "kali" } })).detail, /Win-KeX/);
  assert.match((await last({ env: { WAYLAND_DISPLAY: "w" } })).detail, /Wayland/);
  assert.match((await last({ installed: (p: string) => p === "convert" || p === "python3" })).detail, /install -y xdotool xinput$/);
  const no = async () => ({ code: 1, output: "Can't open display" });
  assert.match((await last({ run: no, root: true })).detail, /root/);
  assert.match((await last({ run: no })).detail, /XAUTHORITY/);
  assert.match((await last({ run: async () => ({ code: 0, output: "running xinput against an Xwayland server" }) })).detail, /Wayland/);
  // Win-KeX: переменная Wayland есть, но сервер настоящий.
  assert.equal((await last({ env: { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-0", WSL_DISTRO_NAME: "kali" } })).name, "снимок экрана");
  assert.equal(readCoords("960, 200"), "pixels");
  assert.equal(readCoords('{"x": 751, "y": 248}'), "1000");
  assert.equal(readCoords("10,10"), null);
  assert.equal(readCoords("не вижу"), null);
});

test("экран: модель получает только три последних снимка", () => {
  const f = join(tmp(), "a.jpg");
  writeFileSync(f, "img");
  const w = wireMessages([1, 2, 3, 4].map((n) => ({ role: "user" as const, content: `s${n}`, image: n === 4 ? f + "нет" : f })), "m", "none") as any[];
  assert.equal(w[0].content, "s1\n[картинка убрана, чтобы не занимать место. Нужна снова: открой ещё раз]");
  assert.equal(w[1].content[1].image_url.url, "data:image/jpeg;base64,aW1n");
  assert.ok(Array.isArray(w[2].content));
  assert.match(w[3].content, /убран/);
});

const missing = ["Xvfb", "xdotool", "xinput", "python3", "convert", "xterm", "openbox"].filter((p) => !existsSync("/usr/bin/" + p));

test("экран: щелчок, ввод, снимок и остановка клавишей Esc", { skip: missing.length ? `нет ${missing.join(", ")}` : false, timeout: 180_000 }, async (t) => {
  const dir = tmp();
  const kids = [spawn("Xvfb", [":97", "-screen", "0", "1600x900x24"], { stdio: "ignore" })];
  const saved = { ...process.env };
  t.after(() => (execFileSync("pkill", ["-f", dir]), kids.reverse().forEach((k) => k.kill()), Object.assign(process.env, saved)));
  process.env.DISPLAY = ":97";
  process.env.LC_ALL = "C.UTF-8";
  delete process.env.WAYLAND_DISPLAY;
  delete process.env.XDG_SESSION_TYPE;
  await wait(1000);
  // Подписка занята, как на настоящем рабочем столе: раньше слежение за Esc от этого падало.
  kids.push(spawn("xinput", ["test-xi2", "--root"], { stdio: "ignore" }));
  kids.push(spawn("openbox", [], { stdio: "ignore" }));
  await wait(500);
  const x = (...a: string[]) => execFileSync("xdotool", a, { encoding: "utf8" });

  const m = await mock(t, [
    call("shell", { command: `setsid xterm -geometry 80x24+800+300 -e 'cat > ${dir}/typed' >/dev/null 2>&1 & sleep 1.5` }),
    call("screen", { action: "look" }),
    // На снимке 1280 точек по ширине, на экране 1600.
    call("screen", { action: "click", x: 800, y: 400 }),
    call("screen", { action: "type", text: "привет flag{1-2}\n" }),
    call("screen", { action: "zoom", x: 640, y: 240, width: 300, height: 200 }),
    call("screen", { action: "click", x: 5000, y: 1 }),
    call("screen", { action: "key", keys: "Escape" }),
    say("готово"),
    call("screen", { action: "wait", seconds: 30 }),
  ]);
  const store = new Store(":memory:");
  const c = config(m.url, { approval: "never", screen: { model: null, width: 1280, coords: "pixels" } });
  const session = store.createSession({ cwd: dir, model: "mock:m", profile: "ctf", engagement: null });
  const ui = new FakeUi();
  const a = new Agent({ config: c, store, session, ui, tools: await buildTools(c, "ctf") });
  assert.match(await a.setMode("screen"), /Esc/);
  assert.equal((await a.run("реши", new AbortController().signal)).reason, "done", ui.log.join("\n"));
  await wait(200);
  assert.equal(readFileSync(join(dir, "typed"), "utf8"), "привет flag{1-2}\n");
  assert.match(x("getmouselocation"), /x:1000 y:500/);
  assert.ok(ui.log.some((l) => /вне экрана/.test(l)));
  const sent = m.requests[2].messages.at(-1);
  assert.equal(sent.role, "user");
  assert.equal(Buffer.from(sent.content[1].image_url.url.split(",")[1], "base64").subarray(0, 2).toString("hex"), "ffd8");
  assert.equal(m.requests[2].messages.at(-2).role, "tool");

  setTimeout(() => x("key", "--delay", "80", "Escape"), 1500);
  const from = Date.now();
  assert.equal((await a.run("ещё", new AbortController().signal)).reason, "aborted");
  assert.ok(Date.now() - from < 5000);

  // Кириллица доходит целиком при любой раскладке и с Caps Lock.
  const act = (args: object) => new Screen(c.screen, "w").tool().run(args, { config: c, cwd: dir, signal: new AbortController().signal } as never);
  execFileSync("setxkbmap", ["us,ru"]);
  x("key", "ISO_Next_Group", "Caps_Lock");
  const line = "Съешь ещё №5 «булок» flag{Ab_1-2}\n";
  for (let i = 0; i < 5; i++) await act({ action: "type", text: line });
  for (let i = 0; i < 20 && !readFileSync(join(dir, "typed"), "utf8").endsWith(line.repeat(5)); i++) await wait(200);
  assert.equal(readFileSync(join(dir, "typed"), "utf8").replaceAll("\x1b", "").slice("привет flag{1-2}\n".length), line.repeat(5));
  x("key", "Caps_Lock");
  // read возвращает строку терминала буква в букву, а с пустого места не отдаёт прошлое выделение.
  assert.match(String(await act({ action: "read", x: 660, y: 280 })), /Текст в этой точке: .*flag\{(1-2|Ab_1-2)\}/);
  x("mousemove", "20", "880");
  assert.match(String(await act({ action: "read", x: 10, y: 700 })), /не выделился/);
  const calm = new Screen(c.screen, "w").tool();
  const look = async () => JSON.stringify(await calm.run({ action: "look" }, { config: c, cwd: dir, signal: new AbortController().signal } as never));
  await look();
  assert.match(await look(), /не изменился/);

  // grab выполняет команду и забирает вывод по точкам, даже когда рядом на экране что-то ещё.
  kids.push(spawn("xterm", ["-geometry", "90x26+40+40", "-e", "env PS1='$ ' sh"], { stdio: "ignore" }));
  await wait(1200);
  const vm = new Screen(c.screen, "w").tool();
  const grab = async (text: string) => String(await vm.run({ action: "grab", text, x: 200, y: 150 }, { config: c, cwd: dir, signal: new AbortController().signal } as never)).split("\nЭкран:")[0]!.replace(/^Внимание: это терминал на компьютере владельца.*\nТочный вывод команды:\n/, "");
  assert.equal(await grab("printf '%s' 'FLAG{O8S2nnc__l1I|Ёж}'"), "FLAG{O8S2nnc__l1I|Ёж}");
  assert.equal(await grab("sleep 2; seq 300; ls /нет"), `${[...Array(300).keys()].map((n) => n + 1).join("\n")}\n${execFileSync("sh", ["-c", "ls /нет 2>&1 || :"], { encoding: "utf8" }).trim()}`);
  assert.match(await grab("seq 9999"), /обрезан на 3000/);
  assert.equal(await grab("true"), "(пустой вывод)");
  await assert.rejects(grab("mousepad x >/dev/null 2>&1 & sleep 1"), /в фоне/);
  await assert.rejects(grab("setsid -f mousepad x"), /в фоне/);
  assert.equal(await grab("echo 'a&b' 2>&1 && echo c"), "a&b\nc");

  // В новом окне терминала функции ещё нет.
  kids.push(spawn("xterm", ["-geometry", "90x26+40+40", "-e", "env PS1='$ ' sh"], { stdio: "ignore" }));
  await wait(1200);
  assert.equal(await grab("echo новое окно"), "новое окно");

  // open сам находит браузер и дожидается его окна.
  writeFileSync(join(dir, "firefox-esr"), `#!/bin/sh\nsleep 1\nexec xterm -T "Browser $1" -e "sleep 30; : ${dir}"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${process.env.PATH}`;
  const open = (text: string) => new Screen(c.screen, "w").tool().run({ action: "open", text }, { config: c, cwd: dir, signal: new AbortController().signal } as never);
  assert.match(JSON.stringify(await open("http://127.0.0.1:1/x")), /Активно окно: «Browser http:..127.0.0.1:1.x»/);
  await wait(300);
  assert.match(x("getactivewindow", "getwindowgeometry"), /Geometry: 1[56]\d\dx8\d\d/);
  await assert.rejects(open("rm -rf"), /http/);

  // Слежение переживает сбой, а если не поднимается, работа останавливается с причиной.
  const s = new Screen(c.screen, "w");
  let stops = 0;
  let lost = "";
  const off = await s.watch(() => stops++, (why) => (lost = why));
  const kill = () => spawnSync("pkill", ["-P", String(process.pid), "-f", "XQueryKeymap"]);
  kill();
  // На загруженной машине слежение поднимается не сразу.
  for (let i = 0; i < 20 && !stops; i++) await wait(300), x("key", "--delay", "80", "Escape");
  assert.ok(stops > 0);
  assert.equal(lost, "");
  for (let i = 0; i < 40 && !lost; i++) kill(), await wait(250);
  assert.match(lost, /python3/);
  off();

  await a.setMode("terminal");
  assert.equal(a.mode, "terminal");
});

test("экран: своё окно защищено от ввода", async () => {
  const s = new Screen({ model: null, width: 1280, coords: "pixels" }, "x") as any;
  s.own = "42";
  s.x = async () => "42";
  await assert.rejects(s.typing(), /окно самого Purplex/);
  await s.typing(["alt+Tab"]);
});
