"""Appearance settings persisted separately from pairing and speech paths."""
from dataclasses import asdict, dataclass
import json
from pathlib import Path
import sys

from PySide6.QtCore import QLocale

from voice_settings import voice_data_directory, write_local_settings

LANGUAGES = {"en": "English", "zh-Hans": "简体中文", "zh-Hant": "繁體中文"}
SEND_MODES = {"enter": "Enter", "ctrl_enter": "Ctrl+Enter", "shift_enter": "Shift+Enter"}


def system_language():
    locale = QLocale.system()
    for tag in locale.uiLanguages():
        if tag.lower().startswith("zh"):
            return "zh-Hant" if any(part in tag.upper().split("-") for part in ("HANT", "TW", "HK", "MO")) else "zh-Hans"
        if tag:
            return "en"
    return "en"


@dataclass(frozen=True)
class Preferences:
    language: str = "en"
    ui_font_size: int = 9
    chat_font_size: int = 11
    send_mode: str = "enter"


def preferences_path():
    return voice_data_directory() / "desktop-ui.json"


def load_preferences(path):
    defaults = Preferences(language=system_language())
    try:
        with Path(path).open("rb") as source:
            data = source.read(4097)
        if len(data) > 4096:
            return defaults
        values = json.loads(data)
    except (ValueError, OSError):
        return defaults
    if not isinstance(values, dict):
        return defaults
    language, mode = values.get("language"), values.get("send_mode")
    ui, chat = values.get("ui_font_size"), values.get("chat_font_size")
    return Preferences(
        language if isinstance(language, str) and language in LANGUAGES else defaults.language,
        ui if type(ui) is int and 9 <= ui <= 16 else defaults.ui_font_size,
        chat if type(chat) is int and 10 <= chat <= 28 else defaults.chat_font_size,
        mode if isinstance(mode, str) and mode in SEND_MODES else defaults.send_mode,
    )


def save_preferences(path, settings):
    write_local_settings(Path(path), json.dumps(asdict(settings), ensure_ascii=False, indent=2).encode("utf-8"))


def resource_root():
    return Path(sys._MEIPASS) if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
