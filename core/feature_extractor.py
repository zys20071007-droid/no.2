import math


class FeatureExtractor:
    """從 MediaPipe 21 個手部關鍵點萃取尺度正規化幾何特徵與指尖座標"""

    def __init__(self):
        self.WRIST = 0
        self.THUMB_IP = 3
        self.THUMB_TIP = 4

        self.INDEX_MCP = 5
        self.INDEX_PIP = 6
        self.INDEX_TIP = 8

        self.MIDDLE_MCP = 9
        self.MIDDLE_PIP = 10
        self.MIDDLE_TIP = 12

        self.RING_MCP = 13
        self.RING_PIP = 14
        self.RING_TIP = 16

        self.PINKY_MCP = 17
        self.PINKY_PIP = 18
        self.PINKY_TIP = 20

    @staticmethod
    def _xy(pt):
        if isinstance(pt, (tuple, list)):
            return float(pt[0]), float(pt[1])
        return float(pt.x), float(pt.y)

    def _dist(self, p1, p2) -> float:
        x1, y1 = self._xy(p1)
        x2, y2 = self._xy(p2)
        return math.hypot(x1 - x2, y1 - y2)

    def _finger_extended(self, lms, tip, pip) -> bool:
        # Same relaxed rule as demo fingerExtended(): tip clearly farther
        # from the wrist than PIP, or clearly above PIP, counts as extended
        # so a slightly tilted hand does not drop the whole frame.
        d_tip = self._dist(lms[tip], lms[self.WRIST])
        d_pip = max(self._dist(lms[pip], lms[self.WRIST]), 1e-4)
        return d_tip > d_pip * 1.12 or self._xy(lms[tip])[1] < self._xy(lms[pip])[1] - 0.02

    def extract(self, lms) -> dict:
        if lms is None or len(lms) < 21:
            raise ValueError('need 21 landmarks')
        wx, wy = self._xy(lms[self.WRIST])
        ix, iy = self._xy(lms[self.INDEX_MCP])
        mx, my = self._xy(lms[self.MIDDLE_MCP])
        rx, ry = self._xy(lms[self.RING_MCP])
        px, py = self._xy(lms[self.PINKY_MCP])

        # 1. 掌心中心（手腕與四指掌指關節平均）
        palm_x = (wx + ix + mx + rx + px) / 5.0
        palm_y = (wy + iy + my + ry + py) / 5.0

        # 2. 尺度基準（手腕至中指掌指關節距離）
        palm_scale = max(self._dist(lms[self.WRIST], lms[self.MIDDLE_MCP]), 1e-4)

        # 3. 食指指尖座標（供微小幅度指尖輕撥追蹤）
        index_tip = self._xy(lms[self.INDEX_TIP])

        # OK 圈中心（拇指尖＋食指尖中點，雙手 OK 縮放測距用，同 demo okX/okY）
        tx, ty = self._xy(lms[self.THUMB_TIP])
        ok_center = ((tx + index_tip[0]) / 2.0, (ty + index_tip[1]) / 2.0)

        # 4. 五指伸展狀態判定
        thumb_ext = self._dist(lms[self.THUMB_TIP], lms[self.PINKY_MCP]) > self._dist(
            lms[self.THUMB_IP], lms[self.PINKY_MCP]
        )
        index_ext = self._finger_extended(lms, self.INDEX_TIP, self.INDEX_PIP)
        middle_ext = self._finger_extended(lms, self.MIDDLE_TIP, self.MIDDLE_PIP)
        ring_ext = self._finger_extended(lms, self.RING_TIP, self.RING_PIP)
        pinky_ext = self._finger_extended(lms, self.PINKY_TIP, self.PINKY_PIP)

        # 5. 拇指與食指捏合距離（除以掌心尺度正規化）
        pinch_dist = self._dist(lms[self.THUMB_TIP], lms[self.INDEX_TIP])
        pinch_dist_norm = pinch_dist / palm_scale

        return {
            "palm_center": (palm_x, palm_y),
            "index_tip": index_tip,
            "ok_center": ok_center,
            "palm_scale": palm_scale,
            "extended": (thumb_ext, index_ext, middle_ext, ring_ext, pinky_ext),
            "pinch_dist_norm": pinch_dist_norm,
        }
