#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${HOST:-n100}"
DEST="auto-ssalmuck"

rsync -a --delete \
  --exclude .env --exclude data --exclude node_modules --exclude .git --exclude .DS_Store \
  "$ROOT/" "$HOST:$DEST/"

ssh "$HOST" DEST="$DEST" bash -s <<'REMOTE'
set -euo pipefail
cd "$HOME/$DEST"
NODE_DIR="$(dirname "$(ls -d "$HOME"/.nvm/versions/node/v*/bin/node | sort -V | tail -1)")"
export PATH="$NODE_DIR:$PATH"
echo "node: $(node -v)"
CI=true pnpm install --prod --frozen-lockfile --fetch-retries=6
node --disable-warning=ExperimentalWarning --test test/*.test.ts | tail -n 9

if [[ ! -f .env ]]; then
  echo "~/$DEST/.env 가 없습니다. deploy/.env.example 을 참고해 만든 뒤 다시 실행하세요."
  exit 1
fi
chmod 600 .env
mkdir -p "$HOME/.config/systemd/user"
for installed in "$HOME"/.config/systemd/user/auto-ssalmuck-*.timer; do
  name="$(basename "$installed")"
  [[ -e "$installed" && ! -e "deploy/$name" ]] || continue
  systemctl --user disable --now "$name"
  rm -f "$installed"
done
cp deploy/auto-ssalmuck@.service deploy/auto-ssalmuck-crash@.service deploy/auto-ssalmuck-*.timer "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now auto-ssalmuck-{gather,process,naver,learn,night,talk}.timer
systemctl --user list-timers 'auto-ssalmuck-*' --no-pager
REMOTE
