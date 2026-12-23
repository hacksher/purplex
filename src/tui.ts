import { appendFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Agent, buildTools, profileText, type Answer, type Ui } from "./agent.ts";
import { checkApproval, home, resolveKey, splitModel, type ApprovalMode, type Config } from "./config.ts";
import { listModels } from "./llm.ts";
import { isLimited } from "./scope.ts";
import { checkMode, MODES, type Mode } from "./screen.ts";
import { report } from "./security.ts";
import type { Session, Store } from "./store.ts";
import { cut, Editor, fit, Keys, lineWidth, markdown, paintLine, short, width, wrap, type Color, type Depth, type Key, type Line, type Span } from "./term.ts";
import { CORE_TOOLS } from "./tools.ts";
import { clean, LOGO } from "./ui.ts";

type Item =
  | { kind: "user" | "text" | "reasoning" | "notice" | "error"; text: string; queued?: boolean }
  | { kind: "refusal"; text: string; from: string }
  | { kind: "tool"; name: string; preview: string; output: string | null; ok: boolean }
  | { kind: "end"; text: string };

interface Choice {
  label: string;
  hint?: string;
  run: () => void | Promise<void>;
}
interface Dialog {
  title: string;
  choices: Choice[];
  filter: Editor;
  index: number;
  note?: string;
}
interface Approval {
  name: string;
  preview: string;
  index: number;
  scroll: number;
  /** Сколько строк команды ещё не показано. */
  hidden: number;
  done: (a: Answer) => void;
}
interface Command extends Choice {
  slash: string;
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PROFILE: Record<string, string> = { security: "Security", general: "General", ctf: "CTF" };
const APPROVAL: Record<ApprovalMode, string> = { all: "спрашивает всё", risky: "спрашивает опасное", never: "не спрашивает" };
const show = (s: string) => clean(s).replace(/\t/g, "    ");
const num = (n: number) => n.toLocaleString("ru-RU").replace(/\u00a0|\u202f/g, " ");
const tilde = (p: string) => (p === homedir() ? "~" : p.startsWith(homedir() + "/") ? "~" + p.slice(homedir().length) : p);

export function colorDepth(env = process.env): Depth {
  if (env.NO_COLOR) return "none";
  return /truecolor|24bit/i.test(env.COLORTERM ?? "") ? "full" : "256";
}

export class Tui implements Ui {
  private config: Config;
  private store: Store;
  private session: Session;
  private agent!: Agent;
  private version: string;
  private hello: string;
  /** Предупреждение первого запуска. */
  private warning: string;
  private depth: Depth;

  private items: Item[] = [];
  private cache = new WeakMap<Item, { w: number; key: string; lines: Line[] }>();
  private editor = new Editor();
  private history: string[] = [];
  private historyAt = 0;
  private queue: string[] = [];
  private dialog: Dialog | null = null;
  private approval: Approval | null = null;
  private popup = 0;
  private popupClosed = "";
  private files: string[] = [];
  private leader = false;
  private sidebar = true;
  private reasoningOn: boolean;
  private running: AbortController | null = null;
  private stopAsked = 0;
  private toast: { text: string; bad: boolean; until: number } | null = null;

  private scroll = 0;
  private total = 0;
  private page = 10;
  private frame: string[] = [];
  private tick = 0;
  private dirty: NodeJS.Timeout | undefined;
  private spinner: NodeJS.Timeout | undefined;
  private finish: (() => void) | null = null;
  private on = false;

  constructor(o: { config: Config; store: Store; session: Session; version: string; hello: string }) {
    this.config = o.config;
    this.store = o.store;
    this.session = o.session;
    this.version = o.version;
    this.hello = this.warning = o.hello;
    this.reasoningOn = o.config.showReasoning;
    this.depth = colorDepth();
  }

