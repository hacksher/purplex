import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Config, CustomTool, Risk } from "./config.ts";
import { secretEnvNames } from "./config.ts";
import { adopt } from "./live.ts";
import type { ToolSchema } from "./llm.ts";
import { checkCommand, checkHost, type Engagement, type Verdict } from "./scope.ts";
import type { Store } from "./store.ts";

export interface ToolContext {
  cwd: string;
  config: Config;
  store: Store;
  engagement: Engagement;
  signal: AbortSignal;
  /** Дополнительная папка с программами для PATH. */
  path?: string;
  /** Передать модели картинку вместе с результатом. */
  image?: (path: string, note: string) => void;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: (args: any, ctx: ToolContext) => Risk | Promise<Risk>;
  /** Проверка целей в профиле кибербеза. */
  scope?: (args: any, e: Engagement) => Verdict;
  /** Что показать человеку перед подтверждением. */
  preview: (args: any) => string;
  run: (args: any, ctx: ToolContext) => Promise<string>;
}

const MAX_OUTPUT = 30_000;

export function clip(s: string, max = MAX_OUTPUT): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n\n[... пропущено ${s.length - max} символов, сохрани вывод в файл и читай по частям ...]\n\n${s.slice(-half)}`;
}

export const object = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({ type: "object", properties, required });
export const str = (description: string) => ({ type: "string", description });

export const schema = (t: Tool): ToolSchema => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } });

/** Путь внутри рабочей папки с учётом символических ссылок. Служебная папка .git считается внешней. */
export async function isInside(cwd: string, path: string): Promise<boolean> {
  const root = await realpath(cwd);
  let p = resolve(cwd, path);
  let tail = "";
  for (;;) {
    try {
      p = join(await realpath(p), tail);
      break;
    } catch {
      const up = dirname(p);
      if (up === p) return false;
      tail = join(basename(p), tail);
      p = up;
    }
  }
  const rel = relative(root, p);
  return !(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) && !rel.split(sep).includes(".git");
}

const pathRisk = async (a: { path?: string }, c: ToolContext): Promise<Risk> => ((await isInside(c.cwd, a.path ?? ".")) ? "safe" : "risky");

export function isAllowed(command: string, allow: string[]): boolean {
  const c = command.trim();
  return !/[;&|`$<>\n()]/.test(c) && allow.some((p) => c === p || c.startsWith(p + " "));
}

export interface ProcessResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  handed?: boolean;
}

export function runProcess(cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; input?: string; seconds?: number | null; /** Не ждать дольше, а передать работающую команду дальше. */ handoff?: { seconds: number; take: (child: ChildProcess, output: string) => void } }): Promise<ProcessResult> {
  return new Promise((done, fail) => {
    if (o.signal.aborted) return fail(o.signal.reason);
    const win = process.platform === "win32";
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: !win, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let head = "";
    let tail = "";
    let dropped = 0;
    let timedOut = false;
    const take = (s: string) => {
      const room = 200_000 - head.length;
      head += s.slice(0, room);
      tail += s.slice(Math.max(0, room));
      if (tail.length > 400_000) {
        dropped += tail.length - 200_000;
        tail = tail.slice(-200_000);
      }
    };
    child.stdout!.setEncoding("utf8").on("data", take);
    child.stderr!.setEncoding("utf8").on("data", take);
    const kill = () => {
      if (!child.pid) return;
      if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      else
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    };
    const timer = o.seconds ? setTimeout(() => ((timedOut = true), kill()), o.seconds * 1000) : undefined;
    o.signal.addEventListener("abort", kill, { once: true });
    const late = o.handoff ? setTimeout(() => {
      finish();
      child.removeAllListeners();
      child.stdout!.removeAllListeners("data");
      child.stderr!.removeAllListeners("data");
      o.handoff!.take(child, head + tail);
      done({ code: null, output: "", timedOut: false, handed: true });
    }, o.handoff.seconds * 1000) : undefined;
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(late);
      o.signal.removeEventListener("abort", kill);
    };
    child.on("error", (e) => (finish(), fail(e)));
    child.on("exit", (code) => {
      // Фоновый процесс может держать вывод открытым, поэтому после выхода ждём недолго.
      const end = () => {
        finish();
        child.stdout!.destroy();
        child.stderr!.destroy();
        if (o.signal.aborted) fail(o.signal.reason);
        else done({ code, output: head + (dropped ? `\n[... пропущено ${dropped} символов ...]\n` : "") + tail, timedOut });
      };
      const grace = setTimeout(end, 300);
      child.on("close", () => (clearTimeout(grace), end()));
    });
    if (o.input !== undefined) {
      child.stdin!.on("error", () => {});
      child.stdin!.end(o.input);
    }
  });
}

