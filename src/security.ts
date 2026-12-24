import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkHost, isLimited, normalizeHost, type Engagement } from "./scope.ts";
import { SEVERITIES, STATUSES, type Finding, type Service, type Severity, type Store } from "./store.ts";
import { clip, isInside, object, str, type Tool, type ToolContext } from "./tools.ts";

/** Сюда складываются находки, пока владелец не завёл отдельную проверку. */
export const DEFAULT_ENGAGEMENT: Engagement = { name: "default", authorization: "", targets: [], exclude: [], resources: [], until: null };

/** Имя инструмента отчёта: по нему харнесс понимает, что цепочка дошла до конца. */
export const REPORT_TOOL = "write_report";
/** Сколько раз подряд напомнить агенту продолжить, если он остановился до отчёта. */
export const SECURITY_NUDGES = 3;

/**
 * Автономный режим: харнесс сам доводит проверку до отчёта и меняет подход при тупике.
 * Включается, только когда у проверки задан список целей, — тогда узлы вне списка
 * отклоняются, а обычные вопросы в проверке default не зацикливаются. Основание
 * (authorization) необязательно и на включение режима не влияет; если задано, оно
 * попадает в отчёт.
 */
export const drives = (e: Engagement) => e.targets.length > 0;

const need = (c: ToolContext): Engagement => c.engagement;

const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1]!.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e] ?? m;
  });

/** Читает вывод nmap -oX. Берутся только открытые порты. */
export function parseNmap(xml: string): Service[] {
  const out: Service[] = [];
  let host = "";
  let cur: Service | null = null;
  let open = false;
  for (const m of xml.matchAll(/<(\/?)([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/g)) {
    const attr = Object.fromEntries([...m[3]!.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1]!, unxml(a[2] ?? a[3] ?? "")]));
    if (m[1]) {
      if (m[2] === "port" && cur && open) out.push(cur);
      if (m[2] === "port") cur = null;
      continue;
    }
    if (m[2] === "host") host = "";
    else if (m[2] === "address" && attr.addrtype !== "mac") host ||= attr.addr ?? "";
    else if (m[2] === "port") {
      cur = { host, port: Number(attr.portid), proto: attr.protocol ?? "tcp", service: "", version: "" };
      open = false;
    } else if (m[2] === "state" && cur) open = attr.state === "open";
    else if (m[2] === "service" && cur) {
      cur.service = (attr.tunnel === "ssl" ? "ssl/" : "") + (attr.name ?? "");
      cur.version = [attr.product, attr.version, attr.extrainfo].filter(Boolean).join(" ");
    }
  }
  return out;
}

/** Читает nuclei -jsonl или -json-export. Находки получают статус suspected: их ещё нужно проверить. */
export function parseNuclei(text: string): Omit<Finding, "id">[] {
  const t = text.trim();
  const rows: any[] = t.startsWith("[") ? JSON.parse(t) : t.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return rows.map((r) => ({
    title: String(r.info?.name ?? r["template-id"] ?? "Без названия"),
    target: String(r["matched-at"] ?? r.url ?? r.host ?? ""),
    severity: (SEVERITIES as readonly string[]).includes(r.info?.severity) ? (r.info.severity as Severity) : "info",
    status: "suspected",
    evidence: [`Шаблон nuclei: ${r["template-id"]}`, r["matcher-name"] && `Совпадение: ${r["matcher-name"]}`, r["extracted-results"] && `Извлечено: ${JSON.stringify(r["extracted-results"])}`].filter(Boolean).join("\n"),
    remediation: String(r.info?.remediation ?? ""),
  }));
}

