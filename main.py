import time
import cv2
import yaml
from core.camera_worker import CameraWorker
from core.roi_manager import ROIManager
from core.hand_tracker import HandTracker
from core.feature_extractor import FeatureExtractor
from core.temporal_analyzer import TemporalAnalyzer
from core.intent_fsm import IntentFSM
from actions.os_executor import OSExecutor
from ui.overlay_dashboard import OverlayDashboard
from benchmark.logger import SessionLogger


def load_config(path: str = "config/settings.yaml") -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def main():
    cfg_path = "config/settings.yaml"
    cfg = load_config(cfg_path)
    cam_cfg = cfg.get("camera") or {}
    roi_cfg = cfg.get("roi") or {}
    temp_cfg = cfg.get("temporal") or {}
    fsm_cfg = cfg.get("fsm") or {}

    cam = CameraWorker(
        device_index=cam_cfg.get("device_index", 0),
        width=cam_cfg.get("width", 1280),
        height=cam_cfg.get("height", 720),
    )
    roi = ROIManager(
        rect=roi_cfg.get("rect", [160, 60, 1120, 660]),
        polygon=roi_cfg.get("polygon", []),
        rect_norm=roi_cfg.get("rect_norm"),
        polygon_norm=roi_cfg.get("polygon_norm"),
        reference_size=tuple(roi_cfg.get("reference_size", [1280, 720])),
        config_path=cfg_path,
    )
    tracker = HandTracker(
        max_num_hands=cam_cfg.get("max_num_hands", 2),
        min_detection_confidence=cam_cfg.get("min_detection_confidence", 0.45),
        min_tracking_confidence=cam_cfg.get("min_tracking_confidence", 0.15),
    )
    extractor = FeatureExtractor()
    analyzer = TemporalAnalyzer(
        hold_frames=temp_cfg.get("hold_frames", 4),
        frame_step_swipe_factor=temp_cfg.get("frame_step_swipe_factor", 0.15),
        frame_step_scroll_factor=temp_cfg.get("frame_step_scroll_factor", 0.15),
        stillness_threshold=temp_cfg.get("stillness_threshold", 0.10),
        recenter_tolerance=temp_cfg.get("recenter_tolerance", 0.35),
        lost_frame_grace=temp_cfg.get("lost_frame_grace", 4),
    )
    fsm = IntentFSM(
        arming_hold_sec=fsm_cfg.get("arming_hold_sec", 0.50),
        cooldown_sec=fsm_cfg.get("cooldown_sec", 0.75),
        idle_timeout_sec=fsm_cfg.get("idle_timeout_sec", 6.0),
        missing_frame_tolerance=fsm_cfg.get("missing_frame_tolerance", 6),
    )
    executor = OSExecutor()
    dashboard = OverlayDashboard(arming_hold_sec=fsm_cfg.get("arming_hold_sec", 0.50))
    logger = SessionLogger(log_dir="logs", prefix="hci_run")
    print(f"紀錄檔已建立：{logger.filepath}")
    print(f"目前設備設定檔：{executor.active_profile}")

    if not cam.start():
        logger.close()
        print("無法開啟攝影機，請檢查裝置編號或權限。")
        return

    window_name = "Vision Intent HCI - Pipeline"
    cv2.namedWindow(window_name)
    latest_shape = {"shape": (cam_cfg.get("height", 720), cam_cfg.get("width", 1280), 3)}

    def on_mouse(event, x, y, flags, param):
        status = roi.handle_mouse_event(event, x, y, frame_shape=latest_shape["shape"])
        if status in ("rect_updated", "polygon_updated", "polygon_cleared"):
            saved = roi.save_to_config()
            msg = f"ROI ({status}) Saved" if saved else f"ROI ({status})"
            print(msg)
            dashboard.set_banner(msg, now=time.perf_counter(), duration=1.5)

    cv2.setMouseCallback(window_name, on_mouse)

    prev_time = time.perf_counter()
    fps = 0.0

    try:
        while True:
            frame, capture_ts = cam.get_latest_frame()
            if frame is None:
                time.sleep(0.005)
                continue

            latest_shape["shape"] = frame.shape
            now = time.perf_counter()
            dt = now - prev_time
            if dt > 0:
                fps = 0.9 * fps + 0.1 * (1.0 / dt) if fps > 0 else (1.0 / dt)
            prev_time = now

            cropped, offset = roi.crop_for_inference(frame)
            hands_data, results = tracker.detect(cropped)

            hand_in_roi = False
            static_gesture = "NONE"
            dynamic_event = None
            scroll_amount = 0.0
            palm_delta = (0.0, 0.0)
            palm_center = (0.0, 0.0)
            is_steady = False
            is_recentered = False

            if hands_data:
                ch, cw = cropped.shape[:2]
                in_roi_candidates = []
                for h_item in hands_data:
                    lms = h_item["landmarks"] if isinstance(h_item, dict) else h_item
                    feat = extractor.extract(lms)
                    nx, ny = feat["palm_center"]
                    gx, gy = roi.to_global_point(nx, ny, cw, ch, offset)
                    if roi.is_point_inside(gx, gy):
                        in_roi_candidates.append((feat, gx, gy))

                if in_roi_candidates:
                    in_roi_candidates.sort(key=lambda item: item[0]["palm_scale"], reverse=True)
                    primary_feat, gx, gy = in_roi_candidates[0]
                    secondary_feat = in_roi_candidates[1][0] if len(in_roi_candidates) >= 2 else None

                    hand_in_roi = True
                    tracker.draw_landmarks(frame, results, offset=offset, crop_shape=cropped.shape)
                    cv2.circle(frame, (gx, gy), 7, (0, 0, 255), -1)
                    if len(in_roi_candidates) >= 2:
                        _, gx2, gy2 = in_roi_candidates[1]
                        cv2.circle(frame, (gx2, gy2), 7, (255, 100, 0), -1)

                    temp_out = analyzer.update(primary_feat, now=now, secondary_feat=secondary_feat)
                    static_gesture = temp_out["static_gesture"]
                    dynamic_event = temp_out["dynamic_event"]
                    scroll_amount = temp_out.get("scroll_amount", 0.0)
                    palm_delta = temp_out["palm_delta"]
                    palm_center = temp_out.get("palm_center", primary_feat["palm_center"])
                    is_steady = temp_out.get("is_steady", True)
                    is_recentered = temp_out.get("is_recentered", True)
                else:
                    analyzer.notify_hand_lost()
            else:
                analyzer.notify_hand_lost()

            infer_end_ts = time.perf_counter()

            fsm_out = fsm.step(
                hand_in_roi=hand_in_roi,
                static_gesture=static_gesture,
                dynamic_event=dynamic_event,
                palm_delta=palm_delta,
                scroll_amount=scroll_amount,
                is_steady=is_steady,
                is_recentered=is_recentered,
                now=infer_end_ts,
            )

            if fsm_out.get("set_anchor") and hand_in_roi:
                analyzer.set_anchor(palm_center)

            try:
                intent_name, banner = executor.execute_gesture_event(
                    fsm_out["gesture_event"],
                    scroll_amount=fsm_out.get("scroll_amount", 0.0),
                )
            except Exception as exc:  # isolate action errors from main loop
                intent_name, banner = None, f"Action failed: {exc}"
                print(banner)
            action_ts = time.perf_counter() if fsm_out["gesture_event"] else None
            if banner:
                dashboard.set_banner(banner, now=infer_end_ts)

            logger.log_frame(
                capture_ts=capture_ts,
                infer_end_ts=infer_end_ts,
                fps=fps,
                hand_in_roi=hand_in_roi,
                fsm_state=fsm_out["state"],
                static_gesture=static_gesture,
                dynamic_event=dynamic_event,
                triggered_action=intent_name or fsm_out["gesture_event"],
                action_ts=action_ts,
            )

            display_label = dynamic_event if dynamic_event else static_gesture
            dashboard.render(
                frame=frame,
                roi_manager=roi,
                fps=fps,
                state=fsm_out["state"],
                gesture=f"{display_label} [{executor.active_profile}]",
                arm_progress=fsm_out["arm_progress"],
                now=infer_end_ts,
            )

            cv2.imshow(window_name, frame)
            key = cv2.waitKey(1) & 0xFF
            if key == ord("m"):
                msg = f"Profile: {executor.cycle_profile()}"
                print(msg)
                dashboard.set_banner(msg, now=time.perf_counter(), duration=1.5)
            elif key == ord("p"):
                new_mode = roi.toggle_polygon_mode()
                msg = f"ROI Mode: {new_mode.upper()}"
                print(msg)
                dashboard.set_banner(msg, now=time.perf_counter(), duration=1.2)
            elif key == ord("c"):
                roi.clear_reset_roi(reset_rect=True)
                saved = roi.save_to_config()
                msg = "ROI Cleared & Reset" if saved else "ROI Cleared"
                print(msg)
                dashboard.set_banner(msg, now=time.perf_counter(), duration=1.2)
            elif key == ord("q"):
                break
            if cv2.getWindowProperty(window_name, cv2.WND_PROP_VISIBLE) < 1:
                break
    finally:
        logger.close()
        tracker.close()
        cam.stop()
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()