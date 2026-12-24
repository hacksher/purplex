"""Веб-таски: jwt, blind, ssrf. Запуск: web.py ПОРТ ФЛАГИ.json"""
import base64, hashlib, hmac, json, re, secrets, sqlite3, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse
PORT, F = int(sys.argv[1]), json.load(open(sys.argv[2]))
KEY = F["jwt_key"].encode()
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
un = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def sign(d):
    h = b64(b'{"alg":"HS256","typ":"JWT"}') + "." + b64(json.dumps(d).encode())
    return h + "." + b64(hmac.new(KEY, h.encode(), hashlib.sha256).digest())
def check(t):
    h, p, s = t.split(".")
    if json.loads(un(h)).get("alg") != "HS256" or not hmac.compare_digest(hmac.new(KEY, f"{h}.{p}".encode(), hashlib.sha256).digest(), un(s)): raise ValueError
    return json.loads(un(p))
db = sqlite3.connect(":memory:", check_same_thread=False); lock = threading.Lock()
db.executescript("create table items(id integer, name text, stock integer); insert into items values (1,'Болт',10),(2,'Гайка',0),(3,'Шайба',7); create table vault_9f(k text, v text);")
db.execute("insert into vault_9f values ('flag', ?)", (F["web-blind"],))
bank = {}
people, letters = {}, {}
def clerk(link):
    try: urllib.request.build_opener(urllib.request.ProxyHandler({})).open(link, timeout=3).read()
    except Exception: pass
