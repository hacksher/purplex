#!/usr/bin/env node
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkApproval, home, initConfig, loadConfig, resolveKey, splitModel, type Config } from "./config.ts";
import { complete, listModels } from "./llm.ts";

// node:sqlite в Node 22 помечен как экспериментальный, предупреждение при каждом запуске не нужно.
const warn = process.emitWarning.bind(process);
process.emitWarning = ((w: any, ...rest: any[]) => {
  if (!String(w?.message ?? w).includes("SQLite")) (warn as any)(w, ...rest);
}) as typeof process.emitWarning;
const { Store } = await import("./store.ts");
const { Agent, buildTools, profileText } = await import("./agent.ts");
const { banner, clean, FIRST_RUN, Terminal } = await import("./ui.ts");
const { report, normalizeTargets } = await import("./security.ts");
const { setupCtf } = await import("./ctf.ts");
const { stopSessions } = await import("./live.ts");
const { validTarget } = await import("./scope.ts");
const { checkMode, checkScreen, MODES, readCoords, testImage } = await import("./screen.ts");
type Session = import("./store.ts").Session;
type Engagement = import("./scope.ts").Engagement;

const HELP = `Purplex, агентный харнесс для терминала

  purplex                          диалог в текущей папке
  purplex run "задача"             один запрос; purplex run - читает его из stdin
  purplex resume [id]              продолжить сессию, без id последнюю
  purplex sessions                 список сессий
  purplex init                     создать файл настроек
  purplex doctor                   проверить ключи, программы, экран и ответ модели
  purplex setup-ctf [--full]       поставить программы для CTF, --full вместе с большими
  purplex models [провайдер]       список моделей провайдера

  purplex engagement new ИМЯ [--authorization "основание"] [--target УЗЕЛ ...]
                         [--exclude УЗЕЛ] [--resource УЗЕЛ] [--until ГГГГ-ММ-ДД]
  purplex engagement list | show ИМЯ
  purplex report ИМЯ [файл]        отчёт по проверке

Ключи:
  -m, --model провайдер:модель     -p, --profile security|general|ctf|свой
  -e, --engagement ИМЯ             -a, --approval all|risky|never
  -c, --config файл                --plain построчный интерфейс
  --screen                         режим «Экран»: видит экран, управляет мышью и клавиатурой
  -h, --help     -v, --version`;

const CHAT_HELP = `/model [провайдер:модель]   показать или сменить модель
/mode [terminal|screen]      режим: только команды или ещё и экран
/approval [all|risky|never]  подтверждения: всё, опасное, ничего
/engagement [имя]            показать или выбрать проверку
/findings                    находки проверки
/report [файл]               отчёт, по умолчанию report.md
/compact                     сжать старую часть истории
/cost                        стоимость сессии
/exit                        выход
Ctrl+C останавливает работу, а в ожидании ввода закрывает Purplex.`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string", short: "m" },
    profile: { type: "string", short: "p" },
    engagement: { type: "string", short: "e" },
    approval: { type: "string", short: "a" },
    config: { type: "string", short: "c" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    plain: { type: "boolean" },
    screen: { type: "boolean" },
    full: { type: "boolean" },
    authorization: { type: "string" },
    target: { type: "string", multiple: true },
    exclude: { type: "string", multiple: true },
    resource: { type: "string", multiple: true },
    until: { type: "string" },
  },
});

main().then((code) => (stopSessions(), (process.exitCode = code)), (e) => {
  stopSessions();
  process.stderr.write(`Ошибка: ${clean((e as Error).message)}\n`);
  process.exitCode = 1;
});

