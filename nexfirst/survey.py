import json
import re
import time
from dataclasses import asdict, dataclass, field

from device import bounds, d, label, rid, short_id, swipe_down, swipe_up, tap, tree

CHOICE_IDS = ("radio_button", "checkbox")


@dataclass
class Choice:
    label: str
    checked: bool = False
    kind: str = ""
    has_input: bool = False
    input_text: str = ""


@dataclass
class Question:
    num: str
    title: str = ""
    guide: str = ""
    choices: list[Choice] = field(default_factory=list)
    inputs: list[str] = field(default_factory=list)
    extras: list[str] = field(default_factory=list)
    input_count: int = 0

    @property
    def kind(self) -> str:
        kinds = {c.kind for c in self.choices}
        if "checkbox" in kinds:
            return "multi"
        if "radio_button" in kinds:
            return "single"
        if self.input_count:
            return "text"
        return "unknown"

    @property
    def answered(self) -> bool:
        if self.choices:
            picked = [c for c in self.choices if c.checked]
            return bool(picked) and all(c.input_text for c in picked if c.has_input)
        if self.input_count:
            return all(self.inputs)
        return False

    def brief(self) -> dict:
        out = {"q": self.num, "type": self.kind, "title": self.title, "guide": self.guide}
        if self.choices:
            out["choices"] = [c.label + (" [직접 입력칸 있음]" if c.has_input else "") for c in self.choices]
        if self.input_count:
            out["inputs"] = self.input_count
        if self.extras:
            out["unrecognized"] = self.extras
        return out


@dataclass
class Page:
    counter: str = ""
    intro: list[str] = field(default_factory=list)
    questions: dict[str, Question] = field(default_factory=dict)
    has_confirm: bool = False

    def ordered(self) -> list[Question]:
        return sorted(self.questions.values(), key=lambda q: int(re.sub(r"\D", "", q.num) or 0))


def clean(s: str) -> str:
    return re.sub(r"\s+", " ", s.replace("\xa0", " ")).strip()


def find_id(node, name):
    for n in node.iter("node"):
        if short_id(n) == name:
            return n
    return None


PLACEHOLDERS = ("여기에 답을 입력해주세요.",)


def edit_value(e) -> str:
    v = clean(e.get("text") or "")
    if not v or v == clean(e.get("hint") or "") or v in PLACEHOLDERS:
        return ""
    return v


def edit_texts(node):
    return [n for n in node.iter("node") if n.get("class", "").endswith("EditText")]


def rv_cells(root):
    rv = find_id(root, "rv_cell_list")
    return list(rv) if rv is not None else []


def page_counter(root) -> str:
    for n in root.iter("node"):
        t = label(n)
        if re.fullmatch(r"\d+ / \d+", t):
            return t
    return ""


def scale_choices(cell):
    out = []
    for cont in cell.iter("node"):
        if not short_id(cont).startswith("radio_button_container"):
            continue
        buttons = [n for n in cont if re.fullmatch(r"\d+ button", label(n))]
        suffix = short_id(cont).removeprefix("radio_button_container")
        lab_cont = find_id(cell, "label_container" + suffix)
        names = [clean(label(n)) for n in lab_cont.iter("node") if label(n)] if lab_cont is not None else []
        for i, btn in enumerate(buttons):
            num = label(btn).split()[0]
            if len(names) == len(buttons):
                lbl = f"{int(num) + 1}. {names[i]}"
            else:
                lbl = f"{int(num) + 1}점"
                if names and i == 0:
                    lbl += f" ({names[0]})"
                if names and i == len(buttons) - 1:
                    lbl += f" ({names[-1]})"
            checked = any(n.get("checked") == "true" for n in btn.iter("node"))
            out.append((Choice(lbl, checked, "radio_button"), btn))
    return out


def tap_node(wrap):
    main = find_id(wrap, "main_container")
    return main if main is not None else wrap


def visible_choices(cell):
    out = scale_choices(cell)
    for wrap in cell.iter("node"):
        if short_id(wrap) != "cell_multiple_choice_main_layout":
            continue
        main = find_id(wrap, "main_container")
        if main is None:
            continue
        lbl = clean(label(main))
        if not lbl:
            txt = find_id(main, "choice_text")
            lbl = clean(label(txt)) if txt is not None else ""
        kind, checked = "", False
        for n in main.iter("node"):
            if short_id(n) in CHOICE_IDS:
                kind, checked = short_id(n), n.get("checked") == "true"
        edits = edit_texts(wrap)
        out.append((Choice(lbl, checked, kind, bool(edits), edit_value(edits[0]) if edits else ""), wrap))
    return out


