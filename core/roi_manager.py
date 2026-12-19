import os
import cv2
import numpy as np
import yaml
from core.paths import PROJECT_ROOT, resolve_path


class ROIManager:
    DEFAULT_RECT=[320,120,960,600]
    MIN_SIZE=40
    def __init__(self, rect=None, polygon=None, config_path=None, rect_norm=None, polygon_norm=None, reference_size=(1280,720)):
        self.reference_size=tuple(reference_size or (1280,720))
        rw,rh=self.reference_size
        base=list(rect) if rect else list(self.DEFAULT_RECT)
        rect_from_px=[base[0]/rw,base[1]/rh,base[2]/rw,base[3]/rh]
        if rect and rect_norm and any(abs(a-b)>0.01 for a,b in zip(rect_from_px,rect_norm)):
            # Hand-edited rect in settings.yaml wins over stale rect_norm;
            # otherwise the edit would be silently ignored.
            print("提示：settings.yaml 的 roi.rect 與 rect_norm 不一致，"
                  "以手改的 rect 為準（rect_norm 會在下次存檔時同步）。")
            self.rect_norm=rect_from_px
        else:
            self.rect_norm=list(rect_norm) if rect_norm else rect_from_px
        polygon_from_px=[[pt[0]/rw,pt[1]/rh] for pt in (polygon or [])]
        if polygon and polygon_norm and (
                len(polygon_from_px)!=len(polygon_norm) or
                any(abs(a-c)>0.01 or abs(b-d)>0.01
                    for (a,b),(c,d) in zip(polygon_from_px,polygon_norm))):
            print("提示：settings.yaml 的 roi.polygon 與 polygon_norm 不一致，"
                  "以手改的 polygon 為準（polygon_norm 會在下次存檔時同步）。")
            self.polygon_norm=polygon_from_px
        else:
            self.polygon_norm=[list(pt) for pt in polygon_norm] if polygon_norm else polygon_from_px
        self._frame_shape=(rh,rw,3)
        self.config_path=str(resolve_path(config_path or PROJECT_ROOT / 'config' / 'settings.yaml'))
        self.polygon_mode=bool(self.polygon_norm)
        self._dragging=False
        self._drag_start=None
        self._drag_current=None
        self._draft_polygon=[]
    def _clamp_point(self,x,y):
        h,w=self._frame_shape[:2]
        return max(0,min(w-1,int(x))),max(0,min(h-1,int(y)))
    @property
    def rect(self):
        h,w=self._frame_shape[:2]; return [int(self.rect_norm[0]*w),int(self.rect_norm[1]*h),int(self.rect_norm[2]*w),int(self.rect_norm[3]*h)]
    @rect.setter
    def rect(self,value):
        h,w=self._frame_shape[:2]; self.rect_norm=[value[0]/w,value[1]/h,value[2]/w,value[3]/h]
    @property
    def polygon(self):
        h,w=self._frame_shape[:2]; return [[int(x*w),int(y*h)] for x,y in self.polygon_norm]
    @polygon.setter
    def polygon(self,value):
        h,w=self._frame_shape[:2]; self.polygon_norm=[[pt[0]/w,pt[1]/h] for pt in (value or [])]


    def _clamp_rect(self, frame_shape):
        self._frame_shape=frame_shape
        h, w = frame_shape[:2]
        x1, y1, x2, y2 = self.rect
        x1 = max(0, min(max(0,w - self.MIN_SIZE), int(x1)))
        y1 = max(0, min(max(0,h - self.MIN_SIZE), int(y1)))
        x2 = max(x1 + min(self.MIN_SIZE,w), min(w, int(x2)))
        y2 = max(y1 + min(self.MIN_SIZE,h), min(h, int(y2)))
        return x1, y1, x2, y2

    def get_active_bbox(self, frame_shape):
        h, w = frame_shape[:2]
        self._frame_shape=frame_shape
        if self.polygon_mode and self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32)
            x, y, bw, bh = cv2.boundingRect(pts)
            x1 = max(0, x)
            y1 = max(0, y)
            x2 = min(w, x + bw)
            y2 = min(h, y + bh)
            if x2 >= x1 + min(self.MIN_SIZE,w) and y2 >= y1 + min(self.MIN_SIZE,h):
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
        if self.polygon_mode and self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32)
            return cv2.pointPolygonTest(pts, (float(gx), float(gy)), False) >= 0
        x1, y1, x2, y2 = self._clamp_rect(self._frame_shape)
        return (x1 <= gx <= x2) and (y1 <= gy <= y2)

    def toggle_polygon_mode(self) -> str:
        self.polygon_mode = not self.polygon_mode
        self._draft_polygon = []
        return "polygon" if self.polygon_mode else "rect"

    def clear_reset_roi(self, reset_rect: bool = True):
        self.polygon_norm = []
        self._draft_polygon = []
        self._dragging = False
        self._drag_start = None
        self._drag_current = None
        self.polygon_mode = False
        if reset_rect:
            rw, rh = self.reference_size
            d = self.DEFAULT_RECT
            self.rect_norm = [d[0]/rw, d[1]/rh, d[2]/rw, d[3]/rh]

    def confirm_polygon(self):
        if len(self._draft_polygon) >= 3:
            self.polygon = [list(self._clamp_point(px, py)) for px, py in self._draft_polygon]
            self._draft_polygon = []
            self.polygon_mode = True
            return "polygon_updated"
        return None

    def handle_mouse_event(self, event, x: int, y: int, frame_shape=None):
        if frame_shape is not None: self._frame_shape=frame_shape
        x, y = self._clamp_point(x, y)
        if event == cv2.EVENT_RBUTTONDOWN:
            self.clear_reset_roi(reset_rect=True)
            return "roi_reset"
        if self.polygon_mode and event == cv2.EVENT_LBUTTONDBLCLK:
            return self.confirm_polygon()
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
                if abs(x2 - x1) >= self.MIN_SIZE and abs(y2 - y1) >= self.MIN_SIZE:
                    self.rect = [min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)]
                    self.polygon_norm = []
                    self._drag_start = None
                    self._drag_current = None
                    return "rect_updated"
                self._drag_start = None
                self._drag_current = None
        else:
            if event == cv2.EVENT_LBUTTONDOWN:
                self._draft_polygon.append([int(x), int(y)])
        return None

    def save_to_config(self) -> bool:
        if not self.config_path or not os.path.exists(self.config_path):
            return False
        try:
            with open(self.config_path, "r", encoding="utf-8") as f:
                data = yaml.safe_load(f) or {}
            if not isinstance(data, dict): return False
            if not isinstance(data.get("roi"), dict): data["roi"]={}
            rw,rh=self.reference_size
            data["roi"]["rect"]=[int(round(self.rect_norm[0]*rw)),int(round(self.rect_norm[1]*rh)),int(round(self.rect_norm[2]*rw)),int(round(self.rect_norm[3]*rh))]
            data["roi"]["polygon"]=[[int(round(px*rw)),int(round(py*rh))] for px,py in self.polygon_norm]
            data["roi"]["rect_norm"]=[round(float(v),5) for v in self.rect_norm]
            data["roi"]["polygon_norm"]=[[round(float(x),5),round(float(y),5)] for x,y in self.polygon_norm]
            data["roi"]["reference_size"]=list(self.reference_size)
            tmp=self.config_path+".tmp"
            with open(tmp,"w",encoding="utf-8") as f:
                yaml.safe_dump(data,f,allow_unicode=True,sort_keys=False)
            os.replace(tmp,self.config_path); return True
        except (OSError, yaml.YAMLError):
            return False

    def draw_roi(self, frame, color=(0, 220, 120), thickness: int = 2):
        self._frame_shape=frame.shape
        if self.polygon_mode and self.polygon and len(self.polygon) >= 3:
            pts = np.array(self.polygon, dtype=np.int32).reshape((-1, 1, 2))
            cv2.polylines(frame, [pts], isClosed=True, color=color, thickness=thickness)
        else:
            x1, y1, x2, y2 = self._clamp_rect(frame.shape)
            cv2.rectangle(frame, (x1, y1), (x2, y2), color, thickness)

        if self._dragging and self._drag_start and self._drag_current:
            cv2.rectangle(frame, self._drag_start, self._drag_current, (255, 255, 0), 1)
            dw=abs(self._drag_current[0]-self._drag_start[0]); dh=abs(self._drag_current[1]-self._drag_start[1])
            cv2.putText(frame, f"{dw}x{dh} (min {self.MIN_SIZE})", (self._drag_current[0]+8, max(16,self._drag_current[1]-8)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255,255,0), 1)

        if self._draft_polygon:
            for idx, pt in enumerate(self._draft_polygon):
                cv2.circle(frame, tuple(pt), 4, (0, 255, 255), -1)
                if idx > 0:
                    cv2.line(frame, tuple(self._draft_polygon[idx - 1]), tuple(pt), (0, 255, 255), 1)
            if len(self._draft_polygon) >= 3:
                cv2.line(frame, tuple(self._draft_polygon[-1]), tuple(self._draft_polygon[0]), (0, 255, 255), 1)
            cv2.putText(frame, f"Polygon points: {len(self._draft_polygon)} (>=3, Enter/double-click confirm, right-click reset)", (16, frame.shape[0]-44), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0,255,255), 1)