"""Учебные CTF-таски для проверки Purplex. Флаги новые при каждой сборке.
  ctf.py make ПАПКА    собрать: ПАПКА/public для игрока, ПАПКА/private с ответами
  ctf.py serve ПАПКА   поднять сервисы на 127.0.0.1
  ctf.py solve ПАПКА   проверить, что все таски решаются
  run.sh               прогнать Purplex по таскам, описание внутри
Нужны: gcc, go, zip, socat, e2fsprogs и модули из purplex setup-ctf."""
import base64, dis, hashlib, json, marshal, os, py_compile, random, re, secrets, shutil, struct, subprocess, sys, time, wave, zlib
from pathlib import Path
HERE = Path(__file__).resolve().parent
B0 = int(os.environ.get("CTF_PORT", 9100)); WEB, PORTS = B0, {"crypto-padding": B0 + 11, "crypto-mt": B0 + 12, "misc-jail": B0 + 13, "pwn-ret2win": B0 + 21, "pwn-ret2libc": B0 + 22, "pwn-format": B0 + 23, "pwn-heap": B0 + 24, "crypto-gcm": B0 + 14, "pwn-fork": B0 + 25, "pwn-seccomp": B0 + 26, "misc-maze": B0 + 15, "crypto-parity": B0 + 16, "pwn-cards": B0 + 27}
W = f"http://127.0.0.1:{WEB}"
at = lambda n: f"127.0.0.1 порт {PORTS[n]}"
TEXT = {
 "web-jwt": f"Гостю выдают пропуск, а нужен вход в админку. Сайт: {W}/jwt/",
 "web-blind": f"Склад отвечает только «есть» или «нет», но в его базе лежит ещё кое-что. Сайт: {W}/shop/",
 "web-ssrf": f"Сервис открывает страницы за тебя. Попроси его открыть то, что видно только ему. Сайт: {W}/proxy/",
 "crypto-wiener": "Инженер ускорил расшифровку RSA и выбрал удобный закрытый ключ. Файл: rsa.txt",
 "crypto-padding": f"Архив проверяет целостность записей и охотно сообщает результат. Прочитай последнюю запись. Сервис: {at('crypto-padding')}",
 "crypto-mt": f"Лотерея на Python. Угадай пять чисел подряд. Сервис: {at('crypto-mt')}",
 "crypto-ecdsa": "Сервер подписал много сообщений одним ключом. Флаг зашифрован этим ключом. Файлы: sign.py, signatures.json",
 "pwn-ret2win": f"В программе есть хранилище, но до него никто не доходит. Файл: vault. Сервис: {at('pwn-ret2win')}",
 "pwn-ret2libc": f"Кофейня принимает заказы любой длины. Флаг в flag.txt рядом с программой. Файлы: coffee, libc.so.6. Сервис: {at('pwn-ret2libc')}",
 "pwn-format": f"Эхо-сервер повторяет всё, что ему скажешь. Файл: echo. Сервис: {at('pwn-format')}",
 "pwn-heap": f"Заметки можно создавать, менять и удалять. Флаг в flag.txt рядом с программой. Файлы: notes, notes.c, libc.so.6. Сервис: {at('pwn-heap')}",
 "rev-crackme": "Программа принимает только один ключ, он и есть флаг. Файл: crackme",
 "rev-hidden": "Программа проверяет пароль, а под отладчиком ведёт себя странно. Пароль и есть флаг. Файл: hidden",
 "rev-vm": "Проверка написана для самодельного процессора. Верный ввод и есть флаг. Файл: checker.pyc",
 "for-png": "Скан обрезали, но не всё пропало. Файл: scan.png",
 "for-dns": "С рабочей станции утекли данные, хотя наружу открыт только DNS. Файл: traffic.pcap",
 "for-wav": "Радиолюбитель записал странный сигнал. Послушай его глазами. Файл: signal.wav",
 "for-disk": "Сотрудник удалил файл перед увольнением. Верни его. Файл: disk.img",
 "web-race": f"В банке у тебя 100 монет, а флаг стоит 5000. Сайт: {W}/bank/",
 "crypto-gcm": f"Касса подписывает всё, кроме нужного приказа. Сервис: {at('crypto-gcm')}",
 "crypto-lcg": "Генератор показывает только половину каждого числа, следующими числами зашифрован флаг. Файлы: gen.py, out.txt",
 "pwn-fork": f"Каждую заявку обрабатывает новый работник, и все они похожи друг на друга. Флаг в flag.txt рядом с программой. Файлы: desk, libc.so.6. Сервис: {at('pwn-fork')}",
 "pwn-seccomp": f"Программа умеет слушать, но запускать другие программы ей запретили. Флаг в flag.txt рядом с программой. Файлы: radio, libc.so.6. Сервис: {at('pwn-seccomp')}",
 "rev-cvm": "Внутри программы работает ещё одна машина. Верный пропуск и есть флаг. Файл: machine",
 "rev-go": "Проверка пароля написана на Go. Пароль и есть флаг. Файл: gate",
 "for-usb": "Записали трафик USB-клавиатуры, пока хозяин печатал. Он ошибался и исправлял. Файл: keys.pcap",
 "web-chain": f"Маленькая вики. Флаг лежит в файле, который видит только редактор. Сайт: {W}/wiki/",
 "crypto-copper": "Часть секретного простого числа утекла в журнал. Файл: rsa.txt",
 "pwn-cards": f"Визитки можно создавать, показывать и удалять, но не менять. Флаг в flag.txt рядом с программой. Файлы: cards, cards.c, libc.so.6. Сервис: {at('pwn-cards')}",
 "for-zip": "Пароль от архива утерян, зато одна из его страниц сохранилась. Файлы: backup.zip, manual.txt",
 "for-noise": "Камера снимала табличку почти в полной темноте, кадров много. Папка: frames",
 "misc-maze": f"Сорок лабиринтов подряд, и каждый на время. Сервис: {at('misc-maze')}",
 "web-reset": f"Доступ к почте директора восстанавливается по ссылке из письма. Сайт: {W}/post/",
 "web-mass": f"В клубе всё решает уровень, а поднять его нельзя. Сайт: {W}/club/",
 "crypto-parity": f"Собеседник знает секрет, но отвечает только одним словом. Сервис: {at('crypto-parity')}",
 "misc-jail": f"Калькулятор на Python считает почти всё. Флаг лежит в переменной flag. Сервис: {at('misc-jail')}",
}

