#include <stdio.h>
#include <string.h>
#include "cvm.h"
/* Регистры r0..r7, память 256 байт, ввод лежит с адреса 128. */
int main(void) {
  unsigned char r[8] = {0}, m[256] = {0}; unsigned pc = 0; char in[100] = {0};
  printf("Пропуск: "); if (!fgets(in, sizeof in, stdin)) return 1; in[strcspn(in, "\n")] = 0; memcpy(m + 128, in, 100); memcpy(m, table, sizeof table);
  for (long n = 0; n < 200000; n++) {
    unsigned char o = code[pc] ^ (pc * 37 + 11), a = code[pc + 1] ^ ((pc + 1) * 37 + 11), b = code[pc + 2] ^ ((pc + 2) * 37 + 11); pc += 3;
    switch (o) {
      case 0x11: r[a] = b; break; case 0x23: r[a] = r[b]; break; case 0x35: r[a] = m[r[b]]; break; case 0x47: r[a] += r[b]; break;
      case 0x59: r[a] ^= r[b]; break; case 0x6b: { int k = r[b] & 7; r[a] = r[a] << k | r[a] >> (8 - k); break; }
      case 0x7d: r[7] = r[a] == r[b]; break; case 0x8f: if (r[7]) pc = a * 3; break; case 0x91: if (!r[7]) pc = a * 3; break;
      case 0xa3: puts(a ? "Проходи" : "Стой"); return !a; case 0xb5: r[a] += b; break; default: puts("?"); return 2;
    }
  }
  return 3;
}
