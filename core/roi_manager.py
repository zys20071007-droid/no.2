import os
import cv2
import numpy as np
import yaml


class ROIManager:
    def __init__(self, rect=None, polygon=None, config_path: str = "config/settings.yaml"):
        self.rect = list(rect) if rect else [320, 120, 960, 600]
        self.polygon = [list(pt) for pt in polygon] if polygon else []
        self.config_path = config_path

        self.polygon_mode = bool(self.polygon)
        self._dragging = False
        self._drag_start = None
        self._drag_current = None
        self._draft_polygon = []

    def _clamp_rect(self, frame_shape):
        h, w = frame_shape[:2]
        x1, y1, x2, y2 = self.rect
        x1 = max(0, min(w - 10, int(x1)))
        y1 = max(0, min(h - 10, int(y1)))
        x2 = max(x1 + 10, min(w, int(x2)))
        y2 = max(y1 + 10, min(h, int(y2)))
        return x1, y1, x2, y2

    def get_active_bbox(self, frame_shape):
        h, w = frame_shape[:2]
        if self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32)
            x, y, bw, bh = cv2.boundingRect(pts)
            x1 = max(0, x)
            y1 = max(0, y)
            x2 = min(w, x + bw)
            y2 = min(h, y + bh)
            if x2 > x1 + 10 and y2 > y1 + 10:
                return x1, y1, x2, y2
        return self._clamp_rect(frame_shape)

    def crop_for_inference(self, frame):
        x1, y1, x2, y2 = self.get_active_bbox(frame.shape)
        cropped = frame[y1:y2, x1:x2]
        return cropped, (x1, y1)

    @staticmethod
    def to_global_point(nx: float, ny: float, crop_w: int, crop_h: int, offset):
        ox, oy = offset
        gx = int(ox + nx * crop_w)
        gy = int(oy + ny * crop_h)
        return gx, gy

    def is_point_inside(self, gx: int, gy: int) -> bool:
        if self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32)
            return cv2.pointPolygonTest(pts, (float(gx), float(gy)), False) >= 0
        x1, y1, x2, y2 = self.rect
        return (x1 <= gx <= x2) and (y1 <= gy <= y2)

    def toggle_polygon_mode(self) -> str:
        self.polygon_mode = not self.polygon_mode
        self._draft_polygon = []
        return "polygon" if self.polygon_mode else "rect"

    def clear_reset_roi(self, reset_rect: bool = True):
        self.polygon = []
        self._draft_polygon = []
        self.polygon_mode = False
        if reset_rect:
            self.rect = [320, 120, 960, 600]

    def handle_mouse_event(self, event, x: int, y: int, frame_shape=None):
        if not self.polygon_mode:
            if event == cv2.EVENT_LBUTTONDOWN:
                self._dragging = True
                self._drag_start = (x, y)
                self._drag_current = (x, y)
            elif event == cv2.EVENT_MOUSEMOVE and self._dragging:
                self._drag_current = (x, y)
            elif event == cv2.EVENT_LBUTTONUP and self._dragging:
                self._dragging = False
                x1, y1 = self._drag_start
                x2, y2 = x, y
                if abs(x2 - x1) >= 40 and abs(y2 - y1) >= 40:
                    self.rect = [min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)]
                    self.polygon = []
                    self._drag_start = None
                    self._drag_current = None
                    return "rect_updated"
                self._drag_start = None
                self._drag_current = None
        else:
            if event == cv2.EVENT_LBUTTONDOWN:
                self._draft_polygon.append([int(x), int(y)])
            elif event == cv2.EVENT_RBUTTONDOWN and len(self._draft_polygon) >= 3:
                self.polygon = list(self._draft_polygon)
                self._draft_polygon = []
                return "polygon_updated"
        return None

    def save_to_config(self) -> bool:
        if not self.config_path or not os.path.exists(self.config_path):
            return False
        with open(self.config_path, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
        data.setdefault("roi", {})
        data["roi"]["rect"] = [int(v) for v in self.rect]
        data["roi"]["polygon"] = [[int(px), int(py)] for px, py in self.polygon]
        with open(self.config_path, "w", encoding="utf-8") as f:
            yaml.safe_dump(data, f, allow_unicode=True, sort_keys=False)
        return True

    def draw_roi(self, frame, color=(0, 220, 120), thickness: int = 2):
        if self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32).reshape((-1, 1, 2))
            cv2.polylines(frame, [pts], isClosed=True, color=color, thickness=thickness)
        else:
            x1, y1, x2, y2 = self._clamp_rect(frame.shape)
            cv2.rectangle(frame, (x1, y1), (x2, y2), color, thickness)

        if self._dragging and self._drag_start and self._drag_current:
            cv2.rectangle(frame, self._drag_start, self._drag_current, (255, 255, 0), 1)

        if self._draft_polygon:
            for idx, pt in enumerate(self._draft_polygon):
                cv2.circle(frame, tuple(pt), 4, (0, 255, 255), -1)
                if idx > 0:
                    cv2.line(frame, tuple(self._draft_polygon[idx - 1]), tuple(pt), (0, 255, 255), 1)