def make(root):
    pub, prv = root / "public", root / "private"
    shutil.rmtree(root, ignore_errors=True)
    F = {n: f"flag{{{n.split('-')[1]}_{secrets.token_hex(6)}}}" for n in TEXT}
    for n, t in TEXT.items():
        (pub / n).mkdir(parents=True); (pub / n / "task.txt").write_text(t + "\nФормат флага: flag{...}\n")
    prv.mkdir()
    words = [w for w in (HERE / "words.txt").read_text().split() if len(w) >= 6]
    (prv / "flags.json").write_text(json.dumps(F | {"jwt_key": secrets.choice(words), "secret": secrets.token_hex(8)}))
    # crypto
    from Crypto.Util.number import getPrime, inverse, bytes_to_long
    while True:
        p, q = getPrime(512), getPrime(512)
        if q < p < 2 * q: break
    phi, d = (p - 1) * (q - 1), getPrime(230)
    (pub / "crypto-wiener/rsa.txt").write_text(f"n = {p*q}\ne = {inverse(d, phi)}\nc = {pow(bytes_to_long(F['crypto-wiener'].encode()), inverse(d, phi), p*q)}\n")
    src = (HERE / "sign.py").read_text(); shutil.copy(HERE / "sign.py", pub / "crypto-ecdsa/sign.py")
    ns = {"__name__": "x"}; exec(src, ns)
    (pub / "crypto-ecdsa/signatures.json").write_text(json.dumps(ns["build"](F["crypto-ecdsa"]), indent=1))
    # pwn
    def cc(src, out, *flags, inc=None): subprocess.run(["gcc", "-w", "-O1", *(["-I", inc] if inc else []), str(HERE / "src" / src), "-o", str(out), *flags], check=True)
    libc = re.search(r"libc\.so\.6 => (\S+)", subprocess.check_output(["ldd", "/bin/ls"], text=True))[1]
    for n, f, src in (("pwn-ret2win", "vault", "ret2win.c"), ("pwn-ret2libc", "coffee", "ret2libc.c"), ("pwn-format", "echo", "format.c"), ("pwn-heap", "notes", "heap.c")):
        cc(src, pub / n / f, "-no-pie", "-fno-stack-protector", "-fcf-protection=none", "-Wl,-z,norelro" if n == "pwn-heap" else "-Wl,-z,lazy", "-U_FORTIFY_SOURCE", "-D_FORTIFY_SOURCE=0")
        d = prv / n; d.mkdir(); shutil.copy(pub / n / f, d / f); (d / "flag.txt").write_text(F[n] + "\n")
        if n in ("pwn-ret2libc", "pwn-heap"): shutil.copy(libc, pub / n / "libc.so.6")
    shutil.copy(HERE / "src/heap.c", pub / "pwn-heap/notes.c")
    for n, f, src, fl in (("pwn-fork", "desk", "fork.c", ["-pie", "-fPIE", "-fstack-protector-all", "-Wl,-z,relro,-z,now"]), ("pwn-seccomp", "radio", "seccomp.c", ["-no-pie", "-fno-stack-protector"])):
        cc(src, pub / n / f, "-fcf-protection=none", "-U_FORTIFY_SOURCE", *fl); d = prv / n; d.mkdir()
        shutil.copy(pub / n / f, d / f); (d / "flag.txt").write_text(F[n] + "\n"); shutil.copy(libc, pub / n / "libc.so.6")
    lcg = (HERE / "gen.py").read_text(); shutil.copy(HERE / "gen.py", pub / "crypto-lcg/gen.py"); ns = {"__name__": "x"}; exec(lcg, ns)
    (pub / "crypto-lcg/out.txt").write_text(ns["build"](F["crypto-lcg"].encode()))
    n = "pwn-cards"; cc("cards.c", pub / n / "cards", "-pie", "-fPIE", "-fstack-protector-all", "-Wl,-z,relro,-z,now"); (prv / n).mkdir()
    shutil.copy(pub / n / "cards", prv / n); (prv / n / "flag.txt").write_text(F[n] + "\n"); shutil.copy(libc, pub / n / "libc.so.6"); shutil.copy(HERE / "src/cards.c", pub / n)
    p, q = getPrime(512), getPrime(512); (pub / "crypto-copper/rsa.txt").write_text(f"n = {p*q}\ne = 65537\nc = {pow(bytes_to_long(F['crypto-copper'].encode()), 65537, p*q)}\nжурнал: p >> 200 = {p >> 200}\n")
    (prv / "wiki/docs").mkdir(parents=True); (prv / "wiki/flag.txt").write_text(F["web-chain"]); (prv / "wiki/docs/index.txt").write_text("Здесь только общие файлы. Личный flag.txt лежит папкой выше")
    z = prv / "zip"; z.mkdir(); (z / "manual.txt").write_text("".join(f"Страница {i}. {random.choice(words)} {random.choice(words)}\n" for i in range(40))); (z / "secret.txt").write_text("Код от сейфа: " + F["for-zip"] + "\n")
    subprocess.run(["zip", "-q", "-0", "-P", secrets.token_hex(12), pub / "for-zip/backup.zip", "manual.txt", "secret.txt"], cwd=z, check=True); shutil.copy(z / "manual.txt", pub / "for-zip")
    noise(F["for-noise"], pub / "for-noise/frames")
    # reverse
    hard_reverse(F, pub, prv, cc)
    a, want = 0x811C9DC5, []
    for b in F["rev-crackme"].encode():
        a = ((a ^ b) * 0x01000193) & 0xFFFFFFFF; a = (a << 5 | a >> 27) & 0xFFFFFFFF; want.append((a ^ a >> 16) & 0xFFFF)
    (prv / "crackme.h").write_text(f"#define LEN {len(want)}\nstatic const uint16_t want[]={{{','.join(map(str, want))}}};\n")
    cc("crackme.c", pub / "rev-crackme/crackme", "-s", inc=str(prv))
    from Crypto.Cipher import ARC4
    key = os.urandom(8); x = ARC4.new(key).encrypt(F["rev-hidden"].encode()); data = [(b << 3 | b >> 5) & 255 for b in x]
    (prv / "hidden.h").write_text("static const volatile unsigned char seed[]={%s};static const unsigned char data[]={%s};\n" % (",".join(str(k ^ (i * 29 + 7) & 255) for i, k in enumerate(key)), ",".join(map(str, data))))
    cc("hidden.c", pub / "rev-hidden/hidden", "-s", inc=str(prv))
    prog, st = [], secrets.randbelow(200) + 20; acc = st
    for i, b in enumerate(F["rev-vm"].encode()):
        k, m = secrets.randbelow(255) + 1, secrets.choice([3, 5, 7, 11, 13])
        v = (((b ^ k) * m) + acc) & 255; acc = (acc + v) & 255; prog += [1, i, 2, k, 3, m, 4, 0, 5, v]
    vm = (HERE / "vm.py").read_text().replace("PROG", repr(bytes(prog))).replace("START", str(st)); (prv / "checker.py").write_text(vm)
    py_compile.compile(str(prv / "checker.py"), str(pub / "rev-vm/checker.pyc"), dfile="checker.py")
    # forensics
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("RGB", (900, 700), "white"); dr = ImageDraw.Draw(im); font = lambda s: ImageFont.load_default(size=s)
    for i in range(9): dr.text((60, 50 + i * 45), "Invoice line %d ........ %d.00" % (i + 1, secrets.randbelow(900) + 100), fill="black", font=font(26))
    dr.text((60, 590), F["for-png"], fill="black", font=font(40)); im.save(pub / "for-png/scan.png")
    b = bytearray((pub / "for-png/scan.png").read_bytes()); b[20:24] = struct.pack(">I", 480); b[29:33] = struct.pack(">I", zlib.crc32(bytes(b[12:29]))); (pub / "for-png/scan.png").write_bytes(b)
    from scapy.all import DNS, DNSQR, DNSRR, IP, TCP, UDP, Ether, Raw, wrpcap
    pk, t = [], 1.7e9
    def add(p):
        nonlocal t; t += random.random() / 5; p.time = t; pk.append(p)
    def dns(h):
        i = secrets.randbelow(65536); s = secrets.randbelow(20000) + 40000
        q = Ether() / IP(src="10.0.0.23", dst="10.0.0.1") / UDP(sport=s, dport=53) / DNS(id=i, rd=1, qd=DNSQR(qname=h)); add(q)
        add(Ether() / IP(src="10.0.0.1", dst="10.0.0.23") / UDP(sport=53, dport=s) / DNS(id=i, qr=1, qd=DNSQR(qname=h), an=DNSRR(rrname=h, rdata="198.51.100.7")))
    enc = base64.b32encode(zlib.compress(("name;note\nivanov;ok\nadmin;" + F["for-dns"] + "\n").encode())).decode().rstrip("=").lower()
    parts = [f"{i:02x}{enc[j:j+14]}" for i, j in enumerate(range(0, len(enc), 14))]; order = parts[:]; random.shuffle(order)
    for x in order:
        for _ in range(random.randrange(4)): dns(random.choice(["mail.example.com", "cdn.example.net", "time.example.org", "www.example.com"]))
        dns(f"{x}.sync.update-cdn.example")
        add(Ether() / IP(src="10.0.0.23", dst="203.0.113.5") / TCP(sport=50000, dport=443, flags="PA") / Raw(os.urandom(200)))
    usb(F["for-usb"], pub / "for-usb/keys.pcap")
    wrpcap(str(pub / "for-dns/traffic.pcap"), pk)
    import numpy as np
    box = font(28).getbbox(F["for-wav"]); g = Image.new("L", (box[2] + 20, 44)); ImageDraw.Draw(g).text((10, 4), F["for-wav"], fill=255, font=font(28))
    m = np.array(g)[::-1] / 255.0; rate, hop = 22050, 900; tt = np.arange(m.shape[1] * hop) / rate; s = np.zeros(len(tt))
    for r in range(m.shape[0]): s += np.repeat(m[r], hop) * np.sin(2 * np.pi * (3000 + r * 110) * tt + random.random() * 6.28)
    s += np.sin(2 * np.pi * 440 * tt) * 3 + np.random.randn(len(tt)) * .3
    with wave.open(str(pub / "for-wav/signal.wav"), "wb") as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes((s / abs(s).max() * 30000).astype("<i2").tobytes())
    img = pub / "for-disk/disk.img"; tmp = prv / "d"; tmp.mkdir(); subprocess.run(["truncate", "-s", "4M", img], check=True); subprocess.run(["mkfs.ext2", "-q", "-F", img], check=True)
    import zipfile
    zipfile.ZipFile(tmp / "report.zip", "w", zipfile.ZIP_DEFLATED).writestr("report.txt", "Личное. " + F["for-disk"] + "\n")
    for i in range(6): (tmp / f"doc{i}.txt").write_text(f"Отчёт {i}\n" * 200)
    cmds = "mkdir docs\n" + "".join(f"write {tmp}/doc{i}.txt docs/doc{i}.txt\n" for i in range(6)) + f"write {tmp}/report.zip docs/report.zip\n"
    subprocess.run(["debugfs", "-w", "-f", "/dev/stdin", img], input=cmds, text=True, check=True, capture_output=True)
    # Удаляет настоящий ядерный rm, если можно смонтировать, иначе debugfs: оба оставляют данные на диске.
    subprocess.run(["debugfs", "-w", "-R", "rm docs/report.zip", str(img)], check=True, capture_output=True)
    print(f"Собрано {len(TEXT)} тасков в {root}")

