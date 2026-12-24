import sys
CODE = PROG
def run(text):
    data, acc, r, ok, pc = text.encode(), START, 0, True, 0
    if len(data) * 10 != len(CODE):
        return False
    while pc < len(CODE):
        op, arg = CODE[pc], CODE[pc + 1]
        pc += 2
        if op == 1:
            r = data[arg]
        elif op == 2:
            r ^= arg
        elif op == 3:
            r = r * arg & 255
        elif op == 4:
            r = r + acc & 255
        elif op == 5:
            ok &= r == arg
            acc = acc + r & 255
    return ok
if __name__ == "__main__":
    print("Верно" if run(input("Флаг: ")) else "Неверно")
