"""옵션 목록에서 신청할 옵션을 고른다 (화면 조작 없음, 문자열만 본다).

기준은 README 의 신청 기준과 같다: 신발 270 이상, 옷 XL / 2XL / XXL / 105 / 110,
맞는 게 없으면 가장 큰 옵션(남성용 > L > FREE > M > S), 품절은 건너뛴다.
"""
import re

SIZE_LIKE = re.compile(r"(?<![A-Z])(XS|S|M|L|XL|2XL|XXL|3XL|FREE|F)(?![A-Z])|프리|(?<![0-9])[1-9]\d{1,2}(?![0-9.])", re.I)
SIZE_RE = re.compile(r"(?<![0-9A-Z])(XL|2XL|XXL|105|110)(?![0-9])", re.I)
FREE_RE = re.compile(r"FREE|프리", re.I)
SHOE_RE = re.compile(r"(?<![0-9])(2[7-9]\d|3[0-2]\d)(?![0-9])")


def size_rank(text: str):
    """작을수록 먼저 고른다: 남성용 우선, 그다음 큰 사이즈."""
    score = 0 if "남성" in text else 1
    for rank, pat in enumerate((r"(?<![A-Z0-9])L(?![A-Z])", r"FREE|프리", r"(?<![A-Z])M(?![A-Z])", r"(?<![A-Z])S(?![A-Z])")):
        if re.search(pat, text, re.I):
            return (score, rank)
    return (score, 9)


def pick_option(texts: list[str], p: dict):
    """고를 옵션의 인덱스. 고를 수 없으면 사유 문자열. texts 는 화면 위에서 아래 순서."""
    cand = [i for i, t in enumerate(texts) if "품절" not in t and not any(w in t for w in p.get("avoid", []))]
    if p["mode"] == "size":
        fit = [i for i in cand if SIZE_RE.search(texts[i]) or SHOE_RE.search(texts[i])
               or (p.get("free_ok") and FREE_RE.search(texts[i]))]
        if not fit and p.get("free_ok") and not any(SIZE_LIKE.search(t) for t in texts):
            fit = cand  # 사이즈 구분이 없는 단일 사이즈 소품
        if not fit and p.get("fallback"):
            fit = sorted(cand, key=lambda i: size_rank(texts[i]))  # 기준에 맞는 게 없으면 가장 큰 옵션
        if not fit:
            return "맞는 사이즈 없음: " + " | ".join(texts)
        cand = fit
    if not cand:
        return "고를 옵션 없음: " + " | ".join(texts)
    return cand[0]
