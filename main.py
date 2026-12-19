"""Entry point: assembly (build_components), per-frame processing
(process_frame), keyboard events (handle_key), drawing (render_frame)
and the run loop (run_loop) are separate.

Gesture commands are identical to the web demo (docs/app.js):
action isolation with two mutually exclusive modes --
scroll = left palm switch + right OK vertical only;
card   = left OK switch + right palm horizontal accumulate only;
both hands OK = zoom; right pinch = confirm; left fist = stop.
Events keep their existing names, so config/gestures.yaml system
commands (window switch, wheel, media, Ctrl +/-) are unchanged.
"""
import time
from dataclasses import dataclass

import cv2
import yaml

from actions.os_executor import OSExecutor
from benchmark.logger import SessionLogger
from core.camera_worker import CameraWorker
from core.config_schema import validate_settings
from core.demo_gesture_controller import DemoGestureController
from core.feature_extractor import FeatureExtractor
from core.hand_tracker import HandTracker
from core.paths import PROJECT_ROOT, resolve_path
from core.roi_manager import ROIManager
from ui.overlay_dashboard import OverlayDashboard

WINDOW_NAME = "Vision Intent HCI - Pipeline"
SETTINGS_PATH = PROJECT_ROOT / "config" / "settings.yaml"


def load_config(path=SETTINGS_PATH) -> dict:
    with open(resolve_path(path), "r", encoding="utf-8") as f:
        return validate_settings(yaml.safe_load(f) or {})


@dataclass
class Components:
    cfg: dict
    cam: CameraWorker
    roi: ROIManager
    tracker: HandTracker
    extractor: FeatureExtractor
    controller: DemoGestureController
    executor: OSExecutor
    dashboard: OverlayDashboard
    logger: SessionLogger
    latest_shape: tuple = (720, 1280, 3)


def build_components(cfg_path=SETTINGS_PATH) -> Components:
    cfg = load_config(cfg_path)
    cam_cfg = cfg.get("camera") or {}
    roi_cfg = cfg.get("roi") or {}
    demo_cfg = cfg.get("demo_gestures") or {}
    # Build the tracker first: if the model is missing/unreachable we
    # fail with a friendly message before creating an empty log file.
    tracker = HandTracker(
        max_num_hands=cam_cfg.get("max_num_hands", 2),
        min_detection_confidence=cam_cfg.get("min_detection_confidence", 0.45),
        min_tracking_confidence=cam_cfg.get("min_tracking_confidence", 0.15),
    )
    logger = SessionLogger(log_dir=PROJECT_ROOT / "logs", prefix="hci_run")
    print(f"紀錄檔已建立：{logger.filepath}")
    comp = Components(
        cfg=cfg,
        cam=CameraWorker(
            device_index=cam_cfg.get("device_index", 0),
            width=cam_cfg.get("width", 1280),
            height=cam_cfg.get("height", 720),
        ),
        roi=ROIManager(
            rect=roi_cfg.get("rect", [320, 120, 960, 600]),
            polygon=roi_cfg.get("polygon", []),
            rect_norm=roi_cfg.get("rect_norm"),
            polygon_norm=roi_cfg.get("polygon_norm"),
            reference_size=tuple(roi_cfg.get("reference_size", [1280, 720])),
            config_path=str(resolve_path(cfg_path)),
        ),
        tracker=tracker,
        extractor=FeatureExtractor(),
        controller=DemoGestureController(
            modifier_hold_sec=demo_cfg.get("modifier_hold_sec", 0.25),
            switch_grace_sec=demo_cfg.get("switch_grace_sec", 0.35),
            card_switch_px=demo_cfg.get("card_switch_px", 110.0),
            ema=demo_cfg.get("ema", 0.28),
            deadzone_px=demo_cfg.get("deadzone_px", 2.5),
            card_pause_sec=demo_cfg.get("card_pause_sec", 0.60),
            pinch_cooldown_sec=demo_cfg.get("pinch_cooldown_sec", 0.80),
            scroll_px_per_tick=demo_cfg.get("scroll_px_per_tick", 20.0),
            zoom_step_ratio=demo_cfg.get("zoom_step_ratio", 1.10),
        ),
        executor=OSExecutor(),
        dashboard=OverlayDashboard(arming_hold_sec=demo_cfg.get("modifier_hold_sec", 0.25)),
        logger=logger,
        latest_shape=(cam_cfg.get("height", 720), cam_cfg.get("width", 1280), 3),
    )
    print(f"目前設備設定檔：{comp.executor.active_profile}")
    return comp


