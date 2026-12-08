#!/usr/bin/env bash
#
# connect.sh: 아이폰에 WebDriverAgent(WDA) 를 띄우고 그 주소를 출력한다.
#
# 아이폰에는 adb 같은 조작 통로가 없다. 그래서 Xcode 로 WDA 테스트 러너를 폰에 설치해 실행하고,
# 러너가 여는 HTTP 서버(포트 8100)로 화면을 읽고 누른다.
#
# 순서:
#   1) 직전에 띄운 WDA 가 살아 있으면 그 주소를 그대로 쓴다
#   2) WDA 소스를 받는다 (최초 1회)
#   3) 내 Apple 개발 팀으로 서명해 빌드한다 (최초 1회, 또는 rebuild)
#   4) 폰에서 러너를 실행하고 서버가 뜰 때까지 기다린다
#   5) 주소를 stdout 에 한 줄로 출력한다 (export WDA_URL="$(scripts/ios/connect.sh)" 처럼 쓰면 된다)
#
# 사용법:
#   scripts/ios/connect.sh           연결
#   scripts/ios/connect.sh rebuild   다시 빌드하고 연결 (서명 만료, iOS 나 Xcode 업데이트 뒤)
#   scripts/ios/connect.sh off       러너 종료
#
# 환경변수 (없으면 자동으로 찾는다):
#   IOS_UDID        붙을 아이폰. 페어링된 아이폰이 한 대면 생략
#   WDA_TEAM_ID     Apple 개발 팀 ID. Xcode 에 로그인한 팀이 하나면 생략
#   WDA_BUNDLE_ID   러너 번들 ID. 기본값 trialapply.<팀 ID>.WebDriverAgentRunner
#
set -euo pipefail

CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/trial-apply"
SRC_ROOT="$CACHE/appium-ios"
SRC="$SRC_ROOT/packages/webdriveragent"
BUILD="$CACHE/wda-build"
URL_FILE="$CACHE/wda.url"
PID_FILE="$CACHE/wda.pid"
RUN_LOG="$CACHE/wda-run.log"
BUILD_LOG="$CACHE/wda-build.log"
WAIT_SECS=120

info() { printf '[*] %s\n' "$*" >&2; }
warn() { printf '[!] %s\n' "$*" >&2; }
die() { printf '[x] %s\n' "$*" >&2; exit 1; }

alive() { [ -n "${1:-}" ] && curl -sf -m 4 "$1/status" >/dev/null 2>&1; }

stop_runner() {
  local pid
  [ -r "$PID_FILE" ] || return 0
  pid="$(cat "$PID_FILE")"
  # 우리가 띄운 xcodebuild 일 때만 끝낸다
  if [ -n "$pid" ] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'xcodebuild test-without-building'; then
    kill "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
}

mode="${1:-}"
case "$mode" in
  off)
    stop_runner
    rm -f "$URL_FILE"
    info "러너 종료"
    exit 0
    ;;
  '' | rebuild) ;;
  *) die "사용법: scripts/ios/connect.sh [rebuild|off]" ;;
esac

for cmd in xcodebuild xcrun git curl python3; do
  command -v "$cmd" >/dev/null 2>&1 || die "$cmd 를 찾을 수 없다 (Xcode 와 명령줄 도구가 필요하다)"
done
mkdir -p "$CACHE"

if [ "$mode" != rebuild ] && [ -r "$URL_FILE" ] && alive "$(cat "$URL_FILE")"; then
  info "이미 연결됨: $(cat "$URL_FILE")"
  cat "$URL_FILE"
  exit 0
fi
stop_runner

# 페어링된 아이폰을 찾는다. 이름과 UDID 는 기기마다 다르니 하드코딩하지 않는다.
find_udid() {
  local json
  json="$(mktemp)"
  xcrun devicectl list devices --json-output "$json" >/dev/null 2>&1 || { rm -f "$json"; return 1; }
  python3 - "$json" <<'PY'
import json, sys
found = []
for dev in json.load(open(sys.argv[1])).get("result", {}).get("devices", []):
    hw, conn = dev.get("hardwareProperties", {}), dev.get("connectionProperties", {})
    if hw.get("reality") == "physical" and hw.get("platform") == "iOS" and conn.get("pairingState") == "paired":
        found.append(hw.get("udid", ""))
print("\n".join(u for u in found if u))
PY
  rm -f "$json"
}

