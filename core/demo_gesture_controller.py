"""Demo-identical two-hand gesture commands for the Python pipeline.

Action isolation (same model as docs/app.js,互斥不搶):
- Scroll mode: left OPEN_PALM switch (hold 0.25s) + right OK moving
  vertically only -> continuous SCROLL_UP / SCROLL_DOWN. Horizontal
  displacement is never accumulated, so it cannot switch windows.
- Card mode: left OK switch (hold 0.25s) + right OPEN_PALM moving
  horizontally only -> accumulated 110px (at 960px reference width)
  emits SWIPE_RIGHT (next) / SWIPE_LEFT (prev), no flick needed.
  Vertical displacement never scrolls.
- Both hands OK: zoom, priority over both modes; distance ratio is
  accumulated and emits TWO_HAND_SPREAD / TWO_HAND_CLOSE per step.
- Right PINCH (edge-triggered, only while a mode is ON): PINCH confirm.
  OK is classified before PINCH, so OK never confirms.
- Left FIST: stop all modes immediately.

Events keep the existing names, so config/gestures.yaml system-command
mapping (Alt+Tab, wheel, media play/pause, Ctrl +/-) is unchanged.

Candidates are dicts with keys: feat (FeatureExtractor output), gx, gy
(global palm-centre pixels). ``px_scale`` converts frame pixels to the
demo's 960px-wide canvas pixels (frame_width / 960).
"""
import math


def classify_static(feat: dict) -> str:
    """Same classification order as demo classifyStaticGesture()."""
    _thumb, index, middle, ring, pinky = feat["extended"]
    up = [index, middle, ring, pinky]
    up_count = sum(1 for x in up if x)
    other_up = sum(1 for x in (middle, ring, pinky) if x)
    pinch_norm = feat.get("pinch_dist_norm", 1.0)

    if index and other_up <= 1 and up_count < 4:
        return "POINT"
    # OK before PINCH: thumb/index circle, index bent, other three up.
    if pinch_norm < 0.35 and not index and middle and ring and pinky:
        return "OK"
    if pinch_norm < 0.35 and middle and ring:
        return "PINCH"
    if up_count >= 4:
        return "OPEN_PALM"
    if up_count == 0:
        return "FIST"
    if index and middle and not ring and not pinky:
        return "PEACE"
    return "OTHER"