export function report(store: Store, e: Engagement): string {
  const all = store.findings(e.name);
  const live = all.filter((f) => f.status !== "false_positive");
  const services = store.services(e.name);
  const name = { critical: "Критический", high: "Высокий", medium: "Средний", low: "Низкий", info: "Справочный" };
  const status = { suspected: "не подтверждено", confirmed: "подтверждено", false_positive: "ложное срабатывание", fixed: "исправлено" };
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const fence = (s: string) => {
    const f = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${f}\n${s}\n${f}`;
  };
  return [
    `# Отчёт о проверке: ${e.name}`,
    `Дата: ${new Date().toISOString().slice(0, 10)}`,
    `Основание: ${e.authorization || "не указано"}`,
    `Цели: ${e.targets.join(", ") || "список не задан"}${e.exclude.length ? `. Исключены: ${e.exclude.join(", ")}` : ""}`,
    "## Сводка",
    live.length ? ["| Уровень | Находок |", "| --- | --- |", ...SEVERITIES.map((s) => `| ${name[s]} | ${live.filter((f) => f.severity === s).length} |`)].join("\n") : "Уязвимости не найдены.",
    ...(live.length ? ["## Находки"] : []),
    ...live.flatMap((f) => [
      `### ${f.id}. ${cell(f.title)}`,
      `Уровень: ${name[f.severity].toLowerCase()}. Статус: ${status[f.status]}. Цель: ${f.target}`,
      ...(f.evidence ? ["**Доказательства**", fence(f.evidence)] : []),
      ...(f.remediation ? ["**Как исправить**", f.remediation] : []),
    ]),
    ...(services.length ? ["## Открытые службы", ["| Узел | Порт | Служба | Версия |", "| --- | --- | --- | --- |", ...services.map((s) => `| ${cell(s.host)} | ${s.port}/${s.proto} | ${cell(s.service)} | ${cell(s.version)} |`)].join("\n")] : []),
  ].join("\n\n") + "\n";
}

const fields = {
  title: str("Короткое название"),
  target: str("Узел, адрес или URL"),
  severity: { type: "string", enum: SEVERITIES },
  status: { type: "string", enum: STATUSES },
  evidence: str("Команда и значимая часть её вывода"),
  remediation: str("Как исправить"),
};

const checkEnums = (a: any) => {
  if (a.severity !== undefined && !SEVERITIES.includes(a.severity)) throw new Error(`severity: ${SEVERITIES.join(", ")}`);
  if (a.status !== undefined && !STATUSES.includes(a.status)) throw new Error(`status: ${STATUSES.join(", ")}`);
};

const pathRisk = async (a: any, c: ToolContext) => ((await isInside(c.cwd, a.path)) ? ("safe" as const) : ("risky" as const));

