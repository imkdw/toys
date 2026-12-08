"""불러온 목록의 상품명을 순서대로 모아 local/items.json 에 저장한다 (아이폰).

사용: collect.py [--more N]   (--more: 끝의 더보기를 N 번 눌러 더 불러온다)
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from trial_ios import ITEMS, MORE, bring, cards, d, find, nodes, open_trial_tab, save_json  # noqa: E402

more = int(sys.argv[sys.argv.index("--more") + 1]) if "--more" in sys.argv else 0
ns = open_trial_tab()
for _ in range(more):
    pt = bring(lambda ns: find(ns, MORE, ("Button",), hidden=True))
    if pt is None:
        break
    d.tap(*pt)
    time.sleep(2)
    ns = nodes()
names = [n for n, _ in cards(ns)]
save_json(ITEMS, names)
for i, n in enumerate(names, 1):
    print(i, n)
