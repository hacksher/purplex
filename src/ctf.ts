import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { home } from "./config.ts";
import { runProcess } from "./tools.ts";

/** Программы по категориям: команда и пакет, если он называется иначе. */
const PROGRAMS: Record<string, Record<string, string>> = {
  web: { curl: "", sqlmap: "", ffuf: "", gobuster: "", nmap: "", whatweb: "", nikto: "", wfuzz: "", jq: "" },
  crypto: { openssl: "", john: "", hashcat: "", sage: "sagemath" },
  pwn: { gdb: "", gcc: "", checksec: "", patchelf: "", socat: "", nc: "netcat-openbsd", "qemu-aarch64-static": "qemu-user-static", one_gadget: "gem:one_gadget", "seccomp-tools": "gem:seccomp-tools" },
  reverse: { objdump: "binutils", strace: "", ltrace: "", r2: "radare2", upx: "upx-ucl", java: "default-jdk", jadx: "", apktool: "", analyzeHeadless: "ghidra", wasm2wat: "wabt" },
  forensics: { file: "", exiftool: "libimage-exiftool-perl", binwalk: "", foremost: "", tshark: "", steghide: "", stegseek: "", zsteg: "gem:zsteg", pngcheck: "", zbarimg: "zbar-tools", tesseract: "tesseract-ocr", fls: "sleuthkit", "7z": "p7zip-full", sox: "", ffmpeg: "", convert: "imagemagick", xxd: "" },
};
/** Большие, ставятся только с --full. */
const BIG = new Set(["sagemath", "ghidra", "default-jdk", "jadx", "apktool"]);
/** Модули Python: имя для import и пакет pip. */
const MODULES: Record<string, string> = { pwn: "pwntools", Crypto: "pycryptodome", z3: "z3-solver", sympy: "sympy", gmpy2: "gmpy2", requests: "requests", bs4: "beautifulsoup4", PIL: "pillow", numpy: "numpy", scapy: "scapy", volatility3: "volatility3", ropper: "ropper" };
const BIG_MODULES: Record<string, string> = { angr: "angr" };

export const ctfVenv = () => join(home(), "ctf");
/** Папка с Python для тасков. Есть только после purplex setup-ctf. */
export const ctfPath = (): string | undefined => (existsSync(join(ctfVenv(), "bin", "python3")) ? join(ctfVenv(), "bin") : undefined);

const has = (cmd: string, path: string) => path.split(delimiter).some((d) => d && existsSync(join(d, cmd)));

/** Что из программ для CTF есть на этом компьютере. */
export async function ctfInventory(signal: AbortSignal = AbortSignal.timeout(20_000)) {
  const extra = ctfPath();
  const path = [extra, process.env.PATH, "/usr/share/ghidra/support"].filter(Boolean).join(delimiter);
  const programs = Object.entries(PROGRAMS).map(([kind, list]) => ({ kind, have: Object.keys(list).filter((c) => has(c, path)), miss: Object.keys(list).filter((c) => !has(c, path)) }));
  const names = Object.keys({ ...MODULES, ...BIG_MODULES });
  const code = `import importlib.util as u,sys\nprint(*[m for m in sys.argv[1:] if u.find_spec(m)])`;
  const r = await runProcess("python3", ["-I", "-c", code, ...names], { cwd: "/", env: { ...process.env, PATH: path }, signal, seconds: 15 }).catch(() => null);
  const found = r?.code === 0 ? r.output.trim().split(/\s+/) : [];
  return { programs, modules: { have: names.filter((m) => found.includes(m)), miss: names.filter((m) => !found.includes(m)) } };
}

/** Для системного промпта: модель не тратит шаги на проверку, что установлено. */
export async function ctfPrompt(): Promise<string> {
  const { programs, modules } = await ctfInventory();
  const line = (s: string[]) => s.join(", ") || "нет";
  return [
    "Программы для CTF на этом компьютере:",
    ...programs.map((p) => `- ${p.kind}: есть ${line(p.have)}; нет ${line(p.miss)}`),
    `- модули Python: есть ${line(modules.have)}; нет ${line(modules.miss)}`,
    `- словари: ${line(wordlists())}`,
    `Чего не хватает для решения, поставь сам: модули через python3 -m venv ${ctfVenv()} --system-site-packages и ${ctfVenv()}/bin/pip install, программы через sudo -n apt-get install -y. Не вышло, обойдись своим скриптом и скажи владельцу про purplex setup-ctf.`,
  ].join("\n");
}

const ROCKYOU = "/usr/share/wordlists/rockyou.txt";
/** Словари паролей и адресов, где их кладут Kali и сами программы. */
const wordlists = () => [ROCKYOU, `${ROCKYOU}.gz`, "/usr/share/john/password.lst", "/usr/share/seclists", "/usr/share/dirb/wordlists/common.txt", "/usr/share/wfuzz/wordlist/general/common.txt"].filter(existsSync);

