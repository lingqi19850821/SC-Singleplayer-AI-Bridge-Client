"""Local stdio MCP server scoped strictly to the selected StarCraft.exe.

Runs 100% locally (no cloud, no network sockets, zero third-party packages).
Exposes bounded StarCraft 640x480 screen capture, 1080p-safe coordinate clicking,
IME-safe English hardware scancode input, and decoupled briefing keyframe capture.

Import is inert: no process discovery, window activation, or game input on import.
"""
from __future__ import annotations

import argparse
import base64
import ctypes as C
from ctypes import wintypes as W
from datetime import datetime, timezone
import json
import ntpath
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any

from api_context import game_executable, require_native_game, state_root

from game_window_focus import GAME, Windows as FocusWindows, activate_exact_game, exact_game_foreground, _main_window
from starcraft_screen import (
    BackgroundScreenRecorder,
    BriefingKeyframeCollector,
    _win32_geometry,
    build_briefing_digest,
    capture_game_frame,
    click_logical,
    encode_rgb_png,
    map_logical_to_screen,
    send_key_safe,
    send_key_sequence_safe,
)

GAME_EXE = game_executable()
_SESSION_CAPTURE_ROOT = os.environ.get("SCAPI_SESSION_CAPTURE_ROOT")
CAPTURE_ROOT = state_root() / "cu_captures"
if _SESSION_CAPTURE_ROOT:
    CAPTURE_ROOT = Path(_SESSION_CAPTURE_ROOT)
    if not CAPTURE_ROOT.is_absolute():
        raise ValueError("absolute_scapi_session_capture_root_required")
SERVER_INFO = {"name": "starcraft-cu", "version": "0.1.0"}
SUPPORTED_PROTOCOL_VERSIONS = ("2025-03-26", "2024-11-05")

# One continuous recorder owns the background capture thread for this server
# process. It is created on the first enabled start and stops in serve_stdio().
_BRIEFING_RECORDER: BackgroundScreenRecorder | None = None
# Identity of the game process/window the live recorder captures. A different
# target must never reuse the old recorder's capture closure.
_BRIEFING_RECORDER_TARGET_KEY: tuple[Any, ...] | None = None


def _path_key(path: Any) -> str | None:
    try:
        return os.path.normcase(os.path.abspath(os.fspath(path)))
    except (TypeError, ValueError, OSError):
        return None


def _prune_captures(
    capture_root: Path | str,
    keep_files: int = 80,
    keep_dirs: int = 12,
    exclude_paths: Any = None,
) -> dict[str, Any]:
    """Best-effort bounded retention for screenshot files and finished briefings.

    Only root-level ``capture-*.png`` files and ``briefing-*`` directories that
    contain a completed ``briefing-manifest.json`` are eligible. Active recorder
    output and caller-supplied exclusions are never touched. Failures are
    recorded and never promoted into a failed screenshot/recorder operation.
    """
    result: dict[str, Any] = {
        "removed_files": 0,
        "removed_dirs": 0,
        "kept_files": 0,
        "kept_dirs": 0,
        "errors": [],
    }
    try:
        root = Path(capture_root)
    except (TypeError, ValueError):
        result["errors"].append("invalid_capture_root")
        return result
    try:
        file_limit = max(0, int(keep_files))
        dir_limit = max(0, int(keep_dirs))
    except (TypeError, ValueError):
        file_limit, dir_limit = 80, 12
    if exclude_paths is None:
        raw_exclusions: tuple[Any, ...] = ()
    elif isinstance(exclude_paths, (str, os.PathLike)):
        raw_exclusions = (exclude_paths,)
    else:
        try:
            raw_exclusions = tuple(exclude_paths)
        except TypeError:
            raw_exclusions = ()
    # Protect the live recorder even when a caller forgets to pass it.
    try:
        active_exclusions = _capture_exclusions()
    except Exception:
        active_exclusions = []
    raw_exclusions = (*raw_exclusions, *active_exclusions)
    excluded = [key for raw in raw_exclusions if (key := _path_key(raw)) is not None]

    def is_excluded(path: Path) -> bool:
        key = _path_key(path)
        if key is None:
            return True
        return any(key == ex or key.startswith(ex + os.sep) for ex in excluded)

    def is_within_root(path: Path) -> bool:
        try:
            path.resolve().relative_to(root.resolve())
            return True
        except (OSError, ValueError):
            return False

    def mtime_key(path: Path) -> tuple[int, str]:
        try:
            return path.stat().st_mtime_ns, path.name
        except OSError:
            return 0, path.name

    capture_files: list[Path] = []
    briefing_dirs: list[Path] = []
    try:
        children = list(root.iterdir())
    except OSError as exc:
        result["errors"].append(f"list_capture_root: {exc}")
        return result
    for entry in children:
        try:
            if entry.is_symlink() or is_excluded(entry) or not is_within_root(entry):
                continue
            if entry.is_file() and entry.name.startswith("capture-") and entry.suffix.lower() == ".png":
                capture_files.append(entry)
            elif (entry.is_dir() and entry.name.startswith("briefing-") and
                  (entry / "briefing-manifest.json").is_file()):
                briefing_dirs.append(entry)
        except OSError:
            continue

    capture_files.sort(key=mtime_key)
    briefing_dirs.sort(key=mtime_key)
    file_excess = max(0, len(capture_files) - file_limit)
    dir_excess = max(0, len(briefing_dirs) - dir_limit)
    for entry in capture_files[:file_excess]:
        try:
            entry.unlink()
            result["removed_files"] += 1
        except OSError as exc:
            result["errors"].append(f"remove_file:{entry.name}: {exc}")
    for entry in briefing_dirs[:dir_excess]:
        try:
            shutil.rmtree(entry)
            result["removed_dirs"] += 1
        except OSError as exc:
            result["errors"].append(f"remove_dir:{entry.name}: {exc}")
    result["kept_files"] = len(capture_files) - result["removed_files"]
    result["kept_dirs"] = len(briefing_dirs) - result["removed_dirs"]
    return result


def _prune_standalone_captures(*extra: Any) -> None:
    # Host sessions are retained as a unit. Only the standalone server owns
    # the legacy count limits, including when Host auto-cleanup is disabled.
    if not _SESSION_CAPTURE_ROOT:
        _prune_captures(CAPTURE_ROOT, exclude_paths=_capture_exclusions(*extra))


def _capture_exclusions(*extra: Any) -> list[Any]:
    """Active recorder and caller-owned paths that retention must preserve."""
    paths = [value for value in extra if value not in (None, "")]
    recorder = _BRIEFING_RECORDER
    if recorder is not None:
        try:
            status = recorder.status(since_index=0)
        except Exception:
            status = {}
        if isinstance(status, dict):
            paths.extend(value for key in ("output_dir", "manifest_path")
                         if (value := status.get(key)) not in (None, ""))
        output_dir = getattr(recorder, "_output_dir", None)
        if output_dir not in (None, ""):
            paths.append(output_dir)
    return paths

# Interaction mode never exposes process launch while the interaction role owns
# computer use. The flag is set from the command line in __main__ below.
INTERACTION_SAFE = False

# Kernel-backed containment: if this server exits without unwinding, closing the
# job handle terminates every process still assigned to the job. The handle is
# deliberately process-lifetime state, never closed by normal request handling.
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = JobObjectExtendedLimitInformation