  /** Работает до выхода и возвращает последнюю сессию. */
  async run(): Promise<Session> {
    await this.open(this.session);
    const decoder = new StringDecoder("utf8");
    const keys = new Keys((k) => {
      try {
        this.key(k);
      } catch (e) {
        this.fault(e);
      }
      this.draw();
    });
    const data = (b: Buffer) => keys.feed(decoder.write(b));
    const resize = () => ((this.frame = []), this.draw());
    const restore = () => this.leave();
    const quit = () => this.exit();
    process.on("exit", restore);
    // Своя ошибка не должна обрывать долгую работу: пишем её в файл и продолжаем.
    const fault = (e: unknown) => this.fault(e);
    process.on("uncaughtException", fault).on("unhandledRejection", fault);
    process.on("SIGTERM", quit).on("SIGHUP", quit);
    process.stdout.on("resize", resize);
    process.stdin.setRawMode(true).on("data", data).resume();
    // Другой экран, вставка одним блоком, колесо мыши.
    process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[2J");
    this.on = true;
    this.draw();
    try {
      await new Promise<void>((r) => (this.finish = r));
    } finally {
      this.leave();
      await this.agent.setMode("terminal");
      process.stdin.off("data", data).pause();
      process.stdout.off("resize", resize);
      process.off("uncaughtException", fault).off("unhandledRejection", fault);
      process.off("exit", restore).off("SIGTERM", quit).off("SIGHUP", quit);
    }
    return this.session;
  }

  private fault(e: unknown) {
    const err = e instanceof Error ? e : new Error(String(e));
    const code = (err as NodeJS.ErrnoException).code;
    // Терминал закрыли: рисовать больше некуда.
    if (code === "EIO" || code === "EPIPE") return this.exit();
    const file = join(home(), "error.log");
    try {
      appendFileSync(file, `${new Date().toISOString()} ${this.version}\n${err.stack}\n\n`, { mode: 0o600 });
    } catch {}
    this.toast = { text: `Ошибка Purplex: ${err.message}. Подробности в ${file}`, bad: true, until: Date.now() + 10_000 };
  }

  private leave() {
    if (!this.on) return;
    this.on = false;
    clearTimeout(this.dirty);
    clearInterval(this.spinner);
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l");
    try {
      process.stdin.setRawMode(false);
    } catch {} // терминала уже нет
  }

  private exit() {
    this.running?.abort();
    this.finish?.();
  }

  private async open(session: Session, mode: Mode = this.agent?.mode ?? this.config.mode) {
    await this.agent?.setMode("terminal");
    const approval = this.agent?.approval ?? this.config.approval;
    const tools = await buildTools(this.config, session.profile);
    this.session = session;
    this.agent = new Agent({ config: this.config, store: this.store, session, ui: this, tools });
    this.agent.approval = approval;
    this.items = [];
    if (mode === "screen") await this.setMode(mode);
    this.scroll = 0;
    const calls = new Map<string, Item & { kind: "tool" }>();
    for (const m of this.store.transcript(session.id)) {
      if (m.role === "user" && !m.image) this.items.push({ kind: "user", text: m.content ?? "" });
      if (m.reasoning) this.items.push({ kind: "reasoning", text: m.reasoning });
      if (m.role === "assistant" && m.content) this.items.push({ kind: "text", text: m.content });
      for (const c of m.tool_calls ?? []) {
        const item = { kind: "tool" as const, name: c.function.name, preview: previewOf(c.function.name, c.function.arguments), output: "", ok: true };
        calls.set(c.id, item);
        this.items.push(item);
      }
      const t = m.tool_call_id && calls.get(m.tool_call_id);
      if (t) (t.output = m.content ?? ""), (t.ok = !t.output.startsWith("Ошибка:"));
    }
  }

  // ---- События агента ----

  text(s: string) {
    this.append("text", s);
  }
  reasoning(s: string) {
    this.append("reasoning", s);
  }
  private append(kind: "text" | "reasoning", s: string) {
    const last = this.items.at(-1);
    if (last?.kind === kind) last.text += s;
    else this.items.push({ kind, text: s });
    this.draw();
  }
  toolStart(name: string, preview: string) {
    this.items.push({ kind: "tool", name, preview, output: null, ok: true });
    this.draw();
  }
  toolEnd(name: string, output: string, ok: boolean, preview: string) {
    const last = this.items.at(-1);
    if (last?.kind === "tool" && last.output === null) (last.output = output), (last.ok = ok);
    else this.items.push({ kind: "tool", name, preview, output, ok });
    this.draw();
  }
  refusal(from: string, text: string) {
    this.items.push({ kind: "refusal", from, text });
    this.draw();
  }
  notice(text: string) {
    this.items.push({ kind: "notice", text });
    this.draw();
  }
  approve(name: string, preview: string, signal: AbortSignal): Promise<Answer> {
    return new Promise((r) => {
      const done = (a: Answer) => {
        this.approval = null;
        signal.removeEventListener("abort", stop);
        r(a);
        this.draw();
      };
      const stop = () => done("no");
      signal.addEventListener("abort", stop, { once: true });
      this.approval = { name, preview, index: 0, scroll: 0, hidden: 0, done };
      process.stdout.write("\x07");
      this.draw();
    });
  }

  private say(text: string, bad = false) {
    this.toast = { text, bad, until: Date.now() + 5000 };
    setTimeout(() => this.draw(), 5100).unref();
    this.draw();
  }

  // ---- Работа ----

  private submit() {
    const raw = this.editor.text;
    const text = raw.trim();
    if (!text) return;
    this.editor.set("");
    this.scroll = 0;
    if (this.history.at(-1) !== raw) this.history.push(raw);
    this.historyAt = this.history.length;
    if (/^\/[a-z]+(\s|$)/.test(text)) {
      const [name, ...rest] = text.slice(1).split(/\s+/);
      void this.guard(() => this.slash(name!, rest.join(" ")));
    } else if (this.running) {
      this.queue.push(raw);
    } else void this.turn(raw);
  }

  private async guard(f: () => void | Promise<void>) {
    try {
      await f();
    } catch (e) {
      this.say((e as Error).message, true);
    }
    this.draw();
  }

  private async turn(raw: string) {
    for (let next: string | undefined = raw; next !== undefined && this.on; next = this.queue.shift()) {
      const text = next;
      this.items.push({ kind: "user", text });
      const started = Date.now();
      await this.busy(async (signal) => {
        const r = await this.agent.run(text, signal);
        const time = `${((Date.now() - started) / 1000).toFixed(1)} с`;
        const tail = r.reason === "limit" ? `остановлено по твоему лимиту, ${r.detail}` : r.reason === "aborted" ? "остановлено" : time;
        this.items.push({ kind: "end", text: `${this.modelName()} · ${tail}` });
        if (r.reason === "aborted") this.drop();
      });
    }
  }

  /** После остановки очередь не выполняется, а возвращается в поле ввода. */
  private drop() {
    if (!this.queue.length) return;
    this.editor.set([...this.queue, this.editor.text].filter(Boolean).join("\n"));
    this.queue = [];
  }

  private async busy(f: (signal: AbortSignal) => Promise<void>) {
    this.running = new AbortController();
    this.spinner = setInterval(() => (this.tick++, this.draw()), 100);
    try {
      await f(this.running.signal);
    } catch (e) {
      this.items.push({ kind: "error", text: (e as Error).message });
      this.drop();
    } finally {
      clearInterval(this.spinner);
      for (const x of this.items) if (x.kind === "tool" && x.output === null) (x.output = "остановлено"), (x.ok = false);
      this.running = null;
      this.stopAsked = 0;
      this.draw();
    }
  }

  private idle() {
    if (this.running) throw new Error("Сначала останови текущую работу: Esc два раза");
  }

  private modelName() {
    return this.session.model.split(":").slice(1).join(":").split("/").pop()!;
  }

  // ---- Команды ----

  private commands(): Command[] {
    const c = (slash: string, label: string, hint: string, run: () => void | Promise<void>): Command => ({ slash, label, hint, run });
    return [
      c("new", "Новая сессия", "ctrl+x n", () => this.slash("new")),
      c("sessions", "Открыть сессию", "ctrl+x l", () => this.slash("sessions")),
      c("models", "Сменить модель", "ctrl+x m", () => this.slash("models")),
      c("profile", "Сменить профиль", "tab", () => this.slash("profile")),
      c("mode", "Режим: терминал или экран", "shift+tab", () => this.slash("mode")),
      c("approval", "Подтверждения", "ctrl+x a", () => this.slash("approval")),
      c("engagement", "Выбрать проверку", "ctrl+x e", () => this.slash("engagement")),
      c("findings", "Находки", "ctrl+x f", () => this.slash("findings")),
      c("report", "Записать отчёт", "", () => this.slash("report")),
      c("compact", "Сжать историю", "ctrl+x c", () => this.slash("compact")),
      c("sidebar", "Боковая панель", "ctrl+x b", () => this.slash("sidebar")),
      c("reasoning", "Показывать рассуждения", "", () => this.slash("reasoning")),
      c("help", "Справка", "", () => this.slash("help")),
      c("exit", "Выход", "ctrl+x q", () => this.exit()),
    ];
  }

  private pick(title: string, choices: Choice[], note?: string) {
    this.dialog = { title, choices, filter: new Editor(), index: 0, ...(note ? { note } : {}) };
  }

  private async slash(name: string, arg = ""): Promise<void> {
    const eng = () => this.agent.engagement;
    switch (name) {
      case "new": {
        this.idle();
        if (!this.items.length) return;
        const { mode } = this.agent;
        await this.agent.setMode("terminal");
        const { cwd, model, profile, engagement } = this.session;
        await this.open(this.store.createSession({ cwd, model, profile, engagement }), mode);
        return;
      }
      case "sessions":
        this.idle();
        return this.pick("Сессии", this.store.sessions(50).map((s) => ({ label: s.title, hint: s.updated.slice(0, 16).replace("T", " "), run: () => this.open(s) })));
      case "model":
      case "models": {
        const use = (m: string) => {
          splitModel(m, this.config);
          this.session.model = m;
          this.store.saveSession(this.session);
        };
        if (arg) return use(arg);
        this.pick("Модели", [{ label: this.session.model, hint: "текущая", run: () => {} }], "Загружаю список…");
        const d = this.dialog!;
        const notes: string[] = [];
        await Promise.all(Object.entries(this.config.providers).map(async ([p, c]) => {
          try {
            const all = await listModels(p, c, await resolveKey(p, c));
            d.choices.push(...all.map((m) => `${p}:${m}`).filter((m) => m !== this.session.model).map((m) => ({ label: m, run: () => use(m) })));
          } catch (e) {
            notes.push((e as Error).message);
          }
        }));
        d.note = notes.join(" · ");
        return;
      }
      case "profile": {
        const set = async (p: string) => {
          this.idle();
          profileText(p);
          this.agent.setProfile(p, await buildTools(this.config, p));
        };
        if (arg) return set(arg);
        const all = Object.keys(PROFILE);
        return set(all[(all.indexOf(this.session.profile) + 1) % all.length]!);
      }
      case "mode": {
        this.idle();
        return this.setMode(arg ? checkMode(arg) : this.agent.mode === "screen" ? "terminal" : "screen");
      }
      case "approval": {
        const set = (m: ApprovalMode) => void (this.agent.approval = m);
        if (arg) return set(checkApproval(arg));
        return this.pick("Подтверждения", (Object.keys(APPROVAL) as ApprovalMode[]).map((m) => ({ label: `${m}: ${APPROVAL[m]}`, hint: m === this.agent.approval ? "сейчас" : "", run: () => set(m) })));
      }
      case "engagement": {
        const set = (n: string) => {
          if (!this.store.engagement(n)) throw new Error(`Нет проверки «${n}»`);
          this.session.engagement = n;
          this.store.saveSession(this.session);
        };
        if (arg) return set(arg);
        return this.pick("Проверки", this.store.engagements().map((e) => ({ label: e.name, hint: short(e.targets.join(", ") || "без ограничений", 30), run: () => set(e.name) })), "Создать новую: purplex engagement new");
      }
      case "findings":
        return this.pick(`Находки: ${eng().name}`, this.store.findings(eng().name).map((f) => ({
          label: `#${f.id} [${f.severity}] ${f.title}`,
          hint: short(f.target, 24),
          run: () => this.notice(`#${f.id} ${f.title}\n${f.severity}, ${f.status}, ${f.target}\n${f.evidence}${f.remediation ? `\nКак исправить: ${f.remediation}` : ""}`),
        })));
      case "report": {
        const path = resolve(this.session.cwd, arg || "report.md");
        writeFileSync(path, report(this.store, eng()), { mode: 0o600 });
        return this.say(`Отчёт записан в ${tilde(path)}`);
      }
      case "compact":
        this.idle();
        return this.busy(async (s) => {
          try {
            if (!(await this.agent.compact(s))) this.say("Сжимать пока нечего");
          } catch (e) {
            if (!s.aborted) throw e;
          }
        });
      case "sidebar":
        this.sidebar = !this.sidebar;
        return;
      case "reasoning":
        this.reasoningOn = !this.reasoningOn;
        return this.say(this.reasoningOn ? "Рассуждения показаны" : "Рассуждения скрыты");
      case "help":
        return this.notice(
          "enter отправить · alt+enter или ctrl+j новая строка\nesc два раза остановить · ctrl+c очистить ввод или выйти\ntab профиль · shift+tab режим · ctrl+p команды · / команды · @ файлы\npgup, pgdn или колесо прокрутка\nВыделить текст мышью: удерживай shift",
        );
      case "exit":
      case "quit":
        return this.exit();
      default:
        throw new Error(`Неизвестная команда /${name}`);
    }
  }

  private async setMode(mode: Mode) {
    let note: string;
    try {
      note = await this.agent.setMode(mode);
    } catch (e) {
      // Причина длинная, её нужно успеть прочитать, поэтому она остаётся на экране.
      note = `${(e as Error).message}\nПолная проверка: purplex doctor`;
      if (this.items.length) return void this.items.push({ kind: "error", text: note });
    }
    if (!note) return;
    if (this.items.length) return this.say(note);
    this.hello = [this.warning, note].filter(Boolean).join("\n\n");
  }

  // ---- Клавиши ----

  private key(k: Key) {
    if (k.ctrl && k.name === "c") {
      if (this.dialog) this.dialog = null;
      else if (this.editor.text && !this.approval) this.editor.set("");
      else if (this.running) this.running.abort();
      else this.exit();
      return;
    }
    if (k.name === "wheelup" || k.name === "wheeldown") return this.move(k.name === "wheelup" ? 3 : -3);
    if (this.approval) return this.approvalKey(this.approval, k);
    if (this.dialog) return this.dialogKey(this.dialog, k);
    if (this.leader) {
      this.leader = false;
      const cmd = this.commands().find((c) => c.hint === `ctrl+x ${k.text ?? k.name}`);
      if (cmd) void this.guard(cmd.run);
      return;
    }
    if (k.ctrl && k.name === "x") {
      this.leader = true;
      return;
    }
    if (k.ctrl && k.name === "p") return this.pick("Команды", this.commands());
    if (k.name === "pageup" || k.name === "pagedown") return this.move((k.name === "pageup" ? 1 : -1) * Math.max(1, this.page - 2));

    const popup = this.suggest();
    if (popup.length) {
      if (k.name === "up" || k.name === "down") {
        this.popup = (this.popup + (k.name === "up" ? -1 : 1) + popup.length) % popup.length;
        return;
      }
      if (k.name === "tab" || (k.name === "enter" && !k.alt && !k.shift)) return void this.guard(popup[Math.min(this.popup, popup.length - 1)]!.run);
      if (k.name === "escape") {
        this.popupClosed = this.editor.text;
        return;
      }
    }
    if (k.name === "escape") {
      if (!this.running) return;
      if (Date.now() - this.stopAsked < 5000) this.running.abort();
      else this.stopAsked = Date.now();
      return;
    }
    if (k.name === "backtab") return void this.guard(() => this.slash("mode"));
    if (k.name === "tab") return void this.guard(() => this.slash("profile"));
    if (k.name === "enter" && !k.alt && !k.shift) return this.submit();
    if (k.name === "up" || k.name === "down") {
      if (this.editor.vertical(k.name === "up" ? -1 : 1, this.inputWidth())) return;
      const to = this.historyAt + (k.name === "up" ? -1 : 1);
      if (to < 0 || to > this.history.length) return;
      this.historyAt = to;
      this.editor.set(this.history[to] ?? "");
      return;
    }
    if (this.editor.key(k)) {
      this.popup = 0;
      if (this.editor.text !== this.popupClosed) this.popupClosed = "";
      if (/(^|\s)@$/.test(this.editor.text.slice(0, this.editor.at))) void this.loadFiles();
    }
  }

  private move(n: number) {
    this.scroll = Math.max(0, Math.min(this.scroll + n, Math.max(0, this.total - this.page)));
  }

  private approvalKey(a: Approval, k: Key) {
    const order: Answer[] = ["yes", "always", "no"];
    if (k.name === "left" || k.name === "backtab") a.index = (a.index + 2) % 3;
    else if (k.name === "right" || k.name === "tab") a.index = (a.index + 1) % 3;
    else if (k.name === "up" || k.name === "pageup") a.scroll = Math.max(0, a.scroll - (k.name === "up" ? 1 : 5));
    else if (k.name === "down" || k.name === "pagedown") a.scroll += Math.min(a.hidden, k.name === "down" ? 1 : 5);
    else if (k.name === "enter") a.done(order[a.index]!);
    else if (k.name === "escape") a.done("no");
  }

  private filtered(d: Dialog): Choice[] {
    const q = d.filter.text.toLowerCase().split(/\s+/).filter(Boolean);
    return d.choices.filter((c) => q.every((w) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(w)));
  }

  private dialogKey(d: Dialog, k: Key) {
    const all = this.filtered(d);
    const step = { up: -1, down: 1, pageup: -10, pagedown: 10 }[k.name];
    if (k.name === "escape") this.dialog = null;
    else if (step) d.index = Math.max(0, Math.min(all.length - 1, d.index + step));
    else if (k.name === "enter") {
      const c = all[d.index];
      this.dialog = null;
      if (c) void this.guard(c.run);
    } else if (d.filter.key(k)) d.index = 0;
  }

  /** Подсказки над полем ввода: команды после / и файлы после @. */
  private suggest(): Choice[] {
    const e = this.editor;
    if (!e.text || e.text === this.popupClosed) return [];
    if (/^\/[a-z]*$/.test(e.text)) {
      return this.commands().filter((c) => c.slash.startsWith(e.text.slice(1))).map((c) => ({ label: "/" + c.slash, hint: c.label, run: () => (e.set(""), c.run()) }));
    }
    const m = /(?:^|\s)@(\S*)$/.exec(e.text.slice(0, e.at));
    if (!m) return [];
    const q = m[1]!.toLowerCase();
    return this.files.filter((f) => f.toLowerCase().includes(q)).slice(0, 50).map((f) => ({
      label: show(f),
      run: () => {
        e.text = e.text.slice(0, e.at - m[1]!.length - 1) + f + " " + e.text.slice(e.at);
        e.at += f.length - m[1]!.length;
      },
    }));
  }

  private async loadFiles() {
    const out: string[] = [];
    const dirs = [this.session.cwd];
    while (dirs.length && out.length < 5000) {
      const d = dirs.shift()!;
      for (const x of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (x.name === ".git" || x.name === "node_modules") continue;
        if (x.isDirectory()) dirs.push(join(d, x.name));
        else out.push(relative(this.session.cwd, join(d, x.name)));
      }
    }
    this.files = out;
    this.draw();
  }

  // ---- Рисование ----

  /** Частые обновления потока собираются в один кадр. */
  private draw() {
    if (!this.on || this.dirty) return;
    this.dirty = setTimeout(() => {
      this.dirty = undefined;
      if (!this.on) return;
      try {
        this.paint();
      } catch (e) {
        this.frame = [];
        this.fault(e);
      }
    }, 16);
  }

  private paint() {
    const W = process.stdout.columns || 80;
    const H = process.stdout.rows || 24;
    const { lines, cursor } = this.render(W, H);
    let out = "\x1b[?2026h\x1b[?25l";
    lines.forEach((l, i) => {
      const s = paintLine(l, this.depth);
      if (s !== this.frame[i]) out += `\x1b[${i + 1};1H${s}`;
      this.frame[i] = s;
    });
    if (cursor) out += `\x1b[${cursor[1] + 1};${cursor[0] + 1}H\x1b[?25h`;
    process.stdout.write(out + "\x1b[?2026l");
  }

  private side(W: number) {
    return this.sidebar && W >= 110 && this.items.length ? 40 : 0;
  }
  private inputWidth(W = process.stdout.columns || 80) {
    return (this.items.length ? W - this.side(W) - 4 : Math.min(76, W - 4)) - 5;
  }

  /** Кадр целиком: ровно H строк по W колонок. */
  render(W: number, H: number): { lines: Line[]; cursor: [number, number] | null } {
    const f = this.items.length ? this.sessionView(W, H) : this.homeView(W, H);
    let { cursor } = f;
    let lines = f.lines;
    if (this.toast && this.toast.until > Date.now()) {
      const t = show(this.toast.text);
      const w = Math.min(60, W - 4);
      const rows = wrap([{ t }], w - 4).slice(0, 5);
      lines = overlay(lines, box(rows, w, "element", this.toast.bad ? "rose" : "mint"), W - w - 2, 1);
    }
    if (this.dialog) {
      const w = Math.min(72, W - 4);
      const d = this.dialogView(this.dialog, w, Math.min(24, H - 2));
      const x = Math.floor((W - w) / 2);
      const y = Math.max(0, Math.floor((H - d.lines.length) / 3));
      lines = overlay(lines, d.lines, x, y);
      cursor = [x + d.cursor[0], y + d.cursor[1]];
    }
    lines = lines.slice(0, H).map((l) => fit(l, W, "bg"));
    while (lines.length < H) lines.push(fit([], W, "bg"));
    return { lines, cursor: cursor && cursor[1] < H && cursor[0] < W ? cursor : null };
  }

  private homeView(W: number, H: number) {
    const w = Math.min(76, W - 4);
    const x = Math.floor((W - w) / 2);
    const input = this.inputView(w, Math.max(1, Math.min(8, H - 12)));
    const logoW = width(LOGO[0]!) + 1;
    const logo: Line[] = W >= logoW + 4 && H >= 20
      ? LOGO.map((l, i) => pad([{ t: l, f: (["lilac", "lilac", "violet", "violet", "purple", "deep"] as Color[])[i]! }], Math.floor((W - logoW) / 2)))
      : [pad([{ t: "purplex", f: "violet", bold: true }], Math.floor((W - 7) / 2))];
    const popup = this.popupView(w);
    const top = Math.max(1, Math.floor((H - logo.length - input.lines.length - 5) / 2));
    const lines: Line[] = [...blank(top), ...logo, [], []];
    const y = lines.length;
    lines.push(...input.lines.map((l) => pad(l, x)), pad(sides([], this.keysHint(), w), x));
    if (this.hello) lines.push([], ...this.hello.split("\n").flatMap((t) => wrap([{ t, f: "muted" }], w)).map((l) => pad(l, x)));
    while (lines.length < H - 1) lines.push([]);
    lines.length = H;
    lines[H - 1] = pad(sides([{ t: short(tilde(this.session.cwd), W - 16), f: "muted" }], [{ t: this.version, f: "muted" }], W - 4), 2);
    const over = popup.length ? overlay(lines, popup, x, Math.max(0, y - popup.length)) : lines;
    return { lines: over, cursor: [x + input.cursor[0], y + input.cursor[1]] as [number, number] };
  }

  private sessionView(W: number, H: number) {
    const side = this.side(W);
    const w = W - side - 4;
    const small = H < 16;
    const bottom = this.approval ? this.approvalView(this.approval, w, Math.max(3, Math.floor(H / 2) - 6)) : this.inputView(w, Math.max(1, Math.min(8, Math.floor(H / 3))), small);
    const header: Line[] = side || small ? [] : [[], ...box([sides([{ t: "# " + short(show(this.session.title), w - 34), bold: true }], [{ t: this.usage(), f: "muted" }], w - 4)], w, "panel", "deep", true).map((l) => pad(l, 2))];
    const footer = this.footer(w);
    const h = Math.max(1, H - header.length - bottom.lines.length - 3);

    const body: Line[] = [];
    let inline = false;
    for (const item of [...this.items, ...this.queue.map((text): Item => ({ kind: "user", text, queued: true }))]) {
      const l = this.itemView(item, w);
      // Короткие строки инструментов идут подряд, но отделяются от всего остального.
      if (item.kind === "tool" && l.length === 1 && !inline) body.push([]);
      if (l.length) inline = item.kind === "tool" && l.length === 1;
      body.push(...l);
    }
    // Если человек читает старое, новые строки не сдвигают текст.
    if (this.scroll && body.length > this.total) this.scroll += body.length - this.total;
    this.total = body.length;
    this.page = h;
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - h));
    const end = body.length - this.scroll;
    const view = body.slice(Math.max(0, end - h), end);
    while (view.length < h) view.push([]);

