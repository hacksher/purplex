import { createInterface, type Interface } from "node:readline";
import type { Answer, Ui } from "./agent.ts";

/** Палитра Purplex: оттенок и ближайший цвет для терминалов на 256 цветов. */
const PALETTE = {
  lilac: ["214;198;255", 189],
  violet: ["183;148;246", 141],
  purple: ["150;104;240", 99],
  deep: ["112;72;200", 62],
  muted: ["140;124;172", 103],
  rose: ["244;143;190", 211],
  mint: ["160;222;196", 115],
} as const;
export type Tint = keyof typeof PALETTE;

export type Paint = (tint: Tint, s: string, bold?: boolean) => string;

export function painter(tty: boolean, env = process.env): Paint {
  if (!tty || env.NO_COLOR || env.TERM === "dumb") return (_t, s) => s;
  const full = /truecolor|24bit/i.test(env.COLORTERM ?? "");
  return (t, s, bold) => `\x1b[${bold ? "1;" : ""}38;${full ? `2;${PALETTE[t][0]}` : `5;${PALETTE[t][1]}`}m${s}\x1b[0m`;
}

/** Вывод модели и команд не должен управлять терминалом или прятать часть команды. */
export const clean = (s: string) => s.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, "�");

export const FIRST_RUN = "Purplex выполняет команды модели сразу, без вопросов и лимитов. Запускай его в виртуальной машине или контейнере. Подтверждения включаются так: /approval risky. Это сообщение больше не появится.";

export const LOGO = [
  "██████╗ ██╗   ██╗██████╗ ██████╗ ██╗     ███████╗██╗  ██╗",
  "██╔══██╗██║   ██║██╔══██╗██╔══██╗██║     ██╔════╝╚██╗██╔╝",
  "██████╔╝██║   ██║██████╔╝██████╔╝██║     █████╗   ╚███╔╝",
  "██╔═══╝ ██║   ██║██╔══██╗██╔═══╝ ██║     ██╔══╝   ██╔██╗",
  "██║     ╚██████╔╝██║  ██║██║     ███████╗███████╗██╔╝ ██╗",
  "╚═╝      ╚═════╝ ╚═╝  ╚═╝╚═╝     ╚══════╝╚══════╝╚═╝  ╚═╝",
];

export function banner(paint: Paint, info: [string, string][]): string {
  const tints: Tint[] = ["lilac", "lilac", "violet", "violet", "purple", "deep"];
  return ["", ...LOGO.map((l, i) => paint(tints[i]!, l)), "", ...info.map(([k, v]) => `${paint("muted", k.padEnd(15))}${paint("lilac", v)}`), ""].join("\n");
}

export class Terminal implements Ui {
  readonly paint: Paint;
  private rl: Interface | null = null;
  private lines: string[] = [];
  private paste: NodeJS.Timeout | undefined;
  private queue: string[] = [];
  private waiter: ((s: string | null) => void) | null = null;
  private closed = false;
  private started = false;
  private mid: "" | "text" | "reasoning" = "";
  private showReasoning: boolean;
  /** Без диалога: служебный вывод уходит в stderr, а в stdout только ответ модели. */
  private oneShot: boolean;

  constructor(o: { showReasoning: boolean; oneShot: boolean }) {
    this.showReasoning = o.showReasoning;
    this.oneShot = o.oneShot;
    this.paint = painter(!!(o.oneShot ? process.stderr.isTTY : process.stdout.isTTY));
  }

  open(onInterrupt: () => void) {
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
    this.rl.on("line", (l) => {
      // Вставленный многострочный текст приходит пачкой и должен стать одним сообщением.
      this.lines.push(l);
      clearTimeout(this.paste);
      this.paste = setTimeout(() => this.flush(), 40);
    });
    this.rl.on("SIGINT", onInterrupt);
    this.rl.on("close", () => {
      this.flush();
      this.closed = true;
      this.waiter?.(null);
    });
  }