class _IO_COUNTERS(C.Structure):
    _fields_ = [
        ("ReadOperationCount", C.c_ulonglong),
        ("WriteOperationCount", C.c_ulonglong),
        ("OtherOperationCount", C.c_ulonglong),
        ("ReadTransferCount", C.c_ulonglong),
        ("WriteTransferCount", C.c_ulonglong),
        ("OtherTransferCount", C.c_ulonglong),
    ]


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(C.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", C.c_longlong),
        ("PerJobUserTimeLimit", C.c_longlong),
        ("LimitFlags", C.c_uint32),
        ("MinimumWorkingSetSize", C.c_size_t),
        ("MaximumWorkingSetSize", C.c_size_t),
        ("ActiveProcessLimit", C.c_uint32),
        ("Affinity", C.c_size_t),
        ("PriorityClass", C.c_uint32),
        ("SchedulingClass", C.c_uint32),
    ]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(C.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", C.c_size_t),
        ("JobMemoryLimit", C.c_size_t),
        ("PeakProcessMemoryUsed", C.c_size_t),
        ("PeakJobMemoryUsed", C.c_size_t),
    ]


# Kept referenced for the process lifetime so the kernel job stays open.
_SELF_JOB_HANDLE: int | None = None


def bind_kill_on_close_job() -> int | None:
    """Assign this process to a kill-on-close Job Object on Windows."""
    global _SELF_JOB_HANDLE
    if sys.platform != "win32":
        return None
    if _SELF_JOB_HANDLE:
        return _SELF_JOB_HANDLE
    kernel32 = C.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.argtypes = [C.c_void_p, C.c_wchar_p]
    kernel32.CreateJobObjectW.restype = C.c_void_p
    kernel32.SetInformationJobObject.argtypes = [C.c_void_p, C.c_int, C.c_void_p, C.c_uint32]
    kernel32.SetInformationJobObject.restype = W.BOOL
    kernel32.AssignProcessToJobObject.argtypes = [C.c_void_p, C.c_void_p]
    kernel32.AssignProcessToJobObject.restype = W.BOOL
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = C.c_void_p
    kernel32.CloseHandle.argtypes = [C.c_void_p]
    kernel32.CloseHandle.restype = W.BOOL
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        raise OSError(C.get_last_error(), "CreateJobObjectW failed")
    try:
        information = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        information.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel32.SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            C.byref(information),
            C.sizeof(information),
        ):
            raise OSError(C.get_last_error(), "SetInformationJobObject failed")
        if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
            raise OSError(C.get_last_error(), "AssignProcessToJobObject failed")
    except BaseException:
        kernel32.CloseHandle(job)
        raise
    _SELF_JOB_HANDLE = job
    return job


VK_SHIFT = 0x10
VK_BACK = 0x08
VK_OEM_MINUS = 0xBD

KEY_NAME_TO_VK: dict[str, int] = {
    "enter": 0x0D, "return": 0x0D,
    "esc": 0x1B, "escape": 0x1B,
    "space": 0x20, "tab": 0x09, "backspace": 0x08,
    "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
    "home": 0x24, "end": 0x23, "pageup": 0x21, "pagedown": 0x22,
    "insert": 0x2D, "delete": 0x2E,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73,
    "f5": 0x74, "f6": 0x75, "f7": 0x76, "f8": 0x77,
    "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
    "-": VK_OEM_MINUS, "_": VK_OEM_MINUS,
}
for _c in "abcdefghijklmnopqrstuvwxyz":
    KEY_NAME_TO_VK[_c] = ord(_c.upper())
for _d in "0123456789":
    KEY_NAME_TO_VK[_d] = ord(_d)

# These names require a synthetic left-Shift chord around the mapped key.
SHIFTED_KEY_NAMES = frozenset({"_"})

TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = C.c_void_p(-1).value


class _PROCESSENTRY32W(C.Structure):
    _fields_ = [
        ("dwSize", W.DWORD),
        ("cntUsage", W.DWORD),
        ("th32ProcessID", W.DWORD),
        ("th32DefaultHeapID", C.c_size_t),
        ("th32ModuleID", W.DWORD),
        ("cntThreads", W.DWORD),
        ("th32ParentProcessID", W.DWORD),
        ("pcPriClassBase", W.LONG),
        ("dwFlags", W.DWORD),
        ("szExeFile", W.WCHAR * 260),
    ]


def _desktop_info() -> dict[str, Any]:
    if sys.platform != "win32":
        return {"winsta": None, "desktop": None}
    u = C.WinDLL("user32", use_last_error=True)
    k = C.WinDLL("kernel32", use_last_error=True)
    hd = u.GetThreadDesktop(k.GetCurrentThreadId())
    hw = u.GetProcessWindowStation()
    b1 = C.create_unicode_buffer(256)
    b2 = C.create_unicode_buffer(256)
    s1, s2 = W.DWORD(), W.DWORD()
    u.GetUserObjectInformationW(hw, 2, b1, C.sizeof(b1), C.byref(s1))
    u.GetUserObjectInformationW(hd, 2, b2, C.sizeof(b2), C.byref(s2))
    return {"winsta": b1.value, "desktop": b2.value}


def find_exact_starcraft_processes() -> list[dict[str, Any]]:
    """Find running the selected StarCraft.exe processes via Win32 Toolhelp."""
    if sys.platform != "win32":
        return []
    k = C.WinDLL("kernel32", use_last_error=True)
    k.CreateToolhelp32Snapshot.argtypes = [W.DWORD, W.DWORD]
    k.CreateToolhelp32Snapshot.restype = W.HANDLE
    k.Process32FirstW.argtypes = [W.HANDLE, C.POINTER(_PROCESSENTRY32W)]
    k.Process32FirstW.restype = W.BOOL
    k.Process32NextW.argtypes = [W.HANDLE, C.POINTER(_PROCESSENTRY32W)]
    k.Process32NextW.restype = W.BOOL
    k.CloseHandle.argtypes = [W.HANDLE]
    k.CloseHandle.restype = W.BOOL

    snap = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        return []
    win = FocusWindows()
    found: list[dict[str, Any]] = []
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = C.sizeof(_PROCESSENTRY32W)
        ok = k.Process32FirstW(snap, C.byref(entry))
        while ok:
            if entry.szExeFile.casefold() == "starcraft.exe":
                try:
                    meta = win.metadata(int(entry.th32ProcessID))
                    if ntpath.normcase(ntpath.normpath(meta["path"])) == GAME:
                        found.append(meta)
                except Exception:
                    pass
            ok = k.Process32NextW(snap, C.byref(entry))
    finally:
        k.CloseHandle(snap)
    return found


def _require_unique_game() -> dict[str, Any]:
    procs = find_exact_starcraft_processes()
    if len(procs) == 0:
        raise RuntimeError("starcraft_not_running")
    if len(procs) > 1:
        raise RuntimeError(f"multiple_starcraft_processes:{len(procs)}")
    return procs[0]


def _resolve_key_binding(key: str | None = None, vk: int | None = None) -> tuple[int, bool]:
    """Resolve a key name/vk to ``(virtual-key code, shift_required)``."""
    if vk is not None:
        if type(vk) is not int or not (1 <= vk <= 254):
            raise ValueError("vk must be an integer in 1..254")
        return vk, False
    if not isinstance(key, str) or not key.strip():
        raise ValueError("key or vk is required")
    norm = key.strip().lower()
    if norm not in KEY_NAME_TO_VK:
        raise ValueError(f"unsupported key name: {key!r}")
    return KEY_NAME_TO_VK[norm], norm in SHIFTED_KEY_NAMES


