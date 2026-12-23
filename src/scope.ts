import { isIPv4, isIPv6 } from "node:net";

export interface Engagement {
  name: string;
  /** Кто и чем разрешил проверку: договор, письмо, правила программы. Попадает в отчёт. */
  authorization: string;
  /** Пустой список означает, что узлы не ограничены. */
  targets: string[];
  exclude: string[];
  /** Адреса, которые нужны для работы, но не являются целями. */
  resources: string[];
  /** Последний день проверки включительно, ГГГГ-ММ-ДД. */
  until: string | null;
}

/** Проверка включается, только если владелец сам задал цели, исключения или срок. */
export const isLimited = (e: Engagement) => e.targets.length > 0 || e.exclude.length > 0 || e.until !== null;

export type Verdict = { ok: true } | { ok: false; kind: "denied" | "unknown"; reason: string };

const ip4 = (s: string) => s.split(".").reduce((n, x) => n * 256 + Number(x), 0);

/** Диапазон адресов: 10.0.0.1, 10.0.0.0/24, 10.0.0.1-50, 10.0.0.1-10.0.0.50 */
export function ipRange(s: string): [number, number] | null {
  const cidr = /^([\d.]+)\/(\d{1,2})$/.exec(s);
  if (cidr && isIPv4(cidr[1]!) && Number(cidr[2]) <= 32) {
    const size = 2 ** (32 - Number(cidr[2]));
    const start = Math.floor(ip4(cidr[1]!) / size) * size;
    return [start, start + size - 1];
  }
  const dash = /^([\d.]+)-([\d.]+)$/.exec(s);
  if (dash && isIPv4(dash[1]!)) {
    const end = isIPv4(dash[2]!) ? dash[2]! : dash[1]!.replace(/\d+$/, dash[2]!);
    return isIPv4(end) && ip4(end) >= ip4(dash[1]!) ? [ip4(dash[1]!), ip4(end)] : null;
  }
  return isIPv4(s) ? [ip4(s), ip4(s)] : null;
}

