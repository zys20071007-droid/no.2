"""Schema/type validation for settings.yaml and gestures.yaml (no external deps)."""

def _fail(path, msg):
    raise ValueError(f"config error at {path}: {msg}")

def _section(cfg, name):
    v = cfg.get(name, {})
    if v is None:
        v = {}
    if not isinstance(v, dict):
        _fail(name, "must be a mapping")
    return v

def _num(sec, key, path, lo=None, hi=None, integer=False):
    if key not in sec or sec[key] is None:
        return
    v = sec[key]
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        _fail(f"{path}.{key}", "must be a number")
    if integer and int(v) != v:
        _fail(f"{path}.{key}", "must be an integer")
    if lo is not None and v < lo:
        _fail(f"{path}.{key}", f"must be >= {lo}")
    if hi is not None and v > hi:
        _fail(f"{path}.{key}", f"must be <= {hi}")

def _num_list(sec, key, path, length=None, lo=None, hi=None):
    if key not in sec or sec[key] is None:
        return
    v = sec[key]
    if not isinstance(v, (list, tuple)):
        _fail(f"{path}.{key}", "must be a list")
    if length is not None and len(v) != length:
        _fail(f"{path}.{key}", f"must have {length} items")
    for i, item in enumerate(v):
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            _fail(f"{path}.{key}[{i}]", "must be a number")
        if lo is not None and item < lo:
            _fail(f"{path}.{key}[{i}]", f"must be >= {lo}")
        if hi is not None and item > hi:
            _fail(f"{path}.{key}[{i}]", f"must be <= {hi}")

def validate_settings(cfg):
    if not isinstance(cfg, dict):
        _fail("settings", "root must be a mapping")
    cam = _section(cfg, "camera")
    _num(cam, "device_index", "camera", 0, integer=True)
    _num(cam, "width", "camera", 16, integer=True)
    _num(cam, "height", "camera", 16, integer=True)
    _num(cam, "target_fps", "camera", 1, 240)
    _num(cam, "max_num_hands", "camera", 1, 4, integer=True)
    _num(cam, "min_detection_confidence", "camera", 0.0, 1.0)
    _num(cam, "min_tracking_confidence", "camera", 0.0, 1.0)
    roi = _section(cfg, "roi")
    _num_list(roi, "rect", "roi", 4)
    _num_list(roi, "rect_norm", "roi", 4, 0.0, 1.0)
    _num_list(roi, "reference_size", "roi", 2, 16)
    for key in ("polygon", "polygon_norm"):
        if key in roi and roi[key] is not None:
            if not isinstance(roi[key], list):
                _fail(f"roi.{key}", "must be a list of [x, y]")
            for i, pt in enumerate(roi[key]):
                if not isinstance(pt, (list, tuple)) or len(pt) != 2:
                    _fail(f"roi.{key}[{i}]", "must be [x, y]")
    temp = _section(cfg, "temporal")
    _num(temp, "hold_frames", "temporal", 1, integer=True)
    _num(temp, "lost_frame_grace", "temporal", 0, integer=True)
    for k in ("frame_step_swipe_factor", "frame_step_scroll_factor",
              "stillness_threshold", "recenter_tolerance"):
        _num(temp, k, "temporal", 0.0, 2.0)
    fsm = _section(cfg, "fsm")
    for k in ("arming_hold_sec", "cooldown_sec", "idle_timeout_sec"):
        _num(fsm, k, "fsm", 0.0, 60.0)
    _num(fsm, "missing_frame_tolerance", "fsm", 0, integer=True)
    demo = _section(cfg, "demo_gestures")
    for k in ("modifier_hold_sec", "switch_grace_sec", "card_pause_sec",
              "pinch_cooldown_sec"):
        _num(demo, k, "demo_gestures", 0.0, 60.0)
    for k in ("card_switch_px", "deadzone_px", "scroll_px_per_tick"):
        _num(demo, k, "demo_gestures", 0.0, 10000.0)
    _num(demo, "ema", "demo_gestures", 0.0, 1.0)
    _num(demo, "zoom_step_ratio", "demo_gestures", 1.0, 10.0)
    return cfg

def validate_gestures(cfg):
    if not isinstance(cfg, dict):
        _fail("gestures", "root must be a mapping")
    if "active_profile" in cfg and not isinstance(cfg["active_profile"], str):
        _fail("active_profile", "must be a string")
    scroll = _section(cfg, "scroll")
    _num(scroll, "gain", "scroll", 0.0)
    _num(scroll, "min_ticks", "scroll", 0, integer=True)
    _num(scroll, "max_ticks", "scroll", 0, integer=True)
    profiles = _section(cfg, "profiles")
    for pname, rules in profiles.items():
        if not isinstance(rules, dict):
            _fail(f"profiles.{pname}", "must be a mapping")
        for gesture, rule in rules.items():
            if not isinstance(rule, dict):
                _fail(f"profiles.{pname}.{gesture}", "must be a mapping")
            for k in ("intent", "type", "label", "key", "app", "command"):
                if k in rule and not isinstance(rule[k], str):
                    _fail(f"profiles.{pname}.{gesture}.{k}", "must be a string")
            if "keys" in rule and not (
                isinstance(rule["keys"], list)
                and all(isinstance(x, str) for x in rule["keys"])
            ):
                _fail(f"profiles.{pname}.{gesture}.keys", "must be a list of strings")
    return cfg
