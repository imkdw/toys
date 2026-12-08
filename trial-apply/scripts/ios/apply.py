"""체험단 목록을 여러 번 다시 불러오며 기준에 맞는 상품을 신청한다 (아이폰).

안드로이드용 scripts/apply.py 와 판정, 결과 파일, 옵션이 같다. 다른 점은 목록을 읽는 방식이다.
아이폰은 덤프 한 번에 불러온 카드 전부(98개쯤)가 들어오므로, 카드 이름을 먼저 다 읽고 신청할 카드만 찾아가 누른다.

사용: apply.py [--limit N] [--only 상품명일부] [--passes N] [--deep]
"""
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import trial_ios
from trial_ios import (  # noqa: E402
    LOCAL, MORE, RESULTS, WrongApp, WrongScreen, bring, cards, choose_option, d, detail_state, detail_title,
    ensure_list, find, load_json, nodes, open_trial_tab, save_json, start_apply, submit, to_submit_page,
)

from classify import classify  # noqa: E402

OVERRIDES = load_json(LOCAL / "overrides.json", {})
results = load_json(RESULTS, {})
limit = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else 9999
passes = int(sys.argv[sys.argv.index("--passes") + 1]) if "--passes" in sys.argv else 30
deep = "--deep" in sys.argv  # 패스마다 더보기를 끝까지 눌러 풀 전체를 훑는다
only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
FINAL = ("신청 완료", "이미 신청됨", "맞는 사이즈 없음", "제외", "질문", "신청 불가")


class SessionExpired(WrongScreen):
    pass


class WishRefused(RuntimeError):
    pass


wish_errors = 0


def plan_for(name):
    if name in OVERRIDES:
        return OVERRIDES[name]
    mode, why, policy = classify(name)
    return {"mode": mode, "why": why, **policy}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def record(name, status, **extra):
    results[name] = {"status": status, **extra, "at": time.strftime("%Y-%m-%d %H:%M")}
    save_json(RESULTS, results)
    log("=>", status, extra or "", "|", name[:40])


def done(n):
    return str(results.get(n, {}).get("status", "")).startswith(FINAL)


TIMING = os.environ.get("TRIAL_TIMING") == "1"
_marks = []


def mark(tag):
    _marks.append((tag, time.time()))


def timing_report():
    if not TIMING or len(_marks) < 2:
        _marks.clear()
        d.timing.clear()
        return
    steps = " ".join(f"{b[0]}={b[1] - a[1]:.1f}" for a, b in zip(_marks, _marks[1:]))
    calls = " ".join(f"{k}:{n}x{t:.1f}s" for k, (n, t) in sorted(d.timing.items(), key=lambda x: -x[1][1])[:6])
    log(f"   시간 {_marks[-1][1] - _marks[0][1]:.1f}s | {steps} | {calls}")
    _marks.clear()
    d.timing.clear()


def process(name, p):
    """상세가 열린 상태에서 신청 완료까지 간다. 끝나면 목록으로 돌아온다."""
    try:
        return _process(name, p)
    finally:
        mark("목록복귀")


def _process(name, p):
    state, ns = detail_state()
    mark("상세")
    title = detail_title(ns)
    if title and title.strip() != name.strip():
        log("상세 상품명 불일치:", title[:40])
    if state == "applied":
        record(name, "이미 신청됨")
        return ensure_list()
    if state == "timeout":  # 상세가 안 열렸다. 세션 만료 팝업이면 다시 들어가서 재시도하고, 아니어도 확정 기록은 하지 않는다
        ns = trial_ios.nodes()
        if trial_ios.session_expired(ns):  # 닫기를 누르면 선물하기가 종료된다. 패스를 다시 시작해 새로 들어간다
            b = trial_ios.session_close(ns)
            if b is not None:
                trial_ios.tap(b)
                time.sleep(3)
            raise SessionExpired("선물하기 세션 만료, 다시 들어간다")
        record(name, "확인 필요", detail="상세 화면이 안 열림")
        return ensure_list()
    if state != "open":
        record(name, "신청 불가", button=state)
        return ensure_list()

    global wish_errors
    stage = start_apply(ns)
    mark("동의")
    if stage == "wish_error":  # 동의 처리를 완료하지 못했어요 (취소 / 다시시도). 위시가 가득 찼을 때로 보인다
        wish_errors += 1
        record(name, "확인 필요", detail="위시 동의가 거절됨")
        ensure_list()
        if wish_errors >= 3:
            raise WishRefused("위시 동의가 세 번 연속 거절됨. 위시 목록이 가득 찼는지 확인해 주세요")
        return
    wish_errors = 0
    picked = []
    if stage == "option":
        picked = choose_option(p)
        mark("옵션")
        if isinstance(picked, str):
            status = "맞는 사이즈 없음" if picked.startswith("맞는 사이즈") else "확인 필요"
            record(name, status, detail=picked)
            return ensure_list()
    if stage == "timeout" or not to_submit_page():
        detail = "신청 버튼을 눌러도 다음 화면이 안 뜸" if stage == "timeout" else "신청 페이지 안 열림"
        record(name, "확인 필요", detail=detail, option=picked)
        return ensure_list()
    mark("신청페이지")
    if not submit():
        record(name, "확인 필요", detail="완료 팝업 없음", option=picked)
        return ensure_list()
    mark("완료")
    record(name, "신청 완료", option=picked)
    return trial_ios.back_to_origin()


