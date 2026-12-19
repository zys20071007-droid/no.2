"""Entry point: assembly (build_components), per-frame processing
(process_frame), keyboard events (handle_key), drawing (render_frame)
and the run loop (run_loop) are separate; behaviour is unchanged."""
import time
from dataclasses import dataclass, field

import cv2
import yaml

from actions.os_executor import OSExecutor
from benchmark.logger import SessionLogger
from core.camera_worker import CameraWorker
from core.config_schema import validate_settings
from core.feature_extractor import FeatureExtractor
from core.hand_identity import HandIdentityTracker
from core.hand_tracker import HandTracker
from core.intent_fsm import IntentFSM
from core.paths import PROJECT_ROOT, resolve_path
from core.roi_manager import ROIManager
from core.temporal_analyzer import TemporalAnalyzer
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
    analyzer: TemporalAnalyzer
    fsm: IntentFSM
    executor: OSExecutor
    dashboard: OverlayDashboard
    logger: SessionLogger
    identity: HandIdentityTracker = field(default_factory=HandIdentityTracker)
    latest_shape: tuple = (720, 1280, 3)


def build_components(cfg_path=SETTINGS_PATH) -> Components:
    cfg = load_config(cfg_path)
    cam_cfg = cfg.get("camera") or {}
    roi_cfg = cfg.get("roi") or {}
    temp_cfg = cfg.get("temporal") or {}
    fsm_cfg = cfg.get("fsm") or {}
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
        tracker=HandTracker(
            max_num_hands=cam_cfg.get("max_num_hands", 2),
            min_detection_confidence=cam_cfg.get("min_detection_confidence", 0.45),
            min_tracking_confidence=cam_cfg.get("min_tracking_confidence", 0.15),
        ),
        extractor=FeatureExtractor(),
        analyzer=TemporalAnalyzer(
            hold_frames=temp_cfg.get("hold_frames", 4),
            frame_step_swipe_factor=temp_cfg.get("frame_step_swipe_factor", 0.15),
            frame_step_scroll_factor=temp_cfg.get("frame_step_scroll_factor", 0.15),
            stillness_threshold=temp_cfg.get("stillness_threshold", 0.10),
            recenter_tolerance=temp_cfg.get("recenter_tolerance", 0.35),
            lost_frame_grace=temp_cfg.get("lost_frame_grace", 4),
        ),
        fsm=IntentFSM(
            arming_hold_sec=fsm_cfg.get("arming_hold_sec", 0.50),
            cooldown_sec=fsm_cfg.get("cooldown_sec", 0.75),
            idle_timeout_sec=fsm_cfg.get("idle_timeout_sec", 6.0),
            missing_frame_tolerance=fsm_cfg.get("missing_frame_tolerance", 6),
        ),
        executor=OSExecutor(),
        dashboard=OverlayDashboard(arming_hold_sec=fsm_cfg.get("arming_hold_sec", 0.50)),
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
            candidates.append({"handedness": handedness, "feat": feat, "gx": gx, "gy": gy})
    return candidates


def process_frame(comp, frame, capture_ts, fps):
    """Detection -> identity -> temporal -> FSM -> action -> log. Returns display info."""
    comp.latest_shape = frame.shape
    now = time.perf_counter()
    cropped, offset = comp.roi.crop_for_inference(frame)
    hands_data, results = comp.tracker.detect(cropped)

    hand_in_roi = False
    static_gesture, dynamic_event = "NONE", None
    scroll_amount, palm_delta, palm_center = 0.0, (0.0, 0.0), (0.0, 0.0)
    is_steady = is_recentered = False

    candidates = _collect_candidates(comp, frame, cropped, offset, hands_data) if hands_data else []
    primary, secondary = comp.identity.assign(candidates)
    if primary is not None:
        hand_in_roi = True
        comp.tracker.draw_landmarks(frame, results, offset=offset, crop_shape=cropped.shape)
        cv2.circle(frame, (primary["gx"], primary["gy"]), 7, (0, 0, 255), -1)
        if secondary is not None:
            cv2.circle(frame, (secondary["gx"], secondary["gy"]), 7, (255, 100, 0), -1)
        temp_out = comp.analyzer.update(
            primary["feat"], now=now,
            secondary_feat=secondary["feat"] if secondary else None,
        )
        static_gesture = temp_out["static_gesture"]
        dynamic_event = temp_out["dynamic_event"]
        scroll_amount = temp_out.get("scroll_amount", 0.0)
        palm_delta = temp_out["palm_delta"]
        palm_center = temp_out.get("palm_center", primary["feat"]["palm_center"])
        is_steady = temp_out.get("is_steady", True)
        is_recentered = temp_out.get("is_recentered", True)
    else:
        comp.analyzer.notify_hand_lost()

    infer_end_ts = time.perf_counter()
    fsm_out = comp.fsm.step(
        hand_in_roi=hand_in_roi, static_gesture=static_gesture,
        dynamic_event=dynamic_event, palm_delta=palm_delta,
        scroll_amount=scroll_amount, is_steady=is_steady,
        is_recentered=is_recentered, now=infer_end_ts,
    )
    if fsm_out.get("set_anchor") and hand_in_roi:
        comp.analyzer.set_anchor(palm_center)

    try:
        intent_name, banner = comp.executor.execute_gesture_event(
            fsm_out["gesture_event"], scroll_amount=fsm_out.get("scroll_amount", 0.0))
    except Exception as exc:  # isolate action errors from main loop
        intent_name, banner = None, f"Action failed: {exc}"
        print(banner)
    action_ts = time.perf_counter() if fsm_out["gesture_event"] else None
    if banner:
        comp.dashboard.set_banner(banner, now=infer_end_ts)

    comp.logger.log_frame(
        capture_ts=capture_ts, infer_end_ts=infer_end_ts, fps=fps,
        hand_in_roi=hand_in_roi, fsm_state=fsm_out["state"],
        static_gesture=static_gesture, dynamic_event=dynamic_event,
        triggered_action=intent_name or fsm_out["gesture_event"],
        action_ts=action_ts,
    )
    return {"fsm_out": fsm_out, "static_gesture": static_gesture,
            "dynamic_event": dynamic_event, "now": infer_end_ts}


def render_frame(comp, frame, fps, info):
    display_label = info["dynamic_event"] or info["static_gesture"]
    comp.dashboard.render(
        frame=frame, roi_manager=comp.roi, fps=fps,
        state=info["fsm_out"]["state"],
        gesture=f"{display_label} [{comp.executor.active_profile}]",
        arm_progress=info["fsm_out"]["arm_progress"], now=info["now"],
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
