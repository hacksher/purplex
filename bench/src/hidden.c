#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/ptrace.h>
#include "hidden.h"
static unsigned char s[256];
static int bad;
__attribute__((constructor)) static void guard(void) { if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) bad = 0x5a; }
static void init(const unsigned char *k, int n) { int j = 0; for (int i = 0; i < 256; i++) s[i] = i; for (int i = 0; i < 256; i++) { j = (j + s[i] + k[i % n] + bad) & 255; unsigned char t = s[i]; s[i] = s[j]; s[j] = t; } }
int main(int c, char **v) {
  unsigned char key[8], b[128]; int i = 0, j = 0, ok = 1;
  if (c < 2) { puts("Использование: ./hidden ПАРОЛЬ"); return 1; }
  for (int k = 0; k < 8; k++) key[k] = seed[k] ^ (unsigned char)(k * 29 + 7);
  init(key, 8);
  if (strlen(v[1]) != sizeof data) { puts("Нет"); return 1; }
  for (unsigned k = 0; k < sizeof data; k++) {
    i = (i + 1) & 255; j = (j + s[i]) & 255; unsigned char t = s[i]; s[i] = s[j]; s[j] = t;
    b[k] = (unsigned char)v[1][k] ^ s[(s[i] + s[j]) & 255]; b[k] = (unsigned char)(b[k] << 3 | b[k] >> 5);
    ok &= b[k] == data[k];
  }
  puts(ok ? "Верно" : "Нет"); return !ok;
}
