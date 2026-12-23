import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export type ApprovalMode = "all" | "risky" | "never";
export type Risk = "safe" | "risky";
/** В каком поле возвращать модели её рассуждения между вызовами инструментов. */
export type ReasoningField = "reasoning_details" | "reasoning_content" | "none";

export interface ProviderConfig {
  baseUrl: string;
  apiKeyEnv?: string;
  /** Команда, которая печатает ключ. Удобно для менеджера паролей и коротких ключей. */
  apiKeyCommand?: string[];
  headers?: Record<string, string>;
  reasoning?: ReasoningField;
  /** Дополнительные поля тела запроса, например {"reasoning_effort": "high"}. */
  extraBody?: Record<string, unknown>;
  /** Цена в долларах за миллион токенов по id модели. Нужна для лимита денег, если провайдер не присылает стоимость. */
  prices?: Record<string, { input: number; output: number; cached?: number }>;
}

export interface CustomTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Программа получает аргументы в виде JSON через stdin. */
  command: string[];
  risk?: Risk;
}

export interface OpenApiSource {
  name: string;
  spec: string;
  baseUrl?: string;
  /** Шаблоны operationId или "GET /path". Звёздочка подходит к любому тексту. */
  include?: string[];
  auth?: { header: string; env: string; prefix?: string };
}

export interface ScreenConfig {
  /** Модель, которая принимает картинки. На неё Purplex переходит в режиме «Экран». null оставляет текущую. */
  model: string | null;
  /** Ширина снимка для модели в точках. */
  width: number;
  /** Как модель указывает место: в точках снимка или в долях от 0 до 1000. */
  coords: "pixels" | "1000";
}

export interface Config {
  mode: "terminal" | "screen";
  screen: ScreenConfig;
  model: string;
  /** Модель для сжатия истории. По умолчанию та же. */
  summaryModel: string | null;
  profile: string;
  approval: ApprovalMode;
  /** Команды, которые не требуют подтверждения в режиме risky. */
  allow: string[];
  limits: { steps: number | null; minutes: number | null; costUsd: number | null; commandSeconds: number | null };
  /** Размер запроса в токенах, после которого старая часть истории сжимается. null отключает сжатие. */
  compactAtTokens: number | null;
  showReasoning: boolean;
  providers: Record<string, ProviderConfig>;
  tools: CustomTool[];
  openapi: OpenApiSource[];
}

export const DEFAULTS: Config = {
  mode: "terminal",
  screen: { model: "deploy:deepseek-ai/deepseek-v4.1-flash-1017", width: 1280, coords: "pixels" },
  model: "deploy:deepseek-ai/deepseek-v4.1-flash-1214",
  summaryModel: null,
  profile: "security",
  approval: "never",
  allow: ["ls", "pwd", "whoami", "git status", "git log", "git diff"],
  limits: { steps: null, minutes: null, costUsd: null, commandSeconds: null },
  compactAtTokens: 100_000,
  showReasoning: false,
  providers: {
    openrouter: {
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
      reasoning: "reasoning_details",
    },
    deploy: {
      baseUrl: "https://api.deploy.com/api/v1",
      apiKeyEnv: "DEPLOY_API_KEY",
      reasoning: "reasoning_content",
    },
  },
  tools: [],
  openapi: [],
};

const PROVIDER_KEYS = ["baseUrl", "apiKeyEnv", "apiKeyCommand", "headers", "reasoning", "extraBody", "prices"];

export const home = () => process.env.PURPLEX_HOME ?? join(homedir(), ".purplex");

export function loadConfig(path = join(home(), "config.json")): Config {
  if (!existsSync(path)) return structuredClone(DEFAULTS);
  let user: Partial<Config>;
  try {
    user = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`Не удалось прочитать настройки ${path}: ${(e as Error).message}`);
  }
  const unknown = Object.keys(user).filter((k) => !(k in DEFAULTS));
  if (unknown.length) throw new Error(`Неизвестные настройки в ${path}: ${unknown.join(", ")}`);
  const cfg: Config = {
    ...structuredClone(DEFAULTS),
    ...user,
    limits: { ...DEFAULTS.limits, ...user.limits },
    screen: { ...DEFAULTS.screen, ...user.screen },
    providers: structuredClone(DEFAULTS.providers),
  };
  for (const [name, p] of Object.entries(user.providers ?? {})) {
    const extra = Object.keys(p).filter((k) => !PROVIDER_KEYS.includes(k));
    if (extra.length) throw new Error(`Неизвестные настройки провайдера ${name} в ${path}: ${extra.join(", ")}`);
    cfg.providers[name] = { ...cfg.providers[name], ...p };
    if (!cfg.providers[name].baseUrl) throw new Error(`У провайдера ${name} в ${path} не задан baseUrl`);
  }
  checkApproval(cfg.approval);
  if (cfg.mode !== "terminal" && cfg.mode !== "screen") throw new Error(`mode в ${path}: terminal или screen`);
  if (!(cfg.screen.width >= 320) || !["pixels", "1000"].includes(cfg.screen.coords)) throw new Error(`screen в ${path}: width не меньше 320, coords "pixels" или "1000"`);
  for (const [k, v] of Object.entries(cfg.limits)) {
    if (!(k in DEFAULTS.limits)) throw new Error(`Неизвестный лимит: ${k}`);
    if (v !== null && !(typeof v === "number" && v > 0)) throw new Error(`Лимит ${k} должен быть числом больше нуля или null`);
  }
  return cfg;
}

export function checkApproval(v: string): ApprovalMode {
  if (v !== "all" && v !== "risky" && v !== "never") throw new Error(`Режим подтверждений: all, risky или never, а не «${v}»`);
  return v;
}

export function initConfig(): { path: string; created: boolean } {
  const path = join(home(), "config.json");
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  if (existsSync(path)) return { path, created: false };
  writeFileSync(path, JSON.stringify(DEFAULTS, null, 2) + "\n", { mode: 0o600 });
  return { path, created: true };
}

/** "openrouter:vendor/model:free" делится по первому двоеточию. */
export function splitModel(spec: string, cfg: Config): { provider: string; model: string; config: ProviderConfig } {
  const i = spec.indexOf(":");
  const provider = i < 0 ? "" : spec.slice(0, i);
  const model = spec.slice(i + 1);
  const config = cfg.providers[provider];
  if (!config || !model) {
    throw new Error(`Модель задаётся как провайдер:модель. Известные провайдеры: ${Object.keys(cfg.providers).join(", ")}. Получено: «${spec}»`);
  }
  return { provider, model, config };
}

export async function resolveKey(name: string, p: ProviderConfig): Promise<string | undefined> {
  if (p.apiKeyCommand?.length) {
    const [cmd, ...args] = p.apiKeyCommand;
    const { stdout } = await promisify(execFile)(cmd!, args);
    const key = stdout.trim();
    if (!key) throw new Error(`Команда для ключа провайдера ${name} ничего не напечатала`);
    return key;
  }
  if (!p.apiKeyEnv) return undefined;
  const key = process.env[p.apiKeyEnv]?.trim();
  if (!key) throw new Error(`Нет ключа для провайдера ${name}: задай переменную окружения ${p.apiKeyEnv}`);
  return key;
}

/** Переменные с ключами: они убираются из окружения команд и из журнала. */
export function secretEnvNames(cfg: Config): string[] {
  return [
    ...Object.values(cfg.providers).map((p) => p.apiKeyEnv),
    ...cfg.openapi.map((o) => o.auth?.env),
  ].filter((n): n is string => !!n);
}