async function main(): Promise<number> {
  const [cmd, ...args] = positionals;
  if (opt.help || cmd === "help") return print(HELP);
  if (opt.version) return print(version());
  if (cmd === "init") {
    const r = initConfig();
    return print(r.created ? `Создан файл настроек ${r.path}` : `Файл настроек уже есть: ${r.path}`);
  }
  const config = loadConfig(opt.config);
  if (opt.approval) config.approval = checkApproval(opt.approval);
  if (opt.screen) config.mode = "screen";
  // Модель, названную явно, режим «Экран» не меняет.
  if (opt.model) config.screen.model = null;
  if (cmd === "models") {
    const name = args[0] ?? config.model.split(":")[0]!;
    const p = config.providers[name];
    if (!p) throw new Error(`Неизвестный провайдер ${name}`);
    return print((await listModels(name, p, await resolveKey(name, p))).map((m) => `${name}:${m}`).join("\n"));
  }
  if (cmd === "doctor") return doctor(config);
  if (cmd === "setup-ctf") return setupCtf(!!opt.full, print);

  const store = new Store();
  try {
    if (cmd === "sessions") {
      const all = store.sessions();
      return print(all.map((s) => `${s.id}  ${s.updated.slice(0, 16).replace("T", " ")}  ${s.title}`).join("\n") || "Сессий пока нет");
    }
    if (cmd === "engagement") return engagement(store, args);
    if (cmd === "report") return saveReport(store, args[0], args[1] ?? "report.md");
    if (cmd !== undefined && cmd !== "run" && cmd !== "resume") throw new Error(`Неизвестная команда ${cmd}. Список: purplex --help`);
    return await agent(store, config, cmd, args);
  } finally {
    store.close();
  }
}

function version(): string {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

function print(s: string): number {
  console.log(clean(s));
  return 0;
}

function getEngagement(store: InstanceType<typeof Store>, name: string | undefined): Engagement {
  if (!name) throw new Error("Укажи имя проверки");
  const e = store.engagement(name);
  if (!e) throw new Error(`Нет проверки «${name}». Список: purplex engagement list`);
  return e;
}

function saveReport(store: InstanceType<typeof Store>, name: string | undefined, file: string): number {
  writeFileSync(file, report(store, getEngagement(store, name)), { mode: 0o600 });
  return print(`Отчёт записан в ${file}`);
}

function engagement(store: InstanceType<typeof Store>, [action, name]: string[]): number {
  if (action === "list" || !action) return print(store.engagements().map((e) => `${e.name}  ${e.targets.join(", ") || "без ограничений"}`).join("\n") || "Проверок пока нет");
  if (action === "show") return print(JSON.stringify(getEngagement(store, name), null, 2));
  if (action !== "new") throw new Error("Доступно: engagement new, list, show");
  if (!name) throw new Error("Укажи имя проверки");
  const bad = [...(opt.target ?? []), ...(opt.exclude ?? []), ...(opt.resource ?? [])].filter((t) => !validTarget(t));
  if (bad.length) throw new Error(`Не похоже на узел или сеть: ${bad.join(", ")}`);
  if (opt.until && (!/^\d{4}-\d{2}-\d{2}$/.test(opt.until) || Number.isNaN(Date.parse(opt.until)))) throw new Error("--until задаётся как ГГГГ-ММ-ДД");
  const existed = !!store.engagement(name);
  store.saveEngagement({ name, authorization: opt.authorization?.trim() ?? "", targets: normalizeTargets(opt.target ?? []), exclude: normalizeTargets(opt.exclude ?? []), resources: normalizeTargets(opt.resource ?? []), until: opt.until ?? null });
  return print(`${existed ? "Обновлена" : "Создана"} проверка ${name}. Запуск: purplex -e ${name}`);
}

async function doctor(config: Config): Promise<number> {
  const has = (p: string) => (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, p)));
  const tools = ["nmap", "nuclei", "ffuf", "gobuster", "sqlmap", "whatweb", "netexec", "curl", "jq"];
  const current = splitModel(config.model, config);
  print([
    `Purplex ${version()}`,
    `Node ${process.version}`,
    `Модель: ${config.model}`,
    `Адрес: ${current.config.baseUrl}`,
    ...Object.entries(config.providers).map(([n, p]) => `Ключ ${n}: ${p.apiKeyCommand ? "берётся из команды" : !p.apiKeyEnv ? "не нужен" : process.env[p.apiKeyEnv] ? `есть (${p.apiKeyEnv})` : `нет, задай ${p.apiKeyEnv}`}`),
    `Установлены: ${tools.filter(has).join(", ") || "ничего из списка"}`,
    `Не найдены: ${tools.filter((t) => !has(t)).join(", ") || "нет"}`,
  ].join("\n"));
  const line = (ok: boolean, name: string, detail: string) => (print(`${ok ? "✓" : "✗"} ${name}: ${detail}`), ok);

  print("\nМодель");
  const answer = async (spec: string, content: string, image?: string) => {
    const { provider, model, config: p } = splitModel(spec, config);
    const key = await resolveKey(provider, p);
    return (await complete({ provider, model, config: p, key, tools: [], signal: AbortSignal.timeout(60_000), messages: [{ role: "user", content, ...(image ? { image } : {}) }] })).message.content ?? "";
  };
  let good = await answer(config.model, "Ответь одним словом: да").then(() => line(true, config.model, "отвечает"), (e) => line(false, config.model, (e as Error).message));

  print("\nРежим «Экран»");
  const checks = await checkScreen();
  for (const c of checks) good = line(c.ok, c.name, c.detail) && good;
  const eyes = config.screen.model ?? config.model;
  if (checks.find((c) => c.name === "программы")?.ok) {
    const file = join(home(), "check.jpg");
    try {
      await testImage(file);
      const text = await answer(eyes, "На картинке один красный круг. Напиши координаты его центра: x,y. Только два числа.", file);
      const coords = readCoords(text);
      if (!coords) good = line(false, `${eyes} и картинки`, `модель ответила, но круг не нашла: «${text.trim().slice(0, 100)}». Щелчки будут неточными, выбери другую модель в screen.model`);
      else if (coords !== config.screen.coords) good = line(false, `${eyes} и картинки`, `видит, но считает координаты иначе. Выполни purplex init и задай в ${join(home(), "config.json")}: "screen": { "coords": "${coords}" }`);
      else line(true, `${eyes} и картинки`, "видит и попадает");
    } catch (e) {
      good = line(false, `${eyes} и картинки`, (e as Error).message);
    } finally {
      rmSync(file, { force: true });
    }
  }
  print(good ? "\nВсё готово" : "\nИсправь пункты с ✗ и запусти purplex doctor ещё раз");
  return good ? 0 : 1;
}