  close() {
    this.rl?.close();
  }

  private flush() {
    clearTimeout(this.paste);
    if (!this.lines.length) return;
    const s = this.lines.join("\n");
    this.lines = [];
    if (this.waiter) this.waiter(s);
    else this.queue.push(s);
  }

  /** null означает, что ввод закрыт. Для подтверждений набранное заранее не считается ответом. */
  read(prompt: string, o: { signal?: AbortSignal; fresh?: boolean } = {}): Promise<string | null> {
    if (!o.fresh && this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed || !this.rl) return Promise.resolve(null);
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    return new Promise((resolve) => {
      const done = (s: string | null) => {
        this.waiter = null;
        o.signal?.removeEventListener("abort", abort);
        resolve(s);
      };
      const abort = () => done(null);
      this.waiter = done;
      o.signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private out(s: string) {
    (this.oneShot ? process.stderr : process.stdout).write(s);
  }

  line(s = "") {
    this.end();
    this.out(s + "\n");
  }

  end() {
    if (!this.mid) return;
    if (this.mid === "text") process.stdout.write("\n");
    else this.out("\n");
    this.mid = "";
  }

  text(s: string) {
    if (this.mid !== "text") {
      this.end();
      if (!this.oneShot) this.out("\n" + this.paint("violet", "◆ ", true));
    }
    this.mid = "text";
    process.stdout.write(clean(s));
  }

  reasoning(s: string) {
    if (!this.showReasoning) return;
    if (this.mid !== "reasoning") this.end();
    this.mid = "reasoning";
    this.out(this.paint("muted", clean(s)));
  }

  toolStart(name: string, preview: string) {
    this.started = true;
    this.line(`${this.paint("purple", "▸ " + clean(name), true)} ${this.paint("muted", short(clean(preview), 200))}`);
  }

  toolEnd(name: string, output: string, ok: boolean, preview: string) {
    if (this.started) this.started = false;
    else this.line(`${this.paint("rose", "✗ " + clean(name), true)} ${this.paint("muted", short(clean(preview), 200))}`);
    const rows = clean(output).trimEnd().split("\n");
    const shown = rows.slice(0, 6).map((r) => "  " + this.paint(ok ? "muted" : "rose", short(r, 160)));
    if (rows.length > 6) shown.push("  " + this.paint("deep", `ещё строк: ${rows.length - 6}`));
    this.line(shown.join("\n"));
  }

  refusal(from: string, text: string) {
    this.line(`${this.paint("rose", "Отказ провайдера", true)} ${this.paint("muted", `(${from}, не Purplex)`)}\n${clean(text)}`);
  }

  notice(s: string) {
    this.line(this.paint("muted", "· " + clean(s)));
  }

  error(s: string) {
    this.line(this.paint("rose", "Ошибка: " + clean(s)));
  }

  async approve(name: string, preview: string, signal: AbortSignal): Promise<Answer> {
    this.line(`\n${this.paint("rose", "? " + clean(name), true)}\n${clean(preview).split("\n").map((l) => this.paint("deep", "│ ") + l).join("\n")}`);
    if (!this.rl) {
      this.notice("Подтвердить некому, действие отклонено. Для запуска без вопросов есть --approval never");
      return "no";
    }
    for (;;) {
      const a = await this.read(this.paint("lilac", "Выполнить? [д]а, [н]ет, [в]сегда в этой сессии: "), { signal, fresh: true });
      if (a === null) return "no";
      const s = a.trim().toLowerCase();
      if (["д", "да", "y", "yes"].includes(s)) return "yes";
      if (["н", "нет", "n", "no"].includes(s)) return "no";
      if (["в", "всегда", "a", "always"].includes(s)) return "always";
    }
  }
}

const short = (s: string, n: number) => {
  const one = s.replace(/\s*\n\s*/g, " ⏎ ");
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};
