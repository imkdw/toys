"""체험단 자동 신청 공용 함수 (아이폰, WebDriverAgent).

안드로이드용 trial.py 와 같은 일을 하지만 화면을 읽는 방식이 다르다.
- 소스 덤프 한 번에 페이지 전체가 들어온다. 화면 밖 카드도 좌표와 함께 잡히므로 목록을 훑으려고 스크롤하지 않는다.
- 좌표는 포인트 단위이고, 고정 좌표 대신 덤프에서 읽은 노드 위치로 누를 곳을 정한다.
- 뒤로 가기 버튼이 없어서 웹뷰 헤더의 돌아가기를 누른다.
"""
import json
import math
import os
import time
from pathlib import Path

from options import pick_option
from wda import WDA, WDAError, WrongApp, parse_source  # noqa: F401 (스크립트에서 가져다 쓴다)

ROOT = Path(__file__).resolve().parent
LOCAL = ROOT / "local"
RESULTS = LOCAL / "results.json"
ITEMS = LOCAL / "items.json"

DETAIL_APPLY = "선물 체험단 신청하기"
TAB = "체험단"
BACK = "돌아가기"
HOME_TABS = ("모집중 체험단", "신청한 체험단")  # 체험단 홈 페이지 위쪽에 붙어 있는 두 버튼
SHARE = "공유"
MORE = "더보기"
OPTION_PROMPT = "옵션을 선택해주세요"
SUBMIT = "신청 완료하기"
DONE_PREFIX = "체험단 신청이 완료"
WISH_NOTICE = "친구에게 공개 위시로 추가하기"
WISH_ERROR = "동의 처리를 완료하지 못했어요"  # 위시 동의가 거절되면 뜨는 팝업 (취소 / 다시시도)
SHEET_BUTTONS = (OPTION_PROMPT, "신청할 옵션 선택", "동의하기", "위시에 담고 신청하기")


class WrongScreen(RuntimeError):
    pass


def read_env_file() -> dict:
    """저장소 루트 .env 의 KEY=VALUE 줄을 읽는다 (git 에는 안 올라간다)."""
    env = ROOT / ".env"
    if not env.exists():
        return {}
    out = {}
    for line in env.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def setting(key: str, hint: str) -> str:
    value = os.environ.get(key) or read_env_file().get(key)
    if not value:
        raise SystemExit(f"{key} 가 없다. {hint}")
    return value


def app_bundle() -> str:
    """대상 앱 번들 ID. 저장소에 앱 이름을 남기지 않으려고 환경변수로 받는다."""
    return setting("TRIAL_APP_BUNDLE", ".env 의 TRIAL_APP_BUNDLE 에 대상 메신저 앱 번들 ID 를 넣어 주세요")


d = WDA(setting("WDA_URL", 'export WDA_URL="$(scripts/ios/connect.sh)" 로 넘겨 주세요'))
W, H = d.size()
FAST = os.environ.get("TRIAL_FAST", "1") != "0"  # 0 이면 WDA 가 계산한 visible 을 그대로 쓴다 (느리다)
USE_HOME = os.environ.get("TRIAL_LIST", "home") != "tab"  # tab 이면 체험단 홈 대신 선물하기 홈의 체험단 탭에서 한다
VISCHECK = os.environ.get("TRIAL_VISCHECK") == "1"
TRACE = os.environ.get("TRIAL_TIMING") == "1"  # 카드를 찾아가는 동안의 위치와 끌기를 찍는다
DUMP_DIR = os.environ.get("TRIAL_DUMP_DIR")  # 넣으면 읽은 화면을 전부 XML 로 남긴다 (디버그)
_dumps = 0


def nodes():
    """현재 화면 노드 목록: (label, bounds(l,t,r,b), attrs). 화면 밖 노드도 들어 있다 (attrs["visible"]).
    웹 콘텐츠 좌표가 밀려 있으면 바로잡아서 돌려준다 (web_shift 참고)."""
    global _dumps
    xml = d.source(fast=FAST)
    if DUMP_DIR:
        _dumps += 1
        Path(DUMP_DIR).mkdir(parents=True, exist_ok=True)
        (Path(DUMP_DIR) / f"{_dumps:04d}.xml").write_text(xml)
    ns = parse_source(xml)
    if _video_depth == 0 and close_video(ns):
        return nodes()
    s = web_shift(ns)
    if s:
        ns = [(lbl, (b[0], b[1] - s, b[2], b[3] - s), a) if a.get("web") else (lbl, b, a) for lbl, b, a in ns]
    if FAST:
        if not any(a.get("web") for _, _, a in ns):  # 앱 자체 화면은 드물고 작다. WDA 가 계산한 visible 로 다시 읽는다
            return parse_source(d.source())
        for b, a, v in geo_visible(ns):
            a["visible"] = "true" if v else "false"
        if VISCHECK:  # 디버그: WDA 가 계산한 visible 과 다른 버튼, 링크를 적는다
            full = {(l, a.get("type"), a.get("x"), a.get("y")): a.get("visible") for l, _, a in parse_source(d.source())}
            for l, b, a in ns:
                w = full.get((l, a.get("type"), a.get("x"), a.get("y")))
                if l and kind(a) in ("Button", "Link", "Switch") and w is not None and w != a["visible"]:
                    print("   visible 불일치:", l[:24], kind(a), list(b), "WDA", w, flush=True)
    return ns


