"""Local game and public API selection, separate from the device identity."""

import ctypes
import json
import os
from pathlib import Path
import struct
import tempfile

from api_context import PE


def settings_directory():
    local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    return local / "SCAPI"


def read_paths(path):
    try:
        with Path(path).open(encoding="utf-8") as source:
            data = json.loads(source.read(32769))
        if isinstance(data, dict) and all(isinstance(data.get(key), str) for key in ("api", "exe")):
            return data["api"], data["exe"]
    except (OSError, ValueError):
        pass
    return "", ""


def save_paths(path, api, exe):
    path = Path(path)
    paths = {key: str(Path(value).resolve()) if value else ""
             for key, value in (("api", api), ("exe", exe))}
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix="host-paths-", suffix=".tmp", delete=False) as target:
            temporary = Path(target.name)
            json.dump(paths, target, ensure_ascii=False)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _file_versions(path):
    version = ctypes.WinDLL("version", use_last_error=True)
    from ctypes import wintypes

    size = version.GetFileVersionInfoSizeW
    size.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
    size.restype = wintypes.DWORD
    read = version.GetFileVersionInfoW
    read.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    read.restype = wintypes.BOOL
    query = version.VerQueryValueW
    query.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)]
    query.restype = wintypes.BOOL
    length = size(str(path), None)
    if not 0 < length <= 1024 * 1024:
        return None
    data = ctypes.create_string_buffer(length)
    info = ctypes.c_void_p()
    count = wintypes.UINT()
    if not read(str(path), 0, length, data) or not query(data, "\\", ctypes.byref(info), ctypes.byref(count)):
        return None
    if not info.value or count.value < 52:
        return None
    signature, _, file_high, file_low, product_high, product_low = struct.unpack(
        "<6I", ctypes.string_at(info, 24))
    if signature != 0xFEEF04BD:
        return ()
    return tuple((high >> 16, high & 65535, low >> 16, low & 65535)
                 for high, low in [(file_high, file_low), (product_high, product_low)])


def version_matches(path):
    try:
        if not Path(path).is_file():
            return False
        if PE(path).base != 0x400000:
            return False
        known_versions = {(1, 0, 5, 0), (1, 0, 5, 1), (1, 5, 0, 0)}
        return bool(known_versions.intersection(_file_versions(path) or ()))
    except (AttributeError, OSError, ValueError, struct.error):
        return False
