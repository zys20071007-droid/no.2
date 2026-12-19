import subprocess
import time
import yaml
from pynput.keyboard import Controller as KeyboardController, Key
from pynput.mouse import Controller as MouseController
from actions.external_bridge import ExternalBridge
from core.config_schema import validate_gestures
from core.paths import PROJECT_ROOT, resolve_path

KEY_NAME_MAP = {
    "alt": Key.alt,
    "ctrl": Key.ctrl,
    "shift": Key.shift,
    "tab": Key.tab,
    "enter": Key.enter,
    "esc": Key.esc,
    "space": Key.space,
    "up": Key.up,
    "down": Key.down,
    "left": Key.left,
    "right": Key.right,
    "page_up": Key.page_up,
    "page_down": Key.page_down,
}

MEDIA_KEY_MAP = {
    "play_pause": Key.media_play_pause,
    "next": Key.media_next,
    "prev": Key.media_previous,
    "vol_up": Key.media_volume_up,
    "vol_down": Key.media_volume_down,
    "mute": Key.media_volume_mute,
}

APP_WHITELIST = {
    "notepad": ["notepad.exe"],
    "calc": ["calc.exe"],
}


class OSExecutor:
    def __init__(self, gestures_path=None, bridge=None):
        self.gestures_path = str(resolve_path(gestures_path or PROJECT_ROOT / "config" / "gestures.yaml"))
        self.keyboard = KeyboardController()
        self.mouse = MouseController()
        self.bridge = bridge or ExternalBridge()

        self.cfg = self._load_config()
        self.profiles = self.cfg.get("profiles", {})
        self.profile_names = list(self.profiles.keys()) or ["pc_default"]
        self.active_profile = self.cfg.get("active_profile", self.profile_names[0])
        if self.active_profile not in self.profiles:
            self.active_profile = self.profile_names[0]

        scroll_cfg = self.cfg.get("scroll", {})
        self.scroll_gain = float(scroll_cfg.get("gain", 28.0))
        self.scroll_min_ticks = int(scroll_cfg.get("min_ticks", 3))
        self.scroll_max_ticks = int(scroll_cfg.get("max_ticks", 30))

    def _load_config(self) -> dict:
        try:
            with open(self.gestures_path, "r", encoding="utf-8") as f:
                return validate_gestures(yaml.safe_load(f) or {})
        except (FileNotFoundError, yaml.YAMLError, OSError):
            return {}

    def cycle_profile(self) -> str:
        if not self.profile_names:
            return self.active_profile
        idx = self.profile_names.index(self.active_profile)
        self.active_profile = self.profile_names[(idx + 1) % len(self.profile_names)]
        return self.active_profile

    def _press_hotkey(self, keys: list):
        resolved = [KEY_NAME_MAP.get(str(k).lower(), k) for k in keys]
        pressed=[]
        try:
            for k in resolved:
                self.keyboard.press(k); pressed.append(k)
            time.sleep(0.03)
        finally:
            for k in reversed(pressed):
                try: self.keyboard.release(k)
                except Exception: pass

    def execute_gesture_event(self, gesture_event: str, scroll_amount: float = 0.0):
        if not gesture_event:
            return None, None

        if gesture_event == "MODE_ACTIVATED":
            return "MODE_ACTIVATED", "System: ACTIVE"
        if gesture_event == "MODE_DEACTIVATED":
            return "MODE_DEACTIVATED", "System: IDLE"
        if gesture_event == "MODE_TIMEOUT":
            return "MODE_TIMEOUT", "System: Timeout -> IDLE"

        profile_rules = self.profiles.get(self.active_profile, {})
        rule = profile_rules.get(gesture_event)
        if not rule:
            return None, None

        intent = rule.get("intent", gesture_event)
        act_type = rule.get("type", "")
        label = rule.get("label", intent)

        if act_type == "hotkey":
            self._press_hotkey(rule.get("keys", []))
            return intent, label

        elif act_type == "scroll_dynamic":
            # Continuous demo scroll emits whole ticks as amount=ticks/gain,
            # so a 1-tick step must stay 1 tick (no min_ticks floor, which
            # would triple every small movement). amount>0 = wheel down.
            raw_ticks = int(round(abs(scroll_amount) * self.scroll_gain))
            if raw_ticks == 0:
                return None, None
            mag = min(self.scroll_max_ticks, raw_ticks)
            direction = -1 if scroll_amount > 0 else 1
            ticks = direction * mag
            self.mouse.scroll(0, ticks)
            return intent, f"{label} ({mag} ticks)"

        elif act_type == "media":
            m_key = MEDIA_KEY_MAP.get(str(rule.get("key", "")).lower())
            if not m_key:
                return None, f"Failed: unknown media key {rule.get('key')}"
            try: self.keyboard.press(m_key)
            finally: self.keyboard.release(m_key)
            return intent, label

        elif act_type == "launch_app":
            app_key = str(rule.get("app", "")).lower()
            cmd = APP_WHITELIST.get(app_key)
            if not cmd:
                return None, f"Failed: app not whitelisted {app_key}"
            try: subprocess.Popen(cmd)
            except OSError as exc: return None, f"Failed: {exc}"
            return intent, label

        elif act_type == "external_cmd":
            command = rule.get("command", intent)
            ok=self.bridge.send_command(command, payload={"gesture": gesture_event, "amount": round(scroll_amount, 3)})
            if not ok: return None, f"Failed: external bridge unavailable ({command})"
            return intent, label

        return None, f"Failed: unknown action type {act_type}"