export function normalizeHost(s: string): string {
  let h = s.trim().toLowerCase();
  if (h.includes("://")) {
    try {
      h = new URL(h).hostname;
    } catch {
      return h;
    }
  }
  return h.replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function validTarget(s: string): boolean {
  const h = normalizeHost(s);
  return ipRange(h) !== null || /^(\*\.)?([a-z0-9_]([a-z0-9_-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(h) && !/^[\d.]+$/.test(h) || /^[0-9a-f:]+$/.test(h) && h.includes(":");
}

function covers(rule: string, host: string): boolean {
  const r = normalizeHost(rule);
  const a = ipRange(r);
  const b = ipRange(host);
  if (a && b) return b[0] >= a[0] && b[1] <= a[1];
  if (a || b) return false;
  return r.startsWith("*.") ? host.endsWith(r.slice(1)) : r === host;
}

function overlaps(rule: string, host: string): boolean {
  const a = ipRange(normalizeHost(rule));
  const b = ipRange(host);
  return a && b ? a[0] <= b[1] && b[0] <= a[1] : covers(rule, host);
}

const loopback = (h: string) => h === "localhost" || h === "::1" || covers("127.0.0.0/8", h);

export function checkHost(host: string, e: Engagement, now = new Date()): Verdict {
  const h = normalizeHost(host);
  if (loopback(h)) return { ok: true };
  if (e.resources.some((r) => covers(r, h))) return { ok: true };
  if (e.until && now.toISOString().slice(0, 10) > e.until) return { ok: false, kind: "denied", reason: `срок проверки ${e.name} закончился ${e.until}` };
  if (e.exclude.some((r) => overlaps(r, h))) return { ok: false, kind: "denied", reason: `${h} исключён из проверки ${e.name}` };
  if (!e.targets.length || e.targets.some((r) => covers(r, h))) return { ok: true };
  return { ok: false, kind: "denied", reason: `${h} нет в списке целей проверки ${e.name}` };
}

/** Команды, которые обращаются к узлам из аргументов: цель для них обязательна. */
const NETWORK = new Set(
  ("nmap masscan rustscan naabu zmap nuclei httpx ffuf gobuster feroxbuster dirb dirsearch wfuzz nikto sqlmap whatweb wpscan katana gau subfinder amass dnsx " +
    "dig host nslookup whois ping traceroute mtr curl wget http https nc ncat netcat socat telnet openssl sslscan testssl.sh ssh scp sftp ftp rsync " +
    "smbclient smbmap enum4linux enum4linux-ng rpcclient nxc netexec crackmapexec cme ldapsearch snmpwalk snmpget onesixtyone hydra medusa ncrack kerbrute evil-winrm " +
    "psql mysql redis-cli mongosh showmount xfreerdp rdesktop responder arp-scan fping hping3").split(" "),
);
/** Обычные команды, где адрес в тексте ещё не означает обращения к узлу. */
const LOCAL = new Set(
  ("ls cat head tail grep rg sed awk jq sort uniq wc cut tr find echo printf less file stat which man mkdir cp mv rm touch chmod tar unzip gzip diff tee " +
    "git pip pip3 pipx npm npx yarn pnpm cargo go apt apt-get dnf pacman brew make").split(" "),
);
const WRAPPERS = new Set("sudo doas env time timeout nohup nice stdbuf xargs proxychains proxychains4 exec command then do else if while".split(" "));
/** Окончания имён файлов, чтобы out.txt не считался доменом. */
const FILE_EXT = /\.(txt|json|jsonl|xml|html?|csv|log|md|ya?ml|py|nse|sh|js|ts|rb|pl|php|conf|cfg|ini|lst|dict|nmap|gnmap|pcap|zip|gz|tar|key|pem|crt|cer|out|sql|db|bak|exe|dll|so|png|jpg)$/i;

const SHELLS = new Set("bash sh zsh dash eval".split(" "));
/** Значения этих ключей не выбирают узел: заголовок, тело запроса, учётная запись, файл вывода. */
const NOT_TARGET: Record<string, string[]> = {
  curl: "-H --header -A --user-agent -e --referer -d --data --data-raw --data-binary --data-urlencode --json -b --cookie -F --form -X --request -o --output -w -u --user".split(" "),
  wget: "-O -o -U --user-agent --header".split(" "),
  sqlmap: "-H --header --headers --data --cookie -A --user-agent --referer".split(" "),
  nmap: "-oX -oN -oG -oA -oS --script --script-args -e -p --exclude".split(" "),
  ...Object.fromEntries("ffuf gobuster feroxbuster nuclei httpx wfuzz whatweb".split(" ").map((p) => [p, ["-H", "--header", "--headers", "-o", "-w"]])),
  ...Object.fromEntries("nxc netexec crackmapexec cme evil-winrm hydra medusa smbmap".split(" ").map((p) => [p, "-u -p -l -L -P -U -H -d --domain -w".split(" ")])),
};
const LIST_FILE: Record<string, string[]> = { nmap: ["-iL", "-iR"], masscan: ["-iL"], nuclei: ["-l", "-list"], httpx: ["-l", "-list"], naabu: ["-list", "-l"], dnsx: ["-l", "-list"], katana: ["-list"], sqlmap: ["-m", "-r", "-l"], hydra: ["-M"], wget: ["-i"], curl: ["-K", "--config"] };

/** Делит команду на части, учитывая кавычки. Подстановки внутри кавычек возвращаются отдельно. */
export function splitCommand(command: string): { parts: string[][]; nested: string[] } {
  const parts: string[][] = [[]];
  const nested: string[] = [];
  let word: string | null = null;
  const end = () => {
    if (word !== null) parts.at(-1)!.push(word);
    word = null;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\") {
      if (command[i + 1] !== "\n") word = (word ?? "") + (command[i + 1] ?? "");
      i++;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      let text = "";
      while (j < command.length && command[j] !== c) {
        if (c === '"' && command[j] === "\\" && /["\\$`]/.test(command[j + 1] ?? "")) j++;
        text += command[j++];
      }
      if (c === '"') nested.push(...text.split(/\$\(|`|<\(/).slice(1));
      word = (word ?? "") + text;
      i = j;
    } else if (c === "#" && word === null) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
    } else if (/[;|&\n()`]/.test(c)) {
      end();
      parts.push([]);
    } else if (/\s/.test(c) || c === "<" || c === ">") end();
    else word = (word ?? "") + c;
  }
  end();
  return { parts: parts.filter((p) => p.length), nested };
}

const programOf = (w: string) => w.split("/").pop()!;
const isNetwork = (p: string) => NETWORK.has(p) || p.startsWith("impacket-");

/**
 * Находит узлы в команде до её запуска. Это проверка текста, а не песочница:
 * скрипт, который сам выбирает адрес, она не увидит.
 */
export function checkCommand(command: string, e: Engagement, now = new Date(), depth = 0): Verdict {
  if (depth > 5) return { ok: false, kind: "unknown", reason: "слишком много вложенных команд" };
  // Текст, который cat или tee записывает в файл, не выполняется.
  const text = command.replace(/^([ \t]*(?:sudo (?:-n )?)?(?:cat|tee)\b[^\n|;&]*)<<-?[ \t]*(['"]?)(\w+)\2([^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/gm, "$1$4");
  for (const m of text.matchAll(/\/dev\/(?:tcp|udp)\/([^/\s]+)/g)) {
    if (/[$`]/.test(m[1]!)) return { ok: false, kind: "unknown", reason: "не видно узла в /dev/tcp" };
    const v = checkHost(m[1]!, e, now);
    if (!v.ok) return v;
  }
  const { parts, nested } = splitCommand(text);
  for (const n of nested) {
    const v = checkCommand(n, e, now, depth + 1);
    if (!v.ok) return v;
  }
  for (const words of parts) {
    const v = checkPart(words, e, now, depth);
    if (!v.ok) return v;
  }
  return { ok: true };
}

function checkPart(words: string[], e: Engagement, now: Date, depth: number): Verdict {
  let i = 0;
  let wrapped = false;
  while (i < words.length) {
    const w = words[i]!;
    if (SHELLS.has(programOf(w))) {
      // bash -c "команда" и eval "команда": проверяем саму команду.
      if (programOf(w) === "eval") return checkCommand(words.slice(i + 1).join(" "), e, now, depth + 1);
      for (const inner of words.slice(i + 1).filter((x) => /\s/.test(x))) {
        const v = checkCommand(inner, e, now, depth + 1);
        if (!v.ok) return v;
      }
      wrapped = true;
    } else if (WRAPPERS.has(programOf(w))) wrapped = true;
    else if (!(/^[A-Za-z_]\w*=/.test(w) || /^[{}!]$/.test(w) || (wrapped && /^(-|\d+(\.\d+)?[smhd]?$)/.test(w)))) break;
    i++;
  }
  // У обёртки могут быть свои значения ключей: sudo -u kali nmap ..., find -exec nmap ...
  const start = programOf(words[i] ?? "");
  if (!isNetwork(start) && (wrapped || start === "find")) {
    const j = words.findIndex((w, k) => k >= i && isNetwork(programOf(w)));
    if (j >= 0 && !(LOCAL.has(start) && start !== "find")) i = j;
  }
  if (i >= words.length) return { ok: true };
  const program = programOf(words[i]!);
  if (LOCAL.has(program)) return { ok: true };
  const network = isNetwork(program);
  const skip = new Set(NOT_TARGET[program]);
  const all = words.slice(i + 1);
  const args = all.filter((a, k) => !(k > 0 && skip.has(all[k - 1]!)));

  // nmap --exclude снимает исключённые узлы с проверки диапазона.
  let scope = e;
  if (program === "nmap" || program === "masscan") {
    const k = all.findIndex((a) => a === "--exclude" || a.startsWith("--exclude="));
    if (k >= 0) {
      const skipped = (all[k]!.includes("=") ? all[k]!.slice(10) : (all[k + 1] ?? "")).split(",");
      scope = { ...e, exclude: e.exclude.filter((x) => !skipped.some((r) => covers(r, normalizeHost(x)))) };
      if (all[k]!.includes("=")) args.splice(args.indexOf(all[k]!), 1);
    }
  }
  const known = new Set([...e.targets, ...e.exclude, ...e.resources].map(normalizeHost));
  let found = 0;
  for (const a of args) {
    // 10.0.0.5,13 и 10.0.*.1: nmap понимает такую запись, а мы нет.
    if (network && /^\d[\d.,*\/-]*$/.test(a) && a.includes(".") && !ipRange(a)) return { ok: false, kind: "unknown", reason: `не разобрал адрес ${a}. Запиши сеть как 10.0.0.0/24 или перечисли узлы через пробел` };
    for (const h of hostsIn(a, network, known)) {
      const v = checkHost(h, scope, now);
      if (!v.ok) return v;
      found++;
    }
  }
  if (!network) return { ok: true };
  if (all.length && all.every((a) => /^(-h|--?help|-V|--?version|-hh)$/.test(a))) return { ok: true };
  const fromFile = all.some((a) => LIST_FILE[program]?.some((f) => a === f || (f.length > 2 && a.startsWith(f))));
  if (fromFile || args.some((a) => /[$`]/.test(a)) || !found) return { ok: false, kind: "unknown", reason: `не видно, к какому узлу обращается ${program}. Укажи цели прямо в команде` };
  return { ok: true };
}

function hostsIn(arg: string, network: boolean, known: Set<string>): string[] {
  const urls = [...arg.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s,<>'"]+/gi)].map((m) => normalizeHost(m[0]));
  if (urls.length) return urls;
  const ips = [...arg.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2}|-\d{1,3}(?:\.\d{1,3}){0,3})?(?![\w.]*\w)/g)].map((m) => m[0]).filter((s) => ipRange(s));
  if (ips.length) return ips;
  const v6 = /^\[?([0-9a-f:]*:[0-9a-f:]*:[0-9a-f:.]*)\]?(?::\d+)?$/i.exec(arg);
  if (v6 && isIPv6(v6[1]!)) return [v6[1]!];
  if (!network || /^[-.\/~]/.test(arg) && !arg.startsWith("//")) return [];
  if (arg.includes("=")) return [];
  const host = (arg.includes("@") ? arg.split("@").pop()! : arg).replace(/^\/\//, "").replace(/[:/].*$/, "").toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || known.has(host)) return [host];
  return /^([a-z0-9_*-]+\.)+[a-z][a-z0-9-]*$/.test(host) && !FILE_EXT.test(arg) ? [host] : [];
}
