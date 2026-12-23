"""Replay application screens without contacting a phone."""
import unittest
from unittest.mock import patch

with patch("uiautomator2.connect"):
    from scripts import apply


def node(text, x=64, y=2685, enabled=True):
    return text, (x, y, 1372 if x == 68 else 1376, y + 160), {"enabled": str(enabled).lower()}


class FastApplyTests(unittest.TestCase):
    def replay(self, frames):
        with (patch.object(apply, "nodes", side_effect=frames),
              patch.object(apply, "record") as record,
              patch.object(apply, "tap") as tap,
              patch.object(apply, "back_to_list"),
              patch.object(apply, "on_list", return_value=True),
              patch.object(apply.time, "sleep"),
              patch.object(apply, "d")):
            apply.process_fast("상품", {"mode": "apply"})
            return record, tap

    def test_wrong_product(self):
        record, tap = self.replay([[node("상품명:다른 상품"), node(apply.DETAIL_APPLY, 232)]])
        tap.assert_not_called()
        self.assertEqual(record.call_args.args[1], "확인 필요")

    def test_disabled_and_transition_screens(self):
        detail = [node("상품명:상품"), node(apply.DETAIL_APPLY, 232)]
        wish = [node("친구에게 공개 위시로 추가하기"), node("동의하기")]
        dropdown = [node("옵션을 선택해주세요", y=2473)]
        options = dropdown + [node("품절", 68, 2000), node("블루", 68, 2200)]
        sheet = [node(apply.DETAIL_APPLY)]
        submit = [node("신청 상품정보"), node("신청 완료하기")]
        record, tap = self.replay([
            [node("상품명:상품"), node(apply.DETAIL_APPLY, 232, enabled=False)],
            detail, detail, wish, wish, wish, dropdown, options, options, options,
            sheet, sheet + [node("목록보기")], sheet, submit, submit,
            [node("체험단 신청이 완료되었습니다.")],
        ])
        record.assert_called_once_with("상품", "신청 완료", option=["블루"])
        self.assertEqual([c.args[0] for c in tap.call_args_list],
                         [frame[-1][1] for frame in (detail, wish, dropdown, options, sheet, submit)])

    def test_size(self):
        self.assertEqual(apply.select_option([("M", 1), ("XL", 2)], {"mode": "size"}), ("XL", 2))
        self.assertTrue(apply.select_option([("M", 1)], {"mode": "size"}).startswith("맞는 사이즈 없음"))
