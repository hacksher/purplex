import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const KEEP = 400_000;

/** Программа, которая работает между вызовами: отладчик, соединение, долгая команда. */
class Live {
  readonly id: string;
  readonly command: string;
  private child: ChildProcess;
  private fresh: string;
  private lost = 0;
  private last = Date.now();
  exit: string | null = null;

  constructor(id: string, command: string, child: ChildProcess, before = "") {
    this.id = id;
    this.command = command;
    this.child = child;
    this.fresh = before;
    for (const s of [child.stdout!, child.stderr!]) s.setEncoding("utf8").on("data", (d: string) => {
      this.last = Date.now();
      this.fresh += d;
      if (this.fresh.length > KEEP) {
        this.lost += this.fresh.length - KEEP / 2;
        this.fresh = this.fresh.slice(-KEEP / 2);
      }
    });
    child.stdin?.on("error", () => {});
    child.on("exit", (code, sig) => (this.exit = sig ? `сигнал ${sig}` : `код выхода ${code}`));
    child.on("error", (e) => (this.exit = e.message));
  }

  write(s: Buffer) {
    if (this.exit !== null) throw new Error(`Сессия ${this.id} уже завершилась (${this.exit})`);
    if (!this.child.stdin) throw new Error(`Сессия ${this.id} это обычная команда, ввода у неё нет`);
    this.child.stdin.write(s);
  }

  /** Ждёт нужный текст, завершение или тишину после вывода. */
  async wait(until: RegExp | null, seconds: number, signal: AbortSignal) {
    const from = Date.now();
    for (const end = from + seconds * 1000; Date.now() < end; ) {
      signal.throwIfAborted();
      if (this.exit !== null) return void (await sleep(100));
      if (until ? until.test(plain(this.fresh)) : this.fresh && Date.now() - Math.max(this.last, from) > 700) return;
      await sleep(50);
    }
  }

  take(clip: (s: string) => string): string {
    const text = plain(this.fresh).trimEnd();
    const out = (this.lost ? `[... пропущено ${this.lost} символов ...]\n` : "") + clip(text);
    this.fresh = "";
    this.lost = 0;
    return `${out || "(нового вывода нет)"}\n[сессия ${this.id}: ${this.exit === null ? "работает" : `завершилась, ${this.exit}`}]`;
  }

  kill() {
    if (this.exit !== null || !this.child.pid) return;
    for (const pid of [this.child.pid, ...descendants(this.child.pid)]) for (const p of [-pid, pid])
      try {
        process.kill(p, "SIGKILL");
      } catch {}
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** У терминала своя группа процессов, поэтому потомков ищем по родителю. */
function descendants(root: number): number[] {
  const kids = new Map<number, number[]>();
  try {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const s = readFileSync(`/proc/${d}/stat`, "utf8");
        const parent = Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]);
        kids.set(parent, [...(kids.get(parent) ?? []), Number(d)]);
      } catch {}
    }
  } catch {}
  const out: number[] = [];
  for (const queue = [root]; queue.length; ) for (const k of kids.get(queue.pop()!) ?? []) out.push(k), queue.push(k);
  return out;
}

/** Убирает цвет и управление курсором, оставляет текст. */
export const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_=>]|[\x01\x02]/g, "").replace(/\r+\n/g, "\n");

/** Текст для ввода: понимает \n, \r, \t, \0, \xNN и \\. */
export const unescape = (s: string): Buffer => Buffer.concat(s.split(/(\\(?:x[0-9a-fA-F]{2}|[nrt0\\]))/).map((p, i) => {
  if (i % 2 === 0) return Buffer.from(p);
  return p[1] === "x" ? Buffer.from([parseInt(p.slice(2), 16)]) : Buffer.from({ n: "\n", r: "\r", t: "\t", "0": "\0", "\\": "\\" }[p[1]!]!);
}));

export const live = new Map<string, Live>();
let count = 0;

/** Принимает работающую команду. Возвращает имя сессии. */
export function adopt(command: string, child: ChildProcess, before = ""): Live {
  const s = new Live(`s${++count}`, command, child, before);
  live.set(s.id, s);
  // Старые завершённые сессии больше не нужны.
  for (const [id, x] of live) if (live.size > 20 && x.exit !== null) live.delete(id);
  return s;
}

export function stopSessions() {
  for (const s of live.values()) s.kill();
  live.clear();
}
process.on("exit", stopSessions);

export const session = (id: string | undefined) => {
  const s = live.get(id ?? "");
  if (!s) throw new Error(`Нет сессии ${id ?? ""}. Сейчас есть: ${[...live.keys()].join(", ") || "ни одной"}`);
  return s;
};
