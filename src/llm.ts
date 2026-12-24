import { readFileSync } from "node:fs";
import type { ProviderConfig, ReasoningField } from "./config.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** Путь к картинке, которую модель получит вместе с текстом. */
  image?: string;
  /** Рассуждения хранятся целиком, чтобы вернуть их модели без изменений. */
  reasoning?: string;
  reasoning_details?: Record<string, unknown>[];
  /** Какая модель написала ответ: "провайдер:модель". */
  from?: string;
}

export interface ToolSchema {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** null, если провайдер не прислал стоимость и цена не задана в настройках. */
  costUsd: number | null;
}

export interface Completion {
  message: Message;
  finish: string;
  usage: Usage | null;
  /** Провайдер сам сообщил об отказе или фильтре. */
  refused: string | null;
}

export class ProviderError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
}

/** Поток закрылся раньше, чем ответ закончился. */
class CutError extends ProviderError {}

export interface Request {
  provider: string;
  model: string;
  config: ProviderConfig;
  key: string | undefined;
  messages: Message[];
  tools: ToolSchema[];
  /** Ответить только текстом: инструменты описаны, но вызывать их нельзя. */
  textOnly?: boolean;
  signal?: AbortSignal;
  onText?: (s: string) => void;
  onReasoning?: (s: string) => void;
  onRetry?: (why: string, seconds: number) => void;
}

const MAX_TRIES = 5;

const isObject = (s: string) => {
  try {
    const v = JSON.parse(s);
    return !!v && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
};

const reasonOf = (e: Error) => e.message + (e.cause instanceof Error && e.cause.message ? ` (${e.cause.message})` : "");

export function toWire(m: Message, self: string, field: ReasoningField): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content ?? (m.tool_calls?.length ? null : "") };
  // Обрезанные аргументы остаются в журнале, но провайдер примет обратно только правильный JSON.
  if (m.tool_calls?.length) out.tool_calls = m.tool_calls.map((c) => (isObject(c.function.arguments) ? c : { ...c, function: { ...c.function, arguments: "{}" } }));
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  // Чужие рассуждения другой модели не отправляем: их подпись и формат ей не подходят.
  if (m.role === "assistant" && m.from === self) {
    if (field === "reasoning_details") {
      if (m.reasoning_details?.length) out.reasoning_details = m.reasoning_details;
      else if (m.reasoning) out.reasoning = m.reasoning;
    } else if (field === "reasoning_content" && m.reasoning) out.reasoning_content = m.reasoning;
  }
  return out;
}

/** Тип по первым байтам. null означает, что модели такой файл не отправить. */
export function imageType(b: Uint8Array): string | null {
  const h = Buffer.from(b.subarray(0, 12)).toString("latin1");
  if (h.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (h.startsWith("\x89PNG")) return "image/png";
  if (h.startsWith("GIF8")) return "image/gif";
  return h.startsWith("RIFF") && h.slice(8) === "WEBP" ? "image/webp" : null;
}

/** Старые снимки экрана заменяются текстом: они дорогие и уже не соответствуют экрану. */
const IMAGES = 3;

export function wireMessages(messages: Message[], self: string, field: ReasoningField): Record<string, unknown>[] {
  const fresh = new Set(messages.filter((m) => m.image).slice(-IMAGES));
  return messages.map((m) => {
    const out = toWire(m, self, field);
    if (!m.image) return out;
    let data: string | null = null;
    if (fresh.has(m))
      try {
        data = readFileSync(m.image).toString("base64");
      } catch {}
    out.content = data === null ? `${m.content}\n[картинка убрана, чтобы не занимать место. Нужна снова: открой ещё раз]` : [{ type: "text", text: m.content ?? "" }, { type: "image_url", image_url: { url: `data:${imageType(Buffer.from(data.slice(0, 24), "base64")) ?? "image/jpeg"};base64,${data}` } }];
    return out;
  });
}

export async function complete(req: Request): Promise<Completion> {
  const self = `${req.provider}:${req.model}`;
  const body = JSON.stringify({
    ...req.config.extraBody,
    model: req.model,
    messages: wireMessages(req.messages, self, req.config.reasoning ?? "none"),
    ...(req.tools.length ? { tools: req.tools, tool_choice: req.textOnly ? "none" : "auto" } : {}),
    stream: true,
    stream_options: { include_usage: true },
  });
  const url = req.config.baseUrl.replace(/\/+$/, "") + "/chat/completions";

  for (let attempt = 1; ; attempt++) {
    let retryAfter: number | null = null;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(req.key ? { authorization: `Bearer ${req.key}` } : {}),
          ...req.config.headers,
        },
        body,
        signal: req.signal ?? null,
        // Ключ не должен уйти на другой адрес вслед за перенаправлением.
        redirect: "error",
      });
      if (!res.ok) {
        const h = Number(res.headers.get("retry-after"));
        if (Number.isFinite(h) && h > 0) retryAfter = h;
        throw new ProviderError(`${req.provider} ответил ${res.status}: ${errorText(await res.text())}`, res.status);
      }
      if (!res.body) throw new ProviderError(`${req.provider} прислал пустой ответ`);
      return await readStream(res.body, req, self);
    } catch (e) {
      if (req.signal?.aborted) throw e;
      const status = e instanceof ProviderError ? e.status : null;
      const network = !(e instanceof ProviderError);
      // Оборванный ответ тоже повторяем: команды из него ещё не запускались.
      const retry = attempt < MAX_TRIES && (network || (e instanceof CutError) || status === 408 || status === 429 || (status !== null && status >= 500));
      if (!retry) {
        if (!network) throw e;
        throw new ProviderError(`Нет связи с ${req.provider}: ${reasonOf(e as Error)}`);
      }
      const seconds = retryAfter ?? Math.min(30, 2 ** (attempt - 1));
      req.onRetry?.(reasonOf(e as Error), seconds);
      await sleep(seconds * 1000, req.signal);
    }
  }
}

