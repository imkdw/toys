import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from survey import scan, snapshot

print(json.dumps(snapshot(scan()), ensure_ascii=False, indent=1))
