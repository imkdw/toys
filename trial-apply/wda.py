"""WebDriverAgent(WDA) HTTP 클라이언트. 아이폰 화면을 읽고 누르는 데 필요한 것만 표준 라이브러리로 구현한다.

WDA 는 아이폰에서 도는 XCTest 러너가 여는 HTTP 서버다 (scripts/ios/connect.sh 가 빌드하고 띄운다).
좌표는 전부 포인트 단위다 (픽셀 = 포인트 x scale).
"""
import base64
import json
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET


class WDAError(RuntimeError):
    pass


class WrongApp(WDAError):
    """누르려는 순간 앞에 있는 앱이 대상 앱이 아니다 (사용자가 폰을 쓰는 중이거나 다른 앱이 떴다)."""


class WDA:
    def __init__(self, url: str, timeout: float = 60):
        self.url = url.rstrip("/")
        self.timeout = timeout
        self.sid = None
        self._size = None
        self.guard = None  # 대상 앱 번들 ID (guard_app 으로 정한다)
        self._front_ok = 0.0
        self.timing = {}  # 요청 종류별 (횟수, 걸린 시간 합). TRIAL_TIMING=1 이면 apply.py 가 상품마다 찍는다

    def _req(self, method: str, path: str, body=None, timeout: float | None = None):
        t0 = time.time()
        try:
            return self._req_raw(method, path, body, timeout)
        finally:
            key = path.split("?")[0].rsplit("/", 1)[-1]
            n, total = self.timing.get(key, (0, 0.0))
            self.timing[key] = (n + 1, total + time.time() - t0)

    def _req_raw(self, method: str, path: str, body=None, timeout: float | None = None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:  # WDA 는 오류도 JSON 본문으로 준다
            raw = e.read()
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            raise WDAError(f"WDA 에 연결하지 못함 ({self.url}): {e}") from e
        try:
            value = json.loads(raw).get("value")
        except ValueError as e:
            raise WDAError(f"WDA 응답을 읽지 못함: {raw[:200]!r}") from e
        if isinstance(value, dict) and "error" in value:
            message = value.get("message", "")
            if "Not authorized for performing UI testing" in message:  # 폰이 잠겼다 풀리면 러너가 조작 권한을 잃는다
                raise WDAError("WDA 러너가 조작 권한을 잃었다. scripts/ios/connect.sh off 후 다시 연결해 주세요")
            raise WDAError(f"{value['error']}: {message[:300]}")
        return value

    def _s(self, method: str, path: str, body=None, timeout: float | None = None):
        """세션이 필요한 요청. 세션이 사라졌으면(러너 재시작) 한 번 다시 만든다."""
        if self.sid is None:
            self.session()
        try:
            return self._req(method, f"/session/{self.sid}{path}", body, timeout)
        except WDAError as e:
            if "invalid session id" not in str(e):
                raise
            self.session()
            return self._req(method, f"/session/{self.sid}{path}", body, timeout)

    def status(self) -> dict:
        return self._req("GET", "/status", timeout=10)

    def session(self):
        """앱을 새로 띄우지 않는 세션. 화면을 읽기 전에 기다리는 시간을 없애 덤프를 빠르게 한다."""
        r = self._req("POST", "/session", {"capabilities": {"alwaysMatch": {}}})
        self.sid = r["sessionId"]
        settings = {"waitForIdleTimeout": 0, "animationCoolOffTimeout": 0, "snapshotMaxDepth": 62}
        if self.guard:
            settings["defaultActiveApplication"] = self.guard
        self._req("POST", f"/session/{self.sid}/appium/settings", {"settings": settings})
        return self.sid

    def size(self) -> tuple[int, int]:
        if self._size is None:
            s = self._req("GET", "/wda/screen", timeout=10)["screenSize"]
            self._size = (int(s["width"]), int(s["height"]))
        return self._size

    def locked(self) -> bool:
        return bool(self._req("GET", "/wda/locked", timeout=10))

    def active_bundle(self) -> str:
        return self._req("GET", "/wda/activeAppInfo", timeout=20).get("bundleId", "")

    def activate(self, bundle_id: str):
        """앱을 앞으로 가져온다 (꺼져 있으면 띄운다). 실행 중인 앱의 화면은 그대로다."""
        self._s("POST", "/wda/apps/activate", {"bundleId": bundle_id})

    def terminate(self, bundle_id: str):
        self._s("POST", "/wda/apps/terminate", {"bundleId": bundle_id})

    def source(self, fast: bool = False) -> str:
        # fast: visible, accessible 계산을 뺀다. 이 둘이 읽는 시간의 대부분이다 (목록 화면 3초 > 0.35초)
        """화면 소스 XML. guard 가 있으면 세션을 거쳐 대상 앱의 화면을 읽는다 (guard_app 참고)."""
        q = "/source?format=xml" + ("&excluded_attributes=visible,accessible" if fast else "")
        if self.guard:
            return self._s("GET", q, timeout=120)
        return self._req("GET", q, timeout=120)

    def guard_app(self, bundle_id: str):
        """대상 앱을 정한다. 그 뒤로는 누르기 전마다 앞에 있는 앱이 이 앱인지 확인한다.

        알림 배너가 떠 있는 동안 WDA 는 홈 화면(배너)을 현재 앱으로 본다. 그 소스로 화면을 판별하면 안 되므로
        defaultActiveApplication 설정으로 대상 앱이 앞에 떠 있는 한 그 앱의 소스를 읽게 한다."""
        self.guard = bundle_id
        if self.sid is not None:
            self._s("POST", "/appium/settings", {"settings": {"defaultActiveApplication": bundle_id}})

    def check_front(self):
        """다른 앱 화면을 누르지 않게 막는다.
        알림 배너나 전화 알림이 떠 있는 동안은 앞 앱이 홈 화면으로 잡히므로 30초까지는 기다려 본다."""
        if not self.guard or time.time() - self._front_ok < 0.8:  # 방금 확인했으면 다시 묻지 않는다 (한 번에 0.12초)
            return
        front = ""
        end = time.time() + 30
        while True:
            front = self.active_bundle()
            if front == self.guard:
                self._front_ok = time.time()
                return
            if time.time() >= end:
                break
            time.sleep(0.7)
        raise WrongApp(f"앞에 있는 앱이 대상 앱이 아님: {front or '알 수 없음'}")

    def tap(self, x: float, y: float):
        self.check_front()
        steps = [  # /wda/tap 보다 0.25초쯤 빠르다
            {"type": "pointerMove", "duration": 0, "x": x, "y": y},
            {"type": "pointerDown", "button": 0},
            {"type": "pause", "duration": 40},
            {"type": "pointerUp", "button": 0},
        ]
        self._s("POST", "/actions", {"actions": [
            {"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"}, "actions": steps}]})

    def swipe(self, x1: float, y1: float, x2: float, y2: float, duration: float = 0.4, hold: float = 0.15,
              tail: float = 0):
        """손가락을 대고 duration 초 동안 끌고, hold 초 멈췄다가 뗀다. 멈췄다 떼면 관성 없이 끈 만큼만 움직인다.
        tail 을 주면 멈추는 대신 마지막 tail 포인트를 0.25초에 걸쳐 천천히 끌고 뗀다. 관성이 없는 건 같고 0.7초쯤 빠르다.
        (/wda/dragfromtoforduration 의 duration 은 끌기 전 누르고 있는 시간이라 웹뷰가 스크롤로 받지 않는다)"""
        self.check_front()
        steps = [
            {"type": "pointerMove", "duration": 0, "x": x1, "y": y1},
            {"type": "pointerDown", "button": 0},
        ]
        dist = ((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5
        if tail and dist > tail:
            k = tail / dist
            steps += [
                {"type": "pointerMove", "duration": int(duration * 1000), "x": x2 - (x2 - x1) * k, "y": y2 - (y2 - y1) * k},
                {"type": "pointerMove", "duration": 250, "x": x2, "y": y2},
            ]
        else:
            steps += [
                {"type": "pointerMove", "duration": int(duration * 1000), "x": x2, "y": y2},
                {"type": "pause", "duration": int(hold * 1000)},
            ]
        steps.append({"type": "pointerUp", "button": 0})
        self._s("POST", "/actions", {"actions": [
            {"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"}, "actions": steps}]})

    def screenshot(self, path: str):
        with open(path, "wb") as f:
            f.write(base64.b64decode(self._req("GET", "/screenshot", timeout=60)))


def parse_source(xml: str):
    """소스 XML 을 노드 목록으로 바꾼다: (label, bounds(l,t,r,b), attrs). 화면에 안 보이는 노드도 들어 있다.
    웹뷰 안의 노드에는 attrs["web"] = "1" 을 붙인다."""
    out = []

    def walk(n, web):
        a = dict(n.attrib)
        if "x" in a:
            if web:
                a["web"] = "1"
            label = a.get("label") or a.get("value") or a.get("name") or ""
            x, y, w, h = (int(float(a.get(k, 0))) for k in ("x", "y", "width", "height"))
            out.append((label, (x, y, x + w, y + h), a))
        web = web or a.get("type") == "XCUIElementTypeWebView"
        for c in n:
            walk(c, web)

    walk(ET.fromstring(xml), False)
    return out