function errorText(raw: string): string {
  try {
    const j = JSON.parse(raw);
    const m = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof m === "string") return m;
  } catch {}
  return raw.slice(0, 500) || "без пояснения";
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = () => (clearTimeout(t), reject(signal!.reason));
    const t = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** События SSE разделены пустой строкой, поле data может занимать несколько строк. */
export async function* sse(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  const line = (l: string): string | null => {
    if (l === "") {
      const d = data.join("\n");
      data = [];
      return d || null;
    }
    if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""));
    return null;
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const d = line(buf.slice(0, i).replace(/\r$/, ""));
      buf = buf.slice(i + 1);
      if (d) yield d;
    }
  }
  if (buf) line(buf.replace(/\r$/, ""));
  const d = line("");
  if (d) yield d;
}

async function readStream(body: AsyncIterable<Uint8Array>, req: Request, self: string): Promise<Completion> {
  let content = "";
  let reasoning = "";
  let refusal = "";
  let finish = "";
  let done = false;
  let usage: Usage | null = null;
  const details: Record<string, unknown>[] = [];
  const calls = new Map<number, ToolCall>();

  for await (const data of sse(body)) {
    if (data === "[DONE]") {
      done = true;
      break;
    }
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      throw new ProviderError(`${req.provider} прислал повреждённый поток: ${data.slice(0, 200)}`);
    }
    if (j.error) throw new ProviderError(`${req.provider}: ${j.error.message ?? JSON.stringify(j.error)}`, Number(j.error.code) || null);
    if (j.usage) usage = readUsage(j.usage, req);
    const choice = j.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const d = choice.delta ?? {};
    if (d.content) {
      content += d.content;
      req.onText?.(d.content);
    }
    const r = d.reasoning ?? d.reasoning_content;
    if (typeof r === "string" && r) {
      reasoning += r;
      req.onReasoning?.(r);
    }
    for (const x of d.reasoning_details ?? []) mergeDetail(details, x);
    if (d.refusal) refusal += d.refusal;
    for (const t of d.tool_calls ?? []) {
      const i = t.index ?? calls.size;
      const c = calls.get(i) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
      if (t.id) c.id = t.id;
      if (t.function?.name) c.function.name ||= t.function.name;
      if (t.function?.arguments) c.function.arguments += t.function.arguments;
      calls.set(i, c);
    }
  }
  // Обрыв нельзя принимать за готовый ответ: аргументы команды могли прийти не полностью.
  if (!done && !finish) throw new CutError(`${req.provider} оборвал ответ на середине`);

  const tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  const message: Message = { role: "assistant", content: content || null, from: self };
  if (tool_calls.length) message.tool_calls = tool_calls;
  if (reasoning) message.reasoning = reasoning;
  if (details.length) message.reasoning_details = details;
  const refused = refusal || (finish === "content_filter" ? "сработал фильтр содержимого на стороне провайдера" : null);
  return { message, finish, usage, refused };
}

/** Части одного блока рассуждений приходят с общим index: текст склеиваем, остальное берём последним. */
function mergeDetail(all: Record<string, unknown>[], x: Record<string, unknown>) {
  const prev = x.index === undefined ? undefined : all.find((d) => d.index === x.index && d.type === x.type);
  if (!prev) {
    all.push({ ...x });
    return;
  }
  for (const [k, v] of Object.entries(x)) {
    if ((k === "text" || k === "summary" || k === "data") && typeof v === "string" && typeof prev[k] === "string") prev[k] = (prev[k] as string) + v;
    else if (v !== null && v !== undefined) prev[k] = v;
  }
}

function readUsage(u: any, req: Request): Usage {
  const promptTokens = u.prompt_tokens ?? 0;
  const completionTokens = u.completion_tokens ?? 0;
  const price = req.config.prices?.[req.model];
  let costUsd: number | null = typeof u.cost === "number" ? u.cost : null;
  if (costUsd === null && price) {
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    costUsd = ((promptTokens - cached) * price.input + cached * (price.cached ?? price.input) + completionTokens * price.output) / 1e6;
  }
  return { promptTokens, completionTokens, costUsd };
}

export async function listModels(name: string, config: ProviderConfig, key: string | undefined): Promise<string[]> {
  const res = await fetch(config.baseUrl.replace(/\/+$/, "") + "/models", {
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...config.headers },
    redirect: "error",
  });
  if (!res.ok) throw new ProviderError(`${name} ответил ${res.status}: ${errorText(await res.text())}`, res.status);
  const j: any = await res.json();
  return (j.data ?? []).map((m: any) => String(m.id)).sort();
}