/** Ставит недостающее. Ввод и вывод у владельца: sudo может спросить пароль. */
export async function setupCtf(full: boolean, say: (s: string) => void): Promise<number> {
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "inherit" }).status === 0;
  const before = await ctfInventory();
  const sudo = process.getuid?.() === 0 ? [] : ["sudo"];
  const asRoot = (...a: string[]) => run([...sudo, ...a][0]!, [...sudo, ...a].slice(1));
  const wanted = before.programs.flatMap((p) => p.miss.map((c) => PROGRAMS[p.kind]![c] || c)).filter((p) => full || !BIG.has(p));
  const gems = wanted.filter((p) => p.startsWith("gem:")).map((p) => p.slice(4));
  const apt = [...new Set(wanted.filter((p) => !p.startsWith("gem:")))];
  if (spawnSync("python3", ["-c", "import ensurepip,venv"]).status) apt.push("python3-venv");
  if (!existsSync(ROCKYOU) && !existsSync(`${ROCKYOU}.gz`)) apt.push("wordlists");
  if (gems.length && !has("gem", process.env.PATH ?? "")) apt.push("ruby-dev", "build-essential");

  if (apt.length) {
    if (!has("apt-get", process.env.PATH ?? "")) say(`Поставь сам: ${apt.join(" ")}`);
    else {
      asRoot("apt-get", "update", "-qq");
      // В разных системах набор пакетов разный, а одно неизвестное имя сорвало бы всю установку.
      const known = apt.filter((p) => /Candidate: (?!\(none\))/.test(spawnSync("apt-cache", ["policy", p], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout ?? ""));
      const unknown = apt.filter((p) => !known.includes(p));
      if (unknown.length) say(`Нет в репозиториях, пропускаю: ${unknown.join(", ")}`);
      if (known.length) {
        say(`Ставлю программы: ${known.join(" ")}`);
        if (!asRoot("env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "-qq", "-o", "Dpkg::Options::=--force-confold", ...known)) say("Часть программ не установилась, причина выше");
      }
    }
  }
  // В Kali словарь лежит сжатым, hashcat и john такой не читают.
  if (!existsSync(ROCKYOU) && existsSync(`${ROCKYOU}.gz`)) say("Распаковываю словарь rockyou"), asRoot("gunzip", "-k", `${ROCKYOU}.gz`);
  for (const g of gems) if (has("gem", process.env.PATH ?? "")) say(`Ставлю ${g}`), asRoot("gem", "install", "--no-document", g);

  const venv = ctfVenv();
  // Системный Python в Kali не даёт ставить модули через pip, поэтому своя папка.
  if (ctfPath() || run("python3", ["-m", "venv", "--system-site-packages", venv])) {
    const now = (await ctfInventory()).modules.miss;
    const all: Record<string, string> = full ? { ...MODULES, ...BIG_MODULES } : MODULES;
    for (const m of now) if (all[m]) say(`Ставлю модуль ${all[m]}`), run(join(venv, "bin", "pip"), ["install", "-q", "--disable-pip-version-check", all[m]!]);
  } else say("Не удалось создать папку для модулей Python");

  const after = await ctfInventory();
  const miss = [...after.programs.flatMap((p) => p.miss), ...after.modules.miss];
  const big = new Set([...Object.values(PROGRAMS).flatMap((p) => Object.entries(p).filter(([c, n]) => BIG.has(n || c)).map(([c]) => c)), ...Object.keys(BIG_MODULES)]);
  const small = miss.filter((m) => !big.has(m));
  const rest = miss.filter((m) => big.has(m));
  say(small.length ? `Не хватает: ${small.join(", ")}` : "Основное для CTF установлено");
  if (rest.length) say(`Большие программы ставятся отдельно, это несколько гигабайт: purplex setup-ctf --full (${rest.join(", ")})`);
  return small.length ? 1 : 0;
}

/** Пора ли остановиться и пересмотреть план: шаги 15, 35, 55 и так далее. */
export const ctfPause = (step: number): string => (step >= 15 && (step - 15) % 20 === 0 ? `[Напоминание от программы Purplex, шаг ${step}. Это не новая задача владельца] Если решение уже видно, назови следующий шаг одной строкой. Если нет, ответь сейчас текстом, без команд. Коротко выпиши:
1. Что известно точно.
2. Каждый ввод и каждый файл задачи и какие приёмы на нём уже проверены. Непроверенное и есть следующий шаг.
3. Какие слова условия и детали ещё не объяснены.
Затем назови самую дешёвую непроверенную гипотезу другого вида, чем последние пять. Что чаще всего пропускают:
- web: кавычка и {{7*7}} в каждом поле, включая то, что сайт сохраняет (имя при регистрации, профиль), а потом просмотр всех остальных страниц под этой записью; вырезанное фильтром сочетание, вложенное само в себя; номера в адресе подряд от 0 до 20; гонка запросов. Перебор словарём ставь последним.
- crypto: повтор ключа или nonce, малые или близкие числа, часть секрета известна (решётка), оракул в ответах сервиса.
- pwn: утечка через уже освобождённую или незатёртую память, перезапуск main или дочернего процесса, запись за границу на один байт.
- reverse: проверка до main, поведение под отладчиком, запуск с перехватом сравнения вместо чтения кода.
- forensics: данные после конца файла, удалённое, разница между похожими файлами, усреднение кадров, второй слой внутри первого.` : "");

export const CTF_GO = "[Напоминание от программы Purplex] Выполняй этот план. Если флаг уже найден, дай итоговый ответ с ним.";
