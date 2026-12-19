class ExternalBridge:
    """External hardware bridge. Without a real transport it reports failure."""
    def __init__(self, enabled: bool = False, transport=None):
        self.enabled=enabled; self.transport=transport
    def send_command(self, action_name: str, payload=None) -> bool:
        if not self.enabled or not action_name or self.transport is None:
            return False
        try: return bool(self.transport(action_name, payload or {}))
        except Exception: return False