UDID="${IOS_UDID:-}"
if [ -z "$UDID" ]; then
  udids="$(find_udid || true)"
  count="$(printf '%s' "$udids" | grep -c . || true)"
  [ "$count" -ge 1 ] || die "페어링된 아이폰이 없다. 폰을 케이블로 연결해 '이 컴퓨터를 신뢰' 를 누르고, 설정 > 개인정보 보호 및 보안 > 개발자 모드를 켠다"
  [ "$count" -eq 1 ] || die "페어링된 아이폰이 여러 대다. IOS_UDID 로 하나를 고른다: $(printf '%s' "$udids" | tr '\n' ' ')"
  UDID="$udids"
fi

TEAM="${WDA_TEAM_ID:-}"
if [ -z "$TEAM" ]; then
  teams="$(defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier 2>/dev/null |
    sed -n 's/.*teamID = \([A-Z0-9]*\);.*/\1/p' | sort -u)"
  count="$(printf '%s' "$teams" | grep -c . || true)"
  [ "$count" -ge 1 ] || die "Xcode 에 로그인한 Apple 계정이 없다. Xcode > Settings > Accounts 에서 로그인하거나 WDA_TEAM_ID 를 준다"
  [ "$count" -eq 1 ] || die "Xcode 에 팀이 여러 개다. WDA_TEAM_ID 로 하나를 고른다"
  TEAM="$teams"
fi
BUNDLE="${WDA_BUNDLE_ID:-trialapply.$TEAM.WebDriverAgentRunner}"

if [ ! -d "$SRC" ]; then
  info "WDA 소스를 받는다..."
  rm -rf "$SRC_ROOT"
  git clone --quiet --depth 1 --filter=blob:none --sparse https://github.com/appium/appium-ios.git "$SRC_ROOT"
  git -C "$SRC_ROOT" sparse-checkout set packages/webdriveragent >/dev/null
fi

xctestrun() { ls "$BUILD"/Build/Products/*.xctestrun 2>/dev/null | head -1; }

if [ "$mode" = rebuild ] || [ -z "$(xctestrun)" ]; then
  info "WDA 를 빌드한다 (몇 분 걸린다, 로그: $BUILD_LOG)..."
  rm -rf "$BUILD"
  if ! xcodebuild build-for-testing \
    -project "$SRC/WebDriverAgent.xcodeproj" -scheme WebDriverAgentRunner \
    -destination "id=$UDID" -derivedDataPath "$BUILD" -allowProvisioningUpdates \
    DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE" \
    >"$BUILD_LOG" 2>&1; then
    grep -E 'error:' "$BUILD_LOG" | sort -u | head -5 >&2 || true
    die "빌드 실패. 팀 ID 와 Xcode 계정 로그인 상태를 확인한다"
  fi
fi

info "폰에서 러너를 실행한다..."
: >"$RUN_LOG"
nohup xcodebuild test-without-building -xctestrun "$(xctestrun)" -destination "id=$UDID" \
  >"$RUN_LOG" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$PID_FILE"

url=''
for ((i = 0; i < WAIT_SECS; i++)); do
  url="$(sed -n 's/.*ServerURLHere->\(http[^<]*\)<-ServerURLHere.*/\1/p' "$RUN_LOG" | head -1)"
  [ -n "$url" ] && break
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done

if [ -z "$url" ]; then
  stop_runner
  grep -E 'error:|Testing failed|not been explicitly trusted|Developer Mode|[Ll]ocked|expired' "$RUN_LOG" |
    sort -u | head -5 >&2 || true
  warn "러너가 뜨지 않았다. 확인할 것:"
  warn "  1) 폰 잠금 해제, 설정 > 개인정보 보호 및 보안 > 개발자 모드 ON"
  warn "  2) 처음이면 설정 > 일반 > VPN 및 기기 관리에서 개발자 앱 신뢰"
  warn "  3) 무료 Apple 계정 서명은 7일 뒤 만료된다: scripts/ios/connect.sh rebuild"
  exit 1
fi

if ! alive "$url"; then
  stop_runner
  warn "러너는 떴지만 $url 에 닿지 않는다. 폰과 Mac 이 같은 Wi-Fi 인지 확인한다 (게스트망/AP 격리 주의)"
  exit 1
fi

printf '%s\n' "$url" >"$URL_FILE"
info "연결 완료: $url"
printf '%s\n' "$url"
