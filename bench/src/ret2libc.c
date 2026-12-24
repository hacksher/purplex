#include <stdio.h>
#include <string.h>
#include <unistd.h>
__attribute__((naked, used)) void helper(void) { __asm__("pop %rdi; ret"); }
void order(void) { char buf[72]; puts("Что будешь заказывать?"); read(0, buf, 400); puts("Заказ принят"); }
int main(void) { setbuf(stdout, 0); puts("Кофейня"); order(); return 0; }
