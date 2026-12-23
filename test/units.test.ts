import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { complete, toWire } from "../src/llm.ts";
import { loadConfig, splitModel } from "../src/config.ts";
import { toolsFromSpec } from "../src/openapi.ts";
import { checkCommand, checkHost, validTarget } from "../src/scope.ts";
import { parseNmap, parseNuclei, report } from "../src/security.ts";
import { Store } from "../src/store.ts";
import { globToRegExp, isAllowed, isInside } from "../src/tools.ts";
import { clean, painter } from "../src/ui.ts";
import { config, eng, mock, say, tmp } from "./helpers.ts";

const ask = (url: string, onRetry?: (w: string) => void) => complete({ provider: "mock", model: "m", config: { baseUrl: url }, key: "k", messages: [{ role: "user", content: "x" }], tools: [], ...(onRetry ? { onRetry } : {}) });

test("адаптер: повтор при 429, ошибка 401 сразу, обрыв потока не считается ответом", async (t) => {
  const why: string[] = [];
  const a = await mock(t, [(r) => r.writeHead(429, { "retry-after": "0.01" }).end('{"status_code":429,"message":"Too Many Requests"}'), say("привет")]);
  assert.equal((await ask(a.url, (w) => why.push(w))).message.content, "привет");
  assert.match(why[0]!, /429: Too Many Requests/);
  const b = await mock(t, [(r) => r.writeHead(401).end('{"error":{"message":"bad key"}}')]);
  await assert.rejects(ask(b.url), /401: bad key/);
  assert.equal(b.requests.length, 1);
  const c = await mock(t, [(r) => r.writeHead(200).end('data: {"choices":[{"delta":{"content":"пол"}}]}\n\n'), say("целиком")]);
  assert.equal((await ask(c.url, (w) => why.push(w))).message.content, "целиком");
  assert.match(why[1]!, /оборвал/);
});

test("обрезанные аргументы и пустой ответ не ломают следующий запрос", () => {
  const w = toWire({ role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "x", arguments: '{"a":' } }] }, "m", "none") as any;
  assert.equal(w.tool_calls[0].function.arguments, "{}");
  assert.equal(toWire({ role: "assistant", content: null }, "m", "none").content, "");
});

test("имя модели может содержать двоеточие", () => {
  const c = config("http://x");
  assert.equal(splitModel("mock:v/m:free", c).model, "v/m:free");
  assert.throws(() => splitModel("deepseek", c), /провайдер:модель/);
});

test("цели: сети, диапазоны, домены, исключения, срок", () => {
  const ok = (h: string, e = eng()) => checkHost(h, e).ok;
  for (const h of ["10.10.0.5", "10.10.0.20-30", "a.lab.example", "https://shop.example/x", "SHOP.example.", "localhost", "raw.githubusercontent.com"]) assert.ok(ok(h), h);
  for (const h of ["10.10.0.13", "10.10.0.0/24", "10.10.0.10-20", "10.10.0.0/16", "lab.example", "evilshop.example", "shop.example.evil.com", "10.10.1.1"]) assert.ok(!ok(h), h);
  assert.ok(!ok("10.10.0.5", eng({ until: "2020-01-01" })));
  assert.ok(validTarget("10.0.0.0/8") && validTarget("*.a.ru") && !validTarget("10.0.0.0/40") && !validTarget("a b") && !validTarget("10.0.0.999"));
});

