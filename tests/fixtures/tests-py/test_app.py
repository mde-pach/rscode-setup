from app import add


def test_ok() -> None:
    assert add(1, 1) == 2


def test_broken() -> None:
    assert add(1, 1) == 3