def _resolve_vk(key: str | None = None, vk: int | None = None) -> int:
    return _resolve_key_binding(key, vk)[0]


def _tool_status(_args: dict[str, Any]) -> dict[str, Any]:
    desk = _desktop_info()
    procs = find_exact_starcraft_processes()
    if not procs:
        return {"running": False, "desktop": desk, "processes": []}
    target = procs[0]
    win = FocusWindows()
    hwnd = None
    fg = False
    geom = None
    sample_map = None
    window_err = None
    try:
        hwnd = _main_window(win, target["pid"])
        fg = exact_game_foreground(target, platform=win)
        geom = _win32_geometry(hwnd)
        sample_map = map_logical_to_screen(100, 100, **geom)
    except Exception as exc:
        window_err = str(exc)
    return {
        "running": True,
        "process_count": len(procs),
        "target": {
            "pid": target["pid"],
            "creation_time_filetime": str(target["creation_time_filetime"]),
            "path": target["path"],
        },
        "desktop": desk,
        "hwnd": hwnd,
        "foreground": fg,
        "geometry": geom,
        "sample_map_100_100": sample_map,
        **({"window_error": window_err} if window_err else {}),
    }


def _tool_launch(args: dict[str, Any]) -> dict[str, Any]:
    existing = find_exact_starcraft_processes()
    if existing:
        return {"status": "already_running", "info": _tool_status({})}
    if not GAME_EXE.is_file():
        raise RuntimeError(f"game_executable_missing:{GAME_EXE}")
    wait_seconds = float(args.get("wait_seconds", 4.0))
    wait_seconds = max(0.5, min(wait_seconds, 15.0))
    proc = subprocess.Popen([str(GAME_EXE)], cwd=str(GAME_EXE.parent))
    deadline = time.monotonic() + wait_seconds
    win = FocusWindows()
    hwnd = None
    while time.monotonic() < deadline:
        time.sleep(0.25)
        try:
            hwnd = _main_window(win, proc.pid)
            if hwnd:
                break
        except Exception:
            pass
    return {"status": "launched", "pid": proc.pid, "hwnd": hwnd, "info": _tool_status({})}


def _tool_focus(_args: dict[str, Any]) -> dict[str, Any]:
    target = _require_unique_game()
    return activate_exact_game(target)


def _tool_screenshot(args: dict[str, Any]) -> tuple[dict[str, Any], bytes | None]:
    target = _require_unique_game()
    if args.get("focus_first", True):
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "unavailable", "reason": "focus_failed", "activation": act}, None
        time.sleep(0.15)
    frame = capture_game_frame(target)
    if frame.get("status") != "captured":
        return {k: v for k, v in frame.items() if k != "rgb"}, None
    png = encode_rgb_png(frame["width"], frame["height"], frame["rgb"])
    CAPTURE_ROOT.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
    out_path = CAPTURE_ROOT / f"capture-{ts}.png"
    out_path.write_bytes(png)
    _prune_standalone_captures(out_path)
    meta = {
        "status": "captured",
        "width": frame["width"],
        "height": frame["height"],
        "geometry": frame["geometry"],
        "saved_path": str(out_path),
        "bytes": len(png),
    }
    return meta, png


def _input_target(args: dict[str, Any]) -> dict[str, Any]:
    target = _require_unique_game()
    # This private restriction is supplied only by the supervised Save click.
    # The normal foreground and exact executable checks still run at input.
    expected = args.get("expected_target")
    if expected is not None and expected != {
        "pid": target["pid"], "process_creation": str(target["creation_time_filetime"])
    }:
        raise RuntimeError("save_pause_game_identity_changed")
    return target


def _tool_click(args: dict[str, Any]) -> tuple[dict[str, Any], bytes | None]:
    if "save_confirmation" in args:
        raise ValueError("save_confirmation_requires_host_grant")
    target = _input_target(args)
    x = int(args["x"])
    y = int(args["y"])
    button = str(args.get("button", "left"))
    double_click = bool(args.get("double_click", False))
    if args.get("focus_first", False):
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "rejected", "reason": "focus_failed", "activation": act}, None
        time.sleep(0.1)
    # A campaign click can open a slideshow in under a second. Start the recorder
    # on the already-verified target before the click so frame 1 is never missed.
    briefing_recorder: dict[str, Any] | None = None
    started_recorder: BackgroundScreenRecorder | None = None
    if bool(args.get("start_briefing_record", False)):
        if _briefing_recording_enabled_by_env():
            try:
                briefing_recorder = _start_briefing_recorder(
                    target, {"started_before_click": True}
                )
            except Exception as exc:
                briefing_recorder = {"status": "failed", "reason": "recorder_start_exception", "error": str(exc)}
            if (not isinstance(briefing_recorder, dict) or
                    briefing_recorder.get("status") not in ("recording", "already_running", "disabled")):
                return {
                    "status": "aborted",
                    "reason": "briefing_record_start_failed",
                    "recorder": briefing_recorder,
                }, None
            # "recording" is the start contract for a session this call created.
            if briefing_recorder.get("status") == "recording":
                started_recorder = _BRIEFING_RECORDER
        else:
            briefing_recorder = _briefing_disabled()
    try:
        first = click_logical(target, x, y, button=button)
        result: dict[str, Any] = {"first_click": first}
        if double_click and first.get("status") == "clicked":
            time.sleep(0.08)
            result["second_click"] = click_logical(target, x, y, button=button)
        result["status"] = result.get("second_click", first).get("status", "failed")
    except Exception:
        # A raising click must not leak the recorder this call started.
        if started_recorder is not None:
            _rollback_started_briefing_recorder(started_recorder)
        raise
    if briefing_recorder is not None:
        result["briefing_recorder"] = briefing_recorder
        # Atomic rollback: a failed click may leave a recorder this call just
        # started running forever. Never touch an already_running recorder.
        if result["status"] != "clicked" and started_recorder is not None:
            rollback = _rollback_started_briefing_recorder(started_recorder)
            briefing_recorder["rollback"] = rollback
            if rollback.get("status") == "stopped":
                briefing_recorder["running"] = False
    capture_after_ms = int(args.get("capture_after_ms", 0))
    png = None
    if capture_after_ms > 0 and result["status"] == "clicked":
        time.sleep(min(capture_after_ms, 5000) / 1000.0)
        cap_meta, png = _tool_screenshot({"focus_first": False})
        result["after_screenshot"] = cap_meta
    return result, png


def _tool_key(args: dict[str, Any]) -> tuple[dict[str, Any], bytes | None]:
    # Validate the key name before discovering/activating the game so a typo
    # fails closed with a clear error and never looks like a missing process.
    vk, shift = _resolve_key_binding(args.get("key"), args.get("vk"))
    target = _input_target(args)
    if args.get("focus_first", False):
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "rejected", "reason": "focus_failed", "activation": act}, None
        time.sleep(0.1)
    res = send_key_safe(target, vk, close_ime=True, shift=shift)
    capture_after_ms = int(args.get("capture_after_ms", 0))
    png = None
    if capture_after_ms > 0 and res.get("status") == "sent":
        time.sleep(min(capture_after_ms, 5000) / 1000.0)
        cap_meta, png = _tool_screenshot({"focus_first": False})
        res["after_screenshot"] = cap_meta
    return res, png


