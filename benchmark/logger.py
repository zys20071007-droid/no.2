import csv
import os
from datetime import datetime
from core.paths import PROJECT_ROOT, resolve_path


class SessionLogger:
    def __init__(self, log_dir=None, prefix: str = "hci_run"):
        log_dir = str(resolve_path(log_dir or PROJECT_ROOT / "logs"))
        os.makedirs(log_dir, exist_ok=True)
        ts_str = datetime.now().strftime("%Y%m%d_%H%M%S")
        self.filepath = os.path.join(log_dir, f"{prefix}_{ts_str}.csv")
        self._file = open(self.filepath, "w", newline="", encoding="utf-8")
        self._writer = csv.writer(self._file)
        self._writer.writerow([
            "frame_idx",
            "capture_ts",
            "infer_end_ts",
            "action_ts",
            "infer_ms",
            "end_to_end_ms",
            "fps",
            "hand_in_roi",
            "fsm_state",
            "static_gesture",
            "dynamic_event",
            "triggered_action",
        ])
        self._frame_idx = 0

    def log_frame(
        self,
        capture_ts: float,
        infer_end_ts: float,
        fps: float,
        hand_in_roi: bool,
        fsm_state: str,
        static_gesture: str,
        dynamic_event,
        triggered_action,
        action_ts=None,
    ):
        self._frame_idx += 1
        infer_ms = (infer_end_ts - capture_ts) * 1000.0 if capture_ts > 0 else 0.0
        e2e_ms = (action_ts - capture_ts) * 1000.0 if (action_ts and capture_ts > 0) else ""
        self._writer.writerow([
            self._frame_idx,
            f"{capture_ts:.6f}",
            f"{infer_end_ts:.6f}",
            f"{action_ts:.6f}" if action_ts else "",
            f"{infer_ms:.2f}",
            f"{e2e_ms:.2f}" if e2e_ms != "" else "",
            f"{fps:.2f}",
            int(hand_in_roi),
            fsm_state,
            static_gesture,
            dynamic_event or "",
            triggered_action or "",
        ])

    def close(self):
        if self._file and not self._file.closed:
            self._file.flush()
            self._file.close()