def _collect_candidates(comp, frame, cropped, offset, hands_data):
    ch, cw = cropped.shape[:2]
    candidates = []
    for h_item in hands_data:
        if isinstance(h_item, dict):
            lms, handedness = h_item["landmarks"], h_item.get("handedness", "Unknown")
        else:
            lms, handedness = h_item, "Unknown"
        feat = comp.extractor.extract(lms)
        nx, ny = feat["palm_center"]
        gx, gy = comp.roi.to_global_point(nx, ny, cw, ch, offset)
        if comp.roi.is_point_inside(gx, gy):
            ox, oy = feat.get("ok_center", feat["palm_center"])
            ok_gx, ok_gy = comp.roi.to_global_point(ox, oy, cw, ch, offset)
            candidates.append({"handedness": handedness, "feat": feat,
                               "gx": gx, "gy": gy, "ok_gx": ok_gx, "ok_gy": ok_gy})
    return candidates


def _assign_left_right(candidates, frame_width):
    """Anatomical left/right hands, as in the demo.

    CameraWorker flips every frame (cv2.flip(frame, 1)), so inference
    already runs on a mirrored selfie image and MediaPipe's handedness
    label is the user's anatomical side -- do NOT swap it. Unknown
    labels fall back to image position: in the mirrored preview the
    anatomical left hand appears on the left side of the frame.
    Duplicate sides keep the larger palm (closer to camera).
    """
    left = right = None
    for cand in candidates:
        label = cand.get("handedness")
        if label in ("Left", "Right"):
            side = label
        else:
            side = "Left" if cand["gx"] < frame_width / 2.0 else "Right"
        current = left if side == "Left" else right
        if current is None or cand["feat"].get("palm_scale", 0.0) > current["feat"].get("palm_scale", 0.0):
            if side == "Left":
                left = cand
            else:
                right = cand
    return left, right


def process_frame(comp, frame, capture_ts, fps):
    """Detection -> left/right -> demo gesture controller -> action -> log."""
    comp.latest_shape = frame.shape
    cropped, offset = comp.roi.crop_for_inference(frame)
    hands_data, results = comp.tracker.detect(cropped)
    candidates = _collect_candidates(comp, frame, cropped, offset, hands_data) if hands_data else []
    left, right = _assign_left_right(candidates, frame.shape[1])
    hand_in_roi = bool(candidates)
    if hand_in_roi:
        comp.tracker.draw_landmarks(frame, results, offset=offset, crop_shape=cropped.shape)
        if left is not None:
            cv2.circle(frame, (left["gx"], left["gy"]), 7, (255, 100, 0), -1)
            cv2.putText(frame, "Left", (left["gx"] + 10, left["gy"] - 10),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)
        if right is not None:
            cv2.circle(frame, (right["gx"], right["gy"]), 7, (0, 0, 255), -1)
            cv2.putText(frame, "Right", (right["gx"] + 10, right["gy"] - 10),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)

    now = time.perf_counter()
    # Demo thresholds are in 960px-wide canvas pixels.
    px_scale = frame.shape[1] / 960.0
    events, left_g, right_g = comp.controller.update(left, right, now=now, px_scale=px_scale)
    infer_end_ts = time.perf_counter()

    intent_name, banner, last_event = None, None, None
    for event, scroll_amount in events:
        last_event = event
        try:
            name, msg = comp.executor.execute_gesture_event(event, scroll_amount=scroll_amount)
        except Exception as exc:  # isolate action errors from main loop
            name, msg = None, f"Action failed: {exc}"
            print(msg)
        if name:
            intent_name = name
        if msg:
            banner = msg
    if banner:
        comp.dashboard.set_banner(banner, now=infer_end_ts)

    mode = comp.controller.moving_mode
    if comp.controller.zoom_active:
        gesture_label = "2 HANDS (OK + OK) ZOOM"
    elif comp.controller.scroll_on:
        gesture_label = "SCROLL MODE: LeftPalm + RightOK up/down"
    elif comp.controller.card_on:
        gesture_label = (f"CARD MODE: LeftOK + RightPalm left/right "
                         f"{abs(comp.controller.horiz_accum):.0f}/"
                         f"{comp.controller.card_switch_px:.0f}px")
    else:
        parts = [f"{side}: {g}" for side, g in (("Left", left_g), ("Right", right_g)) if g]
        gesture_label = " + ".join(parts) if parts else "NONE"

    comp.logger.log_frame(
        capture_ts=capture_ts, infer_end_ts=infer_end_ts, fps=fps,
        hand_in_roi=hand_in_roi, fsm_state=comp.controller.state,
        static_gesture=gesture_label, dynamic_event=last_event,
        triggered_action=intent_name or last_event,
        action_ts=infer_end_ts if last_event else None,
    )
    return {"state": comp.controller.state, "gesture_label": gesture_label,
            "dynamic_event": last_event, "arm_progress": comp.controller.arm_progress,
            "now": infer_end_ts}


