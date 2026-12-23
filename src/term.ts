/** Кирпичики полноэкранного интерфейса: ширина текста, строки со стилем, перенос, клавиши. */

export type Color = "bg" | "panel" | "element" | "select" | "text" | "muted" | "lilac" | "violet" | "purple" | "deep" | "rose" | "mint";

/** Палитра Purplex: цвет и ближайший номер для терминалов на 256 цветов. */
export const THEME: Record<Color, readonly [string, number]> = {
  bg: ["16;12;24", 233],
  panel: ["27;21;39", 234],
  element: ["36;28;53", 236],
  select: ["94;64;158", 61],
  text: ["232;226;246", 255],
  muted: ["146;131;176", 103],
  lilac: ["214;198;255", 189],
  violet: ["183;148;246", 141],
  purple: ["150;104;240", 99],
  deep: ["84;64;128", 60],
  rose: ["244;143;190", 211],
  mint: ["160;222;196", 115],
};

export interface Span {
  t: string;
  f?: Color;
  b?: Color;
  bold?: boolean;
}
export type Line = Span[];

const segmenter = new Intl.Segmenter();
const PLAIN = /^[\u0020-\u007e\u00a1-\u00ac\u00ae-\u02ff\u0400-\u0482\u048a-\u052f\u2010-\u2027\u2030-\u205e\u2190-\u2319\u2500-\u25fc]*$/;
const WIDE = /^(?:[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|.\ufe0f)/u;

export const graphemes = (s: string): string[] => (PLAIN.test(s) ? [...s] : [...segmenter.segment(s)].map((x) => x.segment));

function charWidth(g: string): number {
  if (PLAIN.test(g)) return 1;
  if (/^[\p{Mn}\p{Me}\p{Cf}]+$/u.test(g)) return 0;
  return WIDE.test(g) ? 2 : 1;
}

export function width(s: string): number {
  if (PLAIN.test(s)) return s.length;
  let n = 0;
  for (const g of graphemes(s)) n += charWidth(g);
  return n;
}

export const lineWidth = (l: Line) => l.reduce((n, s) => n + width(s.t), 0);

/** Часть строки между колонками. Разрезанный широкий символ заменяется пробелом. */
export function cut(l: Line, from: number, to: number): Line {
  const out: Line = [];
  let x = 0;
  for (const s of l) {
    let t = "";
    for (const g of graphemes(s.t)) {
      const w = charWidth(g);
      if (x >= from && x + w <= to) t += g;
      else if (x < to && x + w > from) t += " ".repeat(Math.min(x + w, to) - Math.max(x, from));
      x += w;
    }
    if (t) out.push({ ...s, t });
    if (x >= to) break;
  }
  return out;
}

/** Ровно w колонок: лишнее отрезается, остаток заполняется фоном. */
export function fit(l: Line, w: number, b?: Color): Line {
  const n = lineWidth(l);
  const body = n > w ? cut(l, 0, w) : l;
  const out = b ? body.map((s) => (s.b ? s : { ...s, b })) : [...body];
  if (n < w) out.push({ t: " ".repeat(w - n), ...(b ? { b } : {}) });
  return out;
}

export function short(s: string, w: number): string {
  if (width(s) <= w) return s;
  return cut([{ t: s }], 0, Math.max(0, w - 1)).map((x) => x.t).join("").trimEnd() + "…";
}

/** Перенос по словам с сохранением стиля. indent добавляется к продолжениям. */
export function wrap(l: Line, w: number, indent = 0): Line[] {
  w = Math.max(4, w);
  if (indent > w - 4) indent = 0;
  if (lineWidth(l) <= w) return [l];
  const out: Line[] = [];
  let cur: Line = [];
  let x = 0;
  const push = (s: Span, t: string) => {
    const last = cur.at(-1);
    if (last && last.f === s.f && last.b === s.b && last.bold === s.bold) last.t += t;
    else cur.push({ ...s, t });
  };
  const feed = () => {
    out.push(cur);
    cur = indent ? [{ t: " ".repeat(indent) }] : [];
    x = indent;
  };
  for (const s of l) {
    for (const word of s.t.match(/ +|[^ ]+/g) ?? []) {
      const n = width(word);
      if (x + n <= w) {
        push(s, word);
        x += n;
      } else if (word[0] === " ") feed();
      else {
        if (x > indent && n <= w - indent) feed();
        for (const g of n <= w - x ? [word] : graphemes(word)) {
          const k = width(g);
          if (x + k > w) feed();
          push(s, g);
          x += k;
        }
      }
    }
  }
  if (cur.some((s) => s.t.trim())) out.push(cur);
  return out;
}

export type Depth = "full" | "256" | "none";

export function paintLine(l: Line, depth: Depth): string {
  if (depth === "none") return l.map((s) => (s.b === "select" ? `\x1b[7m${s.t}\x1b[0m` : s.bold ? `\x1b[1m${s.t}\x1b[0m` : s.t)).join("");
  const code = (c: Color, base: number) => (depth === "full" ? `${base};2;${THEME[c][0]}` : `${base};5;${THEME[c][1]}`);
  return l.map((s) => `\x1b[0;${s.bold ? "1;" : ""}${code(s.f ?? "text", 38)};${code(s.b ?? "bg", 48)}m${s.t}`).join("") + "\x1b[0m";
}

/** Простая разметка ответа: заголовки, списки, код, выделение. */
export function markdown(src: string, w: number): Line[] {
  const out: Line[] = [];
  let code = false;
  const rows = src.split("\n");
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i]!;
    if (/^\s*(```|~~~)/.test(raw)) {
      code = !code;
      const lang = raw.replace(/^\s*[`~]+/, "").trim();
      if (code && lang) out.push(fit([{ t: ` ${lang}`, f: "muted" }], w, "panel"));
      continue;
    }
    if (code) {
      for (const l of wrap([{ t: " " + raw, f: "lilac" }], w - 1, 1)) out.push(fit(l, w, "panel"));
      continue;
    }
    if (raw.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(rows[i + 1] ?? "") && rows[i + 1]!.includes("|")) {
      let end = i + 2;
      while (rows[end]?.includes("|")) end++;
      const t = table(rows.slice(i, end), w);
      if (t) {
        out.push(...t);
        i = end - 1;
        continue;
      }
    }
    const head = /^#{1,6}\s+(.*)/.exec(raw);
    if (head) {
      out.push(...wrap([{ t: head[1]!.replace(/\*\*/g, ""), f: "lilac", bold: true }], w));
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)/.exec(raw);
    if (item) {
      const mark = /\d/.test(item[2]!) ? item[2]! : "•";
      const lead = item[1]! + mark + " ";
      out.push(...wrap([{ t: lead, f: "violet" }, ...inline(item[3]!)], w, width(lead)));
    } else out.push(...wrap(inline(raw), w));
  }
  return out;
}

