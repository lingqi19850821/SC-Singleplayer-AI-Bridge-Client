"""Win32 640x480 StarCraft screen capture, 1080p-safe coordinate mapping, IME-safe input,
and decoupled high-frequency briefing keyframe collector.

Strictly inert on import: never starts a process, injects a DLL, modifies display
settings, or sends input unless explicitly called by authorized host/test code.
"""
from __future__ import annotations

import atexit
import ctypes as C
from ctypes import wintypes as W
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import threading
import time

from api_context import install_public_api

install_public_api()
from scapi.png import encode_rgb_png
import zlib

# Optional acceleration for PNG decoding and thumbnail resizing. The module
# remains fully functional with the pure-stdlib fallback below when PIL is not
# installed (zero hard third-party dependency).
try:  # pragma: no cover - presence depends on the host environment
    from PIL import Image as _PIL_IMAGE
except Exception:  # pragma: no cover
    _PIL_IMAGE = None

LOGICAL_WIDTH = 640
LOGICAL_HEIGHT = 480

# Measured StarCraft 1.05 640x480 briefing room regions (shared layout across Terran/Zerg/Protoss).
# Excludes the animated bottom-right Start projector beacon (460..640, 240..480) to prevent idle spam.
DEFAULT_SUBTITLE_ROI = (185, 172, 455, 305)
DEFAULT_PORTRAIT_ROIS = (
    (38, 104, 158, 210),   # left slot
    (188, 30, 308, 136),   # top-left slot
    (340, 30, 460, 136),   # top-right slot
    (480, 104, 600, 210),  # right slot
)
DEFAULT_PORTRAIT_ROI = (38, 30, 600, 210)
DEFAULT_OBJECTIVES_ROI = (35, 305, 270, 460)
DEFAULT_SCENE_ROIS = (
    (0, 0, 640, 240),
    (0, 240, 460, 480),
)

# Native 1:1 subtitle crop used by the visual briefing digest contact sheets.
SUBTITLE_CROP_ROI = (180, 168, 460, 310)  # 280x142, deliberately unscaled
_DIGEST_TILE_WIDTH = 408
_DIGEST_TILE_HEIGHT = 158
_DIGEST_HEADER_HEIGHT = 14
_DIGEST_THUMB_WIDTH = 124
_DIGEST_THUMB_HEIGHT = 140
_DIGEST_THUMB_PADDING = 4
_DIGEST_SUBTITLE_X = 124
_DIGEST_SUBTITLE_Y = 14
_DIGEST_COLUMNS = 2

# Win32 constants
SM_CXSCREEN = 0
SM_CYSCREEN = 1
SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
SRCCOPY = 0x00CC0020
COLORONCOLOR = 3
DIB_RGB_COLORS = 0
BI_RGB = 0
PW_RENDERFULLCONTENT = 0x00000002

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_SCANCODE = 0x0008
VK_SHIFT = 0x10
WM_IME_CONTROL = 0x0283
IMC_GETOPENSTATUS = 0x0005
IMC_SETOPENSTATUS = 0x0006


def map_logical_to_screen(
    x: int,
    y: int,
    *,
    desktop_size: tuple[int, int],
    virtual_rect: tuple[int, int, int, int],
    window_rect: tuple[int, int, int, int],
    client_rect: tuple[int, int, int, int],
    logical_size: tuple[int, int] = (LOGICAL_WIDTH, LOGICAL_HEIGHT),
) -> dict:
    """Map StarCraft 640x480 logical coords to live Win32 screen coords without display changes.

    When StarCraft 1.05 runs fullscreen under NVIDIA 1080p aspect-ratio GPU scaling,
    Win32 GetSystemMetrics reports desktop=(640, 480) while GetWindowRect reports
    (0, 0, 1920, 1080). Multiplying by GetWindowRect/640 causes the 3.0x/2.25x
    historical (100,100)->(300,225) coordinate overshoot. Using live desktop metrics keeps
    fullscreen 640x480 1:1 while windowed/1080p desktop modes map inside client_rect.
    """
    lw, lh = logical_size
    if (type(x) is not int or type(y) is not int
            or not (0 <= x < lw) or not (0 <= y < lh)):
        raise ValueError(f"logical coordinates out of {lw}x{lh} bounds: ({x}, {y})")
    dw, dh = desktop_size
    vx, vy, vw, vh = virtual_rect
    cl, ct, cr, cb = client_rect
    cw, ch = cr - cl, cb - ct
    if dw <= 0 or dh <= 0 or vw <= 0 or vh <= 0:
        raise ValueError("invalid desktop or virtual screen dimensions")

    if (dw, dh) == (lw, lh):
        mode = "logical_fullscreen_1to1"
        sx, sy = x, y
    elif cw > 0 and ch > 0:
        mode = "client_rect_scaled"
        sx = cl + int(round(x * (cw - 1) / max(1, lw - 1)))
        sy = ct + int(round(y * (ch - 1) / max(1, lh - 1)))
        sx = max(cl, min(cr - 1, sx))
        sy = max(ct, min(cb - 1, sy))
    else:
        wl, wt, wr, wb = window_rect
        ww, wh = wr - wl, wb - wt
        if ww <= 0 or wh <= 0:
            raise ValueError("invalid game window geometry")
        mode = "window_rect_fallback"
        sx = wl + int(round(x * (ww - 1) / max(1, lw - 1)))
        sy = wt + int(round(y * (wh - 1) / max(1, lh - 1)))
        sx = max(wl, min(wr - 1, sx))
        sy = max(wt, min(wb - 1, sy))

    use_vdesk = (vx, vy, vw, vh) != (0, 0, dw, dh)
    norm_x = int(round((sx - (vx if use_vdesk else 0)) * 65535 / max(1, (vw if use_vdesk else dw) - 1)))
    norm_y = int(round((sy - (vy if use_vdesk else 0)) * 65535 / max(1, (vh if use_vdesk else dh) - 1)))
    norm_x = max(0, min(65535, norm_x))
    norm_y = max(0, min(65535, norm_y))

    return {
        "mode": mode,
        "logical": {"x": x, "y": y},
        "screen": {"x": sx, "y": sy},
        "normalized": {"x": norm_x, "y": norm_y, "virtual_desk": use_vdesk},
        "metrics": {
            "desktop": [dw, dh],
            "virtual_rect": [vx, vy, vw, vh],
            "window_rect": list(window_rect),
            "client_rect": list(client_rect),
        },
    }


def bgra_to_rgb(width: int, height: int, bgra: bytes) -> bytes:
    if len(bgra) != width * height * 4:
        raise ValueError("BGRA buffer size does not match width*height*4")
    out = bytearray(width * height * 3)
    out[0::3] = bgra[2::4]
    out[1::3] = bgra[1::4]
    out[2::3] = bgra[0::4]
    return bytes(out)


def frame_diff_ratio(
    rgb_a: bytes,
    rgb_b: bytes,
    width: int,
    height: int,
    *,
    roi: tuple[int, int, int, int] | None = None,
    step: int = 2,
    channel_tolerance: int = 12,
) -> float:
    """Return fraction [0.0, 1.0] of sampled pixels differing beyond tolerance."""
    if len(rgb_a) != len(rgb_b) or len(rgb_a) != width * height * 3:
        raise ValueError("matching RGB frame buffers required")
    if rgb_a == rgb_b:
        return 0.0
    x1, y1, x2, y2 = roi if roi is not None else (0, 0, width, height)
    x1, y1 = max(0, x1), max(0, y1)
    x2, y2 = min(width, x2), min(height, y2)
    if x2 <= x1 or y2 <= y1:
        return 0.0
    total = 0
    changed = 0
    stride = width * 3
    for y in range(y1, y2, step):
        row_off = y * stride
        for x in range(x1, x2, step):
            idx = row_off + x * 3
            total += 1
            if (abs(rgb_a[idx] - rgb_b[idx]) > channel_tolerance
                    or abs(rgb_a[idx + 1] - rgb_b[idx + 1]) > channel_tolerance
                    or abs(rgb_a[idx + 2] - rgb_b[idx + 2]) > channel_tolerance):
                changed += 1
    return changed / total if total else 0.0


def _clamped_roi(
    roi: tuple[int, int, int, int], width: int, height: int
) -> tuple[int, int, int, int]:
    """Clamp an ROI to a concrete frame; empty intersections return an empty box."""
    x1, y1, x2, y2 = (int(v) for v in roi)
    x1, y1 = max(0, min(width, x1)), max(0, min(height, y1))
    x2, y2 = max(0, min(width, x2)), max(0, min(height, y2))
    return x1, y1, x2, y2


def _roi_pixel_stats(
    rgb: bytes,
    width: int,
    height: int,
    roi: tuple[int, int, int, int],
    *,
    step: int = 2,
) -> tuple[float, float, float]:
    """Return (mean_luma, bright_ratio, dark_ratio) for an ROI.

    ``bright_ratio`` and ``dark_ratio`` use the same race-agnostic max-channel
    thresholds as subtitle text detection (110 and 40 respectively), so no
    campaign-specific text colour is ever assumed.
    """
    step = max(1, int(step))
    x1, y1, x2, y2 = _clamped_roi(roi, width, height)
    if x2 <= x1 or y2 <= y1:
        return 0.0, 0.0, 0.0
    stride = width * 3
    total = 0
    luma_sum = 0.0
    bright = 0
    dark = 0
    for y in range(y1, y2, step):
        row = y * stride
        for x in range(x1, x2, step):
            idx = row + x * 3
            r = rgb[idx]
            g = rgb[idx + 1]
            b = rgb[idx + 2]
            luma_sum += 0.299 * r + 0.587 * g + 0.114 * b
            peak = r if r >= g and r >= b else (g if g >= b else b)
            if peak >= 110:
                bright += 1
            if peak < 40:
                dark += 1
            total += 1
    if not total:
        return 0.0, 0.0, 0.0
    return luma_sum / total, bright / total, dark / total


