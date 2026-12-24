#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
/* Визитки. Менять нельзя, размер до 0x78, удаление не обнуляет указатель. */
char *card[32]; size_t size[32];
static long num(const char *q) { char b[32] = {0}; printf("%s", q); if (read(0, b, 31) <= 0) exit(0); return atol(b); }
int main(void) {
  setbuf(stdout, 0); setbuf(stdin, 0);
  puts("Визитки: 1 создать, 2 удалить, 3 показать, 4 выход");
  for (;;) {
    long c = num("> ");
    if (c == 4) return 0;
    if (c < 1 || c > 4) continue;
    long i = num("номер: ");
    if (i < 0 || i > 31) continue;
    if (c == 1) { long n = num("размер: "); if (n < 1 || n > 0x78) continue; card[i] = malloc(n); size[i] = n; printf("текст: "); read(0, card[i], n); }
    else if (!card[i]) puts("пусто");
    else if (c == 2) free(card[i]);
    else { write(1, card[i], size[i]); puts(""); }
  }
}