def cell_key(cell, idx: int, carry: str | None, titles: dict) -> str | None:
    numn = find_id(cell, "tv_question_num")
    tn = find_id(cell, "tv_question_title")
    title = clean(label(tn)) if tn is not None else ""
    if numn is not None:
        num = clean(label(numn))
        if title:
            titles[title] = num
        return num
    if title:
        return titles.get(title)
    return carry if idx == 0 else None


def parse(root, page: Page, carry: str | None, titles: dict) -> str | None:
    page.counter = page.counter or page_counter(root)
    for idx, cell in enumerate(rv_cells(root)):
        key = cell_key(cell, idx, carry, titles)
        if key:
            carry = key
        if find_id(cell, "tv_question_num") is None and find_id(cell, "tv_question_title") is None and find_id(cell, "tv_description") is not None and find_id(cell, "multiple_choice_container") is None:
            txt = clean(label(find_id(cell, "tv_description")))
            if txt and txt not in page.intro:
                page.intro.append(txt)
            continue
        if not key:
            continue
        q = page.questions.setdefault(key, Question(key))
        tn = find_id(cell, "tv_question_title")
        if tn is not None and len(clean(label(tn))) > len(q.title):
            q.title = clean(label(tn))
        gn = find_id(cell, "tv_question_guide_description")
        if gn is not None:
            q.guide = clean(label(gn))
        known = set()
        for c, wrap in visible_choices(cell):
            known.update(id(n) for n in wrap.iter("node"))
            old = next((x for x in q.choices if x.label == c.label), None)
            if old:
                old.checked, old.has_input, old.input_text = c.checked, c.has_input, c.input_text
            else:
                q.choices.append(c)
        free = [e for e in edit_texts(cell) if id(e) not in known]
        if free and not q.choices:
            q.inputs = [edit_value(x) or "" for x in free]
            q.input_count = len(free)
        for n in cell.iter("node"):
            if id(n) in known or short_id(n) in ("tv_question_num", "tv_question_title", "tv_question_guide_description"):
                continue
            if n.get("clickable") == "true" and not n.get("class", "").endswith("EditText"):
                t = clean(label(n)) or short_id(n)
                if t and t not in q.extras:
                    q.extras.append(t)
    for n in root.iter("node"):
        if short_id(n) == "confirm_button" and n.get("enabled") == "true":
            page.has_confirm = True
    return carry


def signature(root) -> str:
    parts = []
    for cell in rv_cells(root):
        parts.append(cell.get("bounds", "") + "|" + "".join(label(n) for n in cell.iter("node"))[:200])
    return "\n".join(parts)


def settled_tree(tries: int = 6):
    prev = tree()
    for _ in range(tries):
        time.sleep(0.35)
        cur = tree()
        if signature(cur) == signature(prev):
            return cur
        prev = cur
    return prev


def to_top(max_swipes: int = 25):
    last = None
    for _ in range(max_swipes):
        sig = signature(settled_tree())
        if sig == last:
            return
        last = sig
        swipe_down(1800)


def scan() -> Page:
    to_top()
    page, carry, last, titles = Page(), None, None, {}
    for _ in range(60):
        root = settled_tree()
        sig = signature(root)
        if sig == last:
            break
        last = sig
        carry = parse(root, page, carry, titles)
        swipe_up()
    return page


def walk(visit, max_swipes: int = 60):
    to_top()
    carry, last, titles = None, None, {}
    for _ in range(max_swipes):
        root = settled_tree()
        sig = signature(root)
        if sig == last:
            return False
        last = sig
        for idx, cell in enumerate(rv_cells(root)):
            key = cell_key(cell, idx, carry, titles)
            if key:
                carry = key
            if key and visit(key, cell):
                return True
        swipe_up()
    return False


SAFE_TOP, SAFE_BOTTOM = 360, 2650


def type_text(edit_node, text: str):
    b = bounds(edit_node)
    tap(b)
    time.sleep(0.6)
    d.send_keys(text, clear=True)
    time.sleep(0.5)
    d.press("back")
    time.sleep(0.6)