_video_depth = 0


def close_video(ns) -> bool:
    """상세의 동영상이 전체 화면 재생기로 떠서 화면을 덮고 있으면 닫는다. 닫았으면 True.
    재생기가 떠 있는 동안은 웹 화면이 덤프에는 그대로 나오지만 탭은 전부 재생기가 받는다.
    재생기는 웹뷰 밖의 '미디어' 노드로 알아본다. 조작부는 몇 초 뒤 숨으므로 화면을 한 번 눌러 띄운 뒤 닫기를 누른다."""
    global _video_depth
    if not any(lbl == "미디어" and not a.get("web") for lbl, _, a in ns):
        return False
    _video_depth += 1
    try:
        for _ in range(4):
            d.check_front()
            raw = parse_source(d.source(fast=True))  # 재생기가 떠 있을 때 visible 계산은 십몇 초씩 걸린다
            if not any(lbl == "미디어" and not a.get("web") for lbl, _, a in raw):
                print(time.strftime("%H:%M:%S"), "   동영상 재생기를 닫음", flush=True)
                return True
            mini = next((b for lbl, b, a in raw if lbl == "비디오 최소화" and kind(a) == "Button" and not a.get("web")), None)
            close = None if mini is None else next(
                (b for lbl, b, a in raw if lbl == "닫기" and kind(a) == "Button" and not a.get("web")
                 and b[2] <= mini[0] and abs(b[1] - mini[1]) < 12), None)
            if close is None:
                print(time.strftime("%H:%M:%S"), "   재생기 조작부:", [lbl for lbl, _, a in raw if not a.get("web") and kind(a) == "Button"][:12], flush=True)
                d.tap(W / 2, H * 0.3)  # 조작부 띄우기
                time.sleep(0.7)
                continue
            d.tap((close[0] + close[2]) / 2, (close[1] + close[3]) / 2)
            time.sleep(1.0)
        return True
    finally:
        _video_depth -= 1


def geo_visible(ns):
    """visible 속성 없이 읽은 웹 화면에서 보이는 노드를 위치로 가린다: [(bounds, attrs, 보임)].
    크기가 있고 가운데가 화면 안이면 보이는 것으로 본다. 화면 위쪽에 걸려 잘린 노드(접힌 헤더)와,
    고정된 헤더나 탭 줄 밑으로 말려 올라간 웹 노드는 뺀다."""
    bands = [b for lbl, b, a in ns if a.get("web") and (
        (kind(a) == "Link" and lbl in (BACK, TAB)) or (kind(a) == "Button" and lbl in HOME_TABS))]
    limit = max((b[3] for b in bands), default=0)
    out = []
    for _, b, a in ns:
        cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
        v = b[2] > b[0] and b[3] > b[1] and 0 <= cx <= W and 0 <= cy <= H and (b[1] >= 0 or b[3] - b[1] > H / 2)
        if v and a.get("web") and cy < limit and b[3] - b[1] > 60:  # 헤더와 탭 줄의 버튼(높이 44)은 그대로 둔다
            v = False
        out.append((b, a, v))
    return out


def web_shift(ns) -> int:
    """웹 콘텐츠 좌표가 실제 화면보다 아래로 밀린 양 (포인트).

    목록을 스크롤한 뒤에는 웹뷰 안 노드의 좌표가 통째로 10~25 포인트 밀려서 나올 때가 있다.
    고정 헤더까지 같이 밀리고 웹뷰 노드 자체는 밀리지 않으므로 둘을 견주면 밀린 양이 나온다.
    헤더의 돌아가기는 펼쳐져 있으면 위쪽이, 접혀 있으면 아래쪽이 웹뷰 맨 위와 맞아야 한다."""
    tops = [b[1] for _, b, a in ns if a.get("type") == "XCUIElementTypeWebView"]
    back = next((b for lbl, b, a in ns if lbl == BACK and a.get("web")), None)
    if back is None or not tops:
        return 0
    s = min((back[1] - min(tops), back[3] - min(tops)), key=abs)
    return s if abs(s) <= 40 else 0


def kind(a) -> str:
    return a.get("type", "").removeprefix("XCUIElementType")


def shown(a) -> bool:
    return a.get("visible") == "true"


def find(ns, label, kinds=None, prefix=False, hidden=False, web=False):
    """라벨이 맞는 첫 노드의 bounds. kinds 는 ("Button", "Link") 같은 종류, hidden 이면 화면 밖 노드도,
    web 이면 웹뷰 안 노드만 찾는다."""
    for lbl, b, a in ns:
        if (lbl.startswith(label) if prefix else lbl == label) and (hidden or shown(a)) \
                and (kinds is None or kind(a) in kinds) and (not web or a.get("web")):
            return b
    return None


def has(ns, label, prefix=False) -> bool:
    return find(ns, label, prefix=prefix, hidden=True) is not None


