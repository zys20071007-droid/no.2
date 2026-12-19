import cv2


class OverlayDashboard:
    STATE_COLORS = {
        "IDLE": (160, 160, 160),
        "ARMING": (0, 215, 255),
        "ACTIVE": (60, 220, 90),
        "COOLDOWN": (255, 180, 50),
    }

    def __init__(self, arming_hold_sec: float = 0.5):
        self.arming_hold_sec=arming_hold_sec
        self._banner_text = ""
        self._banner_until = 0.0

    def set_banner(self, text: str, now: float, duration: float = 1.5):
        self._banner_text = text
        self._banner_until = now + duration

    def render(self, frame, roi_manager, fps: float, state: str, gesture: str, arm_progress: float, now: float):
        color = self.STATE_COLORS.get(state, (0, 220, 120))
        thickness = 3 if state == "ACTIVE" else 2
        roi_manager.draw_roi(frame, color=color, thickness=thickness)

        h, w = frame.shape[:2]
        cv2.rectangle(frame, (0, 0), (w, 46), (20, 24, 32), -1)
        cv2.putText(
            frame,
            f"FPS: {fps:.1f} | STATE: {state} | GESTURE: {gesture}",
            (16, 30),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            color,
            2,
        )

        if state == "ARMING" and arm_progress > 0:
            x1, y1, x2, _ = roi_manager.get_active_bbox(frame.shape)
            bar_w = int((x2 - x1) * max(0.0, min(1.0, arm_progress)))
            cv2.rectangle(frame, (x1, max(52, y1 - 12)), (x1 + bar_w, max(58, y1 - 6)), (0, 215, 255), -1)

        if self._banner_text and now <= self._banner_until:
            cv2.rectangle(frame, (16, 56), (min(w - 16, 620), 92), (30, 40, 55), -1)
            cv2.putText(frame, self._banner_text, (26, 80), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 2)

        cv2.rectangle(frame, (0, h - 32), (w, h), (20, 24, 32), -1)
        cv2.putText(
            frame,
            f"Scroll: LeftPalm({self.arming_hold_sec:g}s)+RightOK Up/Down | Card: LeftOK+RightPalm L/R 110px | Pinch=Confirm | TwoOK=Zoom | LeftFist=Stop | Drag=RectROI [P]Poly+Click+Enter [RightClick/C]ResetROI [Q]Quit",
            (14, h - 10),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.48,
            (210, 215, 225),
            1,
        )