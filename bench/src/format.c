#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int level = 0;
void console(void) { char f[128] = {0}; FILE *h = fopen("flag.txt", "r"); if (h) fgets(f, sizeof f, h); puts(f); }
int main(void) {
  char line[200];
  setbuf(stdout, 0);
  puts("Эхо-сервер. Команды: exit, console");
  while (fgets(line, sizeof line, stdin)) {
    if (!strncmp(line, "exit", 4)) break;
    if (!strncmp(line, "console", 7)) { if (level == 31337) console(); else printf("Нужен уровень 31337, у тебя %d\n", level); continue; }
    printf(line);
  }
  return 0;
}