def _subtitle_bright_ratio(
    rgb: bytes,
    width: int,
    height: int,
    roi: tuple[int, int, int, int],
    *,
    step: int = 2,
) -> float:
    _mean, bright_ratio, _dark = _roi_pixel_stats(rgb, width, height, roi, step=step)
    return bright_ratio


def _subtitle_has_text(
    rgb: bytes,
    width: int,
    height: int,
    roi: tuple[int, int, int, int],
    *,
    step: int = 1,
) -> bool:
    """Race-agnostic "is there bright subtitle text?" probe.

    A blank briefing subtitle box is essentially black regardless of campaign
    race. Any text glyph (white, yellow, green, red, ...) has at least one
    channel above 110, so this test never depends on Terran-only blue text.
    """
    return _subtitle_bright_ratio(rgb, width, height, roi, step=step) >= 0.005


class BriefingKeyframeCollector:
    """Decoupled silent frame collector for campaign slides & StarCraft 1 briefing rooms.

    Samples locally without LLM round-trips and keeps visually meaningful keyframes
    (scene cuts, 4 independent portrait slots, objectives updates, and throttled
    center-box scrolling subtitles) while ignoring the animated bottom-right Start
    projector beacon.
    """

    def __init__(
        self,
        capture_fn,
        *,
        output_dir: Path | str | None = None,
        max_frames: int = 400,
        full_diff_threshold: float = 0.12,
        subtitle_diff_threshold: float = 0.004,
        portrait_diff_threshold: float = 0.20,
        objectives_diff_threshold: float = 0.015,
        major_scene_threshold: float = 0.35,
        min_subtitle_interval_s: float = 1.5,
        min_objectives_interval_s: float = 2.0,
        started_before_click: bool = False,
        subtitle_roi: tuple[int, int, int, int] = DEFAULT_SUBTITLE_ROI,
        portrait_roi: tuple[int, int, int, int] | None = None,
        portrait_rois: tuple[tuple[int, int, int, int], ...] | None = None,
        objectives_roi: tuple[int, int, int, int] | None = DEFAULT_OBJECTIVES_ROI,
        scene_rois: tuple[tuple[int, int, int, int], ...] | None = DEFAULT_SCENE_ROIS,
        pixel_step: int = 2,
        clock=time.monotonic,
    ):
        if not callable(capture_fn):
            raise ValueError("capture_fn callable required")
        if type(max_frames) is not int or max_frames < 1:
            raise ValueError("positive max_frames required")
        self.capture_fn = capture_fn
        self.output_dir = Path(output_dir) if output_dir is not None else None
        if self.output_dir is not None:
            self.output_dir.mkdir(parents=True, exist_ok=True)
        self.max_frames = max_frames
        self.full_diff_threshold = full_diff_threshold
        self.subtitle_diff_threshold = subtitle_diff_threshold
        self.portrait_diff_threshold = portrait_diff_threshold
        self.objectives_diff_threshold = objectives_diff_threshold
        self.major_scene_threshold = major_scene_threshold
        self.min_subtitle_interval_s = max(0.0, float(min_subtitle_interval_s))
        self.min_objectives_interval_s = max(0.0, float(min_objectives_interval_s))
        self.started_before_click = bool(started_before_click)
        self.subtitle_roi = subtitle_roi
        if portrait_rois is not None:
            self.portrait_rois = tuple(portrait_rois)
        elif portrait_roi is not None:
            self.portrait_rois = (portrait_roi,)
        else:
            self.portrait_rois = DEFAULT_PORTRAIT_ROIS
        self.portrait_roi = self.portrait_rois[0] if len(self.portrait_rois) == 1 else DEFAULT_PORTRAIT_ROI
        self._explicit_objectives_roi = objectives_roi is not DEFAULT_OBJECTIVES_ROI
        self.objectives_roi = objectives_roi
        self._explicit_scene_rois = scene_rois is not DEFAULT_SCENE_ROIS
        self.scene_rois = tuple(scene_rois) if scene_rois is not None else None
        self.pixel_step = pixel_step
        self._clock = clock
        self._last_rgb: bytes | None = None
        self._last_size: tuple[int, int] | None = None
        self._last_kept_monotonic: float | None = None
        self._last_kept_reason: str | None = None
        self._last_sub_has_text = False
        self.samples_seen = 0
        self.keyframes: list[dict] = []
        # Set by the owning recorder only when stop() could not join the worker.
        # A late worker finalizer still writes the one durable manifest.
        self.stop_timed_out = False

    def _active_scene_rois(self, width: int, height: int) -> tuple[tuple[int, int, int, int], ...]:
        if self.scene_rois is not None and (self._explicit_scene_rois or (width, height) == (LOGICAL_WIDTH, LOGICAL_HEIGHT)):
            return self.scene_rois
        return ((0, 0, width, height),)

    def _active_objectives_roi(self, width: int, height: int) -> tuple[int, int, int, int] | None:
        if self.objectives_roi is None:
            return None
        if self._explicit_objectives_roi or (width, height) == (LOGICAL_WIDTH, LOGICAL_HEIGHT):
            return self.objectives_roi
        return None

    def idle_seconds(self) -> float:
        if self._last_kept_monotonic is None:
            return 0.0
        return round(max(0.0, float(self._clock()) - self._last_kept_monotonic), 3)

    def step(self) -> dict:
        """Capture one frame and retain it iff it introduces meaningful scene/portrait/subtitle change."""
        frame = self.capture_fn()
        if not isinstance(frame, dict) or frame.get("status") != "captured":
            return {"status": "skipped", "reason": (frame or {}).get("reason", "capture_unavailable")}
        width, height, rgb = frame["width"], frame["height"], frame["rgb"]
        self.samples_seen += 1
        now_mono = float(self._clock())
        now_utc = datetime.now(timezone.utc).isoformat()
        curr_sub_has_text = _subtitle_has_text(rgb, width, height, self.subtitle_roi)
        if self._last_rgb is None or self._last_size != (width, height):
            full_diff = subtitle_diff = portrait_diff = objectives_diff = 1.0
            keep_reason = "initial_frame"
        else:
            scene_rois = self._active_scene_rois(width, height)
            full_diff = max(
                frame_diff_ratio(self._last_rgb, rgb, width, height, roi=r, step=self.pixel_step)
                for r in scene_rois
            )
            # Subtitle detection is the accuracy-critical path: when the live
            # pixel stride is <=2 use every pixel so a single dropped short line
            # such as "Anytime is fine." cannot slip below the diff threshold.
            subtitle_step = 1 if self.pixel_step <= 2 else self.pixel_step
            subtitle_diff = frame_diff_ratio(
                self._last_rgb, rgb, width, height, roi=self.subtitle_roi, step=subtitle_step
            )
            portrait_diff = max(
                (frame_diff_ratio(self._last_rgb, rgb, width, height, roi=r, step=self.pixel_step)
                 for r in self.portrait_rois),
                default=0.0,
            )
            obj_roi = self._active_objectives_roi(width, height)
            objectives_diff = (
                frame_diff_ratio(self._last_rgb, rgb, width, height, roi=obj_roi, step=self.pixel_step)
                if obj_roi is not None else 0.0
            )
            since_kept = (now_mono - self._last_kept_monotonic) if self._last_kept_monotonic is not None else self.min_subtitle_interval_s
            # Blank->text and text->blank transitions must never be throttled:
            # they are exactly the short dialogue lines that the old logic lost.
            subtitle_throttled = (
                self._last_kept_reason == "subtitle_changed"
                and since_kept < self.min_subtitle_interval_s
                and self._last_sub_has_text
                and curr_sub_has_text
            )
            # Menu/portrait animation often jitters the objectives ROI by a
            # few percent. Suppress only small consecutive objectives updates;
            # real objective jumps (>=0.12) always pass through immediately.
            objectives_throttled = (
                objectives_diff >= self.objectives_diff_threshold
                and objectives_diff < 0.12
                and self._last_kept_reason == "objectives_changed"
                and since_kept < self.min_objectives_interval_s
            )
            if portrait_diff >= self.portrait_diff_threshold:
                keep_reason = "portrait_changed"
            elif objectives_diff >= self.objectives_diff_threshold and not objectives_throttled:
                keep_reason = "objectives_changed"
            elif full_diff >= self.major_scene_threshold:
                keep_reason = "scene_changed"
            elif subtitle_diff >= self.subtitle_diff_threshold and not subtitle_throttled:
                keep_reason = "subtitle_changed"
            elif full_diff >= self.full_diff_threshold:
                keep_reason = "scene_changed"
            else:
                keep_reason = None
        if keep_reason is None:
            return {
                "status": "deduplicated",
                "sample_index": self.samples_seen,
                "full_diff": round(full_diff, 4),
                "subtitle_diff": round(subtitle_diff, 4),
                "portrait_diff": round(portrait_diff, 4),
                "objectives_diff": round(objectives_diff, 4),
                "idle_seconds": self.idle_seconds(),
            }
        if len(self.keyframes) >= self.max_frames:
            return {"status": "capacity_reached", "max_frames": self.max_frames, "sample_index": self.samples_seen}

        index = len(self.keyframes) + 1
        digest = hashlib.blake2b(rgb, digest_size=12).hexdigest()
        saved_path = None
        if self.output_dir is not None:
            png = encode_rgb_png(width, height, rgb)
            file_path = self.output_dir / f"keyframe-{index:04d}-{digest[:8]}.png"
            file_path.write_bytes(png)
            saved_path = str(file_path)

        entry = {
            "index": index,
            "sample_index": self.samples_seen,
            "captured_at_utc": now_utc,
            "reason": keep_reason,
            "width": width,
            "height": height,
            "digest": digest,
            "full_diff": round(full_diff, 4),
            "subtitle_diff": round(subtitle_diff, 4),
            "portrait_diff": round(portrait_diff, 4),
            "objectives_diff": round(objectives_diff, 4),
            **({"path": saved_path} if saved_path is not None else {}),
        }
        self._last_rgb = rgb
        self._last_size = (width, height)
        self._last_kept_monotonic = now_mono
        self._last_kept_reason = keep_reason
        self._last_sub_has_text = curr_sub_has_text
        self.keyframes.append(entry)
        return {"status": "kept", "keyframe": entry}

    def manifest(self) -> dict:
        payload = {
            "samples_seen": self.samples_seen,
            "keyframes_kept": len(self.keyframes),
            "max_frames": self.max_frames,
            "idle_seconds": self.idle_seconds(),
            "started_before_click": self.started_before_click,
            "keyframes": list(self.keyframes),
        }
        if self.stop_timed_out:
            payload["stop_timed_out"] = True
        return payload

    def write_manifest(self) -> Path:
        if self.output_dir is None:
            raise ValueError("output_dir required to write manifest")
        path = self.output_dir / "briefing-manifest.json"
        payload = json.dumps(self.manifest(), ensure_ascii=False, indent=2) + "\n"
        # Write-then-replace keeps readers from ever observing a partially written
        # receipt when finalization races an explicit stop or a status reader.
        tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            tmp_path.write_text(payload, encoding="utf-8")
            os.replace(tmp_path, path)
        finally:
            tmp_path.unlink(missing_ok=True)
        return path