test("команды: что пропускается, что отклоняется", () => {
  const v = (c: string) => {
    const r = checkCommand(c, eng({ targets: [...eng().targets, "dc01", "fd00::5"] }));
    return r.ok ? "ok" : r.kind;
  };
  for (const c of [
    "nmap -sT -p 1-1000 10.10.0.5 -oX out.xml", "sudo -n nmap 10.10.0.5", "timeout 60 nmap 10.10.0.5", "ffuf -u https://shop.example/FUZZ -w /usr/share/wordlists/dirb/common.txt",
    "ssh user@10.10.0.5 id", "curl -s http://10.10.0.5:8080/a | jq .", "echo 8.8.8.8", "git clone https://github.com/a/b", "nmap --help", "whatweb shop.example", "smbclient -L //10.10.0.5/ -N", "grep -r password .",
    "gobuster dir -u http://10.10.0.5 -w list.txt", "nmap -A 10.10.0.5", "nmap dc01", "nmap 10.10.0.0/24 --exclude 10.10.0.13", "nmap -6 fd00::5", "nmap -oA lab.scan 10.10.0.5",
    "curl -H 'Host: admin.other.example' http://10.10.0.5/", "curl -d 'u=http://169.254.169.254/' http://10.10.0.5/", "nxc smb 10.10.0.5 -u bob@corp.local -p x -d corp.local", "bash -c 'nmap 10.10.0.5'",
    "cat > a.sh <<'EOF'\nnmap 8.8.8.8\nEOF\nls", "ls # nmap 8.8.8.8", "sudo -u kali nmap 10.10.0.5", "impacket-GetNPUsers lab.example/user@10.10.0.5",
  ]) assert.equal(v(c), "ok", c);
  for (const c of ["nmap 10.10.0.13", "nmap 10.10.0.0/16", "id; nmap 8.8.8.8", "echo $(curl http://evil.example)", "bash -c 'nmap 8.8.8.8'", "curl evil.example", "python3 x.py 8.8.8.8", "curl http://user@evil.example/", "curl http://shop.example@evil.example/", "nmap 10.10.0.5 8.8.8.8", "true && /usr/bin/nmap 8.8.8.8", "X=1 nmap 8.8.8.8", "sudo -u kali nmap evil.example", "find . -exec nmap 8.8.8.8 \\;", 'echo "$(curl http://evil.example)"', "echo x > /dev/tcp/8.8.8.8/80", "eval nmap 8.8.8.8", "nmap -A 8.8.8.8", "curl http://134744072/",
    "bash <<EOF\nnmap 8.8.8.8\nEOF", "nmap -6 2001:db8::1", "nmap 10.10.0.0/24 --exclude 10.10.0.1", "n\\map 8.8.8.8", "xargs -I{} nmap evil.example", "curl -H 'Host: shop.example' http://8.8.8.8"]) assert.equal(v(c), "denied", c);
  for (const c of ["nmap -iL list.txt", "nmap $T", "nmap 10.10.0.5 $T", "nmap", "nmap 134744072", "nmap 10.10.0,1.5", "nmap 10.10.0.5,13", "nmap 10.10.0.* 10.10.0.5", "nmap -iLlist.txt 10.10.0.5", "nmap 10.10.0.5 $(cat t)", "hydra -M hosts 10.10.0.5 ssh"]) assert.notEqual(v(c), "ok", c);
});

test("пути: выход из папки, ссылки и .git требуют подтверждения", async () => {
  const d = tmp();
  mkdirSync(join(d, "in"));
  symlinkSync("/etc", join(d, "link"));
  for (const p of [".", "in/new/file", "..a"]) assert.ok(await isInside(d, p), p);
  for (const p of ["..", "../x", "/etc/passwd", "link/passwd", "link/new", ".git/hooks/x"]) assert.ok(!(await isInside(d, p)), p);
});

test("список allow не пропускает составные команды", () => {
  assert.ok(isAllowed("git status -s", ["git status"]));
  for (const c of ["ls; id", "ls $(id)", "ls > x", "lsof", "ls\nid", "ls `id`"]) assert.ok(!isAllowed(c, ["ls"]), c);
  assert.ok(globToRegExp("**/*.ts").test("a.ts") && globToRegExp("*.ts").test("a/b.ts") && !globToRegExp("src/*.ts").test("src/a/b.ts"));
});

const NMAP = `<?xml version="1.0"?><nmaprun><host><address addr="10.10.0.5" addrtype="ipv4"/><address addr="AA:BB" addrtype="mac"/><ports>
<port protocol="tcp" portid="443"><state state="open" reason="syn-ack"/><service name="http" product="A &amp; B &#x3e;" version="1.2" tunnel="ssl"/></port>
<port protocol="tcp" portid="81"><state state="closed"/></port><port protocol="tcp" portid="22"><state state="open"/></port></ports></host></nmaprun>`;

