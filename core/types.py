from dataclasses import dataclass
from enum import Enum

class Gesture(str, Enum):
    NONE="NONE"; HOLD_OPEN="HOLD_OPEN"; FIST="FIST"; PINCH="PINCH"; POINT_SCROLL="POINT_SCROLL"; OTHER="OTHER"
    # Demo-identical static gestures (docs/app.js classifyStaticGesture)
    OPEN_PALM="OPEN_PALM"; OK="OK"; POINT="POINT"; PEACE="PEACE"
    SWIPE_LEFT="SWIPE_LEFT"; SWIPE_RIGHT="SWIPE_RIGHT"; SCROLL_UP="SCROLL_UP"; SCROLL_DOWN="SCROLL_DOWN"
    TWO_HAND_SPREAD="TWO_HAND_SPREAD"; TWO_HAND_CLOSE="TWO_HAND_CLOSE"
    MODE_ACTIVATED="MODE_ACTIVATED"; MODE_DEACTIVATED="MODE_DEACTIVATED"; MODE_TIMEOUT="MODE_TIMEOUT"

class FsmState(str, Enum):
    IDLE="IDLE"; ARMING="ARMING"; ACTIVE="ACTIVE"; COOLDOWN="COOLDOWN"

class _DictCompat:
    def __getitem__(self,k): return getattr(self,k)
    def get(self,k,d=None): return getattr(self,k,d)

@dataclass
class TemporalOutput(_DictCompat):
    static_gesture: str; dynamic_event: object; scroll_amount: float
    palm_delta: tuple; palm_center: tuple; is_steady: bool; is_recentered: bool

@dataclass
class FsmOutput(_DictCompat):
    state: str; gesture_event: object; scroll_amount: float=0.0; arm_progress: float=0.0; set_anchor: bool=False
