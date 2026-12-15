"""Only local Whisper Desktop paths; separate from model login and game data."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile

from voice_desktop import DesktopConfig, VoiceError

WHISPER_PROGRAM = "whisper-desktop.exe"
WHISPER_MODEL = "ggml-large-v3.bin"


def voice_data_directory():
    return Path(os.environ["LOCALAPPDATA"]) / "SCAPI" if os.environ.get("LOCALAPPDATA") else Path.home() / ".scapi"


def voice_config_path(explicit=""):
    return Path(explicit).expanduser().resolve() if explicit else voice_data_directory() / "voice-desktop.json"


def load_voice_config(path):
    path = Path(path)
    if not path.exists():
        return discover_whisper()
    with path.open("rb") as stream:
        data = stream.read(8193)
    if len(data) > 8192:
        raise VoiceError("Whisper Desktop 配置过大，请重新选择程序和模型。")
    try:
        value = json.loads(data)
        if not isinstance(value, dict) or set(value) - {"program_path", "model_path", "language"}:
            raise ValueError()
        if any(not isinstance(item, str) for item in value.values()):
            raise ValueError()
        return DesktopConfig(**value)
    except (TypeError, ValueError) as error:
        raise VoiceError("Whisper Desktop 配置无效，请重新选择程序和模型。") from error


def companion_model(program):
    if not program or "://" in program or program.startswith(("\\\\", "//")):
        return ""
    path = Path(program).expanduser()
    directory = path.parent if not path.is_dir() else path
    model = directory / WHISPER_MODEL
    return str(model.resolve()) if model.is_file() else ""


def discover_whisper():
    """Find the supported model beside an installed Whisper Desktop program."""
    desktop = Path(sys._MEIPASS) / "desktop" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
    directories = [desktop / "whisper"]
    for variable in ("ProgramW6432", "ProgramFiles", "LOCALAPPDATA"):
        value = os.environ.get(variable)
        if value:
            base = Path(value)
            if variable == "LOCALAPPDATA":
                base = base / "Programs"
            directories.append(base / "Whisper Desktop")
    for directory in directories:
        program = directory / WHISPER_PROGRAM
        if program.is_file() and (model := companion_model(str(program))):
            return DesktopConfig(str(program.resolve()), model)
    return DesktopConfig()


def save_voice_config(path, config):
    path = Path(path)
    payload = json.dumps({"program_path": config.program_path, "model_path": config.model_path,
                          "language": config.language}, ensure_ascii=False, indent=2).encode("utf-8")
    if len(payload) > 8192:
        raise VoiceError("Whisper Desktop 配置过大。")
    write_local_settings(path, payload)


def write_local_settings(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".voice-", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(payload)
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()
