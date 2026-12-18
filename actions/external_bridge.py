class ExternalBridge:
    """預留外部硬體（HTTP / MQTT / Serial）控制橋接介面"""

    def __init__(self, enabled: bool = False):
        self.enabled = enabled

    def send_command(self, action_name: str, payload=None) -> bool:
        if not self.enabled or not action_name:
            return False
        return True