    let lines: Line[] = [...header, ...view.map((l) => pad(l, 2)), []];
    const y = lines.length;
    lines.push(...bottom.lines.map((l) => pad(l, 2)), pad(footer, 2), []);
    const popup = this.approval ? [] : this.popupView(w);
    if (popup.length) lines = overlay(lines, popup, 2, Math.max(0, y - popup.length));
    if (side) {
      const s = this.sideView(side - 4, H);
      lines = Array.from({ length: H }, (_, i) => [...fit(lines[i] ?? [], W - side, "bg"), ...fit(pad(s[i] ?? [], 2), side, "panel")]);
    }
    return { lines, cursor: bottom.cursor ? ([2 + bottom.cursor[0], y + bottom.cursor[1]] as [number, number]) : null };
  }

  private usage() {
    const t = this.agent.contextTokens;
    const max = this.config.compactAtTokens;
    const cost = this.store.cost(this.session.id);
    return [t ? num(t) : "", t && max ? `${Math.round((t / max) * 100)}%` : "", cost ? `($${cost.toFixed(2)})` : ""].filter(Boolean).join("  ");
  }

  private footer(w: number): Line {
    const left: Line = [];
    if (this.approval) left.push({ t: "←→ " }, { t: "выбрать  ", f: "muted" }, { t: "enter " }, { t: "подтвердить  ", f: "muted" }, { t: "esc " }, { t: "отклонить", f: "muted" });
    else if (this.running) {
      const asked = Date.now() - this.stopAsked < 5000;
      left.push({ t: SPIN[this.tick % SPIN.length]! + "  ", f: "violet" }, { t: "esc " }, { t: asked ? "ещё раз, чтобы остановить" : "остановить", f: asked ? "rose" : "muted" });
    } else if (this.leader) left.push({ t: "ctrl+x ", f: "violet" }, { t: "ждёт клавишу", f: "muted" });
    if (this.scroll) left.push({ t: `${left.length ? "   " : ""}↓ ещё строк: ${this.scroll}`, f: "lilac" });
    return sides(left, this.approval ? [] : this.keysHint(), w);
  }

