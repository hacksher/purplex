package main

import (
	"bufio"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"sync"
)

func main() {
	fmt.Print("Пароль: ")
	s, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	s = strings.TrimSpace(s)
	bad := len(s) != size
	var w sync.WaitGroup
	var mu sync.Mutex
	for i, h := range want {
		w.Add(1)
		go func(i int, h string) {
			defer w.Done()
			a := i * 3
			b := min(a+3, len(s))
			if a > len(s) {
				a = len(s)
			}
			x := md5.Sum([]byte(fmt.Sprintf("%s:%d:%s", salt, i*7+3, s[a:max(a, b)])))
			if hex.EncodeToString(x[:6]) != h {
				mu.Lock()
				bad = true
				mu.Unlock()
			}
		}(i, h)
	}
	w.Wait()
	if bad {
		fmt.Println("Отказ")
		os.Exit(1)
	}
	fmt.Println("Открыто")
}