def render_frame(comp, frame, fps, info):
    comp.dashboard.render(
        frame=frame, roi_manager=comp.roi, fps=fps,
        state=info["state"],
        gesture=f"{info['gesture_label']} [{comp.executor.active_profile}]",
        arm_progress=info["arm_progress"], now=info["now"],
    )
    cv2.imshow(WINDOW_NAME, frame)


def handle_key(comp, key) -> bool:
    """Return False to quit."""
    if key == ord("m"):
        msg = f"Profile: {comp.executor.cycle_profile()}"
    elif key == ord("p"):
        msg = f"ROI Mode: {comp.roi.toggle_polygon_mode().upper()}"
    elif key in (13, 10):  # Enter confirms polygon draft (>=3 points)
        status = comp.roi.confirm_polygon()
        if status:
            msg = "ROI (polygon_updated) Saved" if comp.roi.save_to_config() else "ROI (polygon_updated)"
        else:
            msg = "Polygon needs >=3 points"
    elif key == ord("c"):
        comp.roi.clear_reset_roi(reset_rect=True)
        msg = "ROI Cleared & Reset" if comp.roi.save_to_config() else "ROI Cleared"
    elif key == ord("q"):
        return False
    else:
        return True
    print(msg)
    comp.dashboard.set_banner(msg, now=time.perf_counter(), duration=1.5)
    return True


def _on_mouse(comp, event, x, y, flags, param):
    status = comp.roi.handle_mouse_event(event, x, y, frame_shape=comp.latest_shape)
    if status in ("rect_updated", "polygon_updated", "polygon_cleared", "roi_reset"):
        msg = f"ROI ({status}) Saved" if comp.roi.save_to_config() else f"ROI ({status})"
        print(msg)
        comp.dashboard.set_banner(msg, now=time.perf_counter(), duration=1.5)


def run_loop(comp):
    cv2.namedWindow(WINDOW_NAME)
    cv2.setMouseCallback(WINDOW_NAME, lambda *a: _on_mouse(comp, *a))
    prev_time, fps = time.perf_counter(), 0.0
    try:
        while True:
            frame, capture_ts = comp.cam.get_latest_frame()
            if frame is None:
                time.sleep(0.005)
                continue
            now = time.perf_counter()
            dt = now - prev_time
            if dt > 0:
                fps = 0.9 * fps + 0.1 * (1.0 / dt) if fps > 0 else (1.0 / dt)
            prev_time = now
            info = process_frame(comp, frame, capture_ts, fps)
            render_frame(comp, frame, fps, info)
            if not handle_key(comp, cv2.waitKey(1) & 0xFF):
                break
            if cv2.getWindowProperty(WINDOW_NAME, cv2.WND_PROP_VISIBLE) < 1:
                break
    finally:
        comp.logger.close()
        comp.tracker.close()
        comp.cam.stop()
        cv2.destroyAllWindows()


def main():
    comp = build_components()
    if not comp.cam.start():
        comp.logger.close()
        comp.tracker.close()
        print("無法開啟攝影機，請檢查裝置編號或權限。")
        return
    run_loop(comp)


if __name__ == "__main__":
    main()
