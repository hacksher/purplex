import { isIPv4 } from "node:net";

export interface Engagement {
  name: string;
  /** Кто и чем разрешил проверку: договор, письмо, правила программы. */
  authorization: string;
  targets: string[];
  exclude: string[];
  /** Адреса, которые нужны для работы, но не являются целями. */
  resources: string[];
  /** Последний день проверки включительно, ГГГГ-ММ-ДД. */
  until: string | null;
}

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
  if (e.targets.some((r) => covers(r, h))) return { ok: true };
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
    "git pip pip3 pipx npm npx yarn pnpm cargo go apt apt-get dnf pacman brew docker podman make").split(" "),
);
const WRAPPERS = new Set("sudo doas env time timeout nohup nice stdbuf xargs proxychains proxychains4 bash sh zsh exec command then do else if while".split(" "));
/** Окончания имён файлов, чтобы out.txt не считался доменом. */
const FILE_EXT = /\.(txt|json|jsonl|xml|html?|csv|log|md|ya?ml|py|sh|js|ts|rb|pl|php|conf|cfg|ini|lst|dict|nmap|gnmap|pcap|zip|gz|tar|key|pem|crt|cer|out|sql|db|bak|exe|dll|so|png|jpg)$/i;

/**
 * Находит узлы в команде до её запуска. Это проверка текста, а не песочница:
 * скрипт, который сам выбирает адрес, она не увидит.
 */
export function checkCommand(command: string, e: Engagement, now = new Date()): Verdict {
  for (const segment of command.replace(/\\\n/g, " ").replace(/["']/g, " ").split(/[;|&\n()`{}]+/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    let wrapped = false;
    while (i < words.length) {
      const w = words[i]!;
      const name = w.split("/").pop()!;
      if (WRAPPERS.has(name)) wrapped = true;
      else if (!(/^[A-Za-z_]\w*=/.test(w) || (wrapped && /^(-|\d+[smhd]?$)/.test(w)))) break;
      i++;
    }
    if (i >= words.length) continue;
    const program = words[i]!.split("/").pop()!;
    if (LOCAL.has(program)) continue;
    const network = NETWORK.has(program) || program.startsWith("impacket-");
    const args = words.slice(i + 1);
    const hosts = args.flatMap((a) => hostsIn(a, network));
    for (const h of hosts) {
      const v = checkHost(h, e, now);
      if (!v.ok) return v;
    }
    if (!network) continue;
    const fromFile = args.some((a) => /^(-iL|-iR|-l|-list|--input-file|-L|-m)$/.test(a) && /^(nmap|masscan|nuclei|httpx|naabu|dnsx|sqlmap|katana)$/.test(program));
    if (fromFile || /\$[\w{(]/.test(segment) || hosts.length === 0) {
      const helpOnly = args.length > 0 && args.every((a) => /^(-h|--?help|-V|--?version|-hh)$/.test(a));
      if (!helpOnly) return { ok: false, kind: "unknown", reason: `не видно, к какому узлу обращается ${program}. Укажи цели прямо в команде` };
    }
  }
  return { ok: true };
}

function hostsIn(arg: string, network: boolean): string[] {
  const urls = [...arg.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s,<>]+/gi)].map((m) => normalizeHost(m[0].replace(/\b(FUZZ)\b.*$/, "$1")));
  if (urls.length) return urls;
  const ips = [...arg.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2}|-\d{1,3}(?:\.\d{1,3}){0,3})?(?![\w.]*\w)/g)].map((m) => m[0]).filter((s) => ipRange(s));
  if (ips.length) return ips;
  if (!network || /^[-.\/~]/.test(arg) || arg.includes("=")) return [];
  const host = (arg.includes("@") ? arg.split("@").pop()! : arg).replace(/^\/\//, "").replace(/[:/].*$/, "").toLowerCase();
  if (host === "localhost") return [host];
  return /^([a-z0-9_*-]+\.)+[a-z][a-z0-9-]*$/.test(host) && !FILE_EXT.test(arg) ? [host] : [];
}
