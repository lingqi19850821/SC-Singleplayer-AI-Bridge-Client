"""Host minimap reference tests against the public API supplied by SCAPI_API_ROOT."""

import base64
from copy import deepcopy
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from player_session import PlayerSession
from scapi.png import encode_rgb_png


class HostPlayerSlotMinimapTests(unittest.TestCase):
    def test_palette_checked_after_capture_and_mismatch_preserves_legal_raster(self):
        target = {"pid": 11, "process_creation": 12, "epoch": 13, "path": r"D:\Starcraft\starcraft.exe"}
        rgb = [80, 100, 240]
        frame = bytearray(640 * 480 * 3)
        frame[(350 * 640 + 21) * 3:(350 * 640 + 22) * 3] = bytes(rgb)
        stable = {"status": "available", "map_image": {"left": 20, "top": 350, "width": 4, "height": 4},
                  "player_colors": {"status": "observed",
                    "slots": [{"player_slot": slot, "minimap_rgb": rgb if slot == 4 else [0, 0, 0]}
                              for slot in range(1, 13)],
                    "display_rules": {"resources": "Resources use their fixed displayed color."},
                    "display_overrides": {"own_units": [0, 255, 0], "resources": [0, 255, 255],
                                          "camera_outline": [255, 255, 255]}}}
        different = deepcopy(stable)
        different["player_colors"]["slots"][3]["minimap_rgb"] = [40, 100, 230]
        without_palette = {"status": "available", "map_image": stable["map_image"]}
        changed = {"status": "unavailable", "reason": "player_colors_changed_during_capture"}
        for before, after, expected in ((stable, stable, stable["player_colors"]),
                                        (stable, different, changed), (without_palette, without_palette, None)):
            with self.subTest(before=before, after=after):
                order = []

                def minimap_geometry():
                    order.append("palette")
                    return before if len(order) == 1 else after

                def capture(value):
                    self.assertEqual(value, target)
                    order.append("capture")
                    return {"status": "captured", "width": 640, "height": 480, "rgb": frame}

                host = PlayerSession.__new__(PlayerSession)
                host.runtime = SimpleNamespace(api=SimpleNamespace(minimap_geometry=minimap_geometry))
                host._minimap_binding = Mock(return_value=target)
                host._minimap_viewport = Mock(return_value=None)
                host._appearance_store = Mock()
                host._private = Mock()
                with patch("player_session.capture_game_frame", side_effect=capture):
                    display = host.reference_read({"source": "minimap"})
                self.assertEqual(display["status"], "observed")
                self.assertEqual(display.get("player_colors"), expected)
                self.assertEqual(display["markers"], [{"pixel": {"x": 21, "y": 350}, "rgb": rgb,
                    "appearance": "contrast_region", "pixel_bounds": {"left": 21, "top": 350,
                    "right": 22, "bottom": 351}, "world_bounds": None, "pixel_count": 1,
                    "surrounding_pixels": 11, "surrounding_dark_pixels": 11}])
                self.assertEqual(base64.b64decode(display["raster"]["data"]),
                                 encode_rgb_png(4, 4, bytes(3) + bytes(rgb) + bytes(42)))
                self.assertEqual(order, ["palette", "capture"] +
                                 (["palette"] if "player_colors" in before else []))

    def test_remembered_buildings_and_viewport_fog_are_separate_from_marks(self):
        target = {"pid": 11, "process_creation": 12, "epoch": 13, "path": r"D:\Starcraft\starcraft.exe"}
        frame = bytearray(640 * 480 * 3)
        frame[(350 * 640 + 21) * 3:(350 * 640 + 22) * 3] = bytes((80, 100, 240))
        geometry = {"status": "available", "map_image": {"left": 20, "top": 350, "width": 4, "height": 4},
                    "world_pixels": {"width_px": 128, "height_px": 128}}
        remembered = [{"record_token": f"seen-{i}", "appearance_token": "type-1", "name": "Barracks",
                       "last_seen_position": {"x": 40 + i, "y": 8}, "last_seen_tick_ms": 33,
                       "private": "unused"} for i in range(9)]
        remembered.append({**remembered[0], "last_seen_position": {"x": 64, "y": 8}})
        history = {"status": "observed", "buildings": remembered, "next_cursor": "more"}
        viewport = {"camera": {"x": 0, "y": 0, "width": 64, "height": 32},
                    "terrain_cells": [{"x": 32, "y": 0, "explored": True, "currently_visible": False}],
                    "remembered_buildings": remembered, "confirm_current": lambda: True}
        host = PlayerSession.__new__(PlayerSession)
        host.runtime = SimpleNamespace(api=SimpleNamespace(minimap_geometry=lambda: geometry,
                                       remembered_buildings=Mock(return_value=history)))
        host._minimap_binding = Mock(return_value=target)
        host._minimap_viewport = Mock(return_value=viewport)
        host._appearance_store = Mock()
        host._private = Mock()
        with patch("player_session.capture_game_frame", return_value={"status": "captured",
                   "width": 640, "height": 480, "rgb": frame}):
            display = host.reference_read({"source": "minimap"})
        self.assertEqual(display["status"], "observed")
        mark = display["markers"][0]
        self.assertEqual(set(mark), {"pixel", "rgb", "appearance", "pixel_bounds", "world_bounds",
                                    "pixel_count", "surrounding_pixels", "surrounding_dark_pixels"})
        self.assertEqual(display["last_seen_buildings"], [{"pixel": {"x": 21, "y": 350},
                         "world_bounds": {"left": 32, "top": 0, "right": 64, "bottom": 32}, "more": True,
                         "buildings": [{k: v for k, v in row.items() if k != "private"} for row in remembered[:8]]}])
        self.assertTrue(display["building_history_partial"])
        self.assertEqual(display["viewport_appearance"]["status"], "observed")
        self.assertEqual(display["viewport_appearance"]["raster"]["width"], 64)
        candidates = display["viewport_appearance"]["candidates"]
        self.assertEqual(len(candidates), 9)
        self.assertEqual(candidates[0]["terrain_observation"], "explored_fog")
        self.assertEqual(candidates[0]["world_position"], remembered[0]["last_seen_position"])
        self.assertEqual(candidates[0]["position_source"], "last_seen_building")