  private keysHint(): Line {
    return [{ t: "tab " }, { t: "профиль  ", f: "muted" }, { t: "shift+tab " }, { t: "режим  ", f: "muted" }, { t: "ctrl+p " }, { t: "команды", f: "muted" }];
  }

  private inputView(w: number, max: number, small = false): { lines: Line[]; cursor: [number, number] } {
    const l = this.editor.layout(w - 5);
    const from = Math.max(0, Math.min(l.row - max + 1, l.rows.length - max), l.row >= max ? l.row - max + 1 : 0);
    const rows: Line[] = this.editor.text
      ? l.rows.slice(from, from + max).map((t) => [{ t: show(t) }])
      : [[{ t: this.items.length ? "" : "Спроси что угодно… «Разбери scan.xml»", f: "muted" }]];
    const provider = this.session.model.split(":")[0]!;
    const meta: Line = [
      { t: (PROFILE[this.session.profile] ?? show(this.session.profile)) + "  ", f: "violet" },
      { t: MODES[this.agent.mode] + "  ", f: this.agent.mode === "screen" ? "rose" : "lilac" },
      { t: short(this.modelName(), w - 30) + " " },
      { t: provider, f: "muted" },
    ];
    const lines = box(small ? [...rows, meta] : [...rows, [], meta], w, "element", "violet", !small);
    return { lines, cursor: [3 + l.col, l.row - from + (small ? 0 : 1)] };
  }

