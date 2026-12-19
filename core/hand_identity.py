"""Stable primary/secondary assignment by handedness + nearest previous position.

Candidates are dicts with keys: handedness, feat (with palm_center/palm_scale), gx, gy.
Assignment does not depend on detection list order: the hand matching the
previous primary's handedness and closest to its last position stays primary;
on first sight the larger palm (closer to camera) is primary.
"""
import math

class HandIdentityTracker:
    def __init__(self):
        self._prev = {}  # role -> (handedness, gx, gy)

    def reset(self):
        self._prev = {}

    def assign(self, candidates):
        """Return (primary, secondary_or_None) from candidate dicts."""
        if not candidates:
            self.reset()
            return None, None
        if len(candidates) == 1:
            primary, secondary = candidates[0], None
        elif "primary" in self._prev:
            ph, px, py = self._prev["primary"]
            def score(c):
                dist = math.hypot(c["gx"] - px, c["gy"] - py)
                # handedness mismatch is a heavy penalty, unknown is neutral
                if c.get("handedness") not in (None, "Unknown") and ph not in (None, "Unknown"):
                    if c["handedness"] != ph:
                        dist += 10000.0
                return dist
            ordered = sorted(candidates, key=score)
            primary, secondary = ordered[0], ordered[1]
        else:
            ordered = sorted(
                candidates,
                key=lambda c: c["feat"].get("palm_scale", 0.0),
                reverse=True,
            )
            primary, secondary = ordered[0], ordered[1]
        self._prev["primary"] = (primary.get("handedness"), primary["gx"], primary["gy"])
        if secondary is not None:
            self._prev["secondary"] = (secondary.get("handedness"), secondary["gx"], secondary["gy"])
        else:
            self._prev.pop("secondary", None)
        return primary, secondary