const cells = (row: string): string[] =>
  row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

/** Таблица Markdown с выравниванием. null, если колонки не помещаются по ширине. */
function table(rows: string[], w: number): Line[] | null {
  const marks = cells(rows[1]!);
  const head = cells(rows[0]!).map((c): Line => inline(c).map((s) => ({ ...s, f: "lilac", bold: true })));
  const n = head.length;
  if (marks.length !== n) return null;
  const body = [head, ...rows.slice(2).map((r) => cells(r).map(inline))];
  const size = head.map((_, c) => Math.max(1, ...body.map((r) => lineWidth(r[c] ?? []))));
  const room = w - 3 * (n - 1);
  for (let extra = size.reduce((a, b) => a + b, 0) - room; extra > 0; extra--) {
    const big = size.indexOf(Math.max(...size));
    if (size[big]! <= 4) return null;
    size[big]!--;
  }
  const out: Line[] = [];
  body.forEach((r, y) => {
    const parts = size.map((k, c) => wrap(r[c] ?? [], k));
    for (let j = 0; j < Math.max(...parts.map((p) => p.length)); j++) {
      const l: Line = [];
      parts.forEach((p, c) => {
        const cell = p[j] ?? [];
        const pad = size[c]! - lineWidth(cell);
        const m = marks[c]!;
        const left = !m.endsWith(":") ? 0 : m.startsWith(":") ? pad >> 1 : pad;
        if (c) l.push({ t: " │ ", f: "muted" });
        l.push({ t: " ".repeat(left) }, ...cell, { t: " ".repeat(pad - left) });
      });
      out.push(l);
    }
    if (!y) out.push([{ t: size.map((k) => "─".repeat(k)).join("─┼─"), f: "muted" }]);
  });
  return out;
}

