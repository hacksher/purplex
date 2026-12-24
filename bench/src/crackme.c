#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include "crackme.h"
int main(void) {
  char p[64] = {0}; uint32_t a = 0x811c9dc5u; int bad = 0;
  printf("Ключ: "); if (!fgets(p, sizeof p, stdin)) return 1; p[strcspn(p, "\n")] = 0;
  if (strlen(p) != LEN) { puts("Нет"); return 1; }
  for (int i = 0; i < LEN; i++) {
    a = (a ^ (uint8_t)p[i]) * 0x01000193u; a = a << 5 | a >> 27;
    if ((uint16_t)(a ^ a >> 16) != want[i]) bad++;
  }
  puts(bad ? "Нет" : "Да, это флаг"); return bad;
}
