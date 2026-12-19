import os
import time
import urllib.request
import cv2
from core.paths import PROJECT_ROOT, resolve_path
import mediapipe as mp
from mediapipe.tasks import python
from mediapipe.tasks.python import vision

HAND_CONNECTIONS = [
    (0, 1), (1, 2), (2, 3), (3, 4),
    (0, 5), (5, 6), (6, 7), (7, 8),
    (5, 9), (9, 10), (10, 11), (11, 12),
    (9, 13), (13, 14), (14, 15), (15, 16),
    (13, 17), (17, 18), (18, 19), (19, 20),
    (0, 17),
]


class HandTracker:
    def __init__(
        self,
        max_num_hands: int = 2,
        min_detection_confidence: float = 0.45,
        min_tracking_confidence: float = 0.15,
        model_path=None,
    ):
        model_path = str(resolve_path(model_path or PROJECT_ROOT / "models" / "hand_landmarker.task"))
        if not os.path.exists(model_path):
            self._download_model(model_path)

        min_detection_confidence=max(0.0,min(1.0,min_detection_confidence))
        min_tracking_confidence=max(0.0,min(1.0,min_tracking_confidence))
        max_num_hands=max(1,int(max_num_hands))
        base_options = python.BaseOptions(model_asset_path=model_path)
        options = vision.HandLandmarkerOptions(
            base_options=base_options,
            # VIDEO mode: min_tracking_confidence actually applies (IMAGE mode has no tracking state)
            running_mode=vision.RunningMode.VIDEO,
            num_hands=max_num_hands,
            min_hand_detection_confidence=min_detection_confidence,
            min_hand_presence_confidence=min_detection_confidence,
            min_tracking_confidence=min_tracking_confidence,
        )
        self.landmarker = vision.HandLandmarker.create_from_options(options)
        self._last_ts_ms = 0

    MODEL_URL = ("https://storage.googleapis.com/mediapipe-models/"
                 "hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task")

    @classmethod
    def _download_model(cls, model_path):
        """First run: fetch the model automatically, fail friendly."""
        print(f"找不到模型檔，正在自動下載到 {model_path} ...")
        tmp_path = model_path + ".part"
        try:
            os.makedirs(os.path.dirname(model_path) or ".", exist_ok=True)
            urllib.request.urlretrieve(cls.MODEL_URL, tmp_path)
            if not os.path.exists(tmp_path) or os.path.getsize(tmp_path) == 0:
                raise OSError("下載到的檔案是空的")
            os.replace(tmp_path, model_path)
            print("模型下載完成。")
        except Exception as exc:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except OSError:
                pass
            raise RuntimeError(
                f"模型檔下載失敗（{exc}）。\n"
                "請確認網路後重跑程式會自動再試；或手動下載：\n"
                f"  {cls.MODEL_URL}\n"
                f"存到：{model_path}"
            ) from exc

    def detect(self, bgr_crop):
        if bgr_crop is None or bgr_crop.size == 0 or not getattr(self,'landmarker',None):
            return [], None

        rgb = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2RGB)
        mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        # VIDEO mode needs strictly increasing timestamps (ms)
        ts_ms = max(int(time.perf_counter() * 1000), self._last_ts_ms + 1)
        self._last_ts_ms = ts_ms
        results = self.landmarker.detect_for_video(mp_image, ts_ms)
        hands_data = []

        if results and results.hand_landmarks:
            for idx, hand_lms in enumerate(results.hand_landmarks):
                handedness = "Unknown"
                if results.handedness and idx < len(results.handedness) and results.handedness[idx]:
                    handedness = results.handedness[idx][0].category_name
                pts = [(lm.x, lm.y, lm.z) for lm in hand_lms]
                hands_data.append({
                    "handedness": handedness,
                    "landmarks": pts,
                })

        return hands_data, results

    def draw_landmarks(self, frame, results, offset=(0, 0), crop_shape=None):
        if not results or not results.hand_landmarks or crop_shape is None:
            return
        ox, oy = offset
        ch, cw = crop_shape[:2]

        for hand_lms in results.hand_landmarks:
            pts = [(int(ox + lm.x * cw), int(oy + lm.y * ch)) for lm in hand_lms]
            for start_idx, end_idx in HAND_CONNECTIONS:
                cv2.line(frame, pts[start_idx], pts[end_idx], (200, 220, 255), 2)
            for gx, gy in pts:
                cv2.circle(frame, (gx, gy), 3, (0, 180, 255), -1)

    def close(self):
        if hasattr(self, "landmarker") and self.landmarker:
            self.landmarker.close()
            self.landmarker = None