def _resolve_text_key_steps(text: str) -> list[tuple[int, bool]]:
    """Resolve each supported text character to its physical key binding.

    StarCraft 1.05 text fields ignore Unicode ``WM_CHAR``, so only the proven
    physical keys are accepted: a-z, A-Z (typed as the unshifted lowercase key),
    0-9, '-' (unshifted), '_' (Shift+'-') and space. Every character is resolved
    before window discovery so an unsupported character fails closed without
    touching the game.
    """
    steps: list[tuple[int, bool]] = []
    for index, char in enumerate(text):
        if char == " ":
            key_name = "space"
        elif "a" <= char <= "z" or "A" <= char <= "Z":
            key_name = char.lower()
        elif "0" <= char <= "9":
            key_name = char
        elif char in "-_":
            key_name = char
        else:
            raise ValueError(f"unsupported character at index {index}: {char!r}")
        steps.append(_resolve_key_binding(key_name))
    return steps


def _tool_type_text(args: dict[str, Any]) -> tuple[dict[str, Any], bytes | None]:
    # Validate every argument and resolve every character before discovering,
    # activating or sending anything. A bad name box batch must never leave
    # partial text in the game.
    text = args.get("text", "")
    if not isinstance(text, str):
        raise ValueError("text must be a string")
    if len(text) > 48:
        raise ValueError("text must be at most 48 characters")
    text_steps = _resolve_text_key_steps(text)
    clear_backspaces = args.get("clear_backspaces", 0)
    if type(clear_backspaces) is not int or not (0 <= clear_backspaces <= 64):
        raise ValueError("clear_backspaces must be an integer in 0..64")
    inter_key_delay_ms = args.get("inter_key_delay_ms", 35)
    if type(inter_key_delay_ms) is not int or not (15 <= inter_key_delay_ms <= 250):
        raise ValueError("inter_key_delay_ms must be an integer in 15..250")
    focus_first = args.get("focus_first", False)
    if type(focus_first) is not bool:
        raise ValueError("focus_first must be a boolean")
    capture_after_ms = args.get("capture_after_ms", 150)
    if type(capture_after_ms) is not int or not (0 <= capture_after_ms <= 5000):
        raise ValueError("capture_after_ms must be an integer in 0..5000")
    if not text and clear_backspaces == 0:
        raise ValueError("text or clear_backspaces is required")

    steps: list[tuple[int, bool]] = [(VK_BACK, False)] * clear_backspaces + text_steps
    target = _require_unique_game()
    if focus_first:
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "rejected", "reason": "focus_failed", "activation": act}, None
        time.sleep(0.1)
    res = send_key_sequence_safe(
        target,
        steps,
        close_ime=True,
        inter_key_delay_ms=inter_key_delay_ms,
    )
    png = None
    if capture_after_ms > 0 and res.get("status") == "sent":
        time.sleep(min(capture_after_ms, 5000) / 1000.0)
        cap_meta, png = _tool_screenshot({"focus_first": False})
        res["after_screenshot"] = cap_meta
    return res, png


def _briefing_disabled() -> dict[str, Any]:
    return {"status": "disabled", "reason": "briefing_capture_disabled", "enabled": False}


def _rollback_started_briefing_recorder(recorder: BackgroundScreenRecorder | None) -> dict[str, Any]:
    """Stop exactly the session started by the failed click and report its real outcome."""
    if recorder is None:
        return {"status": "skipped", "reason": "no_recorder_started_by_this_click"}
    try:
        stopped = recorder.stop()
    except Exception as exc:
        return {"status": "failed", "reason": "recorder_stop_exception", "error": str(exc)}
    thread_exited = not (isinstance(stopped, dict) and stopped.get("thread_exited") is False)
    return {
        "status": "stopped" if thread_exited else "stop_timeout",
        "thread_exited": thread_exited,
        "recorder": stopped,
    }


_DIGEST_META_KEYS = (
    "total_images",
    "full_frames",
    "subtitle_sheets",
    "subtitle_panel_count",
    "skipped_menu_frames",
    "skipped_blank_frames",
    "images",
)


def _empty_digest_summary() -> dict[str, Any]:
    return {
        "total_images": 0,
        "full_frames": 0,
        "subtitle_sheets": 0,
        "subtitle_panel_count": 0,
        "skipped_menu_frames": 0,
        "skipped_blank_frames": 0,
        "images": [],
    }


def _digest_summary(meta: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(meta, dict):
        return _empty_digest_summary()
    return {key: meta.get(key, [] if key == "images" else 0) for key in _DIGEST_META_KEYS}


def _digest_image_options(args: dict[str, Any]) -> tuple[bool, int]:
    include = args.get("include_digest_images", True)
    if type(include) is not bool:
        raise ValueError("include_digest_images must be a boolean")
    max_images = args.get("max_images", 6)
    if type(max_images) is not int or not (0 <= max_images <= 12):
        raise ValueError("max_images must be an integer in 0..12")
    return include, max_images


def _build_digest_bundle(
    manifest_or_dir: dict[str, Any] | str | os.PathLike,
    output_dir: Path | None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], list[bytes], str | None]:
    try:
        result = build_briefing_digest(manifest_or_dir, output_dir=output_dir)
    except Exception as exc:
        return None, [], [], str(exc)
    meta = result.get("meta") if isinstance(result, dict) else None
    png_items = result.get("png_items") if isinstance(result, dict) else None
    entries: list[dict[str, Any]] = []
    pngs: list[bytes] = []
    for item, png in png_items or []:
        if isinstance(item, dict) and isinstance(png, (bytes, bytearray)):
            entries.append(item)
            pngs.append(bytes(png))
    return _digest_summary(meta), entries, pngs, None


def _attach_digest_images(
    payload: dict[str, Any],
    summary: dict[str, Any] | None,
    entries: list[dict[str, Any]],
    pngs: list[bytes],
    *,
    include: bool,
    max_images: int,
    image_start: int = 0,
) -> list[bytes]:
    total = len(pngs)
    start = max(0, int(image_start))
    attach_count = min(max_images, max(0, total - start)) if include else 0
    selected_entries = entries[start:start + attach_count]
    selected_pngs = pngs[start:start + attach_count]
    remaining = max(0, total - (start + attach_count))
    payload["digest"] = summary if summary is not None else _empty_digest_summary()
    payload["returned_items"] = selected_entries
    payload["digest_images_returned"] = len(selected_pngs)
    payload["remaining_digest_images"] = remaining
    payload["next_read_args"] = (
        {"mode": "digest", "image_start": start + attach_count, "max_images": 6}
        if remaining > 0 else None
    )
    if total > 0:
        if "keyframes" in payload and payload.get("manifest_path"):
            payload.pop("keyframes", None)
            payload["keyframes_omitted"] = True
        payload["visual_review_instruction"] = (
            "Inspect the attached briefing digest images visually and forward every "
            "returned image block to the caller with image(c). Use "
            "starcraft_briefing_read(mode='digest') for any remaining images."
        )
    return selected_pngs


def _empty_digest_attachment(payload: dict[str, Any], *, digest_error: str | None = None) -> None:
    payload["digest"] = _empty_digest_summary()
    payload["digest_images_returned"] = 0
    payload["remaining_digest_images"] = 0
    payload["returned_items"] = []
    payload["next_read_args"] = None
    if digest_error:
        payload["digest_error"] = digest_error