def apply_choice(qnum: str, want: str, text: str = "") -> bool:
    done = {"ok": False}

    def visit(num, cell):
        if num != qnum:
            return False
        for c, wrap in visible_choices(cell):
            if c.label != want:
                continue
            b = bounds(tap_node(wrap))
            if b[1] < SAFE_TOP or b[3] > SAFE_BOTTOM:
                return False
            for _ in range(3):
                if c.checked:
                    break
                tap(b)
                time.sleep(0.8)
                now = [x for cell2 in rv_cells(settled_tree()) for x, _ in visible_choices(cell2) if x.label == want]
                if any(x.checked for x in now):
                    break
            if text:
                root = tree()
                for cell2 in rv_cells(root):
                    for c2, wrap2 in visible_choices(cell2):
                        if c2.label == want and edit_texts(wrap2):
                            if edit_value(edit_texts(wrap2)[0]) != text:
                                type_text(edit_texts(wrap2)[0], text)
            done["ok"] = True
            return True
        return False

    walk(visit)
    return done["ok"]


def uncheck_choice(qnum: str, unwanted: str) -> bool:
    def visit(num, cell):
        if num != qnum:
            return False
        for c, wrap in visible_choices(cell):
            if c.label == unwanted and c.checked:
                b = bounds(tap_node(wrap))
                if SAFE_TOP <= b[1] and b[3] <= SAFE_BOTTOM:
                    tap(b)
                    time.sleep(0.7)
                    return True
        return False

    return walk(visit)


def apply_inputs(qnum: str, values: list[str]) -> bool:
    done = {"ok": False}

    def visit(num, cell):
        if num != qnum:
            return False
        edits = edit_texts(cell)
        if not edits:
            return False
        for e, v in zip(edits, values):
            b = bounds(e)
            if b[1] < SAFE_TOP or b[3] > SAFE_BOTTOM:
                return False
            if edit_value(e) != v:
                type_text(e, v)
        done["ok"] = True
        return True

    walk(visit)
    return done["ok"]


def press_confirm() -> bool:
    for _ in range(3):
        for sel in (d(resourceId=rid("confirm_button")), d(className="android.widget.Button", text="확인")):
            if sel.wait(timeout=2):
                sel.click()
                time.sleep(2.5)
                return True
        swipe_up()
    return False


def snapshot(page: Page) -> dict:
    return {"counter": page.counter, "intro": page.intro, "questions": [asdict(q) for q in page.ordered()]}


def visible_in_safe(b) -> bool:
    return b[1] >= SAFE_TOP and b[3] <= SAFE_BOTTOM


def apply_batch(targets: list[dict], titles: dict, passes: int = 2) -> list[dict]:
    pending = [dict(t) for t in targets]

    def handle(t, cell) -> bool:
        if t["op"] == "inputs":
            edits = edit_texts(cell)
            if not edits or not all(visible_in_safe(bounds(e)) for e in edits):
                return False
            for e, v in zip(edits, t["values"]):
                if edit_value(e) != v:
                    type_text(e, v)
            return True
        for c, wrap in visible_choices(cell):
            if c.label != t["label"]:
                continue
            b = bounds(tap_node(wrap))
            if not visible_in_safe(b):
                return False
            want_checked = t["op"] == "check"
            if c.checked != want_checked:
                tap(b)
                time.sleep(0.8)
            if want_checked and t.get("text"):
                for cell2 in rv_cells(settled_tree()):
                    for c2, wrap2 in visible_choices(cell2):
                        if c2.label == t["label"] and edit_texts(wrap2) and edit_value(edit_texts(wrap2)[0]) != t["text"]:
                            type_text(edit_texts(wrap2)[0], t["text"])
            return True
        return False

    def visit(key, cell):
        acted = False
        for t in pending:
            if not t.get("done") and t["q"] == key and handle(t, cell):
                t["done"] = True
                acted = True
        if acted:
            raise Rescan
        return all(t.get("done") for t in pending)

    for _ in range(passes * 10):
        if all(t.get("done") for t in pending):
            break
        try:
            if walk_from_here(visit, titles):
                break
        except Rescan:
            continue
    return [t for t in pending if not t.get("done")]


class Rescan(Exception):
    pass


def walk_from_here(visit, known_titles: dict, max_swipes: int = 60) -> bool:
    carry, last, titles = None, None, dict(known_titles)
    started_at_top = False
    for i in range(max_swipes):
        root = settled_tree()
        sig = signature(root)
        if sig == last:
            if started_at_top:
                return False
            to_top()
            started_at_top = True
            last = None
            carry = None
            continue
        last = sig
        for idx, cell in enumerate(rv_cells(root)):
            key = cell_key(cell, idx, carry, titles)
            if key:
                carry = key
            if key and visit(key, cell):
                return True
        swipe_up()
    return False
