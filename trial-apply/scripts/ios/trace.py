"""신청 흐름을 단계별로 화면을 찍으며 따라간다 (디버그, 아이폰).

사용: trace.py <상품명일부|AUTO> [--wish] [--go]
  옵션 없음: 위시에 담기 전에 멈춘다 (이미 위시에 있는 상품은 신청 페이지까지 간다)
  --wish   : 위시에 담고 옵션을 골라 신청 페이지까지 간다. 신청은 하지 않는다
  --go     : 신청 완료까지 누른다
AUTO 는 아직 처리 안 된 apply 대상이다.
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from trial_ios import (  # noqa: E402
    H, RESULTS, bring, cards, choose_option, d, detail_state, detail_title, load_json, nodes, open_trial_tab,
    shown, start_apply, submit, to_submit_page,
)

from classify import classify  # noqa: E402

key = sys.argv[1]
go = "--go" in sys.argv
RES = load_json(RESULTS, {})


def plan_for(name):
    mode, why, policy = classify(name)
    return {"mode": mode, "why": why, **policy}


def show(tag):
    print("---", tag, time.strftime("%H:%M:%S"))
    for lbl, b, a in nodes():
        if lbl and shown(a) and a.get("type", "").endswith(("Button", "Link", "Switch")) and b[1] > 0.12 * H:
            print(" ", list(b), a.get("type", "")[15:], "" if a.get("enabled") == "true" else "(비활성)", repr(lbl[:60]))


ns = open_trial_tab()
hit = [n for n, _ in cards(ns) if (key in n if key != "AUTO" else n not in RES and classify(n)[0] == "apply")]
if not hit:
    sys.exit("not found")
name = hit[0]
print("item:", name)
d.tap(*bring(lambda ns: dict(cards(ns)).get(name)))
state, ns = detail_state()
print("detail:", state, "|", detail_title(ns))
show("detail")
if state != "open":
    sys.exit(0)
stage = start_apply(ns, allow_wish=go or "--wish" in sys.argv)
show("after apply click: " + stage)
if stage == "option":
    print("picked:", choose_option(plan_for(name)))
    show("after option")
if stage in ("wish", "timeout") or not to_submit_page():
    sys.exit(0)
show("submit page")
if go:
    print("submitted:", submit())
    show("after submit")