def _deferred_digest_attachment(payload: dict[str, Any], *, max_images: int) -> None:
    """Mark a stop as finalized-without-digest; read builds it lazily."""
    payload["digest"] = _empty_digest_summary()
    payload["returned_items"] = []
    payload["digest_images_returned"] = 0
    payload["remaining_digest_images"] = None
    payload["digest_deferred"] = True
    read_max = max_images if 1 <= max_images <= 10 else 6
    payload["next_read_args"] = {"mode": "digest", "image_start": 0, "max_images": read_max}
    payload["visual_review_instruction"] = (
        "The recorder is stopped and its manifest is saved. Digest images were "
        "deferred to keep CU release fast; call starcraft_briefing_read(mode='digest') "
        "to build, inspect, and forward them with image(c)."
    )


def _collect_briefing_result(args: dict[str, Any]) -> tuple[dict[str, Any], list[bytes]]:
    include_images, max_images = _digest_image_options(args)
    if args.get("enabled", True) is False or not _briefing_recording_enabled_by_env():
        return _briefing_disabled(), []
    target = _require_unique_game()
    duration = max(1.0, min(float(args.get("duration_seconds", 12.0)), 60.0))
    interval_ms = max(200, min(int(args.get("interval_ms", 500)), 2000))
    max_frames = max(1, min(int(args.get("max_frames", 40)), 60))
    if args.get("focus_first", True):
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "unavailable", "reason": "focus_failed", "activation": act}, []
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
    out_dir = Path(CAPTURE_ROOT) / f"briefing-{ts}"
    collector = BriefingKeyframeCollector(
        lambda: capture_game_frame(target),
        output_dir=out_dir,
        max_frames=max_frames,
    )
    deadline = time.monotonic() + duration
    while time.monotonic() < deadline:
        step = collector.step()
        if step.get("status") in ("capacity_reached", "skipped"):
            if step.get("status") == "capacity_reached":
                break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(interval_ms / 1000.0, remaining))
    manifest_path = collector.write_manifest()
    _prune_standalone_captures(out_dir)
    payload: dict[str, Any] = {
        "status": "completed",
        "manifest_path": str(manifest_path),
        **collector.manifest(),
    }
    if int(payload.get("keyframes_kept", 0) or 0) <= 0:
        _empty_digest_attachment(payload)
        return payload, []
    summary, entries, pngs, digest_error = _build_digest_bundle(manifest_path, out_dir)
    if summary is None:
        _empty_digest_attachment(payload, digest_error=digest_error)
        return payload, []
    images = _attach_digest_images(
        payload, summary, entries, pngs,
        include=include_images, max_images=max_images, image_start=0,
    )
    return payload, images


def _tool_collect_briefing(args: dict[str, Any]) -> dict[str, Any]:
    payload, _images = _collect_briefing_result(args)
    return payload


def _inactive_briefing_status(since_index: int) -> dict[str, Any]:
    return {
        "enabled": _briefing_recording_enabled_by_env(),
        "running": False,
        "interval_ms": 500,
        "started_at_utc": None,
        "stopped_at_utc": None,
        "output_dir": None,
        "manifest_path": None,
        "samples_seen": 0,
        "keyframes_kept": 0,
        "max_frames": 0,
        "idle_seconds": 0.0,
        "since_index": since_index,
        "new_keyframes": [],
    }


def _briefing_recording_enabled_by_env() -> bool:
    value = os.environ.get("SCAPI_BRIEFING_CAPTURE_ENABLED", "1")
    return str(value).strip().lower() not in ("0", "false", "no")


def _briefing_target_key(target: dict[str, Any] | None) -> tuple[Any, ...] | None:
    """Stable identity of the exact process/window a capture closure is bound to."""
    if not isinstance(target, dict):
        return None
    creation = target.get("creation_time_filetime")
    if creation is None:
        creation = target.get("creation_time_100ns", target.get("process_creation"))
    if isinstance(creation, str) and creation.isdecimal():
        creation = int(creation)
    path = target.get("path")
    norm_path = ntpath.normcase(ntpath.normpath(str(path))) if path else None
    return (target.get("pid"), creation, norm_path, target.get("hwnd"))


def _start_briefing_recorder(target: dict[str, Any] | None, args: dict[str, Any]) -> dict[str, Any]:
    global _BRIEFING_RECORDER, _BRIEFING_RECORDER_TARGET_KEY
    if args.get("enabled", True) is False:
        recorder = _BRIEFING_RECORDER
        if recorder is not None and recorder.running:
            recorder.stop()
        _BRIEFING_RECORDER_TARGET_KEY = None
        return _briefing_disabled()
    if target is None:
        raise RuntimeError("starcraft_target_required")
    interval_ms = max(200, min(int(args.get("interval_ms", 500)), 2000))
    max_frames = max(10, min(int(args.get("max_frames", 400)), 500))
    min_subtitle_interval_s = max(0.0, min(float(args.get("min_subtitle_interval_s", 1.5)), 10.0))
    started_before_click = bool(args.get("started_before_click", False))
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
    out_dir = Path(CAPTURE_ROOT) / f"briefing-{ts}"
    target_key = _briefing_target_key(target)
    recorder = _BRIEFING_RECORDER
    if recorder is not None and recorder.running:
        if _BRIEFING_RECORDER_TARGET_KEY == target_key:
            return recorder.start(
                enabled=True,
                output_dir=out_dir,
                interval_ms=interval_ms,
                max_frames=max_frames,
                min_subtitle_interval_s=min_subtitle_interval_s,
                started_before_click=started_before_click,
            )
        # The live recorder still captures the previous process/window. Finalize it
        # before binding a fresh worker to the new target's closure.
        stopped = recorder.stop()
        if isinstance(stopped, dict) and stopped.get("thread_exited") is False:
            raise RuntimeError("briefing_recorder_target_change_stop_timeout")
        _BRIEFING_RECORDER = None
        _BRIEFING_RECORDER_TARGET_KEY = None
        recorder = None
    if recorder is None or not recorder.running:
        recorder = BackgroundScreenRecorder(lambda: capture_game_frame(target))
        _BRIEFING_RECORDER = recorder
        _BRIEFING_RECORDER_TARGET_KEY = target_key
    return recorder.start(
        enabled=True,
        output_dir=out_dir,
        interval_ms=interval_ms,
        max_frames=max_frames,
        min_subtitle_interval_s=min_subtitle_interval_s,
        started_before_click=started_before_click,
    )


def _tool_briefing_record_start(args: dict[str, Any]) -> dict[str, Any]:
    if args.get("enabled", True) is False:
        return _start_briefing_recorder(None, args)
    # Same process-wide master switch as starcraft_click: env-disabled capture
    # must not discover the game, focus it, or start a recorder.
    if not _briefing_recording_enabled_by_env():
        return _briefing_disabled()
    target = _require_unique_game()
    if args.get("focus_first", False):
        act = activate_exact_game(target)
        if act.get("status") != "foreground":
            return {"status": "unavailable", "reason": "focus_failed", "activation": act}
    return _start_briefing_recorder(target, args)


def _tool_briefing_record_status(args: dict[str, Any]) -> dict[str, Any]:
    since_index = max(0, int(args.get("since_index", 0)))
    recorder = _BRIEFING_RECORDER
    if recorder is None:
        return _inactive_briefing_status(since_index)
    status = recorder.status(since_index=since_index)
    # A finished session's "enabled" flag only describes how it was started.
    # While nothing is running, the env master switch is authoritative; report
    # it without rewriting the recorder's historical manifest fields.
    if not status.get("running") and not _briefing_recording_enabled_by_env():
        status = {**status, "enabled": False}
    return status


