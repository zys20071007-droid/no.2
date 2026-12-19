import math
from collections import Counter, deque
from core.types import TemporalOutput


class TemporalAnalyzer:
    def __init__(
        self,
        hold_frames: int = 4,
        frame_step_swipe_factor: float = 0.15,
        frame_step_scroll_factor: float = 0.15,
        stillness_threshold: float = 0.10,
        recenter_tolerance: float = 0.35,
        lost_frame_grace: int = 4,
    ):
        self.hold_frames = max(1,int(hold_frames))
        self.frame_step_swipe_factor = frame_step_swipe_factor
        self.frame_step_scroll_factor = frame_step_scroll_factor
        self.stillness_threshold = stillness_threshold
        self.recenter_tolerance = recenter_tolerance
        self.lost_frame_grace = lost_frame_grace

        self._prev_cursor = None
        self._anchor_cursor = None
        self._lost_frames = 0
        self._gesture_buf = deque(maxlen=hold_frames)
        self._prev_two_hand_dist = None
        self._prev_ts = None

    def notify_hand_lost(self):
        self._lost_frames += 1
        if self._lost_frames > self.lost_frame_grace:
            self.reset()

    def reset(self):
        self._prev_cursor = None
        self._anchor_cursor = None
        self._lost_frames = 0
        self._gesture_buf.clear()
        self._prev_two_hand_dist = None
        self._prev_ts = None

    def set_anchor(self, cursor_pos):
        self._anchor_cursor = cursor_pos

    @staticmethod
    def _classify_static(feat: dict) -> str:
        thumb, index, middle, ring, pinky = feat["extended"]
        pinch_norm = feat.get("pinch_dist_norm", 1.0)
        count = sum(1 for x in feat["extended"] if x)

        if pinch_norm < 0.32 and middle and ring:
            return "PINCH"
        if count >= 4:
            return "HOLD_OPEN"
        if count == 0:
            return "FIST"
        if index and not middle and not ring and not pinky:
            return "POINT_SCROLL"
        return "OTHER"

    def update(self, primary_feat: dict, now: float, secondary_feat=None) -> dict:
        self._lost_frames = 0
        cx, cy = primary_feat.get("index_tip", primary_feat["palm_center"])
        px, py = primary_feat["palm_center"]
        scale = max(primary_feat["palm_scale"], 1e-4)

        raw_gesture = self._classify_static(primary_feat)
        self._gesture_buf.append(raw_gesture)

        stable_gesture = "NONE"
        if len(self._gesture_buf) >= self.hold_frames:
            top_g, top_cnt = Counter(self._gesture_buf).most_common(1)[0]
            if top_cnt >= min(self.hold_frames, max(1, self.hold_frames - 1)):
                stable_gesture = top_g

        # 兩幀相對位移（追蹤食指指尖）
        if self._prev_cursor is not None:
            prev_x, prev_y = self._prev_cursor
            dx = cx - prev_x
            dy = cy - prev_y
        else:
            dx, dy = 0.0, 0.0

        # Normalize displacement to a 30fps-equivalent step (seconds-based)
        if self._prev_ts is not None and now is not None:
            dt=max(1e-3, min(0.25, now-self._prev_ts))
            factor=(1.0/30.0)/dt
            dx*=factor; dy*=factor
        self._prev_ts=now
        self._prev_cursor = (cx, cy)
        step_dist = math.hypot(dx, dy)
        norm_speed = step_dist / scale
        is_steady = norm_speed <= self.stillness_threshold

        if self._anchor_cursor is None:
            self._anchor_cursor = (cx, cy)
        ax, ay = self._anchor_cursor
        dist_from_anchor = math.hypot(cx - ax, cy - ay) / scale
        is_recentered = is_steady and (dist_from_anchor <= self.recenter_tolerance)

        dynamic_event = None
        scroll_amount = 0.0

        if secondary_feat is not None:
            sx, sy = secondary_feat["palm_center"]
            dist = math.hypot(px - sx, py - sy)
            if self._prev_two_hand_dist is not None:
                diff = dist - self._prev_two_hand_dist
                if diff > scale * 0.60:
                    dynamic_event = "TWO_HAND_SPREAD"
                    self._prev_two_hand_dist = None
                elif diff < -scale * 0.60:
                    dynamic_event = "TWO_HAND_CLOSE"
                    self._prev_two_hand_dist = None
                else:
                    self._prev_two_hand_dist = dist
            else:
                self._prev_two_hand_dist = dist
        else:
            self._prev_two_hand_dist = None
            swipe_thresh = scale * self.frame_step_swipe_factor
            scroll_thresh = scale * self.frame_step_scroll_factor

            # 1. 左右（含左下／右下扇區）兩幀位移 -> 切換視窗
            if abs(dx) >= swipe_thresh and abs(dx) >= abs(dy) * 0.85:
                dynamic_event = "SWIPE_RIGHT" if dx > 0 else "SWIPE_LEFT"
            # 2. 上下兩幀位移 -> 依正規化位移量 (dy / scale) 決定滑動量
            elif abs(dy) >= scroll_thresh and abs(dy) >= abs(dx) * 1.15:
                dynamic_event = "SCROLL_DOWN" if dy > 0 else "SCROLL_UP"
                scroll_amount = dy / scale

        return TemporalOutput(static_gesture=stable_gesture, dynamic_event=dynamic_event, scroll_amount=scroll_amount, palm_delta=(dx,dy), palm_center=(cx,cy), is_steady=is_steady, is_recentered=is_recentered)