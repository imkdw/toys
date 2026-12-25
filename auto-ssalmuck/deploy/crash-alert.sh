#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN="${1:?실행 이름이 필요합니다}"
STAMP="$ROOT/data/crash-$RUN"
QUIET_MINUTES=360
read_env() { sed -n "s/^$1=//p" "$ROOT/.env" | tail -1; }

if [[ -n "$(find "$STAMP" -mmin "-$QUIET_MINUTES" 2>/dev/null)" ]]; then exit 0; fi
TEXT="<@$(read_env OWNER_USER_ID)> *$RUN 실행이 비정상 종료됨*
- 서버에서 확인: \`journalctl --user -u 'auto-ssalmuck@$RUN.service' -n 50 --no-pager\`"
ANSWER="$(printf 'header = "Authorization: Bearer %s"\n' "$(read_env SLACK_BOT_TOKEN)" |
  curl -sS --max-time 20 --retry 5 --retry-all-errors --config - \
    --data-urlencode "channel=$(read_env CHANNEL_REPORT)" \
    --data-urlencode "text=$TEXT" \
    "${SLACK_POST_URL:-https://slack.com/api/chat.postMessage}")"
[[ "$ANSWER" == *'"ok":true'* ]] || { echo "슬랙 전송 실패: $ANSWER" >&2; exit 1; }
touch "$STAMP"
