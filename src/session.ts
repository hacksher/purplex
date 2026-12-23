import { spawn } from "node:child_process";
import { adopt, live, session, unescape } from "./live.ts";
import { checkCommand } from "./scope.ts";
import { clip, object, str, toolEnv, type Tool } from "./tools.ts";

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const SESSION_TOOL: Tool = {
  name: "session",
  description: "Программа, которая остаётся работать между вызовами и принимает ввод: gdb, nc, ssh, python3 -i, обратный шелл, sqlite3, долгий перебор. start запускает command в терминале и возвращает id; send вводит text и ждёт ответ; read читает новый вывод; stop завершает; list показывает все. Каждый ответ содержит только новый вывод.",
  parameters: object({
    action: { type: "string", enum: ["start", "send", "read", "stop", "list"] },
    id: str("Сессия, например s1"),
    command: str("Команда для start"),
    text: str("Ввод для send. Enter добавляется сам. Понимает \\n, \\t, \\xNN; Ctrl+C это \\x03, Ctrl+D это \\x04"),
    enter: { type: "boolean", description: "false: не нажимать Enter после text" },
    until: str("Регулярное выражение: ждать, пока оно появится в выводе, например \\(gdb\\) $"),
    timeout_seconds: { type: "number", description: "Сколько ждать вывода, по умолчанию 10" },
  }, ["action"]),
  risk: (a) => (["read", "list"].includes(a.action) ? "safe" : "risky"),
  scope: (a, e) => (a.action === "start" || a.action === "send" ? checkCommand(a.command ?? a.text ?? "", e) : { ok: true }),
  preview: (a) => [a.action, a.id, a.command ?? a.text].filter(Boolean).join(" "),
  run: async (a, c) => {
    const until = a.until ? new RegExp(a.until, "m") : null;
    const seconds = Math.max(0, a.timeout_seconds ?? 10);
    switch (a.action) {
      case "list":
        return [...live.values()].map((s) => `${s.id}  ${s.exit ?? "работает"}  ${s.command.slice(0, 200)}`).join("\n") || "Сессий нет";
      case "start": {
        if (!a.command?.trim()) throw new Error("Для start нужен command");
        const inner = `stty cols 200 rows 50 2>/dev/null; ${a.command}`;
        // script даёт программе настоящий терминал: без него gdb, ssh и многие другие ведут себя иначе.
        const child = spawn("script", ["-qefc", `bash -c ${quote(inner)}`, "/dev/null"], { cwd: c.cwd, env: { ...toolEnv(c.config, c.path), TERM: "dumb", PAGER: "cat" }, detached: true, stdio: ["pipe", "pipe", "pipe"] });
        const s = adopt(a.command, child);
        await s.wait(until, seconds, c.signal);
        return s.take(clip);
      }
      case "send": {
        const s = session(a.id);
        if (a.text === undefined) throw new Error("Для send нужен text");
        // После Ctrl+C и подобного Enter не нужен.
        const enter = a.enter !== false && !/\\x[01][0-9a-f]$/i.test(a.text);
        s.write(Buffer.concat([unescape(a.text), Buffer.from(enter ? "\n" : "")]));
        await s.wait(until, seconds, c.signal);
        return s.take(clip);
      }
      case "read": {
        const s = session(a.id);
        await s.wait(until, seconds, c.signal);
        return s.take(clip);
      }
      case "stop": {
        const s = session(a.id);
        s.kill();
        await s.wait(/(?!)/, 2, c.signal);
        live.delete(s.id);
        return s.take(clip);
      }
      default:
        throw new Error("action: start, send, read, stop или list");
    }
  },
};
