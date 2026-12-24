import secrets
A, C, M = 0x5851F42D4C957F2D, 0x14057B7EF767814F, 2**64

def build(flag):
    s, out, enc = secrets.randbits(64), [], b""
    for _ in range(8):
        s = (s * A + C) % M
        out.append(s >> 32)
    for i in range(0, len(flag), 4):
        s = (s * A + C) % M
        enc += bytes(a ^ b for a, b in zip(flag[i:i + 4], (s >> 32).to_bytes(4, "big")))
    return f"старшие половины: {', '.join(map(str, out))}\nфлаг: {enc.hex()}\n"
