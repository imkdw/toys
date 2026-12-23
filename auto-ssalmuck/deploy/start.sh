#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
read_env() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1; }
NODE_BIN="$(read_env NODE_BIN)"
NODE_BIN="${NODE_BIN:-$(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -V | tail -1 || true)}"
[[ -x "$NODE_BIN" ]] || { echo "node 를 찾지 못했습니다. .env 의 NODE_BIN 을 채우세요." >&2; exit 78; }
CLAUDE_TOKEN_FILE="$(read_env CLAUDE_TOKEN_FILE)"
if [[ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" && -n "$CLAUDE_TOKEN_FILE" ]]; then
  CLAUDE_CODE_OAUTH_TOKEN="$(sed -n 's/^CLAUDE_CODE_OAUTH_TOKEN=//p' "${CLAUDE_TOKEN_FILE/#\~/$HOME}" | tail -1)"
  export CLAUDE_CODE_OAUTH_TOKEN
fi
export PATH="$(dirname "$NODE_BIN"):$HOME/.local/bin:$PATH"
export LANG="${LANG:-C.UTF-8}"
exec "$NODE_BIN" --disable-warning=ExperimentalWarning src/cli.ts "$@"