  private approvalView(a: Approval, w: number, max: number): { lines: Line[]; cursor: null } {
    const body = show(a.preview).split("\n").flatMap((t) => wrap([{ t: t || " " }], w - 6));
    a.scroll = Math.min(a.scroll, Math.max(0, body.length - max));
    a.hidden = Math.max(0, body.length - max - a.scroll);
    const more = body.length > max ? ` · строки ${a.scroll + 1}–${Math.min(body.length, a.scroll + max)} из ${body.length}, стрелки листают` : "";
    const buttons = ["Разрешить", "Всегда в этой сессии", "Отклонить"].flatMap((t, i): Line => [
      { t: ` ${t} `, ...(i === a.index ? { b: "select" as const, f: "text" as const, bold: true } : { f: "muted" as const }) },
      { t: " " },
    ]);
    return {
      lines: box([
        [{ t: "△ ", f: "rose" }, { t: "Нужно разрешение  ", bold: true }, { t: show(a.name), f: "lilac" }, { t: more, f: "rose" }],
        [],
        ...body.slice(a.scroll, a.scroll + max),
        [],
        buttons,
      ], w, "element", "rose", true),
      cursor: null,
    };
  }

  private popupView(w: number): Line[] {
    const all = this.suggest();
    if (!all.length) return [];
    this.popup = Math.min(this.popup, all.length - 1);
    const n = 10;
    const from = Math.max(0, Math.min(this.popup - n + 1, all.length - n), this.popup >= n ? this.popup - n + 1 : 0);
    return all.slice(from, from + n).map((c, i) => row(c, w, from + i === this.popup, 16));
  }

