"""Local Whisper Desktop recording and draft transcription."""
from .controller import DesktopConfig, VoiceController, VoiceError, resolve_desktop_config

__all__ = ["DesktopConfig", "VoiceController", "VoiceError", "resolve_desktop_config"]