def tap(b):
    d.tap((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


def wait_for(fn, timeout: float = 6, interval: float = 0.15):
    """fn(ns) 가 참을 돌려줄 때까지 화면을 다시 읽는다. (값, ns) 또는 (None, 마지막 ns)."""
    end = time.time() + timeout
    ns = []
    while True:
        ns = nodes()
        value = fn(ns)
        if value:
            return value, ns
        if time.time() >= end:
            return None, ns
        time.sleep(interval)


# ---- 화면 판별 -------------------------------------------------------------

def cards(ns):
    """목록의 상품 카드 [(name, bounds)] (위에서 아래, 왼쪽에서 오른쪽). 화면 밖 카드도 들어 있다.

    카드 하나가 이미지 링크와 글자 링크 두 개로 잡히고 둘 다 라벨이 상품명 전체다.
    2열 그리드라 링크 폭이 화면 폭의 45% 쯤이다 (선물하기 홈의 가로 캐러셀 카드는 40% 쯤이라 걸러진다)."""
    box = {}
    for label, b, a in ns:
        width = b[2] - b[0]
        if kind(a) != "Link" or not label or b[0] < 0 or b[2] > W or not 0.42 * W <= width <= 0.48 * W:
            continue
        o = box.get(label)
        if o is None:
            box[label] = b
        elif o[0] == b[0] and abs(b[1] - o[3]) <= 12:  # 같은 카드의 이미지 아래 글자 링크
            box[label] = (o[0], o[1], max(o[2], b[2]), b[3])
    return sorted(box.items(), key=lambda x: (x[1][1], x[1][0]))


def on_detail(ns) -> bool:
    """상품 상세: 하단 공유 버튼 + 상품명: 노드."""
    return find(ns, SHARE, ("Button",)) is not None and has(ns, "상품명:")


def on_screen(b) -> bool:
    return 0 <= (b[0] + b[2]) / 2 <= W and 0 <= (b[1] + b[3]) / 2 <= H


def home_tab(ns):
    """체험단 홈 페이지의 `모집중 체험단` 버튼 bounds. 그 페이지가 아니면 None."""
    hit = [find(ns, lbl, ("Button",), hidden=True, web=True) for lbl in HOME_TABS]
    if not all(hit):
        return None
    on = any(lbl == HOME_TABS[0] and kind(a) == "Button" and (a.get("value") == "1" or "Selected" in a.get("traits", ""))
             for lbl, _, a in ns)
    return hit[0] if on else None  # `신청한 체험단` 쪽이 골라져 있으면 목록으로 보지 않는다


def on_home(ns) -> bool:
    """체험단 홈: 모집 중인 체험단 전체가 최근 등록순으로 나오는 페이지 (`총 N개`, 스크롤하면 이어서 불러온다).
    선물하기 홈의 체험단 탭과 달리 위쪽 배너가 없고 더보기 버튼도 없다."""
    tab = home_tab(ns)
    return tab is not None and on_screen(tab) and find(ns, SHARE, ("Button",)) is None and bool(cards(ns))


def home_total(ns):
    """체험단 홈의 `총 N개`. 못 읽으면 None."""
    for lbl, _, a in ns:
        if a.get("web") and lbl.startswith("총 ") and lbl.endswith("개") and lbl[2:-1].replace(",", "").isdigit():
            return int(lbl[2:-1].replace(",", ""))
    return None


def on_list(ns) -> bool:
    """체험단 목록: 상단 탭 줄의 체험단이 화면 안에 있고 2열 카드가 있다. 체험단 홈 페이지도 목록이다.
    탭 링크의 visible 값은 스크롤 위치에 따라 틀릴 때가 있어서 위치로 본다."""
    if on_home(ns):
        return True
    tab = find(ns, TAB, ("Link",), hidden=True)
    return tab is not None and on_screen(tab) and find(ns, SHARE, ("Button",)) is None and bool(cards(ns))


def sheet_open(ns) -> bool:
    """위시 동의 시트나 옵션 시트가 떠 있다 (시트가 뜨면 뒤쪽 화면의 헤더는 덤프에서 빠진다)."""
    if find(ns, BACK, web=True) is not None:
        return False
    return any(find(ns, lbl, ("Button",), web=True) for lbl in (*SHEET_BUTTONS, DETAIL_APPLY))


def session_expired(ns) -> bool:
    return has(ns, "사용자 인증에 실패", prefix=True)


def extra_close(ns):
    """헤더 오른쪽 위 X 가 아닌 닫기/확인 버튼 (팝업, 시트). 헤더 X 를 누르면 선물하기가 통째로 닫힌다.
    선물하기 웹뷰 안의 버튼만 본다. 채팅방 같은 앱 자체 화면의 확인 버튼은 무엇을 확정하는지 알 수 없어 누르지 않는다."""
    hit = [b for lbl, b, a in ns if lbl in ("닫기", "확인") and kind(a) == "Button" and shown(a) and a.get("web")
           and b[1] > 0.13 * H]
    return max(hit, key=lambda b: b[1]) if hit else None


def session_close(ns):
    """세션 만료 팝업의 닫기. 이 팝업의 닫기는 Button 이 아니라 Link 로 잡힌다."""
    hit = [b for lbl, b, a in ns if lbl == "닫기" and kind(a) in ("Button", "Link") and shown(a) and a.get("web")
           and b[1] > 0.13 * H]
    return max(hit, key=lambda b: b[1]) if hit else None


def list_window(ns):
    """목록에서 카드를 눌러도 되는 세로 범위. 위는 탭 줄 아래, 아래는 하단 메뉴 위."""
    tab = home_tab(ns) or find(ns, TAB, ("Link",), hidden=True)
    top = (tab[3] if tab else 0.16 * H) + 20
    navs = [b[1] for lbl, b, a in ns if lbl == "탐색" and H / 2 < b[1] < H - 10]
    bottom = (min(navs) if navs else H - 50) - 12  # 아래로 스크롤하면 하단 메뉴가 화면 밖으로 내려간다
    return top, bottom


# ---- 이동 ------------------------------------------------------------------

def scroll_step() -> float:
    """끌기 한 번에 움직일 수 있는 거리 (scroll_by 가 더 끄는 만큼을 뺀 값)."""
    return (H - 70 - 0.22 * H) / 1.07


def scroll_by(dy: float):
    """페이지를 dy 포인트만큼 위로 올린다 (음수면 내린다). 두 열 사이 빈 틈을 잡고 끈다."""
    top, bottom = 0.22 * H, H - 130
    step = scroll_step()
    for _ in range(math.ceil(abs(dy) / step - 0.02)):
        part = max(-step, min(step, dy))
        dy -= part
        # 바로 떼면 관성으로 180포인트쯤 더 굴러가므로 마지막 30포인트를 천천히 끌고 뗀다 (wda.swipe 의 tail).
        # 끌기 시작할 때 스크롤로 잡히지 않는 만큼(끈 거리의 7% + 10포인트)을 더 끈다.
        extra = 10 + 0.07 * abs(part)
        if part > 0:
            d.swipe(W / 2, bottom, W / 2, max(60, bottom - part - extra), duration=0.3, tail=30)
        else:
            d.swipe(W / 2, top, W / 2, min(H - 60, top - part + extra), duration=0.3, tail=30)


# 손을 바로 떼는 빠른 쓸기는 관성으로 (100 + 0.553 * 속도) 포인트를 굴러간다. iPhone 14 Pro 에서 500포인트를
# 0.2 / 0.12 / 0.08초에 끌어 잰 값(1485 / 2450 / 3550)에 맞춘 식이다. 멈출 때까지 4초쯤 걸리므로
# 끌기 세 번(한 번에 550포인트, 1.5초)으로 못 가는 거리에만 쓴다.
FLICK_MIN = 1700
FLICK_DRAG = 500


def flick_by(need: float, getter, at_end: bool = False) -> bool:
    """need 포인트를 관성으로 한 번에 넘기고 멈출 때까지 기다린다. 쓸었으면 True.
    멈춘 자리는 100포인트쯤 어긋날 수 있다. bring 이 다시 읽어 모자란 만큼 scroll_by 로 맞춘다.
    at_end 는 대상이 페이지 맨 끝에 있을 때다 (더보기 버튼). 지나칠 수 없으니 가장 세게 쓸고, 끝에 닿으면 바로 멈춘다."""
    if at_end and abs(need) > 900:
        drag, dur = 600, 0.05
    elif abs(need) >= FLICK_MIN:
        drag = FLICK_DRAG
        dur = max(0.05, min(0.25, drag * 0.553 / (abs(need) - 100)))
    else:
        return False
    top, bottom = 0.22 * H, H - 130
    if need > 0:
        d.swipe(W / 2, bottom, W / 2, bottom - drag, duration=dur, hold=0)
    else:
        d.swipe(W / 2, top, W / 2, top + drag, duration=dur, hold=0)
    prev, end = None, time.time() + 7
    while time.time() < end:  # 관성이 다 풀릴 때까지 3~4초
        b = getter(nodes())
        if b is None or (prev is not None and abs(prev - b[1]) <= 1):
            break
        prev = b[1]
        time.sleep(0.15)
    return True


_moving = False  # 쓸어 내린 목록이 아직 굴러가는 중일 수 있다


def settle(getter, timeout: float = 5.0):
    """getter 가 가리키는 노드가 두 번 연속 같은 자리에 있을 때까지 기다린다."""
    prev, end = None, time.time() + timeout
    while time.time() < end:
        b = getter(nodes())
        if b is not None and prev is not None and abs(b[1] - prev) < 1:
            return
        prev = b[1] if b is not None else None
        time.sleep(0.15)


def load_more(ns):
    """체험단 홈에서 목록 끝까지 쓸어 내려 다음 카드를 불러온다. 다시 읽은 ns 를 돌려준다 (카드가 늘지 않았을 수도 있다)."""
    global _moving
    count = len(cards(ns))
    bottom = H - 130
    d.swipe(W / 2, bottom, W / 2, bottom - 600, duration=0.05, hold=0)
    _, ns = wait_for(lambda ns: len(cards(ns)) > count, timeout=4.0)  # 여기서는 멈출 때까지 기다리지 않는다
    _moving = True  # 누를 카드가 있을 때만 bring 이 멈추기를 기다린다
    return ns


def bring(getter, tries: int = 14, at_end: bool = False):
    """목록에서 getter(ns) 가 돌려주는 bounds 를 누를 수 있는 곳까지 스크롤한다. 누를 점 (x, y), 없으면 None.

    대상을 화면 가운데로 가져오지 않고 범위 안에 들어올 만큼만 움직인다."""
    global _moving
    prev = None
    t0, trace = time.time(), []
    if _moving:
        settle(getter)
        _moving = False
    for _ in range(tries + 6):
        ns = nodes()
        if TRACE and getter(ns) is not None:
            trace.append(f"{time.time() - t0:.1f}s y={getter(ns)[1]:.0f}")
        if on_detail(ns):  # 끌기가 탭으로 들어가 상세가 열렸다
            go_back(ns)
            time.sleep(1.2)
            continue
        if not on_list(ns):
            raise WrongScreen("스크롤 중 목록 화면이 아님")
        b = getter(ns)
        if b is None:
            return None
        top, bottom = list_window(ns)
        lo, hi = max(b[1], top), min(b[3], bottom)
        if hi - lo >= min(80, 0.6 * (b[3] - b[1])):  # 카드는 80포인트, 작은 버튼은 높이의 60%가 보이면 누른다
            if prev is None or abs(prev[1] - b[1]) > 2:  # 화면이 아직 움직이는 중이면 탭이 먹지 않는다. 두 번 읽어 같은 자리일 때 누른다
                prev = b
                time.sleep(0.2)
                continue
            if TRACE:
                print(time.strftime("%H:%M:%S"), "   찾아가기:", " > ".join(trace), flush=True)
            return b[0] + (b[2] - b[0]) * 0.35, (lo + hi) / 2  # 오른쪽 아래 맨 위로 버튼을 피해 왼쪽을 누른다
        mid = (b[1] + b[3]) / 2
        center = mid - (top + bottom) / 2  # 대상을 화면 가운데에 놓는 거리
        if (at_end and abs(center) > 900) or abs(center) >= FLICK_MIN:  # 먼 거리는 관성을 써서 한 번에 넘긴다
            if TRACE:
                trace.append(f"쓸기 {center:.0f}")
            flick_by(center, getter, at_end)
            prev = None
            continue
        # 끌기 횟수는 대상이 화면에 들어오는 데 필요한 만큼만 쓰고, 그 안에서 대상을 가는 방향의 먼 쪽 끝까지 보낸다.
        # 그래야 다음 줄 카드까지 화면에 들어와 다음 상품은 스크롤 없이 누른다.
        half = min((b[3] - b[1]) / 2 + 24, (bottom - top) / 2)  # 끌기가 10포인트쯤 어긋나도 대상이 잘리지 않게 여유를 둔다
        down = mid > (top + bottom) / 2
        least = (mid + half - bottom) if down else (mid - half - top)  # 대상 전체가 화면에 들어오는 최소 거리
        far = (mid - half - top) if down else (mid + half - bottom)  # 먼 쪽 끝에 놓는 거리
        step = scroll_step()
        limit = max(1, math.ceil(abs(least) / step)) * step
        need = least if at_end else max(-limit, min(limit, far))  # 페이지 끝의 버튼은 들어올 만큼만 움직인다
        if TRACE:
            trace.append(f"끌기 {need:.0f}")
        scroll_by(need)
        prev = None
    raise WrongScreen("누를 곳까지 스크롤하지 못함")


def go_back(ns=None) -> bool:
    """한 단계 뒤로. 시트는 닫고, 그 밖에는 헤더의 돌아가기를 누르고, 팝업은 닫는다.
    선물하기 웹뷰 안에서만 움직인다. 누를 게 없으면 False."""
    ns = ns if ns is not None else nodes()
    if has(ns, WISH_ERROR, prefix=True):  # 이 팝업이 시트의 닫기 손잡이를 덮고 있다. 먼저 취소로 닫는다
        b = find(ns, "취소", ("Button",), web=True)
        if b is not None:
            tap(b)
            return True
    if sheet_open(ns):
        b = extra_close(ns)  # 위시 동의 시트는 위쪽 닫기 손잡이로만 닫힌다
        if b is not None:
            tap(b)
        else:  # 옵션 시트는 닫기 버튼이 없고 바깥을 누르면 닫힌다
            d.tap(W / 2, 0.2 * H)
        return True
    b = find(ns, BACK, web=True)
    if b is not None and b[1] >= 0:
        tap(b)
        return True
    b = extra_close(ns)
    if b is not None:
        tap(b)
        return True
    return False


def screen_sig(ns):
    return (on_list(ns), on_detail(ns), sheet_open(ns), find(ns, BACK, web=True) is not None, len(ns) // 8)


def wait_change(before, timeout: float = 1.6):
    """before 화면에서 다른 화면으로 넘어갈 때까지 기다린다 (고정 대기 대신). 넘어간 뒤 0.2초 더 둔다."""
    sig = screen_sig(before)
    wait_for(lambda ns: screen_sig(ns) != sig, timeout=timeout)
    time.sleep(0.2)


def ensure_list(max_back: int = 6):
    """목록이 나올 때까지 뒤로 간다. 목록 화면의 ns 를 돌려준다."""
    for _ in range(max_back + 1):
        ns = nodes()
        if on_list(ns):
            return ns
        if not go_back(ns):
            break
        wait_change(ns, 1.6)
    raise WrongScreen("목록 화면으로 돌아오지 못함")


def back_to_origin():
    """신청을 끝낸 뒤, 상품을 눌렀던 원래 목록으로 돌아간다. 목록 화면의 ns 를 돌려준다.

    체험단 홈에서 신청했으면 완료 팝업을 닫는 것만으로 원래 위치에 돌아온다.
    체험단 탭에서 신청했으면 팝업을 닫을 때 새 목록이 맨 위에서 열린다 (더보기로 불러온 카드도 없다). 여기서 돌아가기를
    두 번 누르면 상세를 거쳐 원래 목록이 스크롤 위치와 불러온 카드 그대로 나온다."""
    _, ns = wait_for(on_list, timeout=3.0)
    if on_home(ns):  # 체험단 홈에서 신청했으면 팝업을 닫는 것만으로 원래 위치에 돌아와 있다
        return ns
    if not on_list(ns):
        return ensure_list()
    for arrived in (on_detail, on_list):
        b = find(ns, BACK, web=True)
        if b is None or b[1] < 0:
            return ensure_list()
        tap(b)
        ok, ns = wait_for(arrived, timeout=3.0)
        if not ok:
            return ensure_list()
    time.sleep(0.2)
    return ns


def open_home() -> bool:
    """선물하기 안에서 체험단 홈으로 간다: 하단 메뉴의 선물함 > `선물 체험단 N개 모집중`. 못 가면 False.
    하단 메뉴는 아래로 스크롤하면 숨으므로 안 보이면 조금 올려서 띄운다."""
    lifted = False
    for _ in range(8):
        ns = nodes()
        if on_home(ns):
            return True
        link = next((b for lbl, b, a in ns if a.get("web") and kind(a) == "Link"
                     and lbl.startswith("선물 체험단") and lbl.endswith("모집중")), None)
        if link is not None:  # 선물함 화면
            mid = (link[1] + link[3]) / 2
            if not 0.2 * H < mid < H - 150:
                scroll_by(mid - H / 2)
                continue
            tap(link)
            wait_for(on_home, timeout=4.0)
            continue
        nav = next((b for lbl, b, a in ns if a.get("web") and kind(a) == "Link" and lbl.startswith("선물함")
                    and H / 2 < b[1] < H - 10), None)
        if nav is None:
            if not any(a.get("web") for _, _, a in ns):  # 선물하기 밖이다
                return False
            if on_detail(ns) or sheet_open(ns) or lifted:  # 상세와 시트에는 하단 메뉴가 없다
                if not go_back(ns):
                    return False
                wait_change(ns, 2.0)
                lifted = False
            else:
                scroll_by(-200)
                lifted = True
            continue
        tap(nav)
        wait_change(ns, 3.0)
    return False


_started = False


def open_trial_tab(reload: bool = False):
    """메신저 앱 친구 탭 상단 선물하기 > 체험단 탭으로 들어간다. 목록 화면의 ns 를 돌려준다.

    reload 면 목록이 떠 있어도 탭을 다시 눌러 새로 불러온다 (불러올 때마다 다른 상품이 나온다)."""
    global _started
    bundle = app_bundle()
    if d.locked():
        raise SystemExit("아이폰이 잠겨 있다. 잠금을 풀고 다시 실행해 주세요")
    if not _started:  # 앱을 앞으로 가져오는 건 실행을 시작할 때 한 번뿐이다
        if d.active_bundle() != bundle:
            d.activate(bundle)
            time.sleep(2)
        d.guard_app(bundle)
        _started = True
    d.check_front()  # 도중에 다른 앱이 앞에 와 있으면 사용자가 폰을 쓰는 중이다. 끌어오지 않고 멈춘다 (WrongApp)
    tried_home = False
    for _ in range(25):
        ns = nodes()
        if session_expired(ns):  # 선물하기 세션 만료: 닫으면 선물하기가 종료된다
            b = session_close(ns)
            if b is None:
                raise WrongScreen("세션 만료 팝업을 닫지 못함")
            tap(b)
            time.sleep(2)
            continue
        if on_list(ns) and not reload:
            return ns
        if on_home(ns):  # 새로 불러온다: 맨 위로 올려 하단 메뉴를 띄우고 선물함을 거쳐 다시 들어온다
            reload = False
            up = find(ns, "맨 위로", ("Button",), web=True)
            if up is not None:
                tap(up)
                time.sleep(1.2)
                ns = nodes()
            nav = next((b for lbl, b, a in ns if a.get("web") and kind(a) == "Link" and lbl.startswith("선물함")
                        and H / 2 < b[1] < H - 10), None)
            if nav is not None:
                tap(nav)
                wait_for(lambda ns: not on_home(ns), timeout=3.0)
                open_home()
            continue
        if USE_HOME and not tried_home and any(a.get("web") for _, _, a in ns):  # 선물하기 안이면 체험단 홈으로 간다
            tried_home = True
            if open_home():
                reload = False
            continue
        tab = find(ns, TAB, ("Link",), hidden=True)
        if tab is not None:  # 선물하기 안, 상단 탭 줄이 있는 화면
            popup = None if on_list(ns) else extra_close(ns)
            if popup is not None:  # 선물하기 홈의 광고 팝업
                tap(popup)
                time.sleep(1.2)
            elif 8 <= tab[0] and tab[2] <= W - 8 and tab[1] >= 0:
                tap(tab)
                reload = False
                time.sleep(2.5)
            elif tab[1] < 0:  # 탭 줄이 위로 말려 올라갔다
                scroll_by(-0.3 * H)
            else:  # 탭 줄은 가로 스크롤이라 오른쪽 끝 체험단이 가려져 있다
                y = (tab[1] + tab[3]) / 2
                if tab[0] >= 8:
                    d.swipe(W - 50, y, 50, y, duration=0.3)
                else:
                    d.swipe(50, y, W - 50, y, duration=0.3)
                time.sleep(0.6)
            continue
        if go_back(ns):  # 상세, 시트, 신청 페이지
            time.sleep(1.2)
            continue
        gift = [b for lbl, b, a in ns if lbl == "선물하기" and kind(a) == "Button" and shown(a) and b[3] < 0.2 * H]
        if gift:  # 친구 탭 상단
            tap(gift[0])
            time.sleep(3)
            continue
        friends = [b for lbl, b, a in ns if lbl == "친구" and kind(a) == "Button" and shown(a) and b[1] > 0.85 * H]
        if friends:  # 다른 탭
            tap(friends[0])
            time.sleep(1.5)
            continue
        prev = [b for lbl, b, a in ns if lbl == "이전" and kind(a) == "Button" and shown(a) and b[3] < 0.15 * H]
        if prev:  # 채팅방 안
            tap(prev[0])
            time.sleep(1.5)
            continue
        raise WrongScreen("선물하기로 가는 길을 찾지 못함")
    raise WrongScreen("체험단 탭을 열지 못함")


# ---- 신청 흐름 (apply.py 와 trace.py 가 함께 쓴다) ---------------------------

def detail_state(timeout: float = 8):
    """상세 하단 버튼으로 상태를 판별한다: applied / open / other:<버튼 글자> / timeout. (상태, ns)"""
    end = time.time() + timeout
    while time.time() < end:
        ns = nodes()
        if has(ns, "이미 신청한 체험단", prefix=True):
            return "applied", ns
        share = find(ns, SHARE, ("Button",))
        if share is not None:
            for lbl, b, a in ns:  # 공유 버튼 오른쪽에 붙은 버튼이 신청 버튼 자리다
                if kind(a) == "Button" and shown(a) and lbl and b[0] >= share[2] and abs(b[1] - share[1]) < 12:
                    return ("open" if lbl == DETAIL_APPLY else "other:" + lbl), ns
        time.sleep(0.15)
    return "timeout", []


def detail_title(ns) -> str:
    """상세의 상품명. 화면에 안 보이는 '상품명:' 노드 바로 다음 글자 노드다."""
    for i, (lbl, _, _) in enumerate(ns[:-1]):
        if lbl == "상품명:":
            return ns[i + 1][0]
    return ""


def sheet_apply(ns):
    """옵션 시트의 신청 버튼. 상세의 신청 버튼과 글자가 같아서 공유 버튼이 안 보이는지로 구분한다."""
    if find(ns, SHARE, ("Button",)) is not None:
        return None
    for lbl, b, a in ns:
        if lbl == DETAIL_APPLY and kind(a) == "Button" and shown(a) and a.get("enabled") == "true":
            return b
    return None


def start_apply(ns, allow_wish: bool = True) -> str:
    """상세의 신청 버튼을 누르고 다음 단계가 뜰 때까지 간다.

    돌려주는 값: option(옵션 시트) / sheet(옵션 없이 신청 버튼만) / submit(신청 페이지) / wish(위시 동의 앞에서 멈춤)
    / wish_error(위시 동의가 거절됨) / timeout"""
    share = find(ns, SHARE, ("Button",))
    btn = next(b for lbl, b, a in ns if lbl == DETAIL_APPLY and kind(a) == "Button" and shown(a) and b[0] >= share[2])
    tap(btn)
    end = time.time() + 10
    while time.time() < end:
        ns = nodes()
        if has(ns, WISH_ERROR, prefix=True):
            return "wish_error"
        wish = find(ns, "위시에 담고 신청하기", ("Button",))
        if wish is None and has(ns, WISH_NOTICE):  # 2026-12 개편: 버튼이 동의하기로 바뀜
            wish = find(ns, "동의하기", ("Button",))
        if wish is not None:
            if not allow_wish:
                return "wish"
            tap(wish)
            wait_for(lambda ns: find(ns, "동의하기", ("Button",)) is None
                     and find(ns, "위시에 담고 신청하기", ("Button",)) is None, timeout=2.5)  # 동의 시트가 내려갈 때까지
            continue
        if find(ns, OPTION_PROMPT, ("Button",)):
            return "option"
        if find(ns, SUBMIT, ("Button",)):
            return "submit"
        if sheet_apply(ns):
            return "sheet"
        time.sleep(0.15)
    return "timeout"


def option_nodes(ns, dd):
    """열린 드롭다운 위쪽에 쌓이는 옵션 [(글자, bounds, 보임)]. 옵션 줄은 드롭다운보다 조금 안쪽으로 들어가 있다."""
    out = []
    for lbl, b, a in ns:
        if kind(a) != "Button" or not lbl or lbl in SHEET_BUTTONS or b[3] > dd[1] + 4:
            continue
        if not (dd[0] < b[0] <= dd[0] + 6 and dd[2] - 6 <= b[2] < dd[2]):
            continue
        sold_out = a.get("enabled") != "true" and "품절" not in lbl
        out.append((lbl + (" (품절)" if sold_out else ""), b, shown(a)))
    return sorted(out, key=lambda x: x[1][1])


def tap_option(index: int, dd) -> bool:
    """index 번째 옵션을 누른다. 목록이 길어 화면 밖이면 옵션 목록 안에서 끌어 온다."""
    for _ in range(8):
        opts = option_nodes(nodes(), dd)
        if index >= len(opts):
            return False
        _, b, vis = opts[index]
        if vis and b[1] >= 0.12 * H:
            tap(b)
            return True
        mid = (0.2 * H + dd[1]) / 2
        move = max(-0.3 * H, min(0.3 * H, mid - (b[1] + b[3]) / 2))
        d.swipe(W / 2, mid, W / 2, mid + move, duration=0.4)
        time.sleep(0.5)
    return False


def choose_option(p):
    """옵션 시트에서 옵션을 고른다. 고른 옵션 문자열 목록, 또는 사유 문자열(실패).
    드롭다운이 이어서 나오면(색상 > 사이즈) 최대 3단계까지 고른다."""
    picked = []
    for _ in range(3):
        dd = find(nodes(), OPTION_PROMPT, ("Button",))
        if dd is None:
            return picked
        tap(dd)
        texts, last, end = [], None, time.time() + 2.5
        while time.time() < end:  # 옵션 목록이 다 펼쳐질 때까지: 두 번 읽어 같은 목록이면 멈춘 것이다
            time.sleep(0.2)
            ns = nodes()
            dd = find(ns, OPTION_PROMPT, ("Button",)) or dd
            got = [(t, b[1]) for t, b, _ in option_nodes(ns, dd)]
            if got and got == last:
                texts = [t for t, _ in got]
                break
            last = got
        if not texts:
            return "옵션 목록을 못 읽음"
        i = pick_option(texts, p)
        print(time.strftime("%H:%M:%S"), "   옵션 목록:", " | ".join(texts)[:400], flush=True)
        if isinstance(i, str):
            return i
        if not tap_option(i, dd):
            return "옵션을 누르지 못함: " + texts[i]
        picked.append(texts[i])
        wait_for(lambda ns, dd=dd, texts=texts: [t for t, _, _ in option_nodes(ns, dd)] != texts, timeout=1.5)  # 목록이 접힐 때까지
        time.sleep(0.3)
    return picked


def to_submit_page() -> bool:
    """옵션 시트의 신청 버튼을 눌러 신청 페이지로 간다 (이미 신청 페이지면 그대로)."""
    if find(nodes(), SUBMIT, ("Button",)) is None:
        b, _ = wait_for(sheet_apply, timeout=3)
        if b is None:
            return False
        tap(b)
    btn, _ = wait_for(lambda ns: find(ns, SUBMIT, ("Button",)), timeout=8)
    return btn is not None


def submit() -> bool:
    """신청 페이지에서 신청 완료하기를 누르고 완료 팝업을 닫는다. 완료 팝업을 봤으면 True."""
    time.sleep(0.5)  # 위시 토스트(목록보기)가 하단을 덮고 있으면 첫 탭이 먹지 않는다
    done = None
    for _ in range(3):
        ns = nodes()
        if has(ns, DONE_PREFIX, prefix=True):
            done = True
            break
        b = find(ns, SUBMIT, ("Button",))
        if b is None:
            break
        tap(b)
        done, ns = wait_for(lambda ns: has(ns, DONE_PREFIX, prefix=True), timeout=6)
        if done:
            break
    if not done:
        done, ns = wait_for(lambda ns: has(ns, DONE_PREFIX, prefix=True), timeout=6)
    if not done:
        return False
    b = extra_close(ns)
    if b is not None:
        tap(b)
        wait_for(lambda ns: not has(ns, DONE_PREFIX, prefix=True), timeout=2.5)  # 팝업이 닫히면 목록으로 돌아간다
        time.sleep(0.2)
    return True


def load_json(path: Path, default):
    return json.loads(path.read_text()) if path.exists() else default


def save_json(path: Path, data):
    LOCAL.mkdir(exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2))
