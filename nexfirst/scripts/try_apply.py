import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import survey
from survey import rv_cells, find_id, label, clean, visible_choices, bounds, tap_node

orig = survey.walk


def visit_debug(num, cell):
    print("cell", num, [ (c.label, bounds(tap_node(w))) for c, w in visible_choices(cell)])
    return False

root = survey.tree()
carry = None
for cell in rv_cells(root):
    n = find_id(cell, "tv_question_num")
    if n is not None:
        carry = clean(label(n))
    visit_debug(carry, cell)
print(survey.apply_choice(sys.argv[1], sys.argv[2]))
