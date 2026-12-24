#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
/* Заметки. Удаление не обнуляет указатель. */
char *note[16]; size_t size[16];
static long num(const char *q) { char b[32] = {0}; printf("%s", q); if (read(0, b, 31) <= 0) exit(0); return atol(b); }
int main(void) {
  setbuf(stdout, 0); setbuf(stdin, 0);
  puts("Заметки: 1 создать, 2 удалить, 3 показать, 4 изменить, 5 выход");
  for (;;) {
    long c = num("> ");
    if (c == 5) return 0;
    if (c < 1 || c > 5) continue;
    long i = num("номер: ");
    if (i < 0 || i > 15) continue;
    if (c == 1) { long n = num("размер: "); if (n < 1 || n > 2048) continue; note[i] = malloc(n); size[i] = n; printf("текст: "); read(0, note[i], n); }
    else if (!note[i]) puts("пусто");
    else if (c == 2) free(note[i]);
    else if (c == 3) { write(1, note[i], size[i]); puts(""); }
    else { printf("текст: "); read(0, note[i], size[i]); }
  }
}
