"""라벨로 보이는 노드를 눌러 본다 (아이폰). 사용: tap.py <라벨>"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from trial_ios import app_bundle, d, find, nodes, tap  # noqa: E402

d.guard_app(app_bundle())
b = find(nodes(), sys.argv[1])
if b is None:
    print("not found", sys.argv[1])
    sys.exit(1)
tap(b)
print("clicked", sys.argv[1], list(b))
