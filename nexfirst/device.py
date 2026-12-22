import os
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import uiautomator2 as u2

ROOT = Path(__file__).resolve().parent
LOCAL = ROOT / "local"
LOCAL.mkdir(exist_ok=True)


def read_env_file() -> dict:
    env = ROOT / ".env"
    if not env.exists():
        return {}
    out = {}
    for line in env.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def app_package() -> str:
    pkg = os.environ.get("NEXFIRST_PACKAGE") or read_env_file().get("NEXFIRST_PACKAGE")
    if not pkg:
        raise SystemExit(".env 의 NEXFIRST_PACKAGE 에 대상 앱 패키지명을 넣어 주세요")
    return pkg


d = u2.connect(os.environ.get("ANDROID_SERIAL"))
PKG = app_package()


def rid(name: str) -> str:
    return f"{PKG}:id/{name}"


def short_id(node) -> str:
    return (node.get("resource-id") or "").rsplit("/", 1)[-1]


def label(node) -> str:
    return (node.get("text") or node.get("content-desc") or "").replace("\xa0", " ").strip()


def bounds(node) -> tuple[int, int, int, int]:
    b = node.get("bounds", "[0,0][0,0]").replace("][", ",").strip("[]").split(",")
    return tuple(int(x) for x in b)


def center(b) -> tuple[int, int]:
    return (b[0] + b[2]) // 2, (b[1] + b[3]) // 2


def tree():
    return ET.fromstring(d.dump_hierarchy())


def texts(root=None) -> list[tuple[str, tuple, dict]]:
    root = root if root is not None else tree()
    out = []
    for n in root.iter("node"):
        lbl = label(n)
        if lbl:
            out.append((lbl, bounds(n), n.attrib))
    return out


def find_label(lbl: str, root=None, exact: bool = True):
    for t, b, a in texts(root):
        if (t == lbl) if exact else (lbl in t):
            return b
    return None


def tap(b):
    d.click(*center(b))


def tap_label(lbl: str, timeout: float = 5, exact: bool = True) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        b = find_label(lbl, exact=exact)
        if b:
            tap(b)
            return True
        time.sleep(0.3)
    return False


def swipe_up(dist: int = 1300):
    d.shell(f"input swipe 720 2350 720 {2350 - dist} 600")
    time.sleep(0.8)


def swipe_down(dist: int = 1300):
    d.shell(f"input swipe 720 900 720 {900 + dist} 600")
    time.sleep(0.8)


def screenshot(name: str) -> Path:
    path = LOCAL / "shots" / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}.png"
    path.parent.mkdir(parents=True, exist_ok=True)
    d.screenshot(str(path))
    (path.with_suffix(".xml")).write_text(d.dump_hierarchy())
    return path
