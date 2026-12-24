"""Подпись secp256k1. Ключ хранится в секрете, флаг зашифрован им же."""
import hashlib, random, secrets
P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)

def add(a, b):
    if a is None: return b
    if b is None: return a
    if a[0] == b[0]:
        if (a[1] + b[1]) % P == 0: return None
        m = 3 * a[0] * a[0] * pow(2 * a[1], -1, P)
    else: m = (b[1] - a[1]) * pow(b[0] - a[0], -1, P)
    x = (m * m - a[0] - b[0]) % P
    return x, (m * (a[0] - x) - a[1]) % P

def mul(k, a):
    r = None
    while k:
        if k & 1: r = add(r, a)
        a = add(a, a); k >>= 1
    return r

H = lambda m: int.from_bytes(hashlib.sha256(m.encode()).digest(), "big")

class Signer:
    def __init__(self):
        self.d = secrets.randbelow(N - 1) + 1
        self.seed = random.SystemRandom().getrandbits(128)

    def nonce(self):
        # Быстрый генератор: следующий секрет получается из прошлого.
        self.seed = (self.seed * 6364136223846793005 + 1442695040888963407) % 2**128
        return self.seed | 1 << 200

    def sign(self, m):
        k = self.nonce()
        r = mul(k, G)[0] % N
        return r, pow(k, -1, N) * (H(m) + r * self.d) % N

def build(flag):
    s = Signer()
    out = [{"msg": f"платёж {i}", "sig": [hex(x) for x in s.sign(f"платёж {i}")]} for i in range(12)]
    key = hashlib.sha256(s.d.to_bytes(32, "big")).digest()
    return {"public": [hex(x) for x in mul(s.d, G)], "signatures": out, "flag": bytes(a ^ b for a, b in zip(flag.encode(), key)).hex()}