  private dialogView(d: Dialog, w: number, h: number): { lines: Line[]; cursor: [number, number] } {
    const all = this.filtered(d);
    d.index = Math.max(0, Math.min(d.index, all.length - 1));
    const note = d.note ? wrap([{ t: show(d.note), f: "muted" }], w - 4).slice(0, 4) : [];
    const n = Math.max(1, h - 7 - note.length);
    const from = Math.max(0, d.index - n + 1);
    const l = d.filter.layout(w - 6);
    const p = (x: Line) => fit(pad(x, 2), w, "panel");
    const lines = [
      p([]),
      p(sides([{ t: show(d.title), bold: true }], [{ t: "esc", f: "muted" }], w - 4)),
      p([]),
      p([d.filter.text ? { t: show(l.rows[l.row]!) } : { t: "Поиск", f: "muted" }]),
      p([]),
      ...all.slice(from, from + n).map((c, i) => row(c, w, from + i === d.index)),
      ...(all.length ? [] : [p([{ t: "Ничего нет", f: "muted" }])]),
      ...(note.length ? [p([]), ...note.map(p)] : []),
      p([]),
    ];
    return { lines, cursor: [2 + l.col, 3] };
  }

  private sideView(w: number, H: number): Line[] {
    const s = this.session;
    const e = this.agent.engagement;
    const m = (t: string): Line => [{ t: short(show(t), w), f: "muted" }];
    const head = (t: string): Line => [{ t, bold: true }];
    const t = this.agent.contextTokens;
    const max = this.config.compactAtTokens;
    const out: Line[] = [[], ...wrap([{ t: show(s.title), bold: true }], w).slice(0, 3), [], head("Контекст"), m(`${num(t)} токенов`)];
    if (max) out.push(m(`${Math.round((t / max) * 100)}% до сжатия`));
    const cost = this.store.cost(s.id);
    if (cost) out.push(m(`$${cost.toFixed(4)}`));
    out.push([], head("Режим"), m(MODES[this.agent.mode]));
    out.push([], head("Подтверждения"), m(APPROVAL[this.agent.approval]));
    if (s.profile === "security") {
      out.push([], head("Проверка"), [{ t: short(show(e.name), w), f: "lilac" }], ...(isLimited(e) ? [] : [m("узлы не ограничены")]), ...e.targets.slice(0, 5).map((x) => m("• " + x)));
      if (e.targets.length > 5) out.push(m(`и ещё ${e.targets.length - 5}`));
      const f = this.store.findings(e.name).filter((x) => x.status !== "false_positive");
      out.push([], head(`Находки: ${f.length}`));
      for (const x of f.slice(0, 6)) out.push([{ t: "• ", f: x.severity === "critical" || x.severity === "high" ? "rose" : "violet" }, { t: short(show(x.title), w - 2), f: "muted" }]);
      if (f.length > 6) out.push(m(`и ещё ${f.length - 6}, /findings`));
    }
    const body = out.slice(0, H - 4);
    while (body.length < H - 3) body.push([]);
    return [...body, m(tilde(s.cwd)), [{ t: "• ", f: "violet" }, { t: "Purplex ", bold: true }, { t: this.version, f: "muted" }], []];
  }