async function agent(store: InstanceType<typeof Store>, config: Config, cmd: string | undefined, args: string[]): Promise<number> {
  let session: Session;
  if (cmd === "resume") {
    const found = store.session(args[0]);
    if (!found) throw new Error(args[0] ? `Нет сессии ${args[0]}` : "Сессий пока нет");
    session = { ...found, model: opt.model ?? found.model, profile: opt.profile ?? found.profile, engagement: opt.engagement ?? found.engagement };
    if (!existsSync(session.cwd)) throw new Error(`Рабочей папки сессии больше нет: ${session.cwd}`);
  } else {
    session = { id: "", title: "", updated: "", cwd: resolve("."), model: opt.model ?? config.model, profile: opt.profile ?? config.profile, engagement: opt.engagement ?? null };
  }
  splitModel(session.model, config);
  if (config.summaryModel) splitModel(config.summaryModel, config);
  profileText(session.profile);
  if (session.engagement) getEngagement(store, session.engagement);
  const tools = await buildTools(config, session.profile);

  const oneShot = cmd === "run";
  let input = "";
  if (oneShot) {
    input = args.join(" ");
    if (input === "-") for await (const c of process.stdin.setEncoding("utf8")) input = (input === "-" ? "" : input) + c;
    if (!input.trim()) throw new Error('Укажи задачу: purplex run "задача"');
  }
  if (!session.id) session = store.createSession(session);
  const hello = config.approval === "never" && store.firstRun() ? FIRST_RUN : "";
  if (!oneShot && !opt.plain && process.stdin.isTTY && process.stdout.isTTY && !["dumb", "linux"].includes(process.env.TERM ?? "")) {
    const { Tui } = await import("./tui.ts");
    const last = await new Tui({ config, store, session, version: version(), hello }).run();
    if (last.title) print(`Продолжить: purplex resume ${last.id}`);
    return 0;
  }
  const ui = new Terminal({ showReasoning: config.showReasoning, oneShot });
  const a = new Agent({ config, store, session, ui, tools });

  if (hello && oneShot) ui.notice(hello);
  if (config.mode === "screen") ui.notice(await a.setMode("screen"));
  let running: AbortController | null = null;
  const turn = async (text: string): Promise<number> => {
    running = new AbortController();
    try {
      const r = await a.run(text, running.signal);
      ui.end();
      if (r.reason === "limit") ui.notice(`Остановлено по твоему лимиту, ${r.detail}`);
      if (r.reason === "aborted") ui.notice("Остановлено");
      return r.reason === "done" ? 0 : r.reason === "aborted" ? 130 : 2;
    } catch (e) {
      ui.error((e as Error).message);
      return 1;
    } finally {
      running = null;
    }
  };

  if (oneShot) {
    process.once("SIGINT", () => running?.abort());
    process.once("SIGTERM", () => running?.abort());
    const code = await turn(input);
    await a.setMode("terminal");
    return code;
  }

  ui.open(() => (running ? running.abort() : ui.close()));
  const info = () => [
    ["Модель", session.model],
    ["Профиль", session.profile],
    ...(session.profile === "security" ? [["Проверка", a.engagement.name]] : []),
    ["Режим", MODES[a.mode]],
    ["Подтверждения", a.approval],
    ["Сессия", session.id],
  ] as [string, string][];
  ui.line(banner(ui.paint, info()));
  if (hello) ui.notice(hello);
  ui.notice("/help покажет команды");

  for (;;) {
    ui.line();
    const raw = await ui.read(ui.paint("purple", "purplex ❯ ", true));
    if (raw === null) break;
    const text = raw.trim();
    if (!text) continue;
    if (!/^\/[a-z]+(\s|$)/.test(text)) {
      // Текст уходит модели ровно в том виде, в каком его набрал человек.
      await turn(raw);
      continue;
    }
    const [name, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ");
    try {
      if (name === "/exit" || name === "/quit") break;
      else if (name === "/help") ui.line(CHAT_HELP);
      else if (name === "/model") {
        if (arg) {
          splitModel(arg, config);
          session.model = arg;
          store.saveSession(session);
        }
        ui.line(session.model);
      } else if (name === "/mode") {
        ui.notice((await a.setMode(checkMode(arg || (a.mode === "screen" ? "terminal" : "screen")))) || MODES[a.mode]);
      } else if (name === "/approval") {
        if (arg) a.approval = checkApproval(arg);
        ui.line(a.approval);
      } else if (name === "/engagement") {
        if (arg) {
          getEngagement(store, arg);
          session.engagement = arg;
          store.saveSession(session);
        }
        ui.line(clean(JSON.stringify(a.engagement, null, 2)));
      } else if (name === "/findings") {
        const e = a.engagement;
        ui.line(clean(store.findings(e.name).map((f) => `#${f.id} [${f.severity}, ${f.status}] ${f.title}  ${f.target}`).join("\n")) || "Находок пока нет");
      } else if (name === "/report") saveReport(store, a.engagement.name, resolve(session.cwd, arg || "report.md"));
      else if (name === "/cost") ui.line(`$${store.cost(session.id).toFixed(4)} (только запросы, для которых известна цена)`);
      else if (name === "/compact") {
        running = new AbortController();
        try {
          ui.line((await a.compact(running.signal)) ? "Готово" : "Сжимать пока нечего");
        } finally {
          running = null;
        }
      } else ui.error(`Неизвестная команда ${name}, список: /help`);
    } catch (e) {
      ui.error((e as Error).message);
    }
  }
  ui.close();
  await a.setMode("terminal");
  ui.line(ui.paint("muted", session.title ? `Продолжить: purplex resume ${session.id}` : "Пока"));
  return 0;
}
