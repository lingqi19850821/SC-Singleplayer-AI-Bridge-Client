"""Host-owned roots and read-only executable data used by native lifecycle checks."""

import os
from functools import lru_cache
from pathlib import Path, PureWindowsPath
import struct
import sys


HOST_ROOT = Path(__file__).resolve().parent
DEFAULT_GAME_EXECUTABLE = PureWindowsPath("D:/Starcraft/starcraft.exe")
MAX_GAME_PATH = 260


def _configured_path(name):
    value = os.environ.get(name, "")
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"absolute_{name.lower()}_required")
    return path.resolve()


def _local_game_path(path):
    """Accept only a drive-qualified local path below the Win32 MAX_PATH edge."""
    windows = PureWindowsPath(path)
    return (windows.is_absolute() and len(windows.drive) == 2 and
            windows.drive[0].isascii() and windows.drive[0].isalpha() and
            windows.drive[1] == ":" and not windows.drive.startswith("\\\\") and
            ":" not in str(windows)[2:] and len(str(windows)) < MAX_GAME_PATH)


def game_executable():
    configured = os.environ.get("SCAPI_GAME_EXE", "")
    raw = PureWindowsPath(configured)
    # Reject device/UNC/long input before resolve() can touch an unavailable share.
    if raw.is_absolute() and not _local_game_path(raw):
        raise ValueError("game_executable_invalid")
    path = _configured_path("SCAPI_GAME_EXE")
    if not _local_game_path(path):
        raise ValueError("game_executable_invalid")
    if path.name.casefold() != "starcraft.exe":
        raise ValueError("game_executable_invalid")
    return path


def state_root():
    return _configured_path("SCAPI_STATE_ROOT")


def install_public_api():
    root = _configured_path("SCAPI_API_ROOT")
    if not (root / "scapi" / "stage5.py").is_file():
        raise ValueError("api_root_invalid")
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    return root


@lru_cache(maxsize=1)
def native_game_supported():
    install_public_api()
    executable = game_executable()
    try:
        from scapi.game_install import inspect_game_install
        game_install = sys.modules["scapi.game_install"]
    except ModuleNotFoundError as error:
        if error.name != "scapi.game_install":
            raise
        # Released v61 predates the inspector and authorizes this installation
        # path. The original ABI and exact native target checks still run.
        return PureWindowsPath(executable) == DEFAULT_GAME_EXECUTABLE
    if getattr(game_install, "NATIVE_LOADER_SUPPORTS_SELECTED_PATH", False) is True:
        # The selected-path loader still requires the API to accept the path;
        # version_matches is advisory and deliberately not consulted here.
        inspect_game_install(executable)
        return True
    if PureWindowsPath(executable) != DEFAULT_GAME_EXECUTABLE:
        return False
    # The old inspector only authorizes its compiled-in fixed path.
    return inspect_game_install(executable).native_loader_path_matches is True


def require_native_game():
    if not native_game_supported():
        raise ValueError("relocated_game_attachment_unavailable")


class PE:
    """Read file-backed bytes from an x86 PE image, without loading it."""

    def __init__(self, path):
        with Path(path).open("rb") as binary:
            self.data = binary.read(64 * 1024 * 1024 + 1)
        if len(self.data) > 64 * 1024 * 1024 or self.data[:2] != b"MZ":
            raise ValueError("invalid PE file")
        pe = self.u32(0x3C)
        if self.data[pe:pe + 4] != b"PE\0\0":
            raise ValueError("invalid PE signature")
        machine, count = struct.unpack_from("<HH", self.data, pe + 4)
        size = self.u16(pe + 20)
        optional = pe + 24
        if machine != 0x14C or size < 96 or self.u16(optional) != 0x10B:
            raise ValueError("expected x86 PE32")
        self.base = self.u32(optional + 28)
        self.sections = []
        for index in range(count):
            section = optional + size + index * 40
            _, rva, raw_size, offset = struct.unpack_from("<IIII", self.data, section + 8)
            self.sections.append((self.base + rva, raw_size, offset))

    def u16(self, offset):
        return struct.unpack_from("<H", self.data, offset)[0]

    def u32(self, offset):
        return struct.unpack_from("<I", self.data, offset)[0]

    def read(self, address, size):
        for start, capacity, offset in self.sections:
            delta = address - start
            if 0 <= delta < capacity and 0 <= size <= capacity - delta:
                first = offset + delta
                if first + size <= len(self.data):
                    return self.data[first:first + size]
                break
        raise ValueError("requested bytes are outside file-backed PE sections")
