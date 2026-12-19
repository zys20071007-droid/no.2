import time
from core.types import FsmOutput, FsmState


class IntentFSM:
    def __init__(
        self,
        arming_hold_sec: float = 0.50,
        cooldown_sec: float = 0.75,
        idle_timeout_sec: float = 6.0,
        missing_frame_tolerance: int = 6,
        cooldown_timeout_sec: float = 3.0,
    ):
        self.arming_hold_sec = arming_hold_sec
        self.cooldown_sec = cooldown_sec
        self.idle_timeout_sec = idle_timeout_sec
        self.missing_frame_tolerance = missing_frame_tolerance
        self.cooldown_timeout_sec = cooldown_timeout_sec
        self.cooldown_start_ts = None

        self.state = FsmState.IDLE.value
        self.arming_start_ts = None
        self.cooldown_end_ts = 0.0
        self.last_active_ts = 0.0
        self.missing_count = 0

    def reset_to_idle(self):
        self.state = "IDLE"
        self.arming_start_ts = None
        self.missing_count = 0

    def step(
        self,
        hand_in_roi: bool,
        static_gesture: str,
        dynamic_event,
        palm_delta,
        scroll_amount: float = 0.0,
        is_steady: bool = True,
        is_recentered: bool = True,
        now=None,
    ) -> dict:
        if now is None:
            now = time.perf_counter()

        gesture_event = None
        out_scroll_amount = 0.0
        arm_progress = 0.0
        set_anchor = False

        if not hand_in_roi:
            self.missing_count += 1
            self.arming_start_ts = None
            if self.state == "ARMING":
                self.state = "IDLE"
            if self.missing_count >= self.missing_frame_tolerance:
                self.reset_to_idle()
            return {
                "state": self.state,
                "gesture_event": None,
                "scroll_amount": 0.0,
                "arm_progress": 0.0,
                "set_anchor": False,
            }

        self.missing_count = 0

        if self.state == "IDLE":
            if static_gesture == "HOLD_OPEN" and is_steady:
                self.state = "ARMING"
                self.arming_start_ts = now
                arm_progress = 0.05

        elif self.state == "ARMING":
            if static_gesture != "HOLD_OPEN" or not is_steady:
                self.state = "IDLE"
                self.arming_start_ts = None
            else:
                elapsed = now - (self.arming_start_ts or now)
                arm_progress = min(1.0, elapsed / max(self.arming_hold_sec, 1e-3))
                if elapsed >= self.arming_hold_sec:
                    self.state = "ACTIVE"
                    self.last_active_ts = now
                    self.arming_start_ts = None
                    set_anchor = True
                    gesture_event = "MODE_ACTIVATED"

        elif self.state == "COOLDOWN":
            # 空窗期：冷卻時間到，且手指已移回原點中間停穩才解鎖
            if now >= self.cooldown_end_ts and is_recentered:
                self.state = "ACTIVE"
                self.last_active_ts = now
            elif self.cooldown_start_ts is not None and now - self.cooldown_start_ts > self.cooldown_timeout_sec:
                self.state = "ACTIVE"
                self.last_active_ts = now
                self.cooldown_start_ts = None

        elif self.state == "ACTIVE":
            if static_gesture == "FIST":
                self.reset_to_idle()
                return {
                    "state": self.state,
                    "gesture_event": "MODE_DEACTIVATED",
                    "scroll_amount": 0.0,
                    "arm_progress": 0.0,
                    "set_anchor": False,
                }

            if now - self.last_active_ts > self.idle_timeout_sec:
                self.reset_to_idle()
                return {
                    "state": self.state,
                    "gesture_event": "MODE_TIMEOUT",
                    "scroll_amount": 0.0,
                    "arm_progress": 0.0,
                    "set_anchor": False,
                }

            discrete_events = {
                "SWIPE_LEFT",
                "SWIPE_RIGHT",
                "SCROLL_UP",
                "SCROLL_DOWN",
                "TWO_HAND_SPREAD",
                "TWO_HAND_CLOSE",
            }
            if dynamic_event in discrete_events:
                gesture_event = dynamic_event
                if dynamic_event in ("SCROLL_UP", "SCROLL_DOWN"):
                    out_scroll_amount = scroll_amount
                self.state = "COOLDOWN"
                self.cooldown_start_ts = now
                self.cooldown_end_ts = now + self.cooldown_sec
            elif static_gesture == "PINCH" and is_steady:
                gesture_event = "PINCH"
                self.state = "COOLDOWN"
                self.cooldown_start_ts = now
                self.cooldown_end_ts = now + self.cooldown_sec

        return FsmOutput(state=self.state, gesture_event=gesture_event, scroll_amount=out_scroll_amount, arm_progress=arm_progress, set_anchor=set_anchor)