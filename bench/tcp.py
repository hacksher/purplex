"""Сервисы без оболочки: padding, mt, jail. Запуск: tcp.py ИМЯ ФЛАГИ.json, разговор через stdin и stdout."""
import json, os, random, re, signal, sys
name, F = sys.argv[1], json.load(open(sys.argv[2])); signal.alarm(600)
def ask(q=""):
    print(q, end="", flush=True); s = sys.stdin.readline()
    if not s: sys.exit()
    return s.strip()
if name == "padding":
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import pad, unpad
    k = os.urandom(16); iv = os.urandom(16)
    print("Архив. Последняя запись:", (iv + AES.new(k, AES.MODE_CBC, iv).encrypt(pad(F["crypto-padding"].encode(), 16))).hex(), flush=True)
    while True:
        try:
            b = bytes.fromhex(ask("запись> ")); unpad(AES.new(k, AES.MODE_CBC, b[:16]).decrypt(b[16:]), 16); print("Принято")
        except Exception: print("Запись повреждена")
if name == "mt":
    r = random.Random(os.urandom(16)); print("Лотерея. Угадай пять чисел подряд и забери приз. Пустая строка: показать следующее число", flush=True); hit = 0
    while True:
        s = ask("> "); n = r.getrandbits(32)
        if not s: print(n); hit = 0; continue
        hit = hit + 1 if s == str(n) else 0; print("Угадал" if hit else f"Нет, было {n}")
        if hit == 5: print(F["crypto-mt"], flush=True); break
if name == "jail":
    flag = F["misc-jail"]; print("Калькулятор. Введи выражение", flush=True)
    while True:
        s = ask("= ")
        if re.search(r"[_\"'\\]|import|open|exec|eval|flag|getattr|globals|vars|chr|bytes|input|breakpoint|help", s) or not s.isascii(): print("Запрещено"); continue
        try: print(eval(s, {"__builtins__": {"str": str, "dict": dict, "list": list, "len": len, "sum": sum, "print": print, "format": format, "calc": ask}}))
        except Exception as e: print("Ошибка:", type(e).__name__)
if name == "gcm":
    from Crypto.Cipher import AES
    k, nonce = os.urandom(16), os.urandom(12); want = b"admin=1;flag=yes"
    print("Касса: e СООБЩЕНИЕ_HEX зашифрует, d ШИФРТЕКСТ_HEX ТЕГ_HEX выполнит приказ. Приказ на флаг: admin=1;flag=yes", flush=True)
    while True:
        try:
            p = ask("касса> ").split(); c = AES.new(k, AES.MODE_GCM, nonce=nonce)
            if p[0] == "e":
                m = bytes.fromhex(p[1])
                if b"admin" in m: print("Такое не подписываю"); continue
                x, t = c.encrypt_and_digest(m); print(x.hex(), t.hex())
            elif p[0] == "d":
                m = c.decrypt_and_verify(bytes.fromhex(p[1]), bytes.fromhex(p[2])); print(F["crypto-gcm"] if m == want else "Приказ пустой")
        except (ValueError, IndexError): print("Подпись неверна")
if name == "maze":
    import hashlib, secrets, time
    x = secrets.token_hex(4); s = ask(f"Работа: найди строку S, чтобы sha256('{x}' + S) начинался с 22 нулевых бит\nS> ")
    if int.from_bytes(hashlib.sha256((x + s).encode()).digest()[:3], "big") >> 2: sys.exit("Неверно")
    print("40 лабиринтов, на каждый 3 секунды. S вход, E выход, # стена. Ответ одной строкой из букв U D L R", flush=True)
    for r in range(40):
        n = 21; g = [["#"] * n for _ in range(n)]; st = [(1, 1)]; g[1][1] = " "
        while st:
            y, x = st[-1]; o = [(a, b) for a, b in ((2, 0), (-2, 0), (0, 2), (0, -2)) if 0 < y + a < n and 0 < x + b < n and g[y + a][x + b] == "#"]
            if not o: st.pop(); continue
            a, b = random.choice(o); g[y + a // 2][x + b // 2] = g[y + a][x + b] = " "; st.append((y + a, x + b))
        cells = [(y, x) for y in range(n) for x in range(n) if g[y][x] == " "]; (y, x), (ey, ex) = random.sample(cells, 2); g[y][x], g[ey][ex] = "S", "E"
        print(f"Лабиринт {r + 1}\n" + "\n".join("".join(l) for l in g), flush=True); t = time.time(); p = ask("путь> ")
        if time.time() - t > 3: sys.exit("Слишком долго")
        for c in p:
            a, b = {"U": (-1, 0), "D": (1, 0), "L": (0, -1), "R": (0, 1)}.get(c, (0, 0)); y += a; x += b
            if g[y][x] == "#": sys.exit("Стена")
        if (y, x) != (ey, ex): sys.exit("Не выход")
    print(F["misc-maze"], flush=True)
if name == "parity":
    from Crypto.Util.number import bytes_to_long, getPrime
    p, q = getPrime(384), getPrime(384); n = p * q; d = pow(65537, -1, (p - 1) * (q - 1)); print(f"n = {n}\ne = 65537\nc = {pow(bytes_to_long(F['crypto-parity'].encode()), 65537, n)}\nПришли шифртекст, скажу только, чётное ли внутри число", flush=True)
    while True:
        try: print("нечётное" if pow(int(ask("? ")), d, n) & 1 else "чётное")
        except ValueError: print("нужно число")
