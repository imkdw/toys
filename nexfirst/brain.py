import json
import re
import subprocess
import time
from pathlib import Path

from device import LOCAL

PERSONA = LOCAL / "persona.md"
FACTS = LOCAL / "facts.md"
HISTORY = LOCAL / "answers.jsonl"
MODEL = "sonnet"

INSTRUCTIONS = """너는 아래 페르소나 본인으로서 게임 관련 설문에 답한다.
화면에서 읽은 설문 페이지 정보가 JSON 으로 주어진다. 아직 답하지 않은 문항(todo)에 대해 답을 정한다.

규칙:
- choices 에 있는 보기 문자열을 글자 하나 바꾸지 말고 그대로 골라 적는다 ("[직접 입력칸 있음]" 표시는 빼고 적는다).
- type 이 single 이면 choose 에 정확히 1개, multi 면 guide 의 최소/최대 개수를 지킨다.
- 보기에 직접 입력칸이 있는 보기를 고르면 inputs 에 {"보기 문자열": "입력할 내용"} 으로 적는다.
- type 이 text 면 texts 에 입력칸 개수만큼 문자열 배열을 적는다.
- 페르소나와 지금까지 정한 사실(facts), 과거 응답과 모순되지 않게 답한다.
- 페르소나에 없는 사실을 새로 정했다면 new_facts 에 짧은 한 줄로 남긴다 (이후 설문에서 똑같이 유지하기 위함). 이미 facts 에 있는 내용은 다시 적지 않는다.
- 척도 문항이 여러 개 이어지면 문항 내용마다 실제로 느낄 법한 정도를 따로 판단한다. 같은 점수만 줄줄이 고르지 말고, 그 게임의 장단점(예: 과금 구조, 반복 콘텐츠, 편의성, 그래픽)에 따라 자연스럽게 점수가 갈리게 한다. 다만 같은 내용을 다르게 물은 문항끼리는 방향이 일치해야 한다.
- 응답은 JSON 하나만 출력한다. 코드펜스나 설명을 붙이지 않는다.

출력 형식:
{"answers": [{"q": "질문 1", "choose": ["보기"], "inputs": {}, "texts": [], "why": "짧은 근거"}], "new_facts": []}
"""


def read(path: Path) -> str:
    return path.read_text() if path.exists() else ""


def history(survey: str, limit_other: int = 60) -> list[dict]:
    if not HISTORY.exists():
        return []
    rows = [json.loads(line) for line in HISTORY.read_text().splitlines() if line.strip()]
    same = [r for r in rows if r.get("survey") == survey]
    other = [r for r in rows if r.get("survey") != survey][-limit_other:]
    return other + same


def compact(rows: list[dict]) -> list[dict]:
    return [{"survey": r["survey"], "q": r["title"], "a": r["answer"]} for r in rows]


def extract_json(text: str) -> dict:
    text = text.strip()
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        raise ValueError(f"JSON 이 없는 응답: {text[:300]}")
    return json.loads(m.group(0))


def ask(survey: str, intro: list[str], todo: list[dict], answered: list[dict]) -> dict:
    payload = {
        "survey": survey,
        "intro": intro,
        "already_answered_on_this_page": answered,
        "todo": todo,
    }
    prompt = "\n\n".join([
        INSTRUCTIONS,
        "## 페르소나\n" + read(PERSONA),
        "## 지금까지 정한 사실 (facts)\n" + (read(FACTS) or "(없음)"),
        "## 과거 응답\n" + json.dumps(compact(history(survey)), ensure_ascii=False),
        "## 이번 페이지\n" + json.dumps(payload, ensure_ascii=False, indent=1),
    ])
    last_err = None
    for _ in range(3):
        proc = subprocess.run(
            ["claude", "-p", "--model", MODEL, "--output-format", "text"],
            input=prompt, capture_output=True, text=True, timeout=300,
        )
        try:
            out = extract_json(proc.stdout)
            break
        except (ValueError, json.JSONDecodeError) as e:
            last_err = e
            time.sleep(2)
    else:
        raise RuntimeError(f"답을 받지 못함: {last_err}")
    facts = [f for f in out.get("new_facts", []) if f.strip()]
    if facts:
        with FACTS.open("a") as fp:
            for f in facts:
                fp.write(f"- {f.strip()}\n")
    return out


def record(survey: str, question: dict, answer: dict):
    row = {
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        "survey": survey,
        "q": question["q"],
        "title": question["title"],
        "choices": question.get("choices", []),
        "answer": {k: v for k, v in answer.items() if k in ("choose", "inputs", "texts") and v},
        "why": answer.get("why", ""),
    }
    with HISTORY.open("a") as fp:
        fp.write(json.dumps(row, ensure_ascii=False) + "\n")