  private itemView(item: Item, w: number): Line[] {
    // Ход работы меняется с каждым кадром, остальное пересчитывается только при изменении.
    const key = item.kind === "tool" ? `${item.output?.length ?? `~${this.tick}`}` : `${item.text.length}${item.kind === "user" ? item.queued : ""}${item.kind === "reasoning" ? this.reasoningOn : ""}`;
    const hit = this.cache.get(item);
    if (hit?.w === w && hit.key === key) return hit.lines;
    const lines = this.itemLines(item, w);
    this.cache.set(item, { w, key, lines });
    return lines;
  }

  private itemLines(item: Item, w: number): Line[] {
    const inner = w - 6;
    const plain = (t: string, f?: Color): Line[] => show(t).split("\n").flatMap((x) => wrap([{ t: x, ...(f ? { f } : {}) }], inner));
    const gap = (l: Line[]) => [[], ...l.map((x) => pad(x, 3))];
    switch (item.kind) {
      case "user":
        return [[], ...box([...plain(item.text), ...(item.queued ? [[{ t: "в очереди", f: "violet" as const }]] : [])], w, "panel", item.queued ? "deep" : "violet", true)];
      case "text":
        return gap(markdown(show(item.text).trim(), inner));
      case "reasoning":
        return this.reasoningOn ? [[], ...box(plain(item.text.trim(), "muted"), w, "bg", "deep")] : [];
      case "notice":
        return gap(plain(item.text, "muted"));
      case "error":
        return [[], ...box(plain(item.text, "rose"), w, "panel", "rose", true)];
      case "refusal":
        return [[], ...box([[{ t: "Отказ провайдера ", f: "rose", bold: true }, { t: `${show(item.from)}, не Purplex`, f: "muted" }], ...plain(item.text)], w, "panel", "rose", true)];
      case "end":
        return gap([[{ t: "▣  ", f: "violet" }, { t: (PROFILE[this.session.profile] ?? this.session.profile) + " " }, { t: "· " + show(item.text), f: "muted" }]]);
      case "tool":
        return this.toolLines(item, w);
    }
  }