def _path_is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        pass
    try:
        return os.path.normcase(os.path.commonpath([str(path), str(root)])) == os.path.normcase(str(root))
    except ValueError:
        return False


def _resolve_briefing_read_dir(requested: Any) -> Path | None:
    root = Path(CAPTURE_ROOT).resolve()
    if requested is not None:
        if not isinstance(requested, (str, os.PathLike)):
            raise ValueError("output_dir must be a string path")
        text = str(requested).strip()
        if text:
            path = Path(text)
            if not path.is_absolute():
                path = root / path
            resolved = path.resolve()
            if not _path_is_within(resolved, root):
                raise ValueError("output_dir_outside_capture_root")
            return resolved
    recorder = _BRIEFING_RECORDER
    if recorder is not None:
        try:
            status = recorder.status(since_index=0)
        except Exception:
            status = {}
        output_dir = status.get("output_dir") if isinstance(status, dict) else None
        if not output_dir:
            output_dir = getattr(recorder, "_output_dir", None)
        if output_dir:
            # The recorder's own session directory is trusted internal state.
            # Only caller-supplied output_dir values are subject to the
            # CAPTURE_ROOT containment check above.
            return Path(str(output_dir)).resolve()
    if root.is_dir():
        candidates: list[Path] = []
        try:
            for child in root.iterdir():
                if not child.is_dir() or not child.name.startswith("briefing-"):
                    continue
                resolved = child.resolve()
                if not _path_is_within(resolved, root):
                    continue
                try:
                    resolved.stat()
                except OSError:
                    continue
                candidates.append(resolved)
        except OSError:
            candidates = []
        if candidates:
            def _session_key(item: Path) -> tuple[int, str]:
                try:
                    return item.stat().st_mtime_ns, item.name
                except OSError:
                    return 0, item.name
            return max(candidates, key=_session_key)
    return None


def _read_briefing_session_manifest(
    session_dir: Path,
) -> tuple[str | None, dict[str, Any] | None]:
    manifest_path = session_dir / "briefing-manifest.json"
    if manifest_path.is_file():
        try:
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                return str(manifest_path), payload
        except Exception:
            pass
    recorder = _BRIEFING_RECORDER
    if recorder is not None:
        try:
            status = recorder.status(since_index=0)
        except Exception:
            status = {}
        output_dir = status.get("output_dir") if isinstance(status, dict) else None
        if not output_dir:
            output_dir = getattr(recorder, "_output_dir", None)
        if output_dir:
            try:
                same_session = os.path.normcase(str(Path(str(output_dir)).resolve())) == os.path.normcase(
                    str(session_dir.resolve())
                )
            except Exception:
                same_session = False
            if same_session:
                return None, {
                    "started_before_click": bool(status.get("started_before_click", False)),
                    "keyframes": status.get("new_keyframes", []),
                }
    return (str(manifest_path) if manifest_path.is_file() else None), None


def _frame_entry_path(entry: dict[str, Any], session_dir: Path) -> Path | None:
    raw = entry.get("path")
    if not raw:
        return None
    path = Path(str(raw))
    if not path.is_absolute():
        path = session_dir / path
    try:
        resolved = path.resolve()
        if not (_path_is_within(resolved, session_dir.resolve()) or _path_is_within(resolved, Path(CAPTURE_ROOT).resolve())):
            return None
    except Exception:
        return None
    return resolved


def _empty_briefing_read_payload(
    mode: str,
    *,
    output_dir: Path | None,
    manifest_path: str | None,
    missing: list[int] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "status": "empty",
        "mode": mode,
        "output_dir": str(output_dir) if output_dir is not None else None,
        "manifest_path": manifest_path,
    }
    if mode == "digest":
        payload.update({
            "digest": _empty_digest_summary(),
            "returned_items": [],
            "digest_images_returned": 0,
            "remaining_digest_images": 0,
            "next_read_args": None,
        })
    else:
        payload.update({
            "frame_indices_returned": [],
            "missing_frame_indices": list(missing or []),
            "truncated_frame_indices": [],
            "digest_images_returned": 0,
        })
    return payload


def _briefing_read_result(args: dict[str, Any]) -> tuple[dict[str, Any], list[bytes]]:
    mode = args.get("mode", "digest")
    if mode not in ("digest", "frames"):
        raise ValueError("mode must be 'digest' or 'frames'")
    image_start = args.get("image_start", 0)
    if type(image_start) is not int or image_start < 0:
        raise ValueError("image_start must be a non-negative integer")
    max_images = args.get("max_images", 6)
    if type(max_images) is not int or not (1 <= max_images <= 10):
        raise ValueError("max_images must be an integer in 1..10")
    requested_frames = args.get("frame_indices")
    if requested_frames is not None:
        if not isinstance(requested_frames, list) or len(requested_frames) > 6:
            raise ValueError("frame_indices must be an array of at most 6 integers")
        if any(type(index) is not int or index < 1 for index in requested_frames):
            raise ValueError("frame_indices must contain integers >= 1")
    session_dir = _resolve_briefing_read_dir(args.get("output_dir"))
    if session_dir is None:
        return _empty_briefing_read_payload(mode, output_dir=None, manifest_path=None,
                                            missing=requested_frames), []
    manifest_path, manifest = _read_briefing_session_manifest(session_dir)
    if manifest is None:
        return _empty_briefing_read_payload(mode, output_dir=session_dir,
                                            manifest_path=manifest_path,
                                            missing=requested_frames), []

    if mode == "digest":
        # A fast recorder stop persists only briefing-manifest.json. Digest
        # composition is intentionally lazy here so a release never blocks on it.
        digest_source: dict[str, Any] | str = manifest_path if manifest_path else manifest
        summary, entries, pngs, digest_error = _build_digest_bundle(digest_source, session_dir)
        if summary is None and digest_source is not manifest:
            summary, entries, pngs, digest_error = _build_digest_bundle(manifest, session_dir)
        if summary is None:
            payload = {
                "status": "error",
                "mode": "digest",
                "output_dir": str(session_dir),
                "manifest_path": manifest_path,
                "digest": _empty_digest_summary(),
                "returned_items": [],
                "digest_images_returned": 0,
                "remaining_digest_images": 0,
                "next_read_args": None,
                "error": digest_error,
            }
            return payload, []
        start = image_start
        selected_entries = entries[start:start + max_images]
        selected_pngs = pngs[start:start + max_images]
        remaining = max(0, len(pngs) - (start + len(selected_pngs)))
        payload = {
            "status": "ok",
            "mode": "digest",
            "output_dir": str(session_dir),
            "manifest_path": manifest_path,
            "digest": summary,
            "returned_items": selected_entries,
            "digest_images_returned": len(selected_pngs),
            "remaining_digest_images": remaining,
            "next_read_args": (
                {"mode": "digest", "image_start": start + len(selected_pngs), "max_images": 6}
                if remaining > 0 else None
            ),
        }
        return payload, selected_pngs

    keyframes = manifest.get("keyframes", [])
    if not isinstance(keyframes, list):
        keyframes = []
    frames_by_index: dict[int, dict[str, Any]] = {}
    ordered_frames: list[dict[str, Any]] = []
    for entry in keyframes:
        if not isinstance(entry, dict):
            continue
        try:
            index = int(entry.get("index"))
        except Exception:
            continue
        if index < 1:
            continue
        frames_by_index.setdefault(index, entry)
        ordered_frames.append(entry)
    ordered_frames.sort(key=lambda item: int(item.get("index", 0)))
    selected_entries: list[dict[str, Any]] = []
    selected_pngs: list[bytes] = []
    returned_indices: list[int] = []
    missing: list[int] = []
    truncated: list[int] = []
    if requested_frames is not None:
        for index in requested_frames:
            entry = frames_by_index.get(index)
            if entry is None:
                missing.append(index)
                continue
            if len(selected_pngs) >= max_images:
                truncated.append(index)
                continue
            path = _frame_entry_path(entry, session_dir)
            try:
                png = path.read_bytes() if path is not None else b""
            except Exception:
                png = b""
            if not png.startswith(b"\x89PNG\r\n\x1a\n"):
                missing.append(index)
                continue
            selected_entries.append(entry)
            selected_pngs.append(png)
            returned_indices.append(index)
    else:
        offset = min(image_start, len(ordered_frames))
        for entry in ordered_frames[offset:offset + max_images]:
            path = _frame_entry_path(entry, session_dir)
            try:
                png = path.read_bytes() if path is not None else b""
            except Exception:
                png = b""
            if not png.startswith(b"\x89PNG\r\n\x1a\n"):
                continue
            selected_entries.append(entry)
            selected_pngs.append(png)
            returned_indices.append(int(entry.get("index")))
    payload = {
        "status": "ok" if ordered_frames else "empty",
        "mode": "frames",
        "output_dir": str(session_dir),
        "manifest_path": manifest_path,
        "returned_items": selected_entries,
        "frame_indices_returned": returned_indices,
        "missing_frame_indices": missing,
        "truncated_frame_indices": truncated,
        "digest_images_returned": len(selected_pngs),
    }
    return payload, selected_pngs