/** Команды не видят ключи API: иначе вывод env попал бы к провайдеру модели. */
export function toolEnv(config: Config, path?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (path) env.PATH = `${path}:${env.PATH ?? ""}`;
  for (const n of secretEnvNames(config)) delete env[n];
  return env;
}

const describe = (r: ProcessResult) => {
  const out = clip(r.output.trimEnd()) || "(пустой вывод)";
  if (r.timedOut) return `${out}\n[остановлено по лимиту времени]`;
  return r.code === 0 ? out : `${out}\n[код выхода ${r.code}]`;
};

async function* walk(root: string, signal: AbortSignal): AsyncGenerator<string> {
  const skip = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "__pycache__"]);
  for (const e of (await readdir(root, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
    signal.throwIfAborted();
    if (e.isDirectory()) {
      if (!skip.has(e.name)) yield* walk(join(root, e.name), signal);
    } else if (e.isFile()) yield join(root, e.name);
  }
}

export function globToRegExp(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*\*|\*|\?/g, (m) => (m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : m === "*" ? "[^/]*" : "[^/]"));
  return new RegExp(`^${glob.includes("/") ? "" : "(?:.*/)?"}${re}$`);
}

/** Через сколько секунд команда без своего лимита уходит в фон. */
const BACKGROUND = Number(process.env.PURPLEX_BACKGROUND_SECONDS) || 120;

