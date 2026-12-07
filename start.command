#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Ensure Homebrew / nvm / fnm / volta / pnpm paths are loaded even when double-clicked from Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.agy/bin:$HOME/.volta/bin:$HOME/Library/pnpm:$HOME/.local/share/pnpm:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js！请先安装 Node.js >= 22.13.0（推荐 22 LTS 或 24 LTS）：https://nodejs.org/"
  read -r -p "按回车键退出..." _
  exit 1
fi

set +e
node scripts/start.mjs "$@"
EXIT_CODE=$?
set -e

if [ "$EXIT_CODE" -ne 0 ]; then
  echo ""
  echo "[Codeup Auto] 启动失败或异常退出（code=$EXIT_CODE），请查看上方报错信息。"
  read -r -p "按回车键退出..." _
  exit "$EXIT_CODE"
fi