def _tool_briefing_read(args: dict[str, Any]) -> dict[str, Any]:
    payload, _images = _briefing_read_result(args)
    return payload


def _briefing_record_stop_result(args: dict[str, Any]) -> tuple[dict[str, Any], list[bytes]]:
    include_images, max_images = _digest_image_options(args)
    recorder = _BRIEFING_RECORDER
    if recorder is None:
        return {"status": "idle", "running": False, "thread_exited": True}, []
    stopped = recorder.stop()
    result = dict(stopped) if isinstance(stopped, dict) else {}
    counted_frames = result.get("keyframes")
    fallback_count = len(counted_frames) if isinstance(counted_frames, list) else 0
    keyframes_kept = int(result.get("keyframes_kept", fallback_count) or 0)
    output_dir = result.get("output_dir")
    _prune_standalone_captures(output_dir, result.get("manifest_path"))
    if keyframes_kept <= 0:
        _empty_digest_attachment(result)
        return result, []
    if not include_images:
        # Internal CU release flush. The recorder.stop() above already wrote the
        # durable manifest; composing digest PNGs here would add 4-25 seconds.
        _deferred_digest_attachment(result, max_images=max_images)
        return result, []
    digest_out = Path(str(output_dir)) if output_dir else None
    digest_source: dict[str, Any] | str = result.get("manifest_path") or result
    summary, entries, pngs, digest_error = _build_digest_bundle(digest_source, digest_out)
    if summary is None and digest_source is not result:
        # A vanished/partially written manifest must not hide in-memory frames.
        summary, entries, pngs, digest_error = _build_digest_bundle(result, digest_out)
    if summary is None:
        _empty_digest_attachment(result, digest_error=digest_error)
        return result, []
    images = _attach_digest_images(
        result, summary, entries, pngs,
        include=include_images, max_images=max_images, image_start=0,
    )
    return result, images


def _tool_briefing_record_stop(args: dict[str, Any]) -> dict[str, Any]:
    payload, _images = _briefing_record_stop_result(args)
    return payload


