import argparse
import json
import sys
import time

import brain
from device import d, label, screenshot, texts, tree
from survey import Page, apply_batch, page_counter, press_confirm, scan


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def targets_for(page: Page, ans: dict) -> list[dict]:
    q = page.questions.get(ans.get("q", ""))
    if q is None:
        log("없는 문항", ans.get("q"))
        return []
    labels = [c.label for c in q.choices]
    choose = [w.replace("[직접 입력칸 있음]", "").strip() for w in ans.get("choose", [])]
    out = []
    for want in choose:
        if want not in labels:
            log("보기에 없음", q.num, want)
            continue
        out.append({"q": q.num, "op": "check", "label": want, "text": (ans.get("inputs") or {}).get(want, "")})
    if q.kind == "multi":
        for c in q.choices:
            if c.checked and c.label not in choose:
                out.append({"q": q.num, "op": "uncheck", "label": c.label})
    if q.kind == "text" and ans.get("texts"):
        out.append({"q": q.num, "op": "inputs", "values": ans["texts"]})
    return out


def apply(page: Page, answers: list[dict]):
    targets = [t for a in answers for t in targets_for(page, a)]
    titles = {q.title: q.num for q in page.questions.values() if q.title}
    left = apply_batch(targets, titles)
    if left:
        log("못 누른 것", left)


def dismiss_dialogs() -> list[str]:
    seen = []
    for _ in range(4):
        root = tree()
        if page_counter(root):
            return seen
        buttons = [(t, b) for t, b, a in texts(root) if a.get("class", "").endswith("Button") and t in ("확인", "완료", "제출", "OK")]
        body = [t for t, b, a in texts(root) if a.get("class", "").endswith("TextView") and len(t) > 4]
        if not buttons:
            return seen
        seen.append(" / ".join(body[:3]))
        d.click((buttons[0][1][0] + buttons[0][1][2]) // 2, (buttons[0][1][1] + buttons[0][1][3]) // 2)
        time.sleep(2)
    return seen


def run_survey(name: str, max_rounds: int = 120) -> str:
    stuck = 0
    decided: dict[tuple, dict] = {}
    unknown_retry = 0
    for _ in range(max_rounds):
        if not page_counter(tree()):
            msgs = dismiss_dialogs()
            if msgs:
                log("팝업", msgs)
            if not page_counter(tree()):
                return "done"
        page = scan()
        log("페이지", page.counter, "문항", [q.num for q in page.ordered()])
        todo = [q for q in page.ordered() if not q.answered]
        unknown = [q for q in todo if q.kind == "unknown"]
        if unknown and unknown_retry < 2:
            unknown_retry += 1
            time.sleep(2)
            continue
        if unknown:
            path = screenshot("unknown")
            log("처리 못 하는 문항", json.dumps([q.brief() for q in unknown], ensure_ascii=False), path)
            return "unknown"
        if todo:
            cached = {q.num: decided[(page.counter, q.num, q.title)] for q in todo if (page.counter, q.num, q.title) in decided}
            if len(cached) == len(todo):
                log("재적용", list(cached))
                apply(page, list(cached.values()))
                stuck += 1
                if stuck > 10:
                    screenshot("stuck")
                    return "stuck"
                continue
            answered = [{"q": q.num, "title": q.title, "picked": [c.label for c in q.choices if c.checked]} for q in page.ordered() if q.answered]
            out = brain.ask(name, page.intro, [q.brief() for q in todo], answered)
            for ans in out.get("answers", []):
                q = page.questions.get(ans.get("q", ""))
                log("답", ans.get("q"), q.title[:50] if q else "", "=>", ans.get("choose") or ans.get("texts"), ans.get("inputs") or "")
                if q:
                    decided[(page.counter, q.num, q.title)] = ans
                    brain.record(name, q.brief(), ans)
            apply(page, out.get("answers", []))
            if out.get("new_facts"):
                log("새 사실", out["new_facts"])
            stuck += 1
            if stuck > 10:
                screenshot("stuck")
                return "stuck"
            continue
        stuck = 0
        unknown_retry = 0
        before = page.counter
        if not press_confirm():
            screenshot("no-confirm")
            return "no-confirm"
        log("다음", before)
    return "max-rounds"


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--name", default="")
    args = p.parse_args()
    print(run_survey(args.name or "unknown"))
