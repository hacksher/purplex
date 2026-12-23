import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Answer, Ui } from "../src/agent.ts";
import { DEFAULTS, type Config } from "../src/config.ts";
import type { Engagement } from "../src/scope.ts";

process.env.PURPLEX_HOME = mkdtempSync(join(tmpdir(), "purplex-home-"));
process.env.MOCK_KEY = "sk-mock-secret-123456";

export const tmp = () => mkdtempSync(join(tmpdir(), "purplex-"));

type Handler = (res: ServerResponse, body: any, req: IncomingMessage) => void;

/** Имитация API: каждый запрос обслуживает следующий обработчик из списка. */
export async function mock(t: TestContext, handlers: Handler[]) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const h = handlers[requests.length];
    requests.push(body);
    if (!h) return void res.writeHead(400).end('{"error":{"message":"лишний запрос"}}');
    h(res, body, req);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

export function stream(...chunks: any[]): Handler {
  return (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const text = ": комментарий\n\n" + chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    // Рубим поток на куски по 7 байт, чтобы проверить сборку строк и многобайтных символов.
    const buf = Buffer.from(text);
    for (let i = 0; i < buf.length; i += 7) res.write(buf.subarray(i, i + 7));
    res.end();
  };
}

export const say = (text: string, usage?: object) => stream({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, ...(usage ? [{ choices: [], usage }] : []));

export const call = (name: string, args: object, extra: object = {}) => {
  const s = JSON.stringify(args);
  return stream(
    { choices: [{ delta: { ...extra, tool_calls: [{ index: 0, id: "c1", function: { name, arguments: s.slice(0, 5) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: s.slice(5) } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  );
};

export function config(url: string, patch: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULTS), model: "mock:m", profile: "general", approval: "risky", providers: { mock: { baseUrl: url, apiKeyEnv: "MOCK_KEY", reasoning: "reasoning_details" } }, ...patch };
}

export class FakeUi implements Ui {
  log: string[] = [];
  asked: string[] = [];
  answer: Answer = "yes";
  text(s: string) { this.log.push(s); }
  reasoning() {}
  toolStart(n: string, p: string) { this.log.push(`start ${n} ${p}`); }
  toolEnd(n: string, o: string, ok: boolean) { this.log.push(`end ${n} ${ok} ${o}`); }
  refusal(f: string, s: string) { this.log.push(`refusal ${f} ${s}`); }
  notice(s: string) { this.log.push(`notice ${s}`); }
  async approve(n: string, p: string) { this.asked.push(`${n} ${p}`); return this.answer; }
}

export const eng = (patch: Partial<Engagement> = {}): Engagement => ({ name: "lab", authorization: "свой стенд", targets: ["10.10.0.0/24", "*.lab.example", "shop.example"], exclude: ["10.10.0.13"], resources: ["raw.githubusercontent.com"], until: null, ...patch });