export const CORE_TOOLS: Tool[] = [
  {
    name: "shell",
    description: "Выполняет команду в рабочей папке и возвращает вывод. Без timeout_seconds команда дольше двух минут не прерывается, а уходит в фон как сессия: её вывод читай через session. Ввода с клавиатуры у команды нет, для интерактивных программ возьми session.",
    parameters: object({ command: str("Команда целиком"), timeout_seconds: { type: "number", description: "Остановить через столько секунд" } }, ["command"]),
    risk: (a, c) => (isAllowed(a.command, c.config.allow) ? "safe" : "risky"),
    scope: (a, e) => checkCommand(a.command, e),
    preview: (a) => a.command,
    run: async (a, c) => {
      const limits = [a.timeout_seconds, c.config.limits.commandSeconds].filter((x): x is number => typeof x === "number" && x > 0);
      const [cmd, args] = process.platform === "win32" ? ["powershell", ["-NoProfile", "-Command", a.command]] : ["bash", ["-c", a.command]];
      let moved = "";
      const r = await runProcess(cmd as string, args as string[], {
        cwd: c.cwd, env: toolEnv(c.config, c.path), signal: c.signal, seconds: limits.length ? Math.min(...limits) : null,
        ...(limits.length || process.platform === "win32" ? {} : { handoff: { seconds: BACKGROUND, take: (child: ChildProcess, output: string) => void (moved = adopt(a.command, child, output).take(clip)) } }),
      });
      return r.handed ? `${moved}\nКоманда работает дольше ${BACKGROUND} с и продолжает в фоне. Дальше: session read, session stop` : describe(r);
    },
  },
  {
    name: "read_file",
    description: "Читает текстовый файл с номерами строк.",
    parameters: object({ path: str("Путь к файлу"), offset: { type: "integer", description: "Первая строка, с 1" }, limit: { type: "integer", description: "Сколько строк, по умолчанию 1000" } }, ["path"]),
    risk: pathRisk,
    preview: (a) => a.path,
    run: async (a, c) => {
      const buf = await readFile(resolve(c.cwd, a.path));
      if (buf.subarray(0, 8000).includes(0)) return `Это двоичный файл, ${buf.length} байт.`;
      const lines = buf.toString("utf8").split("\n");
      const from = Math.max(1, a.offset ?? 1);
      const part = lines.slice(from - 1, from - 1 + (a.limit ?? 1000));
      const rest = lines.length - (from - 1 + part.length);
      return clip(part.map((l, i) => `${from + i}\t${l}`).join("\n") + (rest > 0 ? `\n[ещё ${rest} строк]` : ""), 60_000);
    },
  },
  {
    name: "write_file",
    description: "Создаёт файл или полностью заменяет его содержимое. Для небольшой правки используй edit_file.",
    parameters: object({ path: str("Путь к файлу"), content: str("Полное содержимое") }),
    risk: pathRisk,
    preview: (a) => `${a.path} (${a.content?.length ?? 0} символов)`,
    run: async (a, c) => {
      const p = resolve(c.cwd, a.path);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, a.content);
      return `Записан ${a.path}`;
    },
  },
  {
    name: "edit_file",
    description: "Заменяет точный фрагмент файла. Фрагмент old должен встречаться ровно один раз.",
    parameters: object({ path: str("Путь к файлу"), old: str("Текст, который заменить"), new: str("Новый текст") }),
    risk: pathRisk,
    preview: (a) => `${a.path}\n- ${a.old}\n+ ${a.new}`,
    run: async (a, c) => {
      const p = resolve(c.cwd, a.path);
      const text = await readFile(p, "utf8");
      const n = a.old ? text.split(a.old).length - 1 : 0;
      if (n !== 1) throw new Error(n ? `Фрагмент встречается ${n} раз, добавь соседние строки` : "Фрагмент не найден");
      const i = text.indexOf(a.old);
      await writeFile(p, text.slice(0, i) + a.new + text.slice(i + a.old.length));
      return `Изменён ${a.path}`;
    },
  },
  {
    name: "search",
    description: "Ищет файлы по шаблону имени и, если задан pattern, строки по регулярному выражению.",
    parameters: object({ pattern: str("Регулярное выражение для содержимого"), glob: str("Шаблон имени, например **/*.ts"), path: str("Где искать, по умолчанию рабочая папка") }, []),
    risk: pathRisk,
    preview: (a) => [a.pattern, a.glob, a.path].filter(Boolean).join("  "),
    run: async (a, c) => {
      const root = resolve(c.cwd, a.path ?? ".");
      const single = (await stat(root)).isFile();
      const re = a.pattern ? new RegExp(a.pattern) : null;
      const glob = a.glob ? globToRegExp(a.glob) : null;
      const out: string[] = [];
      for await (const f of single ? [root] : walk(root, c.signal)) {
        if (glob && !glob.test(relative(root, f).split(sep).join("/"))) continue;
        const name = relative(c.cwd, f);
        if (!re) out.push(name);
        else {
          if ((await stat(f)).size > 5_000_000) continue;
          const buf = await readFile(f).catch(() => null);
          if (!buf || buf.subarray(0, 8000).includes(0)) continue;
          buf.toString("utf8").split("\n").forEach((l, i) => re.test(l) && out.push(`${name}:${i + 1}: ${l.slice(0, 300)}`));
        }
        if (out.length >= 300) {
          out.push("[показаны первые совпадения, уточни запрос]");
          break;
        }
      }
      return clip(out.join("\n")) || "Ничего не найдено";
    },
  },
  {
    name: "http_request",
    description: "Отправляет HTTP-запрос. По перенаправлениям не переходит, а возвращает адрес из Location.",
    parameters: object({ url: str("Полный адрес"), method: str("Метод, по умолчанию GET"), headers: { type: "object", additionalProperties: { type: "string" } }, body: str("Тело запроса") }, ["url"]),
    risk: (a) => (/^(GET|HEAD)$/i.test(a.method ?? "GET") ? "safe" : "risky"),
    scope: (a, e) => checkHost(a.url, e),
    preview: (a) => `${(a.method ?? "GET").toUpperCase()} ${a.url}${a.body ? `\n${a.body}` : ""}`,
    run: (a, c) => httpCall(a.url, (a.method ?? "GET").toUpperCase(), a.headers ?? {}, a.body, c.signal),
  },
];

export async function httpCall(url: string, method: string, headers: Record<string, string>, body: string | undefined, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { method, headers, body: body ?? null, redirect: "manual", signal });
  const head = [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  return clip(`HTTP ${res.status} ${res.statusText}\n${head}\n\n${await res.text()}`);
}

export function customTool(t: CustomTool): Tool {
  if (!/^[\w-]{1,64}$/.test(t.name)) throw new Error(`Имя инструмента «${t.name}»: только латинские буквы, цифры, _ и -`);
  return {
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    risk: () => t.risk ?? "risky",
    preview: (a) => `${t.command.join(" ")} < ${JSON.stringify(a)}`,
    run: async (a, c) => {
      const [cmd, ...args] = t.command;
      return describe(await runProcess(cmd!, args, { cwd: c.cwd, env: toolEnv(c.config), signal: c.signal, input: JSON.stringify(a), seconds: c.config.limits.commandSeconds }));
    },
  };
}
