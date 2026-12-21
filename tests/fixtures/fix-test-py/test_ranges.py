from ranges import clamp


def test_above() -> None:
    assert clamp(9, 0, 5) == 5


def test_below() -> None:
    assert clamp(-1, 0, 5) == 0


def test_impossible() -> None:
    assert clamp(1, 0, 5) == "one"