function inline(s: string): Line {
  const out: Line = [];
  for (const p of s.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (!p) continue;
    if (p.length > 2 && p[0] === "`") out.push({ t: p.slice(1, -1), f: "violet" });
    else if (p.startsWith("**") && p.endsWith("**") && p.length > 4) out.push({ t: p.slice(2, -2), f: "text", bold: true });
    else out.push({ t: p });
  }
  return out.length ? out : [{ t: "" }];
}

export interface Key {
  name: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  text?: string;
}

const CSI: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "backtab" };
const TILDE: Record<string, string> = { 1: "home", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end" };

/** Разбирает поток клавиш. Незаконченная последовательность ждёт продолжения. */
export class Keys {
  private buf = "";
  private pasting = false;
  private timer: NodeJS.Timeout | undefined;
  private emit: (k: Key) => void;

  constructor(emit: (k: Key) => void) {
    this.emit = emit;
  }

  feed(s: string) {
    clearTimeout(this.timer);
    this.buf += s;
    this.drain();
    // Одиночный Esc неотличим от начала последовательности, пока не пройдёт пауза.
    if (this.buf && !this.pasting) {
      this.timer = setTimeout(() => {
        const rest = this.buf;
        this.buf = "";
        if (rest === "\x1b") this.emit({ name: "escape" });
      }, 40);
    }
  }

  private drain() {
    while (this.buf) {
      if (this.pasting) {
        const i = this.buf.indexOf("\x1b[201~");
        if (i < 0) return;
        this.emit({ name: "paste", text: this.buf.slice(0, i).replace(/\r\n?/g, "\n") });
        this.buf = this.buf.slice(i + 6);
        this.pasting = false;
        continue;
      }
      if (this.buf[0] === "\x1b") {
        const n = this.escape();
        if (!n) return;
        this.buf = this.buf.slice(n);
        continue;
      }
      const text = /^[^\x00-\x1f\x7f]+/.exec(this.buf)?.[0];
      if (text) {
        this.emit({ name: "text", text });
        this.buf = this.buf.slice(text.length);
        continue;
      }
      this.emit(control(this.buf[0]!));
      this.buf = this.buf.slice(1);
    }
  }

  /** Длина разобранной последовательности или 0, если она пришла не полностью. */
  private escape(): number {
    const b = this.buf;
    if (b.length === 1) return 0;
    if (b[1] === "[" || b[1] === "O") {
      const m = /^\x1b(?:\[([<?]?[\d;:]*)([A-Za-z~])|O([A-Za-z]))/.exec(b);
      if (!m) return /^\x1b(\[[<?]?[\d;:]*|O)$/.test(b) ? 0 : 2;
      const params = m[1] ?? "";
      const last = m[2] ?? m[3]!;
      if (last === "~" && params === "200") this.pasting = true;
      else if (params[0] === "<") {
        const button = Number(params.slice(1).split(";")[0]);
        if ((button & 64) && last === "M") this.emit({ name: button & 1 ? "wheeldown" : "wheelup" });
      } else {
        const [a, mod] = params.split(";");
        const bits = Math.max(0, Number(mod?.split(":")[0] ?? 1) - 1);
        const mods = { ...(bits & 1 ? { shift: true } : {}), ...(bits & 2 ? { alt: true } : {}), ...(bits & 4 ? { ctrl: true } : {}) };
        const name = last === "~" ? TILDE[a!] : last === "u" ? (a === "13" ? "enter" : a === "27" ? "escape" : a === "9" ? "tab" : undefined) : CSI[last];
        if (name) this.emit({ name, ...mods });
      }
      return m[0].length;
    }
    if (b[1] === "\x1b") {
      this.emit({ name: "escape" });
      return 1;
    }
    const g = [...b.slice(1)][0]!;
    this.emit(g < " " || g === "\x7f" ? { ...control(g), alt: true } : { name: "char", text: g, alt: true });
    return 1 + g.length;
  }
}

function control(c: string): Key {
  if (c === "\r") return { name: "enter" };
  if (c === "\n") return { name: "newline" };
  if (c === "\t") return { name: "tab" };
  if (c === "\x7f" || c === "\b") return { name: "backspace" };
  return { name: String.fromCharCode(c.charCodeAt(0) + 96), ctrl: true };
}

/** Поле ввода: текст, курсор и раскладка по строкам экрана. */
export class Editor {
  text = "";
  at = 0;

  set(s: string) {
    this.text = s;
    this.at = s.length;
  }
  insert(s: string) {
    this.text = this.text.slice(0, this.at) + s + this.text.slice(this.at);
    this.at += s.length;
  }
  private left(i = this.at) {
    return i - (graphemes(this.text.slice(Math.max(0, i - 40), i)).at(-1)?.length ?? 0);
  }
  private right(i = this.at) {
    return i + (graphemes(this.text.slice(i, i + 40))[0]?.length ?? 0);
  }
  private wordLeft() {
    return this.at - (/[^\s]*\s*$/.exec(this.text.slice(0, this.at))![0].length || 0);
  }
  private wordRight() {
    return this.at + /^\s*[^\s]*/.exec(this.text.slice(this.at))![0].length;
  }
  private remove(a: number, b: number) {
    this.text = this.text.slice(0, a) + this.text.slice(b);
    this.at = a;
  }

  layout(w: number): { rows: string[]; row: number; col: number; starts: number[] } {
    const rows = [""];
    const starts = [0];
    let x = 0;
    let i = 0;
    let row = 0;
    let col = 0;
    for (const g of [...segmenter.segment(this.text)].map((s) => s.segment)) {
      const d = g === "\t" ? "    " : g;
      const n = g === "\n" ? 0 : width(d);
      if (x + n > w) {
        rows.push("");
        starts.push(i);
        x = 0;
      }
      if (i === this.at) (row = rows.length - 1), (col = x);
      i += g.length;
      if (g === "\n") {
        rows.push("");
        starts.push(i);
        x = 0;
      } else {
        rows[rows.length - 1] += d;
        x += n;
      }
    }
    if (this.at >= i) {
      if (x >= w) {
        rows.push("");
        starts.push(i);
        x = 0;
      }
      (row = rows.length - 1), (col = x);
    }
    return { rows, row, col, starts };
  }

  /** Перемещение по строкам экрана. false, если строк в эту сторону больше нет. */
  vertical(step: -1 | 1, w: number): boolean {
    const l = this.layout(w);
    const to = l.row + step;
    if (to < 0 || to >= l.rows.length) return false;
    let i = l.starts[to]!;
    const end = l.starts[to + 1] ?? this.text.length + 1;
    for (let x = 0; x < l.col && i < end - 1; ) {
      const n = this.right(i);
      x += width(this.text.slice(i, n));
      i = n;
    }
    this.at = Math.min(i, this.text.length);
    return true;
  }

  key(k: Key): boolean {
    const word = k.ctrl || k.alt;
    if (k.name === "text" || k.name === "paste") this.insert(k.text!);
    else if (k.name === "newline" || (k.name === "enter" && (k.alt || k.shift))) this.insert("\n");
    else if (k.name === "backspace") this.remove(word ? this.wordLeft() : this.left(), this.at);
    else if (k.name === "delete") this.remove(this.at, word ? this.wordRight() : this.right());
    else if (k.name === "left") this.at = word ? this.wordLeft() : this.left();
    else if (k.name === "right") this.at = word ? this.wordRight() : this.right();
    else if (k.name === "home" || (k.ctrl && k.name === "a")) this.at = this.text.lastIndexOf("\n", this.at - 1) + 1;
    else if (k.name === "end" || (k.ctrl && k.name === "e")) this.at = (this.text.indexOf("\n", this.at) + 1 || this.text.length + 1) - 1;
    else if (k.ctrl && k.name === "w") this.remove(this.wordLeft(), this.at);
    else if (k.ctrl && k.name === "u") this.remove(this.text.lastIndexOf("\n", this.at - 1) + 1, this.at);
    else if (k.ctrl && k.name === "k") this.remove(this.at, (this.text.indexOf("\n", this.at) + 1 || this.text.length + 1) - 1);
    else return false;
    return true;
  }
}
