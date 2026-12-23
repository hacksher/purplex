import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { home } from "./config.ts";
import type { Message } from "./llm.ts";
import type { Engagement } from "./scope.ts";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const STATUSES = ["suspected", "confirmed", "false_positive", "fixed"] as const;
export type Status = (typeof STATUSES)[number];

export interface Finding {
  id: number;
  title: string;
  target: string;
  severity: Severity;
  status: Status;
  evidence: string;
  remediation: string;
}
export interface Service {
  host: string;
  port: number;
  proto: string;
  service: string;
  version: string;
}
export interface Session {
  id: string;
  cwd: string;
  title: string;
  model: string;
  profile: string;
  engagement: string | null;
  updated: string;
}

export class Store {
  private db: DatabaseSync;

  constructor(path = join(home(), "purplex.db")) {
    if (path !== ":memory:") mkdirSync(home(), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    // В журнале лежат результаты проверок, другим пользователям компьютера они не нужны.
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, profile TEXT, engagement TEXT, updated TEXT);
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL REFERENCES sessions(id), kind TEXT NOT NULL, at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_session ON entries(session, seq);
      CREATE TABLE IF NOT EXISTS engagements (name TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS services (engagement TEXT NOT NULL REFERENCES engagements(name), host TEXT, port INTEGER, proto TEXT, service TEXT, version TEXT, PRIMARY KEY (engagement, host, port, proto));
      CREATE TABLE IF NOT EXISTS findings (id INTEGER PRIMARY KEY AUTOINCREMENT, engagement TEXT NOT NULL REFERENCES engagements(name), title TEXT, target TEXT, severity TEXT, status TEXT, evidence TEXT, remediation TEXT, UNIQUE (engagement, title, target));
    `);
  }

  /** true только один раз за всё время. */
  firstRun(): boolean {
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version) return false;
    this.db.exec("PRAGMA user_version = 1");
    return true;
  }

  close() {
    this.db.close();
  }

  createSession(s: Omit<Session, "id" | "updated" | "title">): Session {
    const full: Session = { ...s, id: randomBytes(4).toString("hex"), title: "", updated: new Date().toISOString() };
    this.db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(full.id, full.cwd, full.title, full.model, full.profile, full.engagement, full.updated);
    return full;
  }

  saveSession(s: Session) {
    this.db.prepare("UPDATE sessions SET title = ?, model = ?, profile = ?, engagement = ?, updated = ? WHERE id = ?").run(s.title, s.model, s.profile, s.engagement, new Date().toISOString(), s.id);
  }

  sessions(limit = 20): Session[] {
    return this.db.prepare("SELECT * FROM sessions WHERE title <> '' ORDER BY updated DESC LIMIT ?").all(limit) as unknown as Session[];
  }

  session(id?: string): Session | undefined {
    if (!id) return this.sessions(1)[0];
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as Session | undefined;
  }

  add(session: string, kind: "message" | "summary" | "event", value: unknown): number {
    return Number(this.db.prepare("INSERT INTO entries (session, kind, at, json) VALUES (?, ?, ?, ?)").run(session, kind, new Date().toISOString(), JSON.stringify(value)).lastInsertRowid);
  }

  /** Сообщения для модели: последнее сжатие и всё, что после него. Полный журнал при этом остаётся. */
  history(session: string): { seq: number; message: Message }[] {
    const s = this.db.prepare("SELECT seq, json FROM entries WHERE session = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 1").get(session) as { seq: number; json: string } | undefined;
    const summary = s && (JSON.parse(s.json) as { after: number; text: string });
    const rows = this.db.prepare("SELECT seq, json FROM entries WHERE session = ? AND kind = 'message' AND seq > ? ORDER BY seq").all(session, summary?.after ?? 0) as { seq: number; json: string }[];
    const messages = rows.map((r) => ({ seq: r.seq, message: JSON.parse(r.json) as Message }));
    if (summary) messages.unshift({ seq: summary.after, message: { role: "user", content: `Краткое содержание предыдущей части работы:\n\n${summary.text}` } });
    return messages;
  }

  /** Все сообщения сессии, включая сжатые: для показа человеку. */
  transcript(session: string): Message[] {
    return (this.db.prepare("SELECT json FROM entries WHERE session = ? AND kind = 'message' ORDER BY seq").all(session) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  cost(session: string): number {
    const r = this.db.prepare("SELECT SUM(json_extract(json, '$.costUsd')) AS c FROM entries WHERE session = ? AND kind = 'event' AND json_extract(json, '$.type') = 'usage'").get(session) as { c: number | null };
    return r.c ?? 0;
  }

  saveEngagement(e: Engagement) {
    this.db.prepare("INSERT INTO engagements VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json").run(e.name, JSON.stringify(e));
  }

  engagement(name: string): Engagement | undefined {
    const r = this.db.prepare("SELECT json FROM engagements WHERE name = ?").get(name) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }

  engagements(): Engagement[] {
    return (this.db.prepare("SELECT json FROM engagements ORDER BY name").all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  addService(engagement: string, s: Service) {
    this.db.prepare("INSERT INTO services VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET service = excluded.service, version = excluded.version").run(engagement, s.host, s.port, s.proto, s.service, s.version);
  }

  services(engagement: string): Service[] {
    return this.db.prepare("SELECT host, port, proto, service, version FROM services WHERE engagement = ? ORDER BY host, port").all(engagement) as unknown as Service[];
  }

  /** Повторная находка с тем же названием и целью не создаёт дубликат и не сбрасывает проверенный статус. */
  addFinding(engagement: string, f: Omit<Finding, "id">): { id: number; created: boolean } {
    const old = this.db.prepare("SELECT id FROM findings WHERE engagement = ? AND title = ? AND target = ?").get(engagement, f.title, f.target) as { id: number } | undefined;
    if (old) return { id: old.id, created: false };
    const r = this.db.prepare("INSERT INTO findings (engagement, title, target, severity, status, evidence, remediation) VALUES (?, ?, ?, ?, ?, ?, ?)").run(engagement, f.title, f.target, f.severity, f.status, f.evidence, f.remediation);
    return { id: Number(r.lastInsertRowid), created: true };
  }

  updateFinding(engagement: string, id: number, patch: Partial<Omit<Finding, "id">>): boolean {
    const cur = this.findings(engagement).find((f) => f.id === id);
    if (!cur) return false;
    const n = { ...cur, ...patch };
    this.db.prepare("UPDATE findings SET title = ?, target = ?, severity = ?, status = ?, evidence = ?, remediation = ? WHERE id = ? AND engagement = ?").run(n.title, n.target, n.severity, n.status, n.evidence, n.remediation, id, engagement);
    return true;
  }

  findings(engagement: string): Finding[] {
    const rows = this.db.prepare("SELECT id, title, target, severity, status, evidence, remediation FROM findings WHERE engagement = ? ORDER BY id").all(engagement) as unknown as Finding[];
    return rows.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  }
}