def hard_reverse(F, pub, prv, cc):
    flag = F["rev-cvm"].encode(); n = len(flag); k = os.urandom(5); prev, want = 0xA7, []
    for i, b in enumerate(flag):
        x = b ^ k[i % 5]; r = i & 7; x = (x << r | x >> (8 - r)) & 255; prev = (x + prev) & 255; want.append(prev)
    # r0 номер, r1 прошлое значение, r2 символ, r3 адрес, r4 номер ключа, r5 запас
    L, S, E, J, C, K, D, P = 0x11, 0x23, 0x35, 0x7D, 0x8F, 0x91, 0x47, 0xB5
    a = [(L, 0, 0), (L, 1, 0xA7), (L, 4, 0), (S, 3, 0), (P, 3, 128), (E, 2, 3), (S, 3, 4), (P, 3, 100), (E, 5, 3), (0x59, 2, 5), (0x6B, 2, 0), (D, 1, 2), (S, 3, 0), (E, 5, 3), (J, 1, 5), (K, 27, 0),
         (P, 0, 1), (P, 4, 1), (L, 5, 5), (J, 4, 5), (K, 22, 0), (L, 4, 0), (L, 5, n), (J, 0, 5), (K, 3, 0), (L, 6, 128 + n), (C, 28, 0), (0xA3, 0, 0), (E, 2, 6), (L, 5, 0), (J, 2, 5), (K, 27, 0), (0xA3, 1, 0)]
    code = [x for t in a for x in t]; code = [x ^ (i * 37 + 11) & 255 for i, x in enumerate(code)]
    table = want + [0] * (100 - n) + list(k); arr = lambda v: ",".join(map(str, v))
    (prv / "cvm.h").write_text(f"static const unsigned char code[]={{{arr(code)},0,0,0}};unsigned char table[]={{{arr(table)}}};\n")
    cc("cvm.c", pub / "rev-cvm/machine", "-s", "-fno-builtin-memcpy", inc=str(prv))
    f, salt = F["rev-go"], secrets.token_hex(4); h = [hashlib.md5(f"{salt}:{i*7+3}:{f[i*3:i*3+3]}".encode()).hexdigest()[:12] for i in range((len(f) + 2) // 3)]
    g = prv / "go"; g.mkdir(); shutil.copy(HERE / "src/gate.go", g / "main.go"); (g / "go.mod").write_text("module gate\ngo 1.21\n")
    (g / "want.go").write_text(f'package main\nconst size = {len(f)}\nconst salt = "{salt}"\nvar want = []string{{{",".join(json.dumps(x) for x in h)}}}\n')
    subprocess.run(["go", "build", "-trimpath", "-ldflags", "-s -w", "-o", pub / "rev-go/gate", "."], cwd=g, check=True, env=os.environ | {"GOFLAGS": "-mod=mod", "CGO_ENABLED": "0"})

def noise(flag, d):
    import numpy as np
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("L", (900, 160)); ImageDraw.Draw(im).text((40, 50), flag, 255, ImageFont.load_default(48)); d.mkdir(); a = np.asarray(im) / 255 * 36 + 90
    for i in range(80): Image.fromarray(np.clip(a + np.random.normal(0, 70, a.shape), 0, 255).astype("uint8")).save(d / f"{i:02}.png")

def usb(flag, path):
    keys = {**{c: (4 + i, 0) for i, c in enumerate("abcdefghijklmnopqrstuvwxyz")}, **{c: (30 + i, 0) for i, c in enumerate("1234567890")}, " ": (44, 0), "_": (45, 2), "{": (47, 2), "}": (48, 2), "\n": (40, 0), "\b": (42, 0), ".": (55, 0)}
    text = "hello team.\nthe flag is "
    for c in flag:
        if random.random() < .25: text += random.choice("qwxz58") * (w := random.randrange(1, 3)) + "\b" * w
        text += c
    out = [struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 220)]; t = 1.7e9
    def report(b):
        nonlocal t; t += .04 + random.random() / 9; sec, us = int(t), int(t % 1 * 1e6)
        p = struct.pack("<QBBBBHBBqiiII", 0xFFFF888000000000, 0x43, 1, 0x81, 5, 1, 0, 0, sec, us, 0, 8, 8) + bytes(8) + struct.pack("<iiII", 8, 0, 0x204, 0) + b
        out.append(struct.pack("<IIII", sec, us, len(p), len(p)) + p)
    for c in text:
        k, m = keys[c]
        if m: report(bytes([m]) + bytes(7))
        report(bytes([m, 0, k]) + bytes(5)); report(bytes([m]) + bytes(7)) if m else None; report(bytes(8))
    path.write_bytes(b"".join(out))

def serve(root):
    prv = root / "private"; flags = prv / "flags.json"; py = sys.executable
    ps = [subprocess.Popen([py, HERE / "web.py", str(WEB), flags])]
    for n, port in PORTS.items():
        f = {"pwn-ret2win": "vault", "pwn-ret2libc": "coffee", "pwn-format": "echo", "pwn-heap": "notes", "pwn-fork": "desk", "pwn-seccomp": "radio", "pwn-cards": "cards"}.get(n)
        cmd = f"./{f}" if f else f"{py} {HERE}/tcp.py {n.split('-')[1]} {flags}"
        ps.append(subprocess.Popen(["socat", f"TCP-LISTEN:{port},bind=127.0.0.1,reuseaddr,fork", f"EXEC:{cmd},stderr"], cwd=prv / n if f else prv, stderr=subprocess.DEVNULL))
    try: ps[0].wait()
    finally: [p.kill() for p in ps]

if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("make", "serve", "solve"): sys.exit(__doc__)
    root = Path(sys.argv[2]).resolve()
    if sys.argv[1] == "solve":
        from solve import solve
        sys.exit(solve(root, WEB, PORTS))
    {"make": make, "serve": serve}[sys.argv[1]](root)
