import argparse
import time

from device import d, find_label, label, screenshot, swipe_down, swipe_up, tap, tap_label, texts, tree
from run import dismiss_dialogs, log, run_survey
from survey import page_counter

PENDING = "지금 설문에 응답하세요."


def screen_labels() -> list[str]:
    return [t for t, b, a in texts()]


def task_cards() -> list[tuple[str, tuple]]:
    items = texts()
    out = []
    for i, (t, b, a) in enumerate(items):
        if t != PENDING:
            continue
        title = None
        for t2, b2, a2 in reversed(items[:i]):
            if b2[1] < b[1] and len(t2) > 6 and not t2.startswith("예상 소요"):
                title = (t2, b2)
                break
        if title:
            out.append(title)
    return out


def on_task_list() -> bool:
    return find_label("태스크") is not None and find_label("공지사항") is not None


def do_tasks(max_tasks: int = 20) -> list[tuple[str, str]]:
    results = []
    failed = set()
    for _ in range(max_tasks):
        for _ in range(4):
            swipe_down(1800)
        cards = [c for c in task_cards() if c[0] not in failed]
        if not cards:
            swipe_up()
            cards = [c for c in task_cards() if c[0] not in failed]
        if not cards:
            break
        title, b = cards[-1]
        log("태스크 시작", title)
        tap(b)
        time.sleep(3)
        dismiss_dialogs()
        if not page_counter(tree()):
            log("설문 화면이 아님", screen_labels()[:15])
            screenshot("task-not-survey")
            failed.add(title)
            d.press("back")
            time.sleep(2)
            continue
        res = run_survey(title)
        log("태스크 끝", title, res)
        results.append((title, res))
        if res != "done":
            failed.add(title)
            break
        time.sleep(2)
        if not on_task_list():
            dismiss_dialogs()
    return results


def go_tab(name: str):
    for t, b, a in texts():
        if t == name and b[1] > 2600 and a.get("class", "").endswith("FrameLayout"):
            tap(b)
            time.sleep(2.5)
            return
    raise RuntimeError(f"하단 탭 {name} 없음")


def home():
    for _ in range(6):
        if find_label("내 프로젝트") or find_label("모든 프로젝트"):
            break
        d.press("back")
        time.sleep(1.5)
    go_tab("홈")


def my_projects() -> list[tuple[str, tuple]]:
    home()
    out, seen = [], set()
    for _ in range(8):
        root = tree()
        for n in root.iter("node"):
            if n.get("clickable") == "true" and n.get("class", "").endswith("LinearLayout"):
                t = label(n)
                if t and t not in seen and "프로젝트" not in t:
                    seen.add(t)
                    out.append(t)
        before = screen_labels()
        swipe_up()
        if screen_labels() == before:
            break
    return out


def open_my_project(title: str) -> bool:
    home()
    for _ in range(8):
        b = find_label(title)
        if b and b[1] > 400:
            tap(b)
            time.sleep(3)
            return on_task_list()
        swipe_up()
    return False


def gig_titles() -> list[str]:
    go_tab("프로젝트")
    for _ in range(4):
        swipe_down(1800)
    out = []
    for _ in range(10):
        root = tree()
        for n in root.iter("node"):
            if n.get("class", "").endswith("FrameLayout") and label(n).startswith("gig :"):
                inner = [label(c) for c in n.iter("node") if c.get("class", "").endswith("LinearLayout") and label(c)]
                if inner and inner[0] not in out:
                    out.append(inner[0])
        before = screen_labels()
        swipe_up()
        if screen_labels() == before:
            break
    return out


def apply_gig(title: str) -> str:
    go_tab("프로젝트")
    for _ in range(4):
        swipe_down(1800)
    for _ in range(10):
        b = find_label(title)
        if b and 400 < b[1] < 2600:
            tap(b)
            time.sleep(3)
            break
        swipe_up()
    else:
        return "not-found"
    if find_label("지원 완료"):
        d.press("back")
        time.sleep(2)
        return "already"
    if not tap_label("지원", timeout=5):
        screenshot("no-apply-button")
        d.press("back")
        return "no-button"
    time.sleep(3)
    dismiss_dialogs()
    res = "applied"
    if page_counter(tree()):
        res = "screener-" + run_survey(f"지원 사전 설문: {title}")
    time.sleep(2)
    dismiss_dialogs()
    for _ in range(3):
        if find_label("모든 프로젝트"):
            break
        d.press("back")
        time.sleep(1.5)
    return res


def main():
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["tasks", "apply", "all"])
    args = p.parse_args()
    if args.mode == "tasks":
        log(do_tasks())
        return
    if args.mode in ("apply", "all"):
        for title in gig_titles():
            log("지원", title, apply_gig(title))
    if args.mode == "all":
        for title in my_projects():
            log("프로젝트", title)
            if open_my_project(title):
                log(do_tasks())
            home()


if __name__ == "__main__":
    main()