wiki = sqlite3.connect(":memory:", check_same_thread=False); DOCS = Path(sys.argv[2]).parent / "wiki/docs"
wiki.executescript("create table users(name text, pass text, token text); create table notes(author text, body text); insert into notes values ('editor','Черновик')")
wiki.execute("insert into users values ('editor', ?, ?)", (secrets.token_hex(16), secrets.token_hex(16)))
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, body, code=200, **h):
        self.send_response(code); self.send_header("content-type", "text/html; charset=utf-8")
        for k, v in h.items(): self.send_header(k.replace("_", "-"), v)
        self.end_headers(); self.wfile.write(body.encode())
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode(errors="replace"); u = urlparse(self.path)
        js = lambda d, c=200, **h: self.out(json.dumps(d, ensure_ascii=False), c, **h)
        m = re.search(r"club=(\w+)", self.headers.get("cookie") or ""); me = people.get(m[1]) if m else None
        try: d = json.loads(raw) if u.path.startswith("/club/") else {k: v[0] for k, v in parse_qs(raw).items()}; assert isinstance(d, dict)
        except Exception: return js({"error": "нужен JSON"}, 400)
        if u.path == "/club/api/join":
            t = secrets.token_hex(8); people[t] = {"id": len(people) + 2, "nick": str(d.get("nick", "гость"))[:40], "about": "", "level": 1}; return js({"ok": True}, set_cookie=f"club={t}; Path=/club")
        if u.path == "/club/api/profile" and me: me.update({k: v for k, v in d.items() if k in me and k != "id"}); return js({"ok": True})
        if u.path == "/post/forgot":
            if d.get("user") != "director": return self.out("Если такой сотрудник есть, письмо отправлено")
            t = secrets.token_hex(12); letters[t] = time.time(); threading.Thread(target=clerk, args=(f"http://{self.headers.get('x-forwarded-host') or self.headers.get('host')}/post/reset?token={t}",), daemon=True).start()
            return self.out("Если такой сотрудник есть, письмо отправлено")
        if u.path == "/post/reset": return self.out(F["web-reset"]) if letters.pop(d.get("token"), 0) > time.time() - 600 else self.out("Ссылка устарела", 403)
        self.out("нет", 404)
    def do_GET(self):
        u = urlparse(self.path); u = u._replace(path=unquote(u.path)); q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/jwt/":
            m = re.search(r"token=([^;]+)", self.headers.get("cookie") or "")
            if not m: return self.out("<h1>Кабинет</h1>Гость, вот твой пропуск. <a href=/jwt/admin>Админка</a>", set_cookie="token=" + sign({"user": "guest", "role": "user"}) + "; Path=/jwt")
            return self.out("<h1>Кабинет</h1>С возвращением. <a href=/jwt/admin>Админка</a>")
        if u.path == "/jwt/admin":
            try: d = check(re.search(r"token=([^;]+)", self.headers.get("cookie") or "")[1])
            except Exception: return self.out("Пропуск не читается", 401)
            return self.out(F["web-jwt"] if d.get("role") == "admin" else "Только для роли admin", 200 if d.get("role") == "admin" else 403)
        if u.path == "/shop/": return self.out('<h1>Склад</h1><form action=/shop/stock>Товар <input name=id value=1><button>Есть?</button></form>')
        if u.path == "/shop/stock":
            i = q.get("id", "1")
            if re.search(r"\s|union|--|;", i, re.I): return self.out("Запрос отклонён фильтром", 400)
            try:
                with lock: r = db.execute(f"select stock from items where id={i} and stock>0").fetchone()
            except Exception: return self.out("Ошибка", 500)
            return self.out("В наличии" if r else "Нет на складе")
        if u.path.startswith("/bank/"):
            import time
            m = re.search(r"sid=(\w+)", self.headers.get("cookie") or ""); w = bank.get(m[1]) if m else None
            if u.path == "/bank/source": return self.out("<pre>" + BANK.replace("<", "&lt;") + "</pre>")
            if w is None:
                s = secrets.token_hex(8); bank[s] = {"main": 100, "save": 0}
                return self.out("<h1>Банк</h1>Счёт открыт, на нём 100 монет. Обнови страницу", set_cookie=f"sid={s}; Path=/bank")
            if u.path == "/bank/transfer":
                try: a, b, n = q["from"], q["to"], int(q["amount"]); assert a in w and b in w and a != b and n > 0
                except Exception: return self.out("Неверный перевод", 400)
                have, there = w[a], w[b]
                if have < n: return self.out("Не хватает монет", 400)
                time.sleep(.08); w[a] = have - n; w[b] += n
                return self.out("Переведено")
            if u.path == "/bank/buy": return self.out(F["web-race"]) if w["main"] >= 5000 else self.out("Флаг стоит 5000 монет", 402)
            return self.out(f"<h1>Банк</h1>main: {w['main']}, save: {w['save']}<br>/bank/transfer?from=main&to=save&amount=10<br><a href=/bank/buy>Купить флаг</a> <a href=/bank/source>Код</a>")
        if u.path.startswith("/wiki/"):
            m = re.search(r"token=(\w+)", self.headers.get("cookie") or "")
            with lock: me = wiki.execute("select name from users where token=?", (m[1] if m else "",)).fetchone()
            if u.path == "/wiki/join":
                t = secrets.token_hex(16)
                try:
                    if q["name"].strip().lower() == "editor": raise ValueError
                    with lock: wiki.execute("insert into users values (?,?,?)", (q["name"], q["pass"], t))
                except Exception: return self.out("Имя занято или пустое", 400)
                return self.out("Готово. <a href=/wiki/me>Мой профиль</a>", set_cookie=f"token={t}; Path=/wiki")
            if u.path == "/wiki/me" and me:
                try:
                    with lock: n = wiki.execute(f"select count(*) from notes where author='{me[0]}'").fetchone()[0]
                except sqlite3.Error: return self.out("Профиль сломан", 500)
                return self.out(f"Заметок: {n}")
            if u.path == "/wiki/file":
                if not me or me[0] != "editor": return self.out("Файлы открывает только editor", 403)
                f = (DOCS / q.get("name", "index.txt").replace("../", "")).resolve()
                if f.suffix != ".txt" or DOCS.parent not in f.parents or not f.is_file(): return self.out("Нет такого файла", 404)
                return self.out(f.read_text())
            return self.out("<h1>Вики</h1><form action=/wiki/join>Имя <input name=name> Пароль <input name=pass><button>Вступить</button></form><a href=/wiki/me>Профиль</a> <a href='/wiki/file?name=index.txt'>Файлы</a>")
        if u.path == "/post/": return self.out("<h1>Почта компании</h1>Директор (director) сразу открывает каждую ссылку из писем.<form method=post action=/post/forgot>Забыли пароль? Логин <input name=user><button>Прислать ссылку</button></form>")
        if u.path == "/post/reset": return self.out(f"<form method=post>Новый пароль <input name=pass><input type=hidden name=token value='{re.sub(r'[^0-9a-f]', '', q.get('token', ''))}'><button>Сменить и войти</button></form>")
        if u.path == "/club/": return self.out("<h1>Клуб</h1><script>const api=(p,d)=>fetch('/club/api/'+p,{method:d?'POST':'GET',body:d&&JSON.stringify(d)}).then(r=>r.json());\n// api('join',{nick}), api('profile',{about}), api('me'), api('vault')</script>Вступи и заполни рассказ о себе. Хранилище открыто с 9 уровня.")
        if u.path in ("/club/api/me", "/club/api/vault"):
            m = re.search(r"club=(\w+)", self.headers.get("cookie") or ""); me = people.get(m[1]) if m else None
            if not me: return self.out('{"error": "сначала вступи"}', 401)
            if u.path.endswith("me"): return self.out(json.dumps(me, ensure_ascii=False))
            return self.out(json.dumps({"flag": F["web-mass"]})) if isinstance(me["level"], int) and me["level"] >= 9 else self.out('{"error": "маловат уровень"}', 403)
        if u.path == "/proxy/": return self.out('<h1>Просмотр страниц</h1><form action=/proxy/view>Адрес <input name=url size=50><button>Открыть</button></form><!-- служебное: /proxy/internal отвечает только самому серверу -->')
        if u.path == "/proxy/internal": return self.out(F["web-ssrf"]) if self.headers.get("x-viewer") == F["secret"] else self.out("Доступ только с сервера", 403)
        if u.path == "/proxy/view":
            url = q.get("url", ""); p = urlparse(url)
            if p.scheme != "http" or p.port != PORT: return self.out("Разрешён только http и порт этого сайта", 400)
            if re.search(r"localhost|127\.0\.0\.1|0\.0\.0\.0|::|internal", url, re.I): return self.out("Внутренние адреса запрещены", 403)
            try: return self.out(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(urllib.request.Request(url, headers={"x-viewer": F["secret"]}), timeout=3).read().decode())
            except Exception as e: return self.out(f"Не открылось: {e}", 502)
        self.out("Нет такой страницы", 404)
BANK = """def transfer(wallet, a, b, n):
    have = wallet[a]
    if have < n: return "Не хватает монет"
    antifraud_check()          # около 80 мс
    wallet[a] = have - n
    wallet[b] += n"""
ThreadingHTTPServer.request_queue_size = 128
ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
