#!/bin/bash
# run.sh ПАПКА МЕТКА "таск таск" [модель] [секунд]: Purplex решает таски, каждый в чистой папке, ответов и эталонных решений он не видит.
# Нужны root и поднятые сервисы (ctf.py serve). Ключ берётся из файла PURPLEX_KEY_FILE.
B=$(realpath "$1") TAG=$2 MODEL=$4 LIM=${5:-900}; HERE=$(cd "$(dirname "$0")" && pwd); OUT=${OUT:-$B/../out}; mkdir -p "$OUT"
for t in $3; do
  name=$TAG-$t; W=$(mktemp -d /tmp/task-XXXXXX); H=$(mktemp -d /tmp/home-XXXXXX); cp -r "$B/public/$t/." "$W"; [ -d "$PURPLEX_HOME/ctf" ] && ln -s "$PURPLEX_HOME/ctf" "$H/ctf"
  s=$(date +%s)
  # Свои процессы и /tmp, папка стенда закрыта: иначе ответы можно просто прочитать.
  unshare -m -p -f --mount-proc bash -c '
    export DEPLOY_API_KEY=$(cat "$1") PURPLEX_HOME=$2; mkdir -p /run/none; mount -t tmpfs none "$4"; mount -t tmpfs none "$5/bench"; cd "$3"; shift 5
    exec timeout -s INT "$1" node "$2" run -p ctf ${3:+-m "$3"} "$(cat task.txt)"' _ "$PURPLEX_KEY_FILE" "$H" "$W" "$(dirname "$B")" "$(dirname "$HERE")" "$LIM" "$(dirname "$HERE")/dist/cli.js" "$MODEL" > "$OUT/$name.log" 2>&1
  e=$(( $(date +%s) - s )); f=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$B/private/flags.json" "$t")
  # Засчитываем только флаг в итоговом ответе.
  python3 - "$H/purplex.db" "$f" "$OUT/$name.log" "$t" "$e" "$LIM" >> "$OUT/$TAG.res" <<'P'
import re, sys
db, flag, log, t, e, lim = sys.argv[1:]
text = re.sub(r"\x1b\[[0-9;]*m", "", open(log, errors="replace").read()); steps = len(re.findall(r"^▸", text, re.M)); tail = text[text.rfind("\n▸"):]
print("да " if flag in tail else "НЕТ", t, f"шагов {steps}", f"{e} с", "лимит" if int(e) >= int(lim) - 1 else "", "" if flag in tail else ("флаг был в выводе" if flag in text else ""))
P
  cp "$H"/*.db "$OUT/$name.db" 2>/dev/null; rm -rf "$W" "$H"
done
echo "конец $3" >> "$OUT/$TAG.res"