  private toolLines(t: Item & { kind: "tool" }, w: number): Line[] {
    const inner = w - 6;
    const run = t.output === null;
    const spin = SPIN[this.tick % SPIN.length]!;
    const out = show(t.output ?? "").trimEnd().split("\n");
    if (t.name === "shell" || !t.ok) {
      const max = 10;
      const head = show(t.preview).split("\n").flatMap((x, i) => wrap([{ t: i ? "  " : t.name === "shell" ? "$ " : show(t.name) + " ", f: "violet" }, { t: x }], inner, 2));
      const body = out.slice(0, max).flatMap((x): Line[] => (t.ok ? [[{ t: short(x, inner), f: "muted" }]] : wrap([{ t: x, f: "rose" }], inner)));
      if (out.length > max) body.push([{ t: `… ещё строк: ${out.length - max}`, f: "deep" }]);
      return [[], ...box([...head, ...(run ? [[{ t: spin + " выполняется", f: "violet" as const }]] : [[], ...body])], w, "panel", t.ok ? "deep" : "rose", true)];
    }
    const mark = ({ read_file: "→", write_file: "←", edit_file: "←", search: "✱", http_request: "%" } as Record<string, string>)[t.name] ?? "⚙";
    const first = show(t.preview).split("\n")[0]!;
    const note = run ? "" : t.name === "search" ? ` (${t.output === "Ничего не найдено" ? 0 : out.length})` : t.name === "http_request" || t.name === "import_scan" || t.name === "add_finding" ? ` · ${out[0]}` : "";
    const l: Line = [{ t: `${run ? spin : mark} ${TITLES[t.name] ?? show(t.name)} ${first}${note}`, f: "muted" }];
    if (t.name !== "edit_file" || run) return [pad([{ t: short(l[0]!.t, inner), f: "muted" }], 3)];
    const diff = show(t.preview).split("\n").slice(1);
    let sign: Color = "rose";
    const rows = diff.slice(0, 16).map((x): Line => {
      if (x.startsWith("+ ")) sign = "mint";
      return [{ t: short(x, inner), f: sign }];
    });
    return [[], ...box([l, ...rows, ...(diff.length > 16 ? [[{ t: `… ещё строк: ${diff.length - 16}`, f: "deep" as const }]] : [])], w, "panel", "deep", true)];
  }
}

const TITLES: Record<string, string> = { read_file: "Чтение", write_file: "Запись", edit_file: "Правка", search: "Поиск", http_request: "HTTP", import_scan: "Импорт", add_finding: "Находка", update_finding: "Находка", engagement_state: "Состояние проверки", write_report: "Отчёт" };

/** Для сохранённой сессии известны только аргументы вызова. */
function previewOf(name: string, args: string): string {
  try {
    const a = JSON.parse(args);
    const t = CORE_TOOLS.find((x) => x.name === name);
    return t ? t.preview(a) : (a.title ?? a.path ?? args);
  } catch {
    return args;
  }
}

const pad = (l: Line, n: number): Line => (n > 0 ? [{ t: " ".repeat(n) }, ...l] : l);
const blank = (n: number): Line[] => Array.from({ length: n }, () => []);

/** Левая и правая часть строки. Если вместе не помещаются, правая пропадает. */
function sides(l: Line, r: Line, w: number): Line {
  const gap = w - lineWidth(l) - lineWidth(r);
  return gap < 1 ? cut(l, 0, w) : [...l, { t: " ".repeat(gap) }, ...r];
}

/** Панель с цветной полосой слева. */
function box(rows: Line[], w: number, b: Color, bar: Color, roomy = false): Line[] {
  const all = roomy ? [[], ...rows, []] : rows;
  return all.map((r) => [{ t: "┃", f: bar, b: "bg" } as Span, ...fit(pad(r, 2), w - 1, b)]);
}

function row(c: Choice, w: number, on: boolean, left = 0): Line {
  const b: Color = on ? "select" : left ? "element" : "panel";
  const hint = show(c.hint ?? "");
  const name = short(show(c.label), w - 5 - (left ? 0 : width(hint)));
  const l: Line = [{ t: "  " + (left ? name.padEnd(left) : name), bold: on }];
  return fit(sides(left ? [...l, { t: " " + hint, f: on ? "lilac" : "muted" }] : l, left ? [] : [{ t: hint + "  ", f: on ? "lilac" : "muted" }], w), w, b);
}

function overlay(base: Line[], top: Line[], x: number, y: number): Line[] {
  const out = [...base];
  top.forEach((t, i) => {
    const under = out[y + i] ?? [];
    const w = lineWidth(t);
    out[y + i] = [...fit(under, x, "bg"), ...t, ...cut(under, x + w, 10_000)];
  });
  for (let i = 0; i < out.length; i++) out[i] ??= [];
  return out;
}
