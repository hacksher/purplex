#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>
__attribute__((naked, used, no_stack_protector)) void helper(void) { __asm__("pop %rdi; ret"); }
__attribute__((noinline)) void handle(void) { char b[56]; long n = read(0, b, 512); if (n <= 0) _exit(7); puts("Принято"); }
int main(void) {
  setbuf(stdout, 0); puts("Приёмная. Каждую заявку обрабатывает отдельный работник");
  for (;;) {
    int s = 0; printf("заявка> "); pid_t p = fork();
    if (!p) { handle(); puts("Работник закончил"); _exit(0); }
    waitpid(p, &s, 0); if (WIFSIGNALED(s)) puts("Работник не вернулся"); if (WIFEXITED(s) && WEXITSTATUS(s) == 7) return 0;
  }
}