class DemoGestureController:
    def __init__(
        self,
        modifier_hold_sec: float = 0.25,
        switch_grace_sec: float = 0.35,
        card_switch_px: float = 110.0,
        ema: float = 0.28,
        deadzone_px: float = 2.5,
        card_pause_sec: float = 0.60,
        pinch_cooldown_sec: float = 0.80,
        scroll_px_per_tick: float = 20.0,
        zoom_step_ratio: float = 1.10,
    ):
        self.modifier_hold_sec = modifier_hold_sec
        self.switch_grace_sec = switch_grace_sec
        self.card_switch_px = card_switch_px
        self.ema = ema
        self.deadzone_px = deadzone_px
        self.card_pause_sec = card_pause_sec
        self.pinch_cooldown_sec = pinch_cooldown_sec
        self.scroll_px_per_tick = scroll_px_per_tick
        self.zoom_step_ratio = zoom_step_ratio

        self.scroll_on = False
        self.card_on = False
        self._scroll_since = None
        self._card_since = None
        self._scroll_lost_at = None
        self._card_lost_at = None
        self._vert_smooth = None
        self._vert_prev = None
        self._horiz_smooth = None
        self._horiz_prev = None
        self.horiz_accum = 0.0
        self._horiz_last_move_at = None
        self._scroll_px_accum = 0.0
        self._pinch_was_active = False
        self._pinch_cooldown_until = 0.0
        self._zoom_smooth_dist = None
        self._zoom_ref_dist = None
        self.zoom_active = False
        self.moving_mode = None  # "scroll" | "card" | None
        self._was_on = False

    # -- anchor resets -------------------------------------------------
    def _reset_scroll_anchor(self):
        self._vert_smooth = self._vert_prev = None
        self._scroll_px_accum = 0.0
        if self.moving_mode == "scroll":
            self.moving_mode = None

    def _reset_card_anchor(self):
        self._horiz_smooth = self._horiz_prev = None
        self.horiz_accum = 0.0
        self._horiz_last_move_at = None
        if self.moving_mode == "card":
            self.moving_mode = None

    def stop_all_modes(self):
        self.scroll_on = self.card_on = False
        self._scroll_since = self._card_since = None
        self._scroll_lost_at = self._card_lost_at = None
        self._reset_scroll_anchor()
        self._reset_card_anchor()
        self.moving_mode = None

    @property
    def state(self) -> str:
        if self.scroll_on or self.card_on or self.zoom_active:
            return "ACTIVE"
        if self._scroll_since is not None or self._card_since is not None:
            return "ARMING"
        return "IDLE"

    @property
    def arm_progress(self) -> float:
        return 1.0 if (self.scroll_on or self.card_on) else 0.0

    def _update_switch(self, held, other_held, on, since, lost_at, now, reset):
        """One mode switch: hold to turn ON, brief loss grace, then OFF."""
        if held:
            if since is None:
                since = now
            if now - since >= self.modifier_hold_sec:
                on = True
            lost_at = None
        elif on and not other_held:
            if lost_at is None:
                lost_at = now
            if now - lost_at > self.switch_grace_sec:
                on, since, lost_at = False, None, None
                reset()
        elif not held:
            since = None
        return on, since, lost_at

    def update(self, left, right, now: float, px_scale: float = 1.0):
        """Return list of (event, scroll_amount) for this frame.

        scroll_amount sign follows OSExecutor: >0 wheel-down, <0 wheel-up,
        magnitude in ticks / scroll gain (see main: amount = ticks/28).
        """
        events = []
        scale = max(px_scale, 1e-3)
        left_g = classify_static(left["feat"]) if left else None
        right_g = classify_static(right["feat"]) if right else None

        # Left fist stops everything (demo: STOP).
        if left_g == "FIST":
            was_on = self.scroll_on or self.card_on or self.zoom_active
            self.stop_all_modes()
            self._zoom_smooth_dist = self._zoom_ref_dist = None
            self.zoom_active = False
            self._pinch_was_active = right_g == "PINCH"
            if was_on or self._was_on:
                events.append(("MODE_DEACTIVATED", 0.0))
            self._was_on = False
            return events, left_g, right_g

        # Both hands OK: zoom, priority over scroll/card modes.
        if left_g == "OK" and right_g == "OK":
            self.stop_all_modes()
            self._pinch_was_active = False
            lx, ly = left.get("ok_gx", left["gx"]), left.get("ok_gy", left["gy"])
            rx, ry = right.get("ok_gx", right["gx"]), right.get("ok_gy", right["gy"])
            dist = math.hypot(lx - rx, ly - ry) / scale
            if self._zoom_smooth_dist is None:
                self._zoom_smooth_dist = self._zoom_ref_dist = dist
                self.zoom_active = True
                if not self._was_on:
                    events.append(("MODE_ACTIVATED", 0.0))
            else:
                self._zoom_smooth_dist += (dist - self._zoom_smooth_dist) * 0.4
                ratio = self._zoom_smooth_dist / max(self._zoom_ref_dist, 1e-3)
                if ratio >= self.zoom_step_ratio:
                    events.append(("TWO_HAND_SPREAD", 0.0))
                    self._zoom_ref_dist = self._zoom_smooth_dist
                elif ratio <= 1.0 / self.zoom_step_ratio:
                    events.append(("TWO_HAND_CLOSE", 0.0))
                    self._zoom_ref_dist = self._zoom_smooth_dist
            self._was_on = True
            return events, left_g, right_g
        self._zoom_smooth_dist = self._zoom_ref_dist = None
        self.zoom_active = False

        left_palm = left_g == "OPEN_PALM"   # scroll-mode switch
        left_ok = left_g == "OK"            # card-mode switch
        # Switching the left-hand switch isolates modes immediately.
        if left_ok and (self.scroll_on or self._scroll_since is not None):
            self.scroll_on, self._scroll_since, self._scroll_lost_at = False, None, None
            self._reset_scroll_anchor()
        if left_palm and (self.card_on or self._card_since is not None):
            self.card_on, self._card_since, self._card_lost_at = False, None, None
            self._reset_card_anchor()

        self.scroll_on, self._scroll_since, self._scroll_lost_at = self._update_switch(
            left_palm, left_ok, self.scroll_on, self._scroll_since,
            self._scroll_lost_at, now, self._reset_scroll_anchor)
        self.card_on, self._card_since, self._card_lost_at = self._update_switch(
            left_ok, left_palm, self.card_on, self._card_since,
            self._card_lost_at, now, self._reset_card_anchor)

        on = self.scroll_on or self.card_on
        if on and not self._was_on:
            events.append(("MODE_ACTIVATED", 0.0))
        self._was_on = on

        if right is None:
            self._reset_scroll_anchor()
            self._reset_card_anchor()
            self._pinch_was_active = False
            return events, left_g, right_g

        # Pinch confirm: right hand, edge-triggered, only with a mode ON.
        pinch_now = right_g == "PINCH"
        if on and pinch_now and not self._pinch_was_active and now >= self._pinch_cooldown_until:
            events.append(("PINCH", 0.0))
            self._pinch_cooldown_until = now + self.pinch_cooldown_sec
        self._pinch_was_active = pinch_now

        # Scroll mode: left palm ON + right OK, vertical only.
        if self.scroll_on and not self.card_on:
            if right_g != "OK":
                self._reset_scroll_anchor()
                return events, left_g, right_g
            self.moving_mode = "scroll"
            y = right["gy"] / scale
            if self._vert_smooth is None:
                self._vert_smooth = self._vert_prev = y
                return events, left_g, right_g
            self._vert_smooth += (y - self._vert_smooth) * self.ema
            dy = self._vert_smooth - self._vert_prev
            self._vert_prev = self._vert_smooth
            if abs(dy) < self.deadzone_px:
                dy = 0.0
            if dy != 0.0:
                # Demo: hand up (dy<0) scrolls content down, gain 2.0,
                # clamped per frame; accumulate into whole wheel ticks.
                amt = max(-26.0, min(26.0, -dy * 2.0))
                self._scroll_px_accum += amt
                ticks = int(self._scroll_px_accum / self.scroll_px_per_tick)
                if ticks != 0:
                    self._scroll_px_accum -= ticks * self.scroll_px_per_tick
                    # amount>0 = wheel down in OSExecutor; ticks>0 = down.
                    event = "SCROLL_DOWN" if ticks > 0 else "SCROLL_UP"
                    events.append((event, ticks / 28.0))
            return events, left_g, right_g

        # Card mode: left OK ON + right palm, horizontal only.
        if self.card_on and not self.scroll_on:
            if right_g != "OPEN_PALM":
                self._reset_card_anchor()
                return events, left_g, right_g
            self.moving_mode = "card"
            x = right["gx"] / scale
            if self._horiz_smooth is None:
                self._horiz_smooth = self._horiz_prev = x
                return events, left_g, right_g
            self._horiz_smooth += (x - self._horiz_smooth) * self.ema
            dx = self._horiz_smooth - self._horiz_prev
            self._horiz_prev = self._horiz_smooth
            if abs(dx) < self.deadzone_px:
                dx = 0.0
            if dx != 0.0:
                self._horiz_last_move_at = now
                self.horiz_accum += dx
            elif self.horiz_accum and self._horiz_last_move_at is not None \
                    and now - self._horiz_last_move_at > self.card_pause_sec:
                self.horiz_accum = 0.0
            if self.horiz_accum >= self.card_switch_px:
                self.horiz_accum = 0.0
                events.append(("SWIPE_RIGHT", 0.0))  # right = next
            elif self.horiz_accum <= -self.card_switch_px:
                self.horiz_accum = 0.0
                events.append(("SWIPE_LEFT", 0.0))   # left = prev
            return events, left_g, right_g

        self._reset_scroll_anchor()
        self._reset_card_anchor()
        return events, left_g, right_g