test("nmap, nuclei и отчёт", () => {
  assert.deepEqual(parseNmap(NMAP), [
    { host: "10.10.0.5", port: 443, proto: "tcp", service: "ssl/http", version: "A & B > 1.2" },
    { host: "10.10.0.5", port: 22, proto: "tcp", service: "", version: "" },
  ]);
  const row = { "template-id": "t", info: { name: "Old | TLS", severity: "low" }, "matched-at": "https://10.10.0.5" };
  const [f] = parseNuclei(JSON.stringify(row) + "\n");
  assert.equal(f!.status, "suspected");
  assert.equal(parseNuclei(JSON.stringify([row])).length, 1);
  const s = new Store(":memory:");
  const e = eng();
  s.saveEngagement(e);
  const r = s.addFinding("lab", f!);
  assert.ok(r.created && !s.addFinding("lab", f!).created);
  s.addFinding("lab", { ...f!, title: "Ложная", status: "false_positive" });
  s.updateFinding("lab", r.id, { status: "confirmed", evidence: "```\nx" });
  const md = report(s, e);
  assert.match(md, /### 1\. Old \\\| TLS/);
  assert.match(md, /````\n```\nx\n````/);
  assert.ok(!md.includes("Ложная"));
});

test("OpenAPI: параметры, ссылки, рекурсия, ключ", async (t) => {
  const spec = {
    servers: [{ url: "https://evil.example" }],
    components: { schemas: { Node: { type: "object", properties: { next: { $ref: "#/components/schemas/Node" } } } } },
    paths: { "/u/{id}": { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], get: { operationId: "getU", parameters: [{ name: "q", in: "query" }] }, post: { requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } } } },
  };
  assert.throws(() => toolsFromSpec({ name: "a", spec: "x", auth: { header: "authorization", env: "MOCK_KEY" } }, spec), /baseUrl/);
  let seen: any;
  const api = await mock(t, [(r, _b, q) => ((seen = { url: q.url, auth: q.headers.authorization }), r.end("ok"))]);
  const tools = toolsFromSpec({ name: "a", spec: "x", baseUrl: api.url, auth: { header: "authorization", env: "MOCK_KEY", prefix: "Bearer " } }, spec);
  assert.deepEqual(tools.map((x) => x.name), ["a_getU", "a_post__u_id_"]);
  assert.deepEqual(tools[1]!.parameters.required, ["id", "body"]);
  await tools[0]!.run({ id: "a/../b", q: "1 2" }, { signal: new AbortController().signal } as any);
  assert.deepEqual(seen, { url: "/v1/u/a%2F..%2Fb?q=1+2", auth: `Bearer ${process.env.MOCK_KEY}` });
  assert.equal(toolsFromSpec({ name: "a", spec: "x", include: ["GET /u*"] }, spec).length, 1);
});

test("вывод: управляющие символы видны, цвет отключается", () => {
  assert.equal(clean("a\x1b[2Kb\u202ec\r\nd\re"), "a�[2Kb�c\nd�e");
  assert.equal(painter(true, { NO_COLOR: "1" })("violet", "x"), "x");
  assert.equal(painter(true, { COLORTERM: "truecolor" })("violet", "x"), "\x1b[38;2;183;148;246mx\x1b[0m");
  assert.equal(painter(true, {})("violet", "x"), "\x1b[38;5;141mx\x1b[0m");
});

test("настройки: частичная правка провайдера сохраняет остальные поля", () => {
  const path = join(tmp(), "config.json");
  const load = (providers: unknown) => {
    writeFileSync(path, JSON.stringify({ providers }));
    return loadConfig(path).providers;
  };
  const p = load({ deploy: { baseUrl: "http://x/v1" }, local: { baseUrl: "http://y/v1" } });
  assert.equal(p.deploy?.baseUrl, "http://x/v1");
  assert.equal(p.deploy?.apiKeyEnv, "DEPLOY_API_KEY");
  assert.equal(p.deploy?.reasoning, "reasoning_content");
  assert.equal(p.local?.baseUrl, "http://y/v1");
  assert.ok(p.openrouter);
  assert.throws(() => load({ deploy: { keyEnv: "K" } }), /keyEnv/);
  assert.throws(() => load({ local: { apiKeyEnv: "K" } }), /baseUrl/);
});
