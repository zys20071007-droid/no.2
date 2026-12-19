import os
import time
import shutil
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
        if not self._model_looks_valid(model_path):
            self._download_model(model_path)

        min_detection_confidence=max(0.0,min(1.0,min_detection_confidence))
        min_tracking_confidence=max(0.0,min(1.0,min_tracking_confidence))
        max_num_hands=max(1,int(max_num_hands))
        try:
            self.landmarker = self._create_landmarker(
                model_path, max_num_hands,
                min_detection_confidence, min_tracking_confidence)
        except Exception as first_exc:
            # Self-heal: a truncated/corrupt model left by an interrupted
            # download must not brick every later start. Drop it, fetch a
            # fresh copy once, and retry; only then fail friendly.
            print(f"模型檔無法載入（{first_exc}），刪除壞檔並重新下載一次...")
            try:
                if os.path.exists(model_path):
                    os.remove(model_path)
            except OSError:
                pass
            self._download_model(model_path)
            try:
                self.landmarker = self._create_landmarker(
                    model_path, max_num_hands,
                    min_detection_confidence, min_tracking_confidence)
            except Exception as exc:
                raise RuntimeError(
                    f"模型檔重新下載後仍無法載入（{exc}）。\n"
                    "請刪除後重跑程式會自動再試，或手動下載：\n"
                    f"  {self.MODEL_URL}\n"
                    f"存到：{model_path}"
                ) from exc
        self._last_ts_ms = 0

    @staticmethod
    def _create_landmarker(model_path, max_num_hands,
                           min_detection_confidence, min_tracking_confidence):
        # Pass the model as bytes, not a path: MediaPipe's native loader
        # cannot open paths containing non-ASCII characters on Windows
        # (e.g. a project folder named in Chinese) and fails with
        # "Unable to open file ... errno=-1" even when the file exists.
        with open(model_path, "rb") as f:
            model_buffer = f.read()
        base_options = python.BaseOptions(model_asset_buffer=model_buffer)
        options = vision.HandLandmarkerOptions(
            base_options=base_options,
            # VIDEO mode: min_tracking_confidence actually applies (IMAGE mode has no tracking state)
            running_mode=vision.RunningMode.VIDEO,
            num_hands=max_num_hands,
            min_hand_detection_confidence=min_detection_confidence,
            min_hand_presence_confidence=min_detection_confidence,
            min_tracking_confidence=min_tracking_confidence,
        )
        return vision.HandLandmarker.create_from_options(options)

    # Real hand_landmarker.task (~7.8MB) is a task bundle whose zip local
    # header PK\x03\x04 sits at offset 2 (00 00 prefix), NOT at byte 0 --
    # checking startswith(b"PK") rejects every genuine download.
    MIN_MODEL_BYTES = 1_000_000
    DOWNLOAD_TIMEOUT_SEC = 30

    @classmethod
    def _model_looks_valid(cls, model_path):
        try:
            if os.path.getsize(model_path) < cls.MIN_MODEL_BYTES:
                return False
            with open(model_path, "rb") as f:
                return b"PK\x03\x04" in f.read(16)
        except OSError:
            return False

    MODEL_URL = ("https://storage.googleapis.com/mediapipe-models/"
                 "hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task")

    @classmethod
    def _download_model(cls, model_path):
        """First run: fetch the model automatically, fail friendly."""
        print(f"找不到模型檔，正在自動下載到 {model_path} ...")
        # Per-process temp name: two first-runs must not share one .part.
        tmp_path = f"{model_path}.{os.getpid()}.part"
        try:
            os.makedirs(os.path.dirname(model_path) or ".", exist_ok=True)
            # urlopen timeout bounds connect + each read, so a stalled
            # network fails friendly instead of hanging forever.
            req = urllib.request.Request(
                cls.MODEL_URL, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(
                    req, timeout=cls.DOWNLOAD_TIMEOUT_SEC) as resp, \
                    open(tmp_path, "wb") as out:
                shutil.copyfileobj(resp, out, length=1024 * 256)
            if not cls._model_looks_valid(tmp_path):
                raise OSError("下載到的檔案不完整或不是模型檔")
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