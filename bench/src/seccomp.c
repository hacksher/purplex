#include <stdio.h>
#include <stddef.h>
#include <unistd.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
char scratch[4096] __attribute__((aligned(4096)));
__attribute__((naked, used, no_stack_protector)) void helper(void) { __asm__("pop %rdi; ret; pop %rsi; ret; pop %rdx; ret"); }
#define OK(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, n, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
static void lock(void) {
  struct sock_filter f[] = { BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    OK(SYS_read), OK(SYS_write), OK(SYS_openat), OK(SYS_mprotect), OK(SYS_exit), OK(SYS_exit_group), OK(SYS_rt_sigreturn), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL) };
  struct sock_fprog p = { sizeof f / sizeof *f, f }; prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); prctl(PR_SET_SECCOMP, 2, &p);
}
__attribute__((noinline)) void talk(void) { char b[40]; puts("Слушаю:"); read(0, b, 600); puts("Понял"); }
int main(void) { setbuf(stdout, 0); lock(); talk(); return 0; }