TOOLS: list[dict[str, Any]] = [
    {
        "name": "starcraft_status",
        "description": "Read-only check for the selected StarCraft.exe process identity, Win32 desktop name, window handle, foreground status, and 1080p display geometry.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "starcraft_launch",
        "description": "Launch the selected StarCraft.exe if not already running (does not modify display settings or launch paid roles).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "wait_seconds": {"type": "number", "minimum": 0.5, "maximum": 15.0, "default": 4.0},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_focus",
        "description": "Bring the exact the selected StarCraft.exe window (SWarClass) to the foreground.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "starcraft_screenshot",
        "description": "Capture the exact 640x480 logical StarCraft screen frame without desktop bleed, returning both an inline PNG image and saved path + geometry.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "focus_first": {"type": "boolean", "default": True},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_click",
        "description": "Click a logical 640x480 coordinate (x in 0..639, y in 0..479) on foreground StarCraft using 1080p-safe mapping and cursor position verification.",
        "inputSchema": {
            "type": "object",
            "required": ["x", "y"],
            "properties": {
                "x": {"type": "integer", "minimum": 0, "maximum": 639},
                "y": {"type": "integer", "minimum": 0, "maximum": 479},
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
                "double_click": {"type": "boolean", "default": False},
                "save_confirmation": {
                    "type": "object",
                    "description": "Only on the single Save or authorized overwrite click under an active save_and_pause grant. Use the current image receipt, exact save name and visible dialog. The same input can reopen Game Menu once if the save is verified and active play resumed. Never repeat an uncertain click or menu key.",
                    "properties": {
                        "execution_id": {"type": "string", "minLength": 1},
                        "observation_id": {"type": "string", "minLength": 1},
                        "save_name": {"type": "string", "minLength": 1},
                        "profile_name": {"type": "string", "minLength": 1},
                        "scene": {"type": "string", "enum": ["save_game", "overwrite_confirmation"]},
                        "dialog_save_name": {"type": "string", "minLength": 1},
                    },
                    "required": ["execution_id", "observation_id", "save_name", "scene"],
                    "additionalProperties": False,
                },
                "focus_first": {"type": "boolean", "default": False},
                "capture_after_ms": {"type": "integer", "minimum": 0, "maximum": 5000, "default": 0},
                "start_briefing_record": {
                    "type": "boolean",
                    "default": False,
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_key",
        "description": "Send one English hardware-scancode key press to foreground StarCraft (closes per-window IME without changing OS keyboard layout).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "key": {"type": "string", "description": "Key name such as enter, escape, space, up, down, left, right, f10, a-z, 0-9, '-' or '_' (Shift+'-')."},
                "vk": {"type": "integer", "minimum": 1, "maximum": 254},
                "focus_first": {"type": "boolean", "default": False},
                "capture_after_ms": {"type": "integer", "minimum": 0, "maximum": 5000, "default": 0},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_type_text",
        "description": "Type a validated batch of English text into a focused StarCraft 1.05 text field using physical scancode input, optionally clearing existing text with proven backspaces first and returning one post-input verification screenshot.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "default": ""},
                "clear_backspaces": {"type": "integer", "minimum": 0, "maximum": 64, "default": 0},
                "inter_key_delay_ms": {"type": "integer", "minimum": 15, "maximum": 250, "default": 35},
                "focus_first": {"type": "boolean", "default": False},
                "capture_after_ms": {"type": "integer", "minimum": 0, "maximum": 5000, "default": 150},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_collect_briefing",
        "description": "Read-only local keyframe capture loop for StarCraft briefing room scrolling subtitles and portraits; saves deduplicated PNGs and briefing-manifest.json, and returns inline PNG `type: \"image\"` digest blocks by default that callers MUST forward via image(c).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "duration_seconds": {"type": "number", "minimum": 1.0, "maximum": 60.0, "default": 12.0},
                "interval_ms": {"type": "integer", "minimum": 200, "maximum": 2000, "default": 500},
                "max_frames": {"type": "integer", "minimum": 1, "maximum": 60, "default": 40},
                "focus_first": {"type": "boolean", "default": True},
                "enabled": {"type": "boolean", "default": True},
                "include_digest_images": {"type": "boolean", "default": True},
                "max_images": {"type": "integer", "minimum": 0, "maximum": 12, "default": 6},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_briefing_record_start",
        "description": "Start continuous background out-of-game briefing keyframe recording at Campaign Selection before clicking a campaign; keeps deduplicated slides, portraits, and throttled subtitles until stopped before gameplay.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "enabled": {"type": "boolean", "default": True},
                "interval_ms": {"type": "integer", "minimum": 200, "maximum": 2000, "default": 500},
                "max_frames": {"type": "integer", "minimum": 10, "maximum": 500, "default": 400},
                "min_subtitle_interval_s": {"type": "number", "minimum": 0, "maximum": 10, "default": 1.5},
                "focus_first": {"type": "boolean", "default": False},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_briefing_record_status",
        "description": "Read the continuous background briefing recorder state and any new keyframes after since_index without stopping it.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "since_index": {"type": "integer", "minimum": 0, "default": 0},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_briefing_record_stop",
        "description": "Stop the continuous background briefing recorder, write briefing-manifest.json, and return inline PNG digest images for opening slides, objectives and dialogue contact sheets. Read each image before reporting the briefing as complete.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_digest_images": {"type": "boolean", "default": True},
                "max_images": {"type": "integer", "minimum": 0, "maximum": 12, "default": 6},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "starcraft_briefing_read",
        "description": "Read the active or latest briefing recording. Digest mode pages through inline PNG digest images; frames mode returns the selected original keyframes inline.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "mode": {"type": "string", "enum": ["digest", "frames"], "default": "digest"},
                "image_start": {"type": "integer", "minimum": 0, "default": 0},
                "max_images": {"type": "integer", "minimum": 1, "maximum": 10, "default": 6},
                "frame_indices": {
                    "type": "array",
                    "items": {"type": "integer", "minimum": 1},
                    "maxItems": 6,
                },
                "output_dir": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
]


def visible_tools() -> list[dict[str, Any]]:
    if not INTERACTION_SAFE:
        return TOOLS
    return [tool for tool in TOOLS if tool.get("name") != "starcraft_launch"]


def handle_tool_call(
    name: str,
    arguments: dict[str, Any] | None,
    images: list[bytes] | None = None,
) -> dict[str, Any]:
    args = arguments if isinstance(arguments, dict) else {}
    if INTERACTION_SAFE and name == "starcraft_launch":
        return {
            "isError": True,
            "content": [{"type": "text", "text": json.dumps({"error": "tool_disabled_in_interaction_mode"})}],
        }
    extra_images: list[bytes] = []
    if images is not None:
        if not isinstance(images, (list, tuple)):
            return {
                "isError": True,
                "content": [{"type": "text", "text": json.dumps({"error": "images must be a list of PNG byte strings"})}],
            }
        for image in images:
            if not isinstance(image, (bytes, bytearray)):
                return {
                    "isError": True,
                    "content": [{"type": "text", "text": json.dumps({"error": "images must contain PNG byte strings"})}],
                }
            extra_images.append(bytes(image))
    produced_images: list[bytes] = []
    try:
        if name not in {"starcraft_briefing_record_status", "starcraft_briefing_record_stop", "starcraft_briefing_read"}:
            require_native_game()
        if name == "starcraft_status":
            payload = _tool_status(args)
        elif name == "starcraft_launch":
            payload = _tool_launch(args)
        elif name == "starcraft_focus":
            payload = _tool_focus(args)
        elif name == "starcraft_screenshot":
            payload, png = _tool_screenshot(args)
            if png is not None:
                produced_images.append(png)
        elif name == "starcraft_click":
            payload, png = _tool_click(args)
            if png is not None:
                produced_images.append(png)
        elif name == "starcraft_key":
            payload, png = _tool_key(args)
            if png is not None:
                produced_images.append(png)
        elif name == "starcraft_type_text":
            payload, png = _tool_type_text(args)
            if png is not None:
                produced_images.append(png)
        elif name == "starcraft_collect_briefing":
            payload, produced_images = _collect_briefing_result(args)
        elif name == "starcraft_briefing_record_start":
            payload = _tool_briefing_record_start(args)
        elif name == "starcraft_briefing_record_status":
            payload = _tool_briefing_record_status(args)
        elif name == "starcraft_briefing_record_stop":
            payload, produced_images = _briefing_record_stop_result(args)
        elif name == "starcraft_briefing_read":
            payload, produced_images = _briefing_read_result(args)
        else:
            return {
                "isError": True,
                "content": [{"type": "text", "text": json.dumps({"error": f"unknown tool: {name}"})}],
            }
    except Exception as exc:
        return {
            "isError": True,
            "content": [{"type": "text", "text": json.dumps({"error": str(exc)}, ensure_ascii=False)}],
        }

    content: list[dict[str, Any]] = [
        {"type": "text", "text": json.dumps(payload, ensure_ascii=False)}
    ]
    for png in [*produced_images, *extra_images]:
        content.append({
            "type": "image",
            "data": base64.b64encode(png).decode("ascii"),
            "mimeType": "image/png",
        })
    return {"content": content, "isError": False}


def handle_rpc_request(msg: dict[str, Any]) -> dict[str, Any] | None:
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    # Notifications have no id and must not receive a response.
    if req_id is None:
        return None

    if method == "initialize":
        requested = params.get("protocolVersion")
        version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else SUPPORTED_PROTOCOL_VERSIONS[0]
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": SERVER_INFO,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": visible_tools()}}
    if method == "tools/call":
        tool_name = params.get("name", "")
        tool_args = params.get("arguments")
        return {"jsonrpc": "2.0", "id": req_id, "result": handle_tool_call(tool_name, tool_args)}

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_stdio() -> int:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    try:
        while True:
            raw = stdin.readline()
            if not raw:
                break
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line.decode("utf-8"))
            except Exception as exc:
                err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}}
                stdout.write((json.dumps(err, separators=(",", ":")) + "\n").encode("utf-8"))
                stdout.flush()
                continue
            if not isinstance(msg, dict):
                continue
            resp = handle_rpc_request(msg)
            if resp is not None:
                stdout.write((json.dumps(resp, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
                stdout.flush()
    finally:
        # Finalize unconditionally: the worker may already have exited naturally
        # after capacity_reached, in which case running is False but the manifest
        # still has to be durable. stop() is idempotent and never rewrites it.
        recorder = _BRIEFING_RECORDER
        if recorder is not None:
            try:
                recorder.stop()
            except Exception:
                pass
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="SCAPI native StarCraft computer-use MCP server")
    parser.add_argument(
        "--interaction-safe",
        action="store_true",
        help="Hide process launch and reject starcraft_launch while the interaction role owns CU",
    )
    return parser.parse_args(argv)


if __name__ == "__main__":
    INTERACTION_SAFE = bool(parse_args().interaction_safe)
    if INTERACTION_SAFE:
        bind_kill_on_close_job()
    raise SystemExit(serve_stdio())
