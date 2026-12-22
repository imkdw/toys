import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from device import d
from survey import edit_texts, edit_value, rv_cells, settled_tree, type_text

root = settled_tree()
edits = [e for c in rv_cells(root) for e in edit_texts(c)]
type_text(edits[-1], sys.argv[1])
print([edit_value(e) for c in rv_cells(settled_tree()) for e in edit_texts(c)])
