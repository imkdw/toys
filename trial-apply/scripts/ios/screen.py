"""현재 화면의 라벨 있는 노드를 bounds 와 함께 출력한다 (셀렉터 확인용, 아이폰).

사용: screen.py [out.xml] [--all]   (--all: 화면 밖 노드도 출력)
개인 정보가 화면에 있으면 그대로 출력되니 덤프는 local/ 아래에만 둔다.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from wda import WDA, parse_source  # noqa: E402

d = WDA(os.environ["WDA_URL"])
xml = d.source()
out = [a for a in sys.argv[1:] if not a.startswith("--")]
if out:
    Path(out[0]).write_text(xml)
for label, b, a in parse_source(xml):
    if label and ("--all" in sys.argv or a.get("visible") == "true"):
        flags = "".join(k[0] for k in ("visible", "enabled", "accessible") if a.get(k) == "true")
        print(list(b), a.get("type", "").removeprefix("XCUIElementType"), flags, repr(label[:80]))