export const SECURITY_TOOLS: Tool[] = [
  {
    name: "import_scan",
    description: "Загружает результат сканера в базу проверки: XML от nmap (-oX) или JSON от nuclei (-jsonl, -json-export). Узлы вне списка целей пропускаются.",
    parameters: object({ path: str("Путь к файлу") }),
    risk: pathRisk,
    preview: (a) => a.path,
    run: async (a, c) => {
      const e = need(c);
      const text = await readFile(resolve(c.cwd, a.path), "utf8");
      if (/<nmaprun[\s>]/.test(text)) {
        const all = parseNmap(text);
        const ok = all.filter((s) => checkHost(s.host, e).ok);
        for (const s of ok) c.store.addService(e.name, s);
        return clip([`Открытых служб: ${ok.length}, пропущено вне целей: ${all.length - ok.length}`, ...ok.map((s) => `${s.host} ${s.port}/${s.proto} ${s.service} ${s.version}`.trim())].join("\n"));
      }
      const all = parseNuclei(text);
      const ok = all.filter((f) => checkHost(f.target.includes("://") ? f.target : f.target.replace(/:\d+$/, ""), e).ok);
      const rows = ok.map((f) => ({ f, ...c.store.addFinding(e.name, f) }));
      return clip([`Новых находок: ${rows.filter((r) => r.created).length}, уже были: ${rows.filter((r) => !r.created).length}, пропущено вне целей: ${all.length - ok.length}`, ...rows.map((r) => `#${r.id} [${r.f.severity}] ${r.f.title} ${r.f.target}`)].join("\n"));
    },
  },
  {
    name: "add_finding",
    description: "Записывает находку. Статус confirmed ставь только после воспроизведения, с доказательством.",
    parameters: object(fields, ["title", "target", "severity", "status", "evidence"]),
    risk: () => "safe",
    preview: (a) => `[${a.severity}] ${a.title} ${a.target}`,
    run: async (a, c) => {
      checkEnums(a);
      if (a.status === "confirmed" && !String(a.evidence ?? "").trim()) throw new Error("Для confirmed нужны доказательства");
      const r = c.store.addFinding(need(c).name, { title: String(a.title), target: String(a.target), severity: a.severity, status: a.status, evidence: String(a.evidence ?? ""), remediation: String(a.remediation ?? "") });
      return r.created ? `Записана находка #${r.id}` : `Такая находка уже есть: #${r.id}. Чтобы изменить её, вызови update_finding`;
    },
  },
  {
    name: "update_finding",
    description: "Меняет поля находки, например статус после проверки.",
    parameters: object({ id: { type: "integer" }, ...fields }, ["id"]),
    risk: () => "safe",
    preview: (a) => JSON.stringify(a),
    run: async (a, c) => {
      checkEnums(a);
      const patch = Object.fromEntries(Object.keys(fields).filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
      if (!c.store.updateFinding(need(c).name, a.id, patch)) throw new Error(`Нет находки #${a.id}`);
      return `Находка #${a.id} обновлена`;
    },
  },
  {
    name: "engagement_state",
    description: "Показывает цели, найденные службы и находки текущей проверки.",
    parameters: object({}),
    risk: () => "safe",
    preview: () => "",
    run: async (_a, c) => {
      const e = need(c);
      return clip(JSON.stringify({ engagement: e, services: c.store.services(e.name), findings: c.store.findings(e.name) }, null, 1));
    },
  },
  {
    name: REPORT_TOOL,
    description: "Собирает отчёт в Markdown из записанных служб и находок.",
    parameters: object({ path: str("Куда записать, например report.md") }),
    risk: pathRisk,
    preview: (a) => a.path,
    run: async (a, c) => {
      await writeFile(resolve(c.cwd, a.path), report(c.store, need(c)), { mode: 0o600 });
      return `Отчёт записан в ${a.path}`;
    },
  },
];

export function engagementPrompt(e: Engagement): string {
  if (!isLimited(e)) return "Список целей не задан, харнесс узлы не ограничивает. Работай по тем узлам, которые назвал владелец, и сам на посторонние не переходи.";
  return [
    `Проверка: ${e.name}`,
    `Основание: ${e.authorization || "не указано"}`,
    `Цели: ${e.targets.join(", ") || "любые, кроме исключённых"}`,
    "Харнесс сверяет адреса до запуска, поэтому указывай цель прямо в команде. Если узел отклонён, не ищи обход, а скажи владельцу.",
    `Исключены: ${e.exclude.join(", ") || "нет"}`,
    `Вспомогательные адреса: ${e.resources.join(", ") || "нет"}`,
    `Срок: ${e.until ? `до ${e.until} включительно` : "не задан"}`,
  ].join("\n");
}

export const normalizeTargets = (xs: string[]) => xs.map(normalizeHost);

/** Пора ли остановиться и пересмотреть план: шаги 15, 35, 55 и так далее, как в CTF. */
export const securityPause = (step: number): string => (step >= 15 && (step - 15) % 20 === 0 ? `[Напоминание от программы Purplex, шаг ${step}. Это не новая задача владельца] Если этап закончен, назови следующий одной строкой и переходи к нему сам, не спрашивая владельца. Иначе ответь сейчас текстом, без вызовов, и коротко выпиши:
1. Что уже известно: узлы, открытые порты и службы, записанные находки.
2. Что из этого ещё не проверено как следует. Непроверенное и есть следующий шаг.
3. Где застрял и какой другой подход или инструмент попробовать.
Долгий скан не держи: отправь его в фон (shell без timeout уходит в фон через две минуты) и займись другим узлом, а вывод дочитай через session read. Что чаще всего пропускают:
- web: каждое поле ввода, включая сохраняемые (имя, профиль), на инъекции и XSS; обход авторизации и IDOR, номера в пути подряд; загрузку файлов; открытые .git, .env и бэкапы; стандартные учётки панелей.
- сеть: версии служб с известными CVE; анонимный доступ к FTP, SMB, NFS, Redis и базам; слабые или стандартные пароли там, где перебор уместен и разрешён.
- после доступа: что он реально даёт. Докажи влияние безопасно, без разрушения.
Подтверждай находки минимальным безвредным воздействием, статус confirmed только с доказательством. Не ломай службу и не стирай данные.` : "");

/** Команда продолжить после того, как агент ответил текстом на напоминание пересмотреть план. */
export const SECURITY_GO = "[Напоминание от программы Purplex] Выполняй этот план сам, по разрешённым целям, не спрашивая владельца о следующем шаге. Когда разведка, разбор служб и проверка находок закончены и каждая находка записана, собери отчёт через write_report. После отчёта можешь закончить.";

/** Напоминание, когда агент остановился, а проверка ещё не доведена до отчёта. */
export const securityContinue = (e: Engagement): string =>
  `[Напоминание от программы Purplex] Ты остановился, но проверка ${e.name} ещё не доведена до отчёта. Если остались непройденные этапы, разведка, разбор служб или подтверждение находок, продолжай сам по разрешённым целям, не спрашивая владельца о следующем шаге. Если по целям проверять больше нечего и каждая находка записана, собери отчёт через write_report и закончи.`;