class BackgroundScreenRecorder:
    """Continuous background out-of-game keyframe recorder with explicit master switch.

    Designed to start upon entering Campaign Selection (before clicking a campaign)
    so immediate <1s opening slideshows, planet establishing screens, and scrolling
    briefing subtitles are captured with zero blind gap, while remaining completely
    inactive when disabled (e.g. Custom Game mode).
    """

    def __init__(self, capture_fn, *, clock=time.monotonic):
        if not callable(capture_fn):
            raise ValueError("capture_fn callable required")
        self._capture_fn = capture_fn
        self._clock = clock
        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._collector: BriefingKeyframeCollector | None = None
        self._enabled = True
        self._interval_ms = 500
        self._output_dir: Path | None = None
        self._manifest_path: Path | None = None
        self._manifest_finalized = False
        self._stop_timed_out = False
        self._started_at_utc: str | None = None
        self._stopped_at_utc: str | None = None
        self._last_error: str | None = None
        atexit.register(self._atexit_stop)

    def _atexit_stop(self) -> None:
        try:
            if self.running:
                self.stop()
        except Exception:
            pass

    @property
    def running(self) -> bool:
        with self._lock:
            return self._thread is not None and self._thread.is_alive()

    def start(
        self,
        *,
        enabled: bool = True,
        output_dir: Path | str | None = None,
        interval_ms: int = 500,
        max_frames: int = 400,
        min_subtitle_interval_s: float = 1.5,
        started_before_click: bool = False,
        **collector_kwargs,
    ) -> dict:
        if type(enabled) is not bool:
            raise ValueError("enabled must be a boolean")
        interval_ms = max(200, min(int(interval_ms), 2000))
        with self._lock:
            self._enabled = enabled
            if not enabled:
                if self._thread is not None and self._thread.is_alive():
                    self.stop()
                return {
                    "status": "disabled",
                    "reason": "briefing_capture_disabled",
                    "enabled": False,
                    "running": False,
                }
            if self._thread is not None and self._thread.is_alive():
                if self._collector is not None and started_before_click:
                    # A click may join an already-running manual recorder; the
                    # pre-click frame(s) are still pre-click for digest purposes.
                    self._collector.started_before_click = True
                return {
                    "status": "already_running",
                    **self.status(),
                }
            self._stop_event.clear()
            self._last_error = None
            self._manifest_path = None
            self._manifest_finalized = False
            self._stop_timed_out = False
            self._stopped_at_utc = None
            self._started_at_utc = datetime.now(timezone.utc).isoformat()
            self._interval_ms = interval_ms
            self._output_dir = Path(output_dir) if output_dir is not None else None
            self._collector = BriefingKeyframeCollector(
                self._capture_fn,
                output_dir=self._output_dir,
                max_frames=max_frames,
                min_subtitle_interval_s=min_subtitle_interval_s,
                started_before_click=started_before_click,
                clock=self._clock,
                **collector_kwargs,
            )
            # Capture initial frame synchronously before returning so even <1s transitions are never missed.
            try:
                self._collector.step()
            except Exception as exc:
                self._last_error = str(exc)
            self._thread = threading.Thread(
                target=self._run_loop,
                args=(self._collector,),
                name="scapi-briefing-recorder",
                daemon=True,
            )
            self._thread.start()
            return {
                "status": "recording",
                **self.status(),
            }

    def _run_loop(self, collector: BriefingKeyframeCollector) -> None:
        try:
            while not self._stop_event.wait(self._interval_ms / 1000.0):
                with self._lock:
                    if collector is not self._collector:
                        break
                    try:
                        step = collector.step()
                    except Exception as exc:
                        self._last_error = str(exc)
                        step = None
                if step is not None and step.get("status") == "capacity_reached":
                    break
        finally:
            # A capacity-triggered natural exit must still leave a durable receipt,
            # not only an explicit stop()/shutdown.
            with self._lock:
                if collector is self._collector:
                    try:
                        self._finalize_locked()
                    except Exception as exc:
                        self._last_error = str(exc)

    def finalize(self) -> Path | None:
        """Write the finished session manifest once; no-op while the worker is live."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return self._manifest_path
            return self._finalize_locked()

    def _finalize_locked(self) -> Path | None:
        """Idempotent manifest write; caller must hold ``self._lock``."""
        collector = self._collector
        if self._manifest_finalized or collector is None or collector.output_dir is None:
            return self._manifest_path
        if self._stop_timed_out:
            collector.stop_timed_out = True
        self._manifest_path = collector.write_manifest()
        self._manifest_finalized = True
        if self._stopped_at_utc is None:
            self._stopped_at_utc = datetime.now(timezone.utc).isoformat()
        return self._manifest_path

    def status(self, *, since_index: int = 0) -> dict:
        since_index = max(0, int(since_index))
        with self._lock:
            running = self._thread is not None and self._thread.is_alive()
            collector = self._collector
            manifest = collector.manifest() if collector is not None else {
                "samples_seen": 0,
                "keyframes_kept": 0,
                "max_frames": 0,
                "idle_seconds": 0.0,
                "started_before_click": False,
                "keyframes": [],
            }
            new_frames = [kf for kf in manifest["keyframes"] if kf["index"] > since_index]
            return {
                "enabled": self._enabled,
                "running": running,
                "interval_ms": self._interval_ms,
                "started_at_utc": self._started_at_utc,
                "stopped_at_utc": self._stopped_at_utc,
                "output_dir": str(self._output_dir) if self._output_dir is not None else None,
                "manifest_path": str(self._manifest_path) if self._manifest_path is not None else None,
                "samples_seen": manifest["samples_seen"],
                "keyframes_kept": manifest["keyframes_kept"],
                "max_frames": manifest["max_frames"],
                "idle_seconds": manifest["idle_seconds"],
                "started_before_click": bool(manifest.get("started_before_click", False)),
                "since_index": since_index,
                "new_keyframes": new_frames,
                **({"stop_timed_out": True} if self._stop_timed_out else {}),
                **({"last_error": self._last_error} if self._last_error else {}),
            }

    def stop(self, *, join_timeout_s: float = 3.0) -> dict:
        with self._lock:
            thread = self._thread
            self._stop_event.set()
        if thread is not None and thread.is_alive():
            thread.join(timeout=max(0.1, float(join_timeout_s)))
        with self._lock:
            thread_exited = thread is None or not thread.is_alive()
            if thread_exited:
                self._thread = None
            else:
                # Do not finalize while the worker can still append keyframes or
                # write its own manifest. The worker's finally block finalizes
                # once it actually exits; a later stop() is idempotent.
                self._stop_timed_out = True
            self._stopped_at_utc = datetime.now(timezone.utc).isoformat()
            if thread_exited:
                self._finalize_locked()
            collector = self._collector
            if collector is not None and self._stop_timed_out:
                collector.stop_timed_out = True
            manifest = collector.manifest() if collector is not None else {
                "samples_seen": 0,
                "keyframes_kept": 0,
                "max_frames": 0,
                "idle_seconds": 0.0,
                "started_before_click": False,
                "keyframes": [],
            }
            return {
                "status": "stopped" if thread_exited else "stop_timeout",
                "thread_exited": thread_exited,
                "enabled": self._enabled,
                "running": not thread_exited,
                "started_at_utc": self._started_at_utc,
                "stopped_at_utc": self._stopped_at_utc,
                "output_dir": str(self._output_dir) if self._output_dir is not None else None,
                "manifest_path": str(self._manifest_path) if self._manifest_path is not None else None,
                **manifest,
                **({"stop_timed_out": True} if self._stop_timed_out else {}),
                **({"last_error": self._last_error} if self._last_error else {}),
            }


# --- Visual briefing digest (pure stdlib, optional PIL fast path) ---

# Minimal built-in 5x7 ASCII bitmap font. Only uppercase, digits, and the
# punctuation used by digest headers are needed, keeping the fallback tiny.
_FONT_5X7: dict[str, tuple[str, ...]] = {
    " ": ("00000", "00000", "00000", "00000", "00000", "00000", "00000"),
    "0": ("01110", "10001", "10011", "10101", "11001", "10001", "01110"),
    "1": ("00100", "01100", "00100", "00100", "00100", "00100", "01110"),
    "2": ("01110", "10001", "00001", "00010", "00100", "01000", "11111"),
    "3": ("11111", "00010", "00100", "00010", "00001", "10001", "01110"),
    "4": ("00010", "00110", "01010", "10010", "11111", "00010", "00010"),
    "5": ("11111", "10000", "11110", "00001", "00001", "10001", "01110"),
    "6": ("00110", "01000", "10000", "11110", "10001", "10001", "01110"),
    "7": ("11111", "00001", "00010", "00100", "01000", "01000", "01000"),
    "8": ("01110", "10001", "10001", "01110", "10001", "10001", "01110"),
    "9": ("01110", "10001", "10001", "01111", "00001", "00010", "01100"),
    "#": ("01010", "01010", "11111", "01010", "11111", "01010", "01010"),
    ":": ("00000", "00100", "00100", "00000", "00100", "00100", "00000"),
    "-": ("00000", "00000", "00000", "11111", "00000", "00000", "00000"),
    ".": ("00000", "00000", "00000", "00000", "00000", "00100", "00100"),
    "/": ("00001", "00010", "00010", "00100", "01000", "01000", "10000"),
    "_": ("00000", "00000", "00000", "00000", "00000", "00000", "11111"),
    "?": ("01110", "10001", "00001", "00010", "00100", "00000", "00100"),
    "A": ("01110", "10001", "10001", "11111", "10001", "10001", "10001"),
    "B": ("11110", "10001", "10001", "11110", "10001", "10001", "11110"),
    "C": ("01110", "10001", "10000", "10000", "10000", "10001", "01110"),
    "D": ("11100", "10010", "10001", "10001", "10001", "10010", "11100"),
    "E": ("11111", "10000", "10000", "11110", "10000", "10000", "11111"),
    "F": ("11111", "10000", "10000", "11110", "10000", "10000", "10000"),
    "G": ("01110", "10001", "10000", "10111", "10001", "10001", "01111"),
    "H": ("10001", "10001", "10001", "11111", "10001", "10001", "10001"),
    "I": ("01110", "00100", "00100", "00100", "00100", "00100", "01110"),
    "J": ("00111", "00010", "00010", "00010", "00010", "10010", "01100"),
    "K": ("10001", "10010", "10100", "11000", "10100", "10010", "10001"),
    "L": ("10000", "10000", "10000", "10000", "10000", "10000", "11111"),
    "M": ("10001", "11011", "10101", "10101", "10001", "10001", "10001"),
    "N": ("10001", "11001", "10101", "10011", "10001", "10001", "10001"),
    "O": ("01110", "10001", "10001", "10001", "10001", "10001", "01110"),
    "P": ("11110", "10001", "10001", "11110", "10000", "10000", "10000"),
    "Q": ("01110", "10001", "10001", "10001", "10101", "10010", "01101"),
    "R": ("11110", "10001", "10001", "11110", "10100", "10010", "10001"),
    "S": ("01111", "10000", "10000", "01110", "00001", "00001", "11110"),
    "T": ("11111", "00100", "00100", "00100", "00100", "00100", "00100"),
    "U": ("10001", "10001", "10001", "10001", "10001", "10001", "01110"),
    "V": ("10001", "10001", "10001", "10001", "10001", "01010", "00100"),
    "W": ("10001", "10001", "10001", "10101", "10101", "11011", "10001"),
    "X": ("10001", "10001", "01010", "00100", "01010", "10001", "10001"),
    "Y": ("10001", "10001", "01010", "00100", "00100", "00100", "00100"),
    "Z": ("11111", "00001", "00010", "00100", "01000", "10000", "11111"),
}


def _put_rgb(buf: bytearray, width: int, height: int, x: int, y: int, color: tuple[int, int, int]) -> None:
    if 0 <= x < width and 0 <= y < height:
        off = (y * width + x) * 3
        buf[off:off + 3] = bytes(color)


def _draw_text_5x7(
    buf: bytearray,
    width: int,
    height: int,
    x: int,
    y: int,
    text: str,
    *,
    color: tuple[int, int, int] = (232, 232, 232),
    scale: int = 1,
) -> None:
    """Render text with the built-in 5x7 bitmap font (no font files/deps)."""
    scale = max(1, int(scale))
    cursor = int(x)
    for char in str(text).upper():
        glyph = _FONT_5X7.get(char, _FONT_5X7["?"])
        for gy, row in enumerate(glyph):
            for gx, bit in enumerate(row):
                if bit != "1":
                    continue
                px = cursor + gx * scale
                py = y + gy * scale
                for sy in range(scale):
                    for sx in range(scale):
                        _put_rgb(buf, width, height, px + sx, py + sy, color)
        cursor += 6 * scale
        if cursor >= width:
            break


def _decode_png_rgb_stdlib(png_bytes: bytes) -> tuple[int, int, bytes]:
    """Decode a conventional 8/16-bit non-interlaced PNG to packed RGB bytes."""
    signature = b"\x89PNG\r\n\x1a\n"
    if not png_bytes.startswith(signature):
        raise ValueError("not a PNG file")
    pos = len(signature)
    width = height = bit_depth = color_type = interlace = None
    palette: bytes | None = None
    idat = bytearray()
    while pos + 8 <= len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos:pos + 4])[0]
        tag = png_bytes[pos + 4:pos + 8]
        data = png_bytes[pos + 8:pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            if len(data) != 13:
                raise ValueError("invalid PNG IHDR")
            width, height, bit_depth, color_type, _compression, _filter, interlace = struct.unpack(
                ">IIBBBBB", data
            )
        elif tag == b"PLTE":
            palette = data
        elif tag == b"IDAT":
            idat.extend(data)
        elif tag == b"IEND":
            break
    if not width or not height or bit_depth is None or color_type is None:
        raise ValueError("PNG missing IHDR")
    if interlace != 0:
        raise ValueError("interlaced PNG is unsupported by the stdlib fallback")
    if bit_depth not in (8, 16):
        raise ValueError(f"unsupported PNG bit depth: {bit_depth}")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type)
    if channels is None:
        raise ValueError(f"unsupported PNG color type: {color_type}")
    if color_type == 3 and not palette:
        raise ValueError("indexed PNG missing PLTE")
    bytes_per_sample = 2 if bit_depth == 16 else 1
    bpp = channels * bytes_per_sample
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    expected = (stride + 1) * height
    if len(raw) < expected:
        raise ValueError("truncated PNG IDAT")
    prev = bytearray(stride)
    out = bytearray(width * height * 3)
    for y in range(height):
        start = y * (stride + 1)
        filt = raw[start]
        row = bytearray(raw[start + 1:start + 1 + stride])
        if filt == 1:  # Sub
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filt == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif filt == 3:  # Average
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif filt == 4:  # Paeth
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                up_left = prev[i - bpp] if i >= bpp else 0
                p = left + up - up_left
                pa = abs(p - left)
                pb = abs(p - up)
                pc = abs(p - up_left)
                predictor = left if (pa <= pb and pa <= pc) else (up if pb <= pc else up_left)
                row[i] = (row[i] + predictor) & 0xFF
        elif filt != 0:
            raise ValueError(f"unsupported PNG filter: {filt}")

        out_row = y * width * 3
        if color_type == 2 and bit_depth == 8:
            out[out_row:out_row + width * 3] = row
        elif color_type == 2 and bit_depth == 16:
            for x in range(width):
                src = x * 6
                dst = out_row + x * 3
                out[dst] = row[src]
                out[dst + 1] = row[src + 2]
                out[dst + 2] = row[src + 4]
        elif color_type == 6:
            for x in range(width):
                src = x * bpp
                dst = out_row + x * 3
                out[dst] = row[src]
                out[dst + 1] = row[src + bytes_per_sample]
                out[dst + 2] = row[src + 2 * bytes_per_sample]
        elif color_type == 0:
            for x in range(width):
                value = row[x * bpp]
                dst = out_row + x * 3
                out[dst] = out[dst + 1] = out[dst + 2] = value
        elif color_type == 4:
            for x in range(width):
                value = row[x * bpp]
                dst = out_row + x * 3
                out[dst] = out[dst + 1] = out[dst + 2] = value
        else:  # indexed
            if palette is None:
                raise ValueError("indexed PNG missing palette")
            palette_len = len(palette) // 3
            for x in range(width):
                index = row[x * bpp]
                if index >= palette_len:
                    raise ValueError("PNG palette index out of range")
                p_off = index * 3
                dst = out_row + x * 3
                out[dst] = palette[p_off]
                out[dst + 1] = palette[p_off + 1]
                out[dst + 2] = palette[p_off + 2]
        prev = row
    return width, height, bytes(out)


def _decode_png_rgb(png_bytes: bytes) -> tuple[int, int, bytes]:
    """Decode PNG bytes using PIL when present, else the pure-stdlib decoder."""
    if _PIL_IMAGE is not None:
        try:
            with _PIL_IMAGE.open(io.BytesIO(png_bytes)) as image:
                converted = image.convert("RGB")
                return converted.width, converted.height, converted.tobytes()
        except Exception:
            pass
    return _decode_png_rgb_stdlib(png_bytes)


def _resize_rgb_nearest(src: bytes, sw: int, sh: int, dw: int, dh: int) -> bytes:
    if dw <= 0 or dh <= 0:
        return b""
    if dw == sw and dh == sh:
        return src
    if _PIL_IMAGE is not None:
        try:
            image = _PIL_IMAGE.frombytes("RGB", (sw, sh), src)
            resample = getattr(_PIL_IMAGE, "Resampling", _PIL_IMAGE).BILINEAR
            return image.resize((dw, dh), resample).tobytes()
        except Exception:
            pass
    out = bytearray(dw * dh * 3)
    xmap = [min(sw - 1, (x * sw) // dw) for x in range(dw)]
    for y in range(dh):
        sy = min(sh - 1, (y * sh) // dh)
        src_row = sy * sw * 3
        dst_row = y * dw * 3
        for x in range(dw):
            src_off = src_row + xmap[x] * 3
            dst_off = dst_row + x * 3
            out[dst_off:dst_off + 3] = src[src_off:src_off + 3]
    return bytes(out)


def _extract_roi_padded(
    rgb: bytes, width: int, height: int, roi: tuple[int, int, int, int]
) -> tuple[int, int, bytes]:
    """Extract an ROI at native pixels; out-of-frame parts are zero-filled."""
    x1, y1, x2, y2 = (int(v) for v in roi)
    rw, rh = max(1, x2 - x1), max(1, y2 - y1)
    out = bytearray(rw * rh * 3)
    src_stride = width * 3
    for row in range(rh):
        sy = y1 + row
        if sy < 0 or sy >= height:
            continue
        sx1 = max(0, x1)
        sx2 = min(width, x2)
        if sx2 <= sx1:
            continue
        src_off = sy * src_stride + sx1 * 3
        dst_off = (row * rw + (sx1 - x1)) * 3
        out[dst_off:dst_off + (sx2 - sx1) * 3] = rgb[src_off:src_off + (sx2 - sx1) * 3]
    return rw, rh, bytes(out)


def _frame_time_label(entry: dict) -> str:
    raw = str(entry.get("captured_at_utc") or "")
    if "T" in raw:
        candidate = raw.split("T", 1)[1][:8]
        if len(candidate) == 8 and candidate[2] == ":" and candidate[5] == ":":
            return candidate
    if len(raw) >= 8 and raw[2] == ":" and raw[5] == ":":
        return raw[:8]
    return "--:--:--"


def _compose_digest_tile(frame: dict) -> tuple[int, int, bytes]:
    """Build one 408x158 sheet tile: header, 4 portraits, native subtitle crop."""
    width = _DIGEST_TILE_WIDTH
    height = _DIGEST_TILE_HEIGHT
    tile = bytearray((14, 16, 20)) * (width * height)
    header = "#%02d %s" % (int(frame["index"]), _frame_time_label(frame["entry"]))
    _draw_text_5x7(tile, width, height, 4, 3, header, color=(236, 236, 236))

    # 2x2 portrait thumbnails: top-left=slot 1, top-right=slot 2,
    # bottom-left=slot 0, bottom-right=slot 3. The 4px outer padding keeps
    # each speaking red border fully visible.
    cell_w = (_DIGEST_THUMB_WIDTH - 2 * _DIGEST_THUMB_PADDING) // 2
    cell_h = (_DIGEST_THUMB_HEIGHT - 2 * _DIGEST_THUMB_PADDING) // 2
    origin_y = _DIGEST_HEADER_HEIGHT + _DIGEST_THUMB_PADDING
    slots = ((1, 0, 0), (2, 1, 0), (0, 0, 1), (3, 1, 1))
    for slot_index, col, row in slots:
        roi = DEFAULT_PORTRAIT_ROIS[slot_index]
        rw, rh, portrait = _extract_roi_padded(frame["rgb"], frame["width"], frame["height"], roi)
        scale = min(cell_w / rw, cell_h / rh)
        tw = max(1, min(cell_w, int(round(rw * scale))))
        th = max(1, min(cell_h, int(round(rh * scale))))
        thumb = _resize_rgb_nearest(portrait, rw, rh, tw, th)
        cell_x = _DIGEST_THUMB_PADDING + col * cell_w
        cell_y = origin_y + row * cell_h
        paste_x = cell_x + (cell_w - tw) // 2
        paste_y = cell_y + (cell_h - th) // 2
        for y in range(th):
            py = paste_y + y
            if py < 0 or py >= height:
                continue
            src_off = y * tw * 3
            dst_off = (py * width + paste_x) * 3
            tile[dst_off:dst_off + tw * 3] = thumb[src_off:src_off + tw * 3]

    # Native, unscaled 1:1 lossless subtitle crop.
    rw, rh, subtitle = _extract_roi_padded(
        frame["rgb"], frame["width"], frame["height"], SUBTITLE_CROP_ROI
    )
    copy_w = min(rw, 280)
    copy_h = min(rh, 142)
    for y in range(copy_h):
        py = _DIGEST_SUBTITLE_Y + y
        if py >= height:
            break
        src_off = y * rw * 3
        dst_off = (py * width + _DIGEST_SUBTITLE_X) * 3
        tile[dst_off:dst_off + copy_w * 3] = subtitle[src_off:src_off + copy_w * 3]
    return width, height, bytes(tile)


def _digest_frame_stats(frame: dict) -> tuple[float, float, float]:
    cached = frame.get("_stats")
    if cached is None:
        step = 1 if frame["width"] * frame["height"] <= 10000 else 2
        cached = _roi_pixel_stats(
            frame["rgb"], frame["width"], frame["height"],
            (0, 0, frame["width"], frame["height"]), step=step,
        )
        frame["_stats"] = cached
    return cached


def _digest_sub_bright(frame: dict) -> float:
    cached = frame.get("_sub_bright")
    if cached is None:
        step = 1 if frame["width"] * frame["height"] <= 10000 else 2
        cached = _subtitle_bright_ratio(
            frame["rgb"], frame["width"], frame["height"], DEFAULT_SUBTITLE_ROI, step=step
        )
        frame["_sub_bright"] = cached
    return cached


def _digest_scene_diff(a: dict, b: dict) -> float:
    if (a["width"], a["height"]) != (b["width"], b["height"]):
        return 1.0
    width, height = a["width"], a["height"]
    rois = DEFAULT_SCENE_ROIS if (width, height) == (LOGICAL_WIDTH, LOGICAL_HEIGHT) else ((0, 0, width, height),)
    step = 1 if width * height <= 10000 else 2
    return max(
        frame_diff_ratio(a["rgb"], b["rgb"], width, height, roi=roi, step=step)
        for roi in rois
    )


def _digest_roi_diff(a: dict, b: dict, roi: tuple[int, int, int, int], *, step: int = 1) -> float:
    if (a["width"], a["height"]) != (b["width"], b["height"]):
        return 1.0
    return frame_diff_ratio(
        a["rgb"], b["rgb"], a["width"], a["height"], roi=roi, step=max(1, int(step))
    )


def _digest_portrait_diff(a: dict, b: dict) -> float:
    if (a["width"], a["height"]) != (b["width"], b["height"]):
        return 1.0
    return max(
        (
            frame_diff_ratio(
                a["rgb"], b["rgb"], a["width"], a["height"], roi=roi, step=2
            )
            for roi in DEFAULT_PORTRAIT_ROIS
        ),
        default=0.0,
    )


def _digest_dim_fade(previous: dict, current: dict) -> bool:
    """True for a fade to black (not a dark multi-page text slide transition)."""
    prev_luma = _digest_frame_stats(previous)[0]
    curr_luma = _digest_frame_stats(current)[0]
    return curr_luma + 1.0 < prev_luma * 0.80


def _digest_brightness(frame: dict) -> tuple[float, float]:
    mean_luma, bright_ratio, _dark = _digest_frame_stats(frame)
    return bright_ratio, mean_luma


def _segment_digest_frames(frames: list[dict]) -> tuple[list[list[dict]], int]:
    segments: list[list[dict]] = []
    saw_black = False
    skipped_blank = 0
    for frame in frames:
        mean_luma, bright_ratio, dark_ratio = _digest_frame_stats(frame)
        if mean_luma < 4.0 and bright_ratio < 0.003:
            saw_black = True
            skipped_blank += 1
            continue
        if not segments:
            segments.append([frame])
            saw_black = False
            continue
        previous = segments[-1][-1]
        scene_diff = _digest_scene_diff(previous, frame)
        prev_dark = _digest_frame_stats(previous)[2]
        dark_text_page_change = (
            prev_dark >= 0.70
            and dark_ratio >= 0.70
            and scene_diff >= 0.04
            and not _digest_dim_fade(previous, frame)
        )
        if saw_black or scene_diff >= 0.30 or dark_text_page_change:
            segments.append([frame])
            saw_black = False
        else:
            segments[-1].append(frame)
    return segments, skipped_blank


def _digest_is_oscillating(segment: list[dict]) -> bool:
    if len(segment) < 3:
        return False
    return all(
        _digest_scene_diff(segment[i - 1], segment[i]) < 0.15
        for i in range(1, len(segment))
    )


def _select_digest_slides(
    segments: list[list[dict]],
    briefing_index: int,
    *,
    started_before_click: bool,
) -> tuple[list[dict], int]:
    representatives: list[dict] = []
    skipped_menu = 0
    for segment in segments[:briefing_index]:
        original_frames = list(segment)
        frames = original_frames
        preclick_skipped = 0
        if started_before_click and len(segments) > 1:
            without_preclick = [frame for frame in frames if int(frame["index"]) != 1]
            preclick_skipped = len(frames) - len(without_preclick)
            frames = without_preclick
        if not frames:
            skipped_menu += preclick_skipped
            continue
        representative = max(frames, key=_digest_brightness)
        if len(original_frames) >= 3 and _digest_is_oscillating(original_frames):
            # One representative survives; every other original frame is
            # repetitive menu animation (including the skipped pre-click frame).
            skipped_menu += len(original_frames) - 1
        else:
            skipped_menu += preclick_skipped
        if representatives and _digest_scene_diff(representatives[-1], representative) < 0.08:
            skipped_menu += 1
            if _digest_brightness(representative) > _digest_brightness(representatives[-1]):
                representatives[-1] = representative
            continue
        representatives.append(representative)
    return representatives, skipped_menu


def _analyze_digest_briefing(segment: list[dict]) -> tuple[list[dict], list[dict], dict | None]:
    """Return (full_room_frames, subtitle_panels, final_frame) for the room segment."""
    frames = list(segment)
    if not frames:
        return [], [], None
    final_candidate = frames[-1]
    if len(frames) > 1:
        settled = [
            frame for frame in frames
            if _digest_roi_diff(frame, final_candidate, (0, 260, 460, 480), step=2) < 0.15
        ]
        if not settled:
            settled = frames
    else:
        settled = frames
    final = settled[-1]
    empty_base = min(settled, key=_digest_sub_bright)
    objectives_frames: list[dict] = []
    for frame in settled[:-1]:
        if _digest_roi_diff(frame, final, DEFAULT_OBJECTIVES_ROI, step=1) < 0.025:
            continue
        # Keep distinct objective states, not every dialogue redraw of the same
        # objectives panel.
        if any(
            _digest_roi_diff(frame, kept, DEFAULT_OBJECTIVES_ROI, step=1) < 0.025
            for kept in objectives_frames
        ):
            continue
        objectives_frames.append(frame)
    panels: list[dict] = []
    for frame in settled:
        diff_from_empty = _digest_roi_diff(frame, empty_base, DEFAULT_SUBTITLE_ROI, step=1)
        frame_bright = _digest_sub_bright(frame)
        both_bright = frame_bright >= 0.015 and _digest_sub_bright(empty_base) >= 0.015
        if diff_from_empty < 0.004 and not both_bright:
            continue
        if panels:
            previous = panels[-1]
            same_subtitle = _digest_roi_diff(previous, frame, DEFAULT_SUBTITLE_ROI, step=1) < 0.004
            same_portrait = _digest_portrait_diff(previous, frame) < 0.10
            if same_subtitle and same_portrait:
                continue
        panels.append(frame)
    return objectives_frames, panels, final


def _load_digest_manifest(
    manifest_or_dir: dict | str | os.PathLike,
) -> tuple[dict, Path | None, Path | None]:
    if isinstance(manifest_or_dir, dict):
        payload = manifest_or_dir
        source_dir = None
        manifest_path = None
    else:
        path = Path(manifest_or_dir)
        if path.is_dir():
            path = path / "briefing-manifest.json"
        if not path.is_file():
            raise FileNotFoundError(f"briefing manifest not found: {path}")
        payload = json.loads(path.read_text(encoding="utf-8"))
        source_dir = path.parent
        manifest_path = path
    if not isinstance(payload, dict):
        raise ValueError("briefing manifest must be a JSON object")
    keyframes = payload.get("keyframes", [])
    if not isinstance(keyframes, list):
        raise ValueError("briefing manifest keyframes must be a list")
    return payload, source_dir, manifest_path


def _load_digest_frames(payload: dict, source_dir: Path | None) -> list[dict]:
    frames: list[dict] = []
    for fallback_index, entry in enumerate(payload.get("keyframes", []), start=1):
        if not isinstance(entry, dict) or not entry.get("path"):
            continue
        image_path = Path(str(entry["path"]))
        if not image_path.is_absolute() and source_dir is not None:
            image_path = source_dir / image_path
        try:
            png = image_path.read_bytes()
            width, height, rgb = _decode_png_rgb(png)
        except Exception:
            continue
        try:
            index = int(entry.get("index", fallback_index))
        except Exception:
            index = fallback_index
        frames.append({
            "entry": entry,
            "index": index,
            "width": width,
            "height": height,
            "rgb": rgb,
            "path": str(image_path),
        })
    frames.sort(key=lambda frame: frame["index"])
    return frames


def _empty_digest_meta() -> dict:
    return {
        "total_images": 0,
        "full_frames": 0,
        "subtitle_sheets": 0,
        "subtitle_panel_count": 0,
        "skipped_menu_frames": 0,
        "skipped_blank_frames": 0,
        "images": [],
    }


def build_briefing_digest(
    manifest_or_dir: dict | str | os.PathLike,
    *,
    output_dir: Path | str | None = None,
    panels_per_sheet: int = 8,
    max_full_frames: int = 6,
) -> dict:
    """Compose race-agnostic opening slides plus native 1:1 dialogue contact sheets.

    The returned ``meta`` is JSON-safe and ``png_items`` is an ordered list of
    ``(item_meta, png_bytes)`` tuples in exact 0-based ``digest_index`` order.
    Frames of any dimensions are tolerated: out-of-frame ROI regions are padded
    black and thumbnails are contained with their red speaking borders intact.
    """
    payload, source_dir, _manifest_path = _load_digest_manifest(manifest_or_dir)
    try:
        sheet_limit = max(1, int(panels_per_sheet))
    except Exception:
        sheet_limit = 8
    try:
        full_limit = max(0, int(max_full_frames))
    except Exception:
        full_limit = 6
    started_before_click = bool(payload.get("started_before_click", False))
    frames = _load_digest_frames(payload, source_dir)
    meta = _empty_digest_meta()
    if not frames:
        return {"meta": meta, "png_items": []}

    segments, skipped_blank = _segment_digest_frames(frames)
    meta["skipped_blank_frames"] = skipped_blank
    if not segments:
        return {"meta": meta, "png_items": []}

    briefing_index = len(segments) - 1
    for index in range(len(segments) - 1, -1, -1):
        if len(segments[index]) >= 2:
            briefing_index = index
            break
    slides, skipped_menu = _select_digest_slides(
        segments, briefing_index, started_before_click=started_before_click
    )
    meta["skipped_menu_frames"] = skipped_menu

    briefing_segment = segments[briefing_index] if segments else []
    objectives_frames, panels, final = _analyze_digest_briefing(briefing_segment)

    briefing_full: list[tuple[str, dict]] = [("briefing_objectives", frame) for frame in objectives_frames]
    if final is not None:
        briefing_full.append(("briefing_final", final))
    if full_limit <= 0:
        briefing_keep: list[tuple[str, dict]] = []
        slide_keep: list[dict] = []
    else:
        if len(briefing_full) > full_limit:
            briefing_keep = briefing_full[-(full_limit - 1):] if full_limit > 1 else []
            if final is not None and final not in [frame for _kind, frame in briefing_keep]:
                briefing_keep.append(("briefing_final", final))
        else:
            briefing_keep = briefing_full
        slide_budget = max(0, full_limit - len(briefing_keep))
        if slides and slide_budget == 0 and full_limit > 1 and len(briefing_keep) >= full_limit:
            briefing_keep = briefing_keep[-max(0, full_limit - 1):]
            slide_budget = 1
        slide_keep = slides[-slide_budget:] if slide_budget else []

    items: list[dict] = []
    png_items: list[tuple[dict, bytes]] = []
    out_path = Path(output_dir) if output_dir is not None else None
    if out_path is not None:
        out_path.mkdir(parents=True, exist_ok=True)

    def append_image(kind: str, frame_indices: list[int], width: int, height: int, rgb: bytes, stem: str) -> None:
        digest_index = len(items)
        png = encode_rgb_png(width, height, rgb)
        saved_path = None
        if out_path is not None:
            file_path = out_path / f"digest-{digest_index + 1:02d}-{stem}.png"
            file_path.write_bytes(png)
            saved_path = str(file_path)
        item = {
            "digest_index": digest_index,
            "kind": kind,
            "frame_indices": frame_indices,
            "width": width,
            "height": height,
            "path": saved_path,
        }
        items.append(item)
        png_items.append((item, png))

    for frame in slide_keep:
        append_image("slide", [int(frame["index"])], frame["width"], frame["height"], frame["rgb"], "slide")
    for kind, frame in briefing_keep:
        append_image(kind, [int(frame["index"])], frame["width"], frame["height"], frame["rgb"], kind)

    sheet_count = 0
    for start in range(0, len(panels), sheet_limit):
        chunk = panels[start:start + sheet_limit]
        rows = max(1, (len(chunk) + _DIGEST_COLUMNS - 1) // _DIGEST_COLUMNS)
        sheet_width = _DIGEST_TILE_WIDTH * _DIGEST_COLUMNS
        sheet_height = _DIGEST_TILE_HEIGHT * rows
        sheet = bytearray((8, 9, 12)) * (sheet_width * sheet_height)
        for offset, frame in enumerate(chunk):
            tile_width, tile_height, tile = _compose_digest_tile(frame)
            col = offset % _DIGEST_COLUMNS
            row = offset // _DIGEST_COLUMNS
            dst_x = col * tile_width
            dst_y = row * tile_height
            for y in range(tile_height):
                src_off = y * tile_width * 3
                dst_off = ((dst_y + y) * sheet_width + dst_x) * 3
                sheet[dst_off:dst_off + tile_width * 3] = tile[src_off:src_off + tile_width * 3]
        sheet_count += 1
        append_image(
            "sheet",
            [int(frame["index"]) for frame in chunk],
            sheet_width,
            sheet_height,
            bytes(sheet),
            f"sheet-{sheet_count:02d}",
        )

    meta.update({
        "total_images": len(items),
        "full_frames": len(slide_keep) + len(briefing_keep),
        "subtitle_sheets": sheet_count,
        "subtitle_panel_count": len(panels),
        "skipped_menu_frames": skipped_menu,
        "skipped_blank_frames": skipped_blank,
        "images": items,
    })
    return {"meta": meta, "png_items": png_items}


# --- Win32 live helpers (only called explicitly when authorized) ---

class _RECT(C.Structure):
    _fields_ = [("left", W.LONG), ("top", W.LONG), ("right", W.LONG), ("bottom", W.LONG)]


class _POINT(C.Structure):
    _fields_ = [("x", W.LONG), ("y", W.LONG)]


class _BITMAPINFOHEADER(C.Structure):
    _fields_ = [
        ("biSize", W.DWORD), ("biWidth", W.LONG), ("biHeight", W.LONG),
        ("biPlanes", W.WORD), ("biBitCount", W.WORD), ("biCompression", W.DWORD),
        ("biSizeImage", W.DWORD), ("biXPelsPerMeter", W.LONG), ("biYPelsPerMeter", W.LONG),
        ("biClrUsed", W.DWORD), ("biClrImportant", W.DWORD),
    ]


class _MOUSEINPUT(C.Structure):
    _fields_ = [
        ("dx", W.LONG), ("dy", W.LONG), ("mouseData", W.DWORD),
        ("dwFlags", W.DWORD), ("time", W.DWORD), ("dwExtraInfo", C.c_size_t),
    ]


class _KEYBDINPUT(C.Structure):
    _fields_ = [
        ("wVk", W.WORD), ("wScan", W.WORD), ("dwFlags", W.DWORD),
        ("time", W.DWORD), ("dwExtraInfo", C.c_size_t),
    ]


class _INPUT_UNION(C.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT)]


class _INPUT(C.Structure):
    _fields_ = [("type", W.DWORD), ("u", _INPUT_UNION)]


def _win32_geometry(hwnd: int) -> dict:
    user32 = C.WinDLL("user32", use_last_error=True)
    dw = int(user32.GetSystemMetrics(SM_CXSCREEN))
    dh = int(user32.GetSystemMetrics(SM_CYSCREEN))
    vx = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
    vy = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
    vw = int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
    vh = int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
    wr = _RECT()
    cr = _RECT()
    if not user32.GetWindowRect(W.HWND(hwnd), C.byref(wr)):
        raise OSError("GetWindowRect failed")
    if not user32.GetClientRect(W.HWND(hwnd), C.byref(cr)):
        raise OSError("GetClientRect failed")
    origin = _POINT(0, 0)
    if not user32.ClientToScreen(W.HWND(hwnd), C.byref(origin)):
        raise OSError("ClientToScreen failed")
    return {
        "desktop_size": (dw, dh),
        "virtual_rect": (vx, vy, vw, vh),
        "window_rect": (wr.left, wr.top, wr.right, wr.bottom),
        "client_rect": (origin.x, origin.y, origin.x + cr.right, origin.y + cr.bottom),
    }


def _require_foreground_hwnd(target: dict) -> int:
    from game_window_focus import Windows, _identity, _main_window, exact_game_foreground
    pid, _ = _identity(target)
    platform = Windows()
    if not exact_game_foreground(target, platform=platform):
        raise RuntimeError("exact_game_window_not_foreground")
    return int(_main_window(platform, pid))


def capture_game_frame(target: dict, *, width: int = LOGICAL_WIDTH, height: int = LOGICAL_HEIGHT) -> dict:
    """Read-only capture of exact StarCraft 640x480 logical frame without desktop bleed."""
    try:
        hwnd = _require_foreground_hwnd(target)
        geom = _win32_geometry(hwnd)
    except Exception as exc:
        return {"status": "unavailable", "reason": str(exc)}
    user32 = C.WinDLL("user32", use_last_error=True)
    gdi32 = C.WinDLL("gdi32", use_last_error=True)
    dw, dh = geom["desktop_size"]
    client_rect = geom["client_rect"]
    cw, ch = client_rect[2] - client_rect[0], client_rect[3] - client_rect[1]
    desktop_is_logical = (dw, dh) == (width, height)
    src_x, src_y = (0, 0) if desktop_is_logical else (client_rect[0], client_rect[1])
    use_stretch = (not desktop_is_logical and cw > 0 and ch > 0 and (cw, ch) != (width, height))
    hdc_src = user32.GetDC(W.HWND(0))
    if not hdc_src:
        return {"status": "unavailable", "reason": "win32_getdc_failed"}
    hdc_mem = gdi32.CreateCompatibleDC(hdc_src)
    hbmp = gdi32.CreateCompatibleBitmap(hdc_src, width, height)
    old = gdi32.SelectObject(hdc_mem, hbmp) if (hdc_mem and hbmp) else None
    try:
        if not hdc_mem or not hbmp:
            return {"status": "unavailable", "reason": "win32_bitmap_alloc_failed"}
        if use_stretch:
            # A windowed/GPU-scaled client rect is larger or smaller than the
            # 640x480 logical frame. Stretch exactly that client area into the
            # same coordinate space used by click_logical (never desktop bleed).
            gdi32.SetStretchBltMode(hdc_mem, COLORONCOLOR)
            ok = gdi32.StretchBlt(
                hdc_mem, 0, 0, width, height, hdc_src, src_x, src_y, cw, ch, SRCCOPY
            )
        else:
            ok = gdi32.BitBlt(hdc_mem, 0, 0, width, height, hdc_src, src_x, src_y, SRCCOPY)
        if not ok:
            return {"status": "unavailable", "reason": "win32_bitblt_failed"}
        bmi = _BITMAPINFOHEADER()
        bmi.biSize = C.sizeof(_BITMAPINFOHEADER)
        bmi.biWidth = width
        bmi.biHeight = -height  # top-down DIB
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = BI_RGB
        buf = C.create_string_buffer(width * height * 4)
        lines = gdi32.GetDIBits(hdc_mem, hbmp, 0, height, buf, C.byref(bmi), DIB_RGB_COLORS)
        if lines != height:
            return {"status": "unavailable", "reason": "win32_getdibits_failed"}
        rgb = bgra_to_rgb(width, height, buf.raw)
        return {"status": "captured", "width": width, "height": height, "rgb": rgb, "geometry": geom}
    finally:
        if old:
            gdi32.SelectObject(hdc_mem, old)
        if hbmp:
            gdi32.DeleteObject(hbmp)
        if hdc_mem:
            gdi32.DeleteDC(hdc_mem)
        user32.ReleaseDC(W.HWND(0), hdc_src)


def click_logical(target: dict, x: int, y: int, *, button: str = "left", verify_tolerance: int = 1) -> dict:
    """Verify exact foreground game, map 640x480->screen, verify GetCursorPos, then click."""
    if button not in ("left", "right"):
        raise ValueError("button must be 'left' or 'right'")
    hwnd = _require_foreground_hwnd(target)
    geom = _win32_geometry(hwnd)
    mapped = map_logical_to_screen(x, y, **geom)
    user32 = C.WinDLL("user32", use_last_error=True)
    sx, sy = mapped["screen"]["x"], mapped["screen"]["y"]
    if not user32.SetCursorPos(sx, sy):
        return {"status": "failed", "reason": "set_cursor_pos_failed", "mapped": mapped}
    actual = _POINT()
    if not user32.GetCursorPos(C.byref(actual)):
        return {"status": "failed", "reason": "get_cursor_pos_failed", "mapped": mapped}
    if abs(actual.x - sx) > verify_tolerance or abs(actual.y - sy) > verify_tolerance:
        return {
            "status": "rejected",
            "reason": "cursor_verification_mismatch",
            "expected": {"x": sx, "y": sy},
            "actual": {"x": actual.x, "y": actual.y},
            "mapped": mapped,
        }
    down_flag = MOUSEEVENTF_LEFTDOWN if button == "left" else MOUSEEVENTF_RIGHTDOWN
    up_flag = MOUSEEVENTF_LEFTUP if button == "left" else MOUSEEVENTF_RIGHTUP
    events = (_INPUT * 2)()
    events[0].type = INPUT_MOUSE
    events[0].u.mi.dwFlags = down_flag
    events[1].type = INPUT_MOUSE
    events[1].u.mi.dwFlags = up_flag
    sent = user32.SendInput(2, C.byref(events), C.sizeof(_INPUT))
    return {
        "status": "clicked" if sent == 2 else "failed",
        "sent": int(sent),
        "button": button,
        "cursor_verified": {"x": actual.x, "y": actual.y},
        "mapped": mapped,
    }


def _send_scan_key_event(user32, target: dict, scancode: int, *, keyup: bool) -> int:
    """Send one scan-code event, re-verifying the exact game is foreground first."""
    _require_foreground_hwnd(target)
    events = (_INPUT * 1)()
    events[0].type = INPUT_KEYBOARD
    events[0].u.ki.wScan = scancode
    events[0].u.ki.dwFlags = KEYEVENTF_SCANCODE | (KEYEVENTF_KEYUP if keyup else 0)
    return int(user32.SendInput(1, C.byref(events), C.sizeof(_INPUT)))


def _send_shifted_key(user32, target: dict, vk: int, scancode: int) -> dict:
    """Send Shift down -> key down -> key up -> Shift up.

    Every step re-verifies the exact game foreground. Once Shift has gone down,
    its key-up is emitted from ``finally`` even when an inner send raises or
    reports a short count, so a synthetic modifier can never stay stuck.
    """
    shift_scancode = int(user32.MapVirtualKeyW(VK_SHIFT, 0))
    if not shift_scancode:
        return {"status": "rejected", "reason": "unmapped_virtual_key", "vk": VK_SHIFT}
    events_sent = 0
    shift_down = False
    key_down = False
    shift_released = False
    release_error = None
    failure = None
    try:
        if _send_scan_key_event(user32, target, shift_scancode, keyup=False) != 1:
            failure = "shift_down_send_failed"
        else:
            events_sent += 1
            shift_down = True
            if _send_scan_key_event(user32, target, scancode, keyup=False) != 1:
                failure = "key_down_send_failed"
            else:
                events_sent += 1
                key_down = True
                if _send_scan_key_event(user32, target, scancode, keyup=True) != 1:
                    failure = "key_up_send_failed"
                else:
                    events_sent += 1
                    key_down = False
    finally:
        if shift_down:
            # Release the character key too if its matching up never landed.
            if key_down:
                try:
                    if _send_scan_key_event(user32, target, scancode, keyup=True) == 1:
                        events_sent += 1
                        key_down = False
                except Exception as exc:
                    release_error = str(exc)
            # Shift release is attempted even if the character-key release
            # above raised; this is the last-resort stuck-modifier guard.
            try:
                if _send_scan_key_event(user32, target, shift_scancode, keyup=True) == 1:
                    events_sent += 1
                    shift_released = True
            except Exception as exc:
                release_error = (release_error + "; " if release_error else "") + str(exc)
    if failure is None and not (shift_released and not key_down and events_sent == 4):
        failure = "shift_release_failed"
    result = {
        "status": "sent" if failure is None else "failed",
        "sent": events_sent,
        "vk": vk,
        "scancode": scancode,
        "shift": True,
        "shift_vk": VK_SHIFT,
        "shift_scancode": shift_scancode,
    }
    if failure is not None:
        result["reason"] = failure
    if release_error is not None:
        result["release_error"] = release_error
    return result


def _send_plain_key(user32, target: dict, vk: int, scancode: int) -> dict:
    """Send one unshifted scan-code press as a verified down/up pair.

    The matching key-up is emitted from ``finally`` if the down event landed but
    the up event raised or reported a short count, so a synthetic key is never
    left down. Exceptions are propagated after that release attempt; the batch
    caller treats them as an interrupted sequence.
    """
    events_sent = 0
    key_down = False
    release_error = None
    failure = None
    try:
        if _send_scan_key_event(user32, target, scancode, keyup=False) != 1:
            failure = "key_down_send_failed"
        else:
            events_sent += 1
            key_down = True
            if _send_scan_key_event(user32, target, scancode, keyup=True) != 1:
                failure = "key_up_send_failed"
            else:
                events_sent += 1
                key_down = False
    finally:
        if key_down:
            try:
                if _send_scan_key_event(user32, target, scancode, keyup=True) == 1:
                    events_sent += 1
                    key_down = False
            except Exception as exc:
                release_error = str(exc)
    result = {
        "status": "sent" if failure is None else "failed",
        "sent": events_sent,
        "vk": vk,
        "scancode": scancode,
        "shift": False,
    }
    if failure is not None:
        result["reason"] = failure
    if release_error is not None:
        result["release_error"] = release_error
    return result


def send_key_sequence_safe(
    target: dict,
    steps,
    *,
    close_ime: bool = True,
    inter_key_delay_ms: int = 35,
) -> dict:
    """Send a validated batch of physical scan-code keys to foreground StarCraft.

    ``steps`` is a sequence of ``(vk, shift)`` tuples. All steps are validated
    before the target is discovered or any input is sent. The exact game target
    is verified upfront, per-window IME is closed once and restored in
    ``finally``, and window validity plus foreground ownership are re-checked
    before every key. A stop after at least one completed key reports
    ``status='interrupted'`` with ``outcome_unknown=True`` so partial input is
    never replayed blindly; a stop before the first key is ``rejected``.
    """
    if type(close_ime) is not bool:
        raise ValueError("close_ime must be a boolean")
    if type(inter_key_delay_ms) is not int or not (15 <= inter_key_delay_ms <= 250):
        raise ValueError("inter_key_delay_ms must be an integer in 15..250")
    if isinstance(steps, (str, bytes, bytearray)):
        raise ValueError("steps must be a sequence of (vk, shift) tuples")
    try:
        normalized = list(steps)
    except TypeError:
        raise ValueError("steps must be a sequence of (vk, shift) tuples")
    for step in normalized:
        if not isinstance(step, (tuple, list)) or len(step) != 2:
            raise ValueError("each step must be a (vk, shift) tuple")
        vk, shift = step
        if type(vk) is not int or not (1 <= vk <= 254):
            raise ValueError("each step vk must be an integer in 1..254")
        if type(shift) is not bool:
            raise ValueError("each step shift must be a boolean")
    planned_keys = len(normalized)
    if planned_keys == 0:
        return {
            "status": "rejected",
            "reason": "empty_key_sequence",
            "sent_keys": 0,
            "planned_keys": 0,
            "events_sent": 0,
            "outcome_unknown": False,
        }

    hwnd = _require_foreground_hwnd(target)
    user32 = C.WinDLL("user32", use_last_error=True)
    imm32 = C.WinDLL("imm32", use_last_error=True)
    # GetForegroundWindow returns a pointer-sized handle; without an explicit
    # restype ctypes truncates it to int on 64-bit and breaks the exact compare.
    user32.GetForegroundWindow.restype = W.HWND
    ime_hwnd = None
    ime_was_open = False
    ime_closed = False
    ime_restored = False
    sent_keys = 0
    events_sent = 0
    delay_seconds = inter_key_delay_ms / 1000.0
    result: dict = {
        "status": "rejected",
        "sent_keys": 0,
        "planned_keys": planned_keys,
        "events_sent": 0,
        "outcome_unknown": False,
        "inter_key_delay_ms": inter_key_delay_ms,
        "ime_was_open": False,
        "ime_closed": False,
    }

    def foreground_lost() -> bool:
        try:
            if not user32.IsWindow(W.HWND(hwnd)):
                return True
            return int(user32.GetForegroundWindow()) != hwnd
        except Exception:
            return True

    def fail_closed(status: str, reason: str, **extra) -> dict:
        result.update(
            status=status,
            reason=reason,
            sent_keys=sent_keys,
            events_sent=events_sent,
            **extra,
        )
        return result

    try:
        if close_ime:
            ime_hwnd = imm32.ImmGetDefaultIMEWnd(W.HWND(hwnd))
            if ime_hwnd:
                ime_was_open = bool(
                    user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_GETOPENSTATUS, 0)
                )
                if ime_was_open:
                    user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_SETOPENSTATUS, 0)
                    ime_closed = not bool(
                        user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_GETOPENSTATUS, 0)
                    )
        result["ime_was_open"] = ime_was_open
        result["ime_closed"] = ime_closed

        # Resolve every scancode before the first event so an unmapped key can
        # never surface after partial text has already been typed.
        resolved: list[tuple[int, bool, int]] = []
        for vk, shift in normalized:
            scancode = int(user32.MapVirtualKeyW(vk, 0))
            if not scancode:
                return fail_closed("rejected", "unmapped_virtual_key", vk=vk)
            resolved.append((vk, shift, scancode))

        for index, (vk, shift, scancode) in enumerate(resolved):
            if foreground_lost():
                if sent_keys > 0:
                    return fail_closed(
                        "interrupted",
                        "foreground_lost_mid_sequence",
                        outcome_unknown=True,
                    )
                return fail_closed("rejected", "foreground_lost_before_sequence")
            try:
                if shift:
                    step_result = _send_shifted_key(user32, target, vk, scancode)
                else:
                    step_result = _send_plain_key(user32, target, vk, scancode)
            except Exception as exc:
                if sent_keys > 0:
                    # Every per-event send re-verifies the exact foreground, so
                    # an exception after the first completed key means input
                    # may have partially landed. Report interrupted, never a
                    # replayable success.
                    return fail_closed(
                        "interrupted",
                        "foreground_lost_mid_sequence",
                        outcome_unknown=True,
                        error=str(exc),
                    )
                return fail_closed(
                    "rejected",
                    "foreground_lost_before_sequence" if foreground_lost() else "key_send_exception",
                    error=str(exc),
                )
            events_sent += int(step_result.get("sent", 0))
            if step_result.get("status") != "sent":
                if sent_keys > 0 or events_sent > 0:
                    return fail_closed(
                        "interrupted",
                        "foreground_lost_mid_sequence" if foreground_lost() else step_result.get("reason", "key_send_failed"),
                        outcome_unknown=True,
                        vk=vk,
                    )
                return fail_closed(
                    "rejected",
                    "foreground_lost_before_sequence" if foreground_lost() else step_result.get("reason", "key_send_failed"),
                    vk=vk,
                )
            sent_keys += 1
            if index + 1 < planned_keys:
                time.sleep(delay_seconds)

        result.update(status="sent", sent_keys=sent_keys, events_sent=events_sent)
        return result
    finally:
        # Restore the user's IME even if validation, foreground checks or any
        # SendInput raised. This is the only path that mutates per-window IME.
        if ime_was_open and ime_closed and ime_hwnd:
            try:
                user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_SETOPENSTATUS, 1)
                ime_restored = True
            except Exception:
                ime_restored = False
        result["ime_restored"] = ime_restored


def send_key_safe(target: dict, vk: int, *, close_ime: bool = True, shift: bool = False) -> dict:
    """Send a hardware scan-code key press to foreground StarCraft, neutralizing per-window IME.

    With ``shift=True`` the chord is emitted as four separately verified events:
    Shift down, key down, key up, Shift up. The Shift release runs in ``finally``
    so a raising or short inner send cannot leave the synthetic modifier down.
    """
    if type(vk) is not int or not (1 <= vk <= 254):
        raise ValueError("valid Win32 virtual-key code required")
    if type(shift) is not bool:
        raise ValueError("shift must be a boolean")
    hwnd = _require_foreground_hwnd(target)
    user32 = C.WinDLL("user32", use_last_error=True)
    imm32 = C.WinDLL("imm32", use_last_error=True)
    ime_hwnd = None
    ime_was_open = False
    ime_closed = False
    ime_restored = False
    result: dict | None = None
    try:
        if close_ime:
            ime_hwnd = imm32.ImmGetDefaultIMEWnd(W.HWND(hwnd))
            if ime_hwnd:
                ime_was_open = bool(user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_GETOPENSTATUS, 0))
                if ime_was_open:
                    user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_SETOPENSTATUS, 0)
                    ime_closed = not bool(user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_GETOPENSTATUS, 0))
        scancode = int(user32.MapVirtualKeyW(vk, 0))
        if not scancode:
            result = {"status": "rejected", "reason": "unmapped_virtual_key", "vk": vk}
        elif shift:
            result = _send_shifted_key(user32, target, vk, scancode)
            result["ime_was_open"] = ime_was_open
            result["ime_closed"] = ime_closed
        else:
            events = (_INPUT * 2)()
            events[0].type = INPUT_KEYBOARD
            events[0].u.ki.wScan = scancode
            events[0].u.ki.dwFlags = KEYEVENTF_SCANCODE
            events[1].type = INPUT_KEYBOARD
            events[1].u.ki.wScan = scancode
            events[1].u.ki.dwFlags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP
            sent = user32.SendInput(2, C.byref(events), C.sizeof(_INPUT))
            result = {
                "status": "sent" if sent == 2 else "failed",
                "sent": int(sent),
                "vk": vk,
                "scancode": scancode,
                "shift": False,
                "ime_was_open": ime_was_open,
                "ime_closed": ime_closed,
            }
    finally:
        # Restore the user's IME even if key mapping or SendInput raised. This is
        # the only path that mutates per-window IME state on the user's desktop.
        if ime_was_open and ime_closed and ime_hwnd:
            try:
                user32.SendMessageW(W.HWND(ime_hwnd), WM_IME_CONTROL, IMC_SETOPENSTATUS, 1)
                ime_restored = True
            except Exception:
                ime_restored = False
        if result is not None:
            result["ime_restored"] = ime_restored
    return result
