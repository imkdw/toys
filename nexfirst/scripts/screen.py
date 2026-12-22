import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from device import bounds, d, label, short_id, tree

xml = d.dump_hierarchy()
if len(sys.argv) > 1:
    Path(sys.argv[1]).write_text(xml)
for n in tree().iter("node"):
    lbl = label(n)
    sid = short_id(n)
    if lbl or n.get("checkable") == "true" or n.get("class", "").endswith("EditText"):
        flags = "".join(k[0] for k in ("clickable", "checked", "selected") if n.get(k) == "true")
        print(bounds(n), n.get("class", "").split(".")[-1], sid, flags, repr(lbl[:80]))
