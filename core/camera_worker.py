import time
import threading
import cv2

class CameraWorker:
    def __init__(self, device_index: int = 0, width: int = 1280, height: int = 720):
        self.device_index=device_index; self.width=width; self.height=height
        self._cap=None; self._lock=threading.Lock(); self._stop=threading.Event()
        self._thread=None; self._latest_frame=None; self._latest_ts=0.0
        self.error_count=0; self.last_error=None
    @property
    def running(self): return not self._stop.is_set() and self._thread is not None and self._thread.is_alive()
    @property
    def status(self): return {"running":self.running,"error_count":self.error_count,"last_error":self.last_error,"latest_ts":self._latest_ts}
    def start(self) -> bool:
        if self.running: return True
        self._stop.clear(); self.error_count=0; self.last_error=None
        cap=cv2.VideoCapture(self.device_index)
        if not cap.isOpened():
            cap.release(); self.last_error="camera open failed"; return False
        cap.set(cv2.CAP_PROP_FRAME_WIDTH,self.width); cap.set(cv2.CAP_PROP_FRAME_HEIGHT,self.height)
        self._cap=cap
        self._thread=threading.Thread(target=self._loop,daemon=True); self._thread.start(); return True
    def _loop(self):
        while not self._stop.is_set():
            try: ok,frame=self._cap.read()
            except Exception as exc:
                self.error_count+=1; self.last_error=str(exc); time.sleep(0.05); continue
            if ok and frame is not None:
                frame=cv2.flip(frame,1)
                with self._lock: self._latest_frame=frame; self._latest_ts=time.perf_counter()
            else:
                self.error_count+=1; self.last_error="frame read failed"; time.sleep(0.005)
    def get_latest_frame(self):
        with self._lock:
            if self._latest_frame is None: return None,0.0
            return self._latest_frame.copy(),self._latest_ts
    def stop(self):
        self._stop.set()
        if self._thread and self._thread.is_alive(): self._thread.join(timeout=2.0)
        if self._cap and not (self._thread and self._thread.is_alive()):
            self._cap.release(); self._cap=None
