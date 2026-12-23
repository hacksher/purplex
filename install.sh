#!/usr/bin/env bash
# Ставит или обновляет Purplex. Системный Node не меняет: если он старый, скачивает свой рядом с программой.
set -euo pipefail

REPO="${PURPLEX_REPO:-https://github.com/hacksher/purplex}"
ROOT="${PURPLEX_DIR:-$HOME/.local/share/purplex}"
APP="$ROOT/app"
NODE="$ROOT/node"

say() { printf '\033[38;5;141m◆\033[0m %s\n' "$*"; }
die() { printf '\033[38;5;204m✗ %s\033[0m\n' "$*" >&2; exit 1; }
trap 'die "Установка прервалась на строке $LINENO. Пришли текст выше"' ERR

main() {
  [ "$(uname -s)" = Linux ] || die "Установщик рассчитан на Linux, а здесь $(uname -s)"
  local sudo=""
  [ "$(id -u)" = 0 ] || sudo=sudo

  local need=()
  for c in git curl tar; do command -v "$c" >/dev/null || need+=("$c"); done
  if [ ${#need[@]} -gt 0 ]; then
    say "Ставлю: ${need[*]}"
    command -v apt-get >/dev/null || die "Поставь сам: ${need[*]}"
    $sudo apt-get update -qq
    $sudo apt-get install -y -qq "${need[@]}" ca-certificates >/dev/null
  fi

  mkdir -p "$ROOT"
  local node
  if command -v npm >/dev/null && good "$(command -v node || true)"; then
    node="$(command -v node)"
  else
    good "$NODE/bin/node" || get_node
    node="$NODE/bin/node"
    export PATH="$NODE/bin:$PATH"
  fi
  say "Node $("$node" -v)"

  say "Скачиваю Purplex"
  [ -d "$APP/.git" ] || git init -q "$APP"
  # Пока первая версия не попала в main, берём её ветку.
  local branch
  for branch in ${PURPLEX_BRANCH:-main claude/first-version}; do
    git -C "$APP" fetch -q --depth 1 "$REPO" "$branch"
    if git -C "$APP" cat-file -e FETCH_HEAD:package.json 2>/dev/null; then break; fi
  done
  git -C "$APP" checkout -q --detach FETCH_HEAD || die "В $APP есть свои правки, убери их и повтори"
  (cd "$APP" && npm install --no-audit --no-fund --loglevel=error)

  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node" "$APP/dist/cli.js" > "$ROOT/purplex"
  chmod 755 "$ROOT/purplex"
  "$ROOT/purplex" --version >/dev/null || die "Программа собралась, но не запускается"

  # Старая команда могла быть ссылкой на другую папку, поэтому заменяем саму ссылку.
  say "Добавляю команду purplex в /usr/local/bin"
  $sudo mkdir -p /usr/local/bin
  $sudo ln -sfn "$ROOT/purplex" /usr/local/bin/purplex

  # Для режима «Экран». Без этих программ всё остальное работает.
  if command -v apt-get >/dev/null && ! { command -v xdotool && command -v xinput && command -v python3 && { command -v magick || command -v convert; }; } >/dev/null; then
    say "Ставлю программы для режима «Экран»: xdotool xinput python3 imagemagick"
    { $sudo apt-get update -qq && $sudo apt-get install -y -qq xdotool xinput python3 imagemagick; } >/dev/null 2>&1 || say "Не получилось. Позже: sudo apt install xdotool xinput python3 imagemagick"
  fi

  say "Готово: Purplex $(/usr/local/bin/purplex --version)"
  case ":$PATH:" in *:/usr/local/bin:*) ;; *) say "Папки /usr/local/bin нет в PATH, запускай так: /usr/local/bin/purplex" ;; esac
  local other
  other="$(command -v purplex || true)"
  case "$other" in ""|/usr/local/bin/purplex) ;; *) say "Раньше находится другая команда: $other. Удали её или запускай /usr/local/bin/purplex" ;; esac
  if [ -z "${DEPLOY_API_KEY:-}${OPENROUTER_API_KEY:-}" ]; then
    printf '\nОсталось задать ключ и запустить:\n  export DEPLOY_API_KEY="твой_ключ"\n  purplex\n'
  else
    printf '\nЗапуск: purplex\n'
  fi
}

good() {
  [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null
}

get_node() {
  local arch base file tmp
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "Нет готового Node для $(uname -m)" ;; esac
  base=https://nodejs.org/dist/latest-v22.x
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  file="$(awk -v a="linux-$arch.tar.gz" 'index($2, a) {print $2}' "$tmp/sums")"
  say "Скачиваю $file"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet) || die "Скачанный Node повреждён, запусти ещё раз"
  rm -rf "$NODE"
  mkdir -p "$NODE"
  tar -xzf "$tmp/$file" -C "$NODE" --strip-components=1
  rm -rf "$tmp"
}

main "$@"