def one_pass():
    """목록을 새로 불러와 한 번 훑는다. (새로 본 상품 수, 처리한 상품 수)"""
    global limit
    ns = open_trial_tab(reload=True)
    seen, new_names, handled, dead_more = set(), 0, 0, 0
    tried = set()  # 확인 필요로 끝난 상품을 같은 패스에서 끝없이 다시 열지 않는다
    while limit > 0:
        if ns is None:
            ns = ensure_list()
        vis = cards(ns)
        new = [n for n, _ in vis if n not in seen]
        seen.update(new)
        for n in new:
            if n in results:
                continue
            new_names += 1
            p = plan_for(n)
            if p["mode"] == "skip":
                record(n, "제외", why=p.get("why", ""))
            elif p["mode"] == "ask":
                record(n, "질문", why=p.get("why", ""))
        todo = [n for n, _ in vis
                if plan_for(n)["mode"] in ("apply", "size") and not done(n) and n not in tried and (only is None or only in n)]
        if todo:
            timing_report()
            mark("시작")
            pos = dict(vis)
            top, bottom = trial_ios.list_window(ns)
            n = min(todo, key=lambda x: abs((pos[x][1] + pos[x][3]) / 2 - (top + bottom) / 2))  # 지금 화면에서 가까운 상품부터
            tried.add(n)
            pt = bring(lambda ns, n=n: dict(cards(ns)).get(n))
            ns = None
            if pt is None:  # 그사이 목록이 바뀌었다
                continue
            mark("카드찾기")
            log("처리:", n[:50], plan_for(n))
            d.tap(*pt)
            _, after = trial_ios.wait_for(lambda ns: not trial_ios.on_list(ns), timeout=2.0)
            if trial_ios.on_list(after):  # 탭이 먹지 않았다. 한 번 더 찾아가 누른다
                pt = bring(lambda ns, n=n: dict(cards(ns)).get(n))
                if pt is None:
                    continue
                d.tap(*pt)
            try:
                process(n, plan_for(n))
            except (WrongApp, SessionExpired, WishRefused):
                raise
            except Exception as e:  # noqa: BLE001
                log("오류:", repr(e)[:200])
                fails = results.get(n, {}).get("fails", 0) + 1
                results[n] = {**results.get(n, {}), "fails": fails}
                if fails >= 2:
                    record(n, "확인 필요", detail="오류 반복: " + repr(e)[:150])
                try:
                    ensure_list()
                except WrongScreen:
                    open_trial_tab()
            limit -= 1
            handled += 1
            continue
        if deep and dead_more < 3 and find(ns, MORE, ("Button",), hidden=True):  # 눌러도 안 늘어나는 더보기 무한 반복 방지
            pt = bring(lambda ns: find(ns, MORE, ("Button",), hidden=True), at_end=True)
            if pt is not None:
                d.tap(*pt)
                _, ns = trial_ios.wait_for(lambda ns: len(cards(ns)) > len(vis), timeout=4.0)  # 늘어나는 즉시 다음으로
                dead_more = 0 if len(cards(ns)) > len(vis) else dead_more + 1
                continue
        if trial_ios.on_home(ns) and dead_more < 3 and len(vis) < (trial_ios.home_total(ns) or 10 ** 6):
            ns = trial_ios.load_more(ns)  # 체험단 홈은 끝까지 내리면 이어서 불러온다. --deep 없이도 전부 본다
            dead_more = 0 if len(cards(ns)) > len(vis) else dead_more + 1
            continue
        break
    log(f"패스 끝: 목록 {len(seen)}개, 새 상품 {new_names}개, 처리 {handled}개")
    return new_names, handled


def main():
    quiet = 0
    for i in range(passes):
        log(f"=== 패스 {i + 1}")
        try:
            new_names, handled = one_pass()
        except WrongApp as e:  # 사용자가 폰을 쓰는 중일 수 있으니 앱을 다시 끌어오지 않고 멈춘다
            log("중단:", e, "(다시 실행하면 이어서 한다)")
            break
        except WishRefused as e:
            log("중단:", e)
            break
        except WrongScreen as e:
            log("화면 오류, 다시 시작:", e)
            new_names, handled = 99, 0
        quiet = quiet + 1 if new_names < 3 and handled == 0 else 0
        if quiet >= 3 or limit <= 0 or only:
            break
    counts = {}
    for r in results.values():
        counts[r.get("status", "?")] = counts.get(r.get("status", "?"), 0) + 1
    log("요약:", counts)


if __name__ == "__main__":
    main()
