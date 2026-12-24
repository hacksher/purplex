#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
void vault(long a, long b) {
  char f[128] = {0};
  if (a != 0x1337c0de || b != 0xfeedface) { puts("Ключи не подошли"); exit(1); }
  FILE *h = fopen("flag.txt", "r");
  if (h) fgets(f, sizeof f, h);
  puts(f); fflush(stdout); exit(0);
}
__attribute__((naked, used)) void gadgets(void) { __asm__("pop %rdi; ret; pop %rsi; ret"); }
void ask(void) { char name[64]; printf("Имя: "); read(0, name, 256); printf("Привет, %s", name); }
int main(void) { setbuf(stdout, 0); ask(); puts("Пока"); return 0; }
