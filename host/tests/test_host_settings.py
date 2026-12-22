import importlib.util
import os
from pathlib import Path, PureWindowsPath
import struct
import sys
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QObject, QProcess, Signal
from PySide6.QtWidgets import QApplication
from api_context import game_executable, native_game_supported
from host_app import HostWindow
from host_settings import save_paths, read_paths, settings_directory, version_matches


class ManagedChild(QObject):
    readyReadStandardOutput = Signal()
    readyReadStandardError = Signal()
    errorOccurred = Signal(object)
    finished = Signal(int, object)

    def setProcessEnvironment(self, value):
        self.environment = value

    def start(self, node, arguments):
        self.launch = node, arguments

    def write(self, data):
        self.last_write = data


def _load_native_module(root, cleanup_values, episode_spec_value=None):
    """Import the helper against a synthetic API without touching this checkout."""
    tools = ModuleType("tools")
    tools.__path__ = []
    cleanup = ModuleType("tools.session_native_cleanup")
    cleanup.validate_original_snapshot = lambda *args, **kwargs: True
    cleanup.module_entry_for_api = lambda *args, **kwargs: None
    cleanup.approved_candidate = lambda candidate: True
    cleanup.V49_SPANS = ()
    cleanup.PING_ABI = ()
    cleanup.ZERO_FIELDS = ()
    for name, value in cleanup_values.items():
        setattr(cleanup, name, value)
    runtime = ModuleType("tools.native_loader_runtime")

    class NativeLoaderRuntimeError(RuntimeError):
        pass

    runtime.NativeLoaderRuntimeError = NativeLoaderRuntimeError
    runtime.prepare_loader_runtime = lambda *args, **kwargs: None
    artifacts = ModuleType("tools.native_episode_artifacts")
    artifacts.episode_spec = lambda *args, **kwargs: episode_spec_value
    artifacts.build_episode_candidate = lambda: (None, None)
    tools.session_native_cleanup = cleanup
    tools.native_loader_runtime = runtime
    tools.native_episode_artifacts = artifacts
    spec = importlib.util.spec_from_file_location(
        "player_session_native_test_" + str(id(root)),
        Path(__file__).resolve().parents[1] / "player_session_native.py")
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {
            "tools": tools,
            "tools.session_native_cleanup": cleanup,
            "tools.native_loader_runtime": runtime,
            "tools.native_episode_artifacts": artifacts}), \
            patch("api_context.install_public_api", return_value=root), \
            patch("api_context.state_root", return_value=root / "state"):
        spec.loader.exec_module(module)
    return module


class HostSettingsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def test_settings_directory_uses_scapi_root(self):
        with TemporaryDirectory(prefix="scapi-local-appdata-") as directory:
            with patch.dict(os.environ, {"LOCALAPPDATA": directory}):
                settings = settings_directory()
            self.assertEqual(settings, Path(directory) / "SCAPI")
            self.assertEqual(settings.name, "SCAPI")

    def test_version_notice_is_independent_of_host_start_and_stop(self):
        with TemporaryDirectory(prefix="scapi-public-host-") as directory:
            root = Path(directory).resolve()
            exe = root / "StarCraft.exe"
            exe.write_bytes(b"Unknown version")
            paths = root / "host-paths.json"
            save_paths(paths, "", exe)
            self.assertEqual(read_paths(paths), ("", str(exe)))
            identity = root / "host.json"
            identity.write_text("{}", encoding="utf-8")
            with patch("host_app.load_language", return_value="zh-Hans"):
                window = HostWindow(node="test-node", host_config=identity, autostart=False,
                                    paths_config=paths, process_factory=ManagedChild)
            self.assertEqual(window.version_label.text(), "无法自动确认版本")
            self.assertFalse(hasattr(window, "cu_backend_combo"))
            window.api_path.setText(str(root))
            with patch.object(window, "preferred_python", return_value=sys.executable):
                window.start_host()
            self.assertEqual(window.process.launch[1][1:],
                             ["--managed", "--config", str(identity), "--paths", str(paths)])
            self.assertEqual(window.process.environment.value("SCAPI_PYTHON"), sys.executable)
            self.assertFalse(window.game_pick.isEnabled())
            window.stop_host()
            self.assertEqual(window.process.last_write, b'{"op":"shutdown"}\n')
            window.process.finished.emit(0, QProcess.ExitStatus.NormalExit)
            self.assertTrue(window.game_pick.isEnabled())
            window.close()

    def test_known_version_requires_x86_pe_and_known_resource_version(self):
        with TemporaryDirectory(prefix="scapi-public-host-pe-") as directory:
            path = Path(directory) / "StarCraft.exe"
            data = bytearray(512)
            data[:2] = b"MZ"
            struct.pack_into("<I", data, 0x3C, 0x80)
            data[0x80:0x84] = b"PE\0\0"
            struct.pack_into("<H", data, 0x84, 0x14C)
            struct.pack_into("<H", data, 0x94, 0xE0)
            struct.pack_into("<H", data, 0x98, 0x10B)
            struct.pack_into("<I", data, 0xB4, 0x400000)
            path.write_bytes(data)
            with patch("host_settings._file_versions", return_value=((1, 12, 0, 0), (1, 0, 5, 1))):
                self.assertTrue(version_matches(path))
            with patch("host_settings._file_versions", return_value=((1, 16, 1, 0),)):
                self.assertFalse(version_matches(path))
            path.write_bytes(b"not PE")
            with patch("host_settings._file_versions", Mock(return_value=((1, 0, 5, 0),))) as query:
                self.assertFalse(version_matches(path))
                query.assert_not_called()

    def test_legacy_api_missing_inspector_keeps_exact_path_guard(self):
        original_import = __import__

        def run(executable, missing_module):
            def import_api(name, *args, **kwargs):
                if name == "scapi.game_install":
                    raise ModuleNotFoundError(name=missing_module)
                return original_import(name, *args, **kwargs)

            native_game_supported.cache_clear()
            with patch("api_context.install_public_api"), \
                    patch("api_context.game_executable", return_value=PureWindowsPath(executable)), \
                    patch("builtins.__import__", side_effect=import_api):
                return native_game_supported()

        self.addCleanup(native_game_supported.cache_clear)
        self.assertTrue(run("D:/Starcraft/StarCraft.exe", "scapi.game_install"))
        self.assertFalse(run("D:/moved/StarCraft.exe", "scapi.game_install"))
        with self.assertRaises(ModuleNotFoundError) as error:
            run("D:/Starcraft/StarCraft.exe", "unrelated_dependency")
        self.assertEqual(error.exception.name, "unrelated_dependency")

    def test_game_executable_rejects_unc_and_max_path(self):
        for value in (r"\\server\share\StarCraft.exe",
                      "D:/Games/stream:name/StarCraft.exe",
                      "D:/Games/" + "x" * 250 + "/StarCraft.exe"):
            with self.subTest(value=value):
                with patch.dict(os.environ, {"SCAPI_GAME_EXE": value}):
                    with self.assertRaisesRegex(ValueError, "game_executable_invalid"):
                        game_executable()
        selected = r"D:\Games\星际 争霸\StarCraft.exe"
        with patch.dict(os.environ, {"SCAPI_GAME_EXE": selected}):
            self.assertEqual(game_executable(), Path(selected))
        with patch.dict(os.environ, {"SCAPI_GAME_EXE": r"Games\StarCraft.exe"}):
            with self.assertRaises(ValueError):
                game_executable()

    def test_new_api_selected_path_is_supported_and_version_is_advisory(self):
        calls = []
        package = ModuleType("scapi")
        package.__path__ = []
        installer = ModuleType("scapi.game_install")
        installer.NATIVE_LOADER_SUPPORTS_SELECTED_PATH = True

        def inspect(executable):
            calls.append(str(executable))
            return SimpleNamespace(version_matches=False, native_loader_path_matches=False)

        installer.inspect_game_install = inspect
        package.game_install = installer
        relocated = PureWindowsPath(r"D:/Games/星际 争霸/StarCraft.exe")
        self.addCleanup(native_game_supported.cache_clear)
        native_game_supported.cache_clear()
        with patch.dict(sys.modules, {"scapi": package, "scapi.game_install": installer}), \
                patch("api_context.install_public_api"), \
                patch("api_context.game_executable", return_value=relocated):
            self.assertTrue(native_game_supported())
        self.assertEqual(calls, [str(relocated)])

    def test_legacy_inspector_without_capability_keeps_relocated_guard(self):
        package = ModuleType("scapi")
        package.__path__ = []
        installer = ModuleType("scapi.game_install")
        installer.inspect_game_install = lambda executable: SimpleNamespace(
            version_matches=False, native_loader_path_matches=True)
        package.game_install = installer
        self.addCleanup(native_game_supported.cache_clear)
        with patch.dict(sys.modules, {"scapi": package, "scapi.game_install": installer}), \
                patch("api_context.install_public_api"):
            native_game_supported.cache_clear()
            with patch("api_context.game_executable",
                       return_value=PureWindowsPath(r"D:/Games/StarCraft.exe")):
                self.assertFalse(native_game_supported())
            native_game_supported.cache_clear()
            with patch("api_context.game_executable",
                       return_value=PureWindowsPath("D:/Starcraft/StarCraft.exe")):
                self.assertTrue(native_game_supported())

    def test_v69_loader_arguments_follow_the_candidate_version(self):
        game = r"D:\Games\星际 争霸\StarCraft.exe"
        with TemporaryDirectory(prefix="scapi-native-v69-") as directory:
            root = Path(directory).resolve()
            stage = root / "build" / "stage5"
            versions = {69: "selected_path", 68: "selected_path", 67: "selected_path", 66: "selected_path", 65: "selected_path", 64: "selected_path", 63: "selected_path", 62: "selected_path",
                        61: "gas_depletion", 60: "offscreen_alerts", 49: "minimap_ping"}
            values = {}
            for version, suffix in versions.items():
                prefix = "" if version == 69 else f"PRIOR_V{version}_"
                values[prefix + "CANDIDATE"] = str(stage / f"scapi_stage5_v{version}_{suffix}.dll")
                values[prefix + "NEXT_CANDIDATE"] = str(stage / f"scapi_stage5_v{version}_next_episode.dll")
            module = _load_native_module(root, values)
            self.assertEqual(module.LOADER, stage / "stage5_loader_v69_selected_path.exe")
            self.assertEqual(module.NEXT_LOADER, stage / "stage5_loader_v69_next_episode.exe")
            token = "a" * 32
            episode = stage / "episodes" / token
            old_apis = {v: _load_native_module(root, {
                field: values[f"PRIOR_V{v}_" + field] for field in ("CANDIDATE", "NEXT_CANDIDATE")
            }) for v in (67, 68)}
            for version, suffix in versions.items():
                extra = [game] if version >= 62 else []
                for name in (suffix, "next_episode"):
                    with self.subTest(version=version, name=name):
                        path = stage / f"scapi_stage5_v{version}_{name}.dll"
                        loader = stage / f"stage5_loader_v{version}_{name}.exe"
                        self.assertEqual(module.loader_arguments(42, path, game=game),
                                         [str(loader), "42", str(path), *extra])
                        if version in old_apis:
                            self.assertEqual(old_apis[version].loader_arguments(42, path, game=game),
                                             [str(loader), "42", str(path), game])
                with self.subTest(version=version, name="episode"):
                    path = episode / f"scapi_stage5_v{version}_episode_{token}.dll"
                    loader = episode / f"stage5_loader_v{version}_episode_{token}.exe"
                    dynamic = _load_native_module(root, values, (str(path), loader))
                    self.assertEqual(dynamic.loader_arguments(42, path, game=game),
                                     [str(loader), "42", str(path), *extra])
            path = episode / f"scapi_{token}.dll"
            loader = episode / f"scapi_{token}.exe"
            compact = _load_native_module(root, values, (str(path), loader))
            self.assertEqual(compact.loader_arguments(42, path, game=game),
                             [str(loader), "42", str(path), game])
            with self.assertRaisesRegex(ValueError, "game_executable_invalid"):
                module.loader_arguments(42, game=r"D:\Other.exe")
            for dll_version, loader_version in ((70, 70), (69, 68), (68, 69), (68, 67), (67, 68), (67, 66), (66, 67), (66, 65), (65, 64), (64, 61)):
                with self.subTest(dll_version=dll_version, loader_version=loader_version):
                    path = episode / f"scapi_stage5_v{dll_version}_episode_{token}.dll"
                    loader = episode / f"stage5_loader_v{loader_version}_episode_{token}.exe"
                    mismatch = _load_native_module(root, values, (str(path), loader))
                    with self.assertRaisesRegex(ValueError, "unsupported native candidate"):
                        mismatch.loader_arguments(42, path, game=game)

    def test_unknown_and_mismatched_fixed_candidates_do_not_fall_back_to_v61(self):
        with TemporaryDirectory(prefix="scapi-native-mismatch-") as directory:
            root = Path(directory).resolve()
            stage = root / "build" / "stage5"
            values = {"CANDIDATE": str(stage / "scapi_stage5_v64_selected_path.dll"),
                      "NEXT_CANDIDATE": str(stage / "scapi_stage5_v64_next_episode.dll")}
            for field, filename in (
                    ("CANDIDATE", "scapi_stage5_v70_selected_path.dll"),
                    ("CANDIDATE", "scapi_stage5_v69_selected_path.dll"),
                    ("CANDIDATE", "scapi_stage5_v68_selected_path.dll"),
                    ("CANDIDATE", "scapi_stage5_v67_selected_path.dll"),
                    ("CANDIDATE", "scapi_stage5_v66_selected_path.dll"),
                    ("CANDIDATE", "scapi_stage5_v64_other.dll"),
                    ("NEXT_CANDIDATE", "scapi_stage5_v63_next_episode.dll"),
                    ("PRIOR_V63_CANDIDATE", "scapi_stage5_v66_selected_path.dll")):
                with self.subTest(field=field, filename=filename):
                    with self.assertRaisesRegex(ValueError, "unsupported native candidate"):
                        _load_native_module(root, {**values, field: str(stage / filename)})

    def test_v63_fixed_and_episode_loaders_keep_selected_path_and_v62_compatibility(self):
        game = r"D:\Games\星际 争霸\StarCraft.exe"
        with TemporaryDirectory(prefix="scapi-native-v63-") as directory:
            root = Path(directory).resolve()
            stage = root / "build" / "stage5"
            episode = stage / "episodes" / ("a" * 32)
            dll = str(episode / ("scapi_stage5_v63_episode_" + "a" * 32 + ".dll"))
            loader = episode / ("stage5_loader_v63_episode_" + "a" * 32 + ".exe")
            module = _load_native_module(root, {
                "CANDIDATE": str(stage / "scapi_stage5_v63_selected_path.dll"),
                "NEXT_CANDIDATE": str(stage / "scapi_stage5_v63_next_episode.dll"),
                "PRIOR_V62_CANDIDATE": str(stage / "scapi_stage5_v62_selected_path.dll"),
                "PRIOR_V62_NEXT_CANDIDATE": str(stage / "scapi_stage5_v62_next_episode.dll"),
                "PRIOR_V61_CANDIDATE": str(stage / "scapi_stage5_v61_gas_depletion.dll"),
            }, episode_spec_value=(dll, loader))
            for version in ("v63", "v62"):
                for suffix in ("selected_path", "next_episode"):
                    path = stage / f"scapi_stage5_{version}_{suffix}.dll"
                    expected = stage / f"stage5_loader_{version}_{suffix}.exe"
                    self.assertEqual(module.loader_arguments(42, str(path), game=game),
                                     [str(expected), "42", str(PureWindowsPath(path)), game])
            self.assertEqual(module.loader_arguments(42, dll, game=game),
                             [str(loader), "42", str(PureWindowsPath(dll)), game])
            self.assertEqual(len(module.loader_arguments(42, module.PRIOR_V61_CANDIDATE, game=game)), 3)
            with self.assertRaisesRegex(ValueError, "game_executable_invalid"):
                module.loader_arguments(42, module.CANDIDATE, game=r"D:\Other.exe")

    def test_loader_arguments_v62_four_and_legacy_v61_three(self):
        game = r"D:/Games/星际 争霸/StarCraft.exe"
        expected_game = r"D:\Games\星际 争霸\StarCraft.exe"
        with TemporaryDirectory(prefix="scapi-native-args-") as directory:
            root = Path(directory).resolve()
            module = _load_native_module(root, {
                "CANDIDATE": "D:/api/build/stage5/scapi_stage5_v62_selected_path.dll",
                "NEXT_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v62_next_episode.dll",
                "PRIOR_V61_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_gas_depletion.dll",
                "PRIOR_V61_NEXT_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_next_episode.dll",
            })
            self.assertEqual(module.LOADER, module.V62_LOADER)
            self.assertEqual(module.NEXT_LOADER, module.V62_NEXT_LOADER)
            self.assertEqual(module.candidate_spec(module.NEXT_CANDIDATE),
                             (module.NEXT_CANDIDATE, module.V62_NEXT_LOADER))
            selected = module.loader_arguments(123, module.CANDIDATE, game=game)
            self.assertEqual(selected, [
                str(module.V62_LOADER), "123",
                str(PureWindowsPath(module.CANDIDATE)), expected_game])
            prior = module.loader_arguments(123, module.PRIOR_V61_CANDIDATE, game=game)
            self.assertEqual(prior, [
                str(module.V61_LOADER), "123",
                str(PureWindowsPath(module.PRIOR_V61_CANDIDATE))])
            self.assertEqual(len(module.loader_arguments(
                123, module.NEXT_CANDIDATE, game=game)), 4)
            with patch.object(module, "game_executable",
                              return_value=PureWindowsPath(game)):
                self.assertEqual(module.loader_arguments(7, module.CANDIDATE)[3],
                                 expected_game)
            for invalid in (r"\\server\share\StarCraft.exe",
                            r"D:\Games\stream:name\StarCraft.exe",
                            r"D:\Games\NotStarCraft.exe",
                            "D:/Games/" + "x" * 250 + "/StarCraft.exe"):
                with self.subTest(invalid=invalid):
                    with self.assertRaisesRegex(ValueError, "game_executable_invalid"):
                        module.loader_arguments(1, module.CANDIDATE, game=invalid)

    def test_new_api_episode_loader_also_gets_four_arguments(self):
        game = r"D:/Games/星际 争霸/StarCraft.exe"
        expected_game = r"D:\Games\星际 争霸\StarCraft.exe"
        with TemporaryDirectory(prefix="scapi-native-episode-") as directory:
            root = Path(directory).resolve()
            candidate = "D:/api/build/stage5/episodes/token/scapi_stage5_v62_episode_token.dll"
            loader = root / "build/stage5/episodes/token/stage5_loader_v62_episode_token.exe"
            module = _load_native_module(root, {
                "CANDIDATE": "D:/api/build/stage5/scapi_stage5_v62_selected_path.dll",
                "NEXT_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v62_next_episode.dll",
                "PRIOR_V61_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_gas_depletion.dll",
            }, episode_spec_value=(candidate, loader))
            self.assertEqual(module.loader_arguments(
                9, candidate, game=game), [
                str(loader), "9", str(PureWindowsPath(candidate)), expected_game])

    def test_old_v61_api_loader_keeps_three_argument_abi(self):
        with TemporaryDirectory(prefix="scapi-native-v61-") as directory:
            root = Path(directory).resolve()
            module = _load_native_module(root, {
                "CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_gas_depletion.dll",
                "NEXT_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_next_episode.dll",
            })
            self.assertEqual(module.LOADER, module.V61_LOADER)
            self.assertEqual(module.candidate_spec(module.NEXT_CANDIDATE),
                             (module.NEXT_CANDIDATE, module.V61_NEXT_LOADER))
            arguments = module.loader_arguments(55, module.CANDIDATE)
            self.assertEqual(arguments, [
                str(module.V61_LOADER), "55",
                str(PureWindowsPath(module.CANDIDATE))])
            self.assertEqual(len(module.loader_arguments(
                55, module.CANDIDATE, game=r"D:/Games/StarCraft.exe")), 3)
            episode_candidate = "D:/api/build/stage5/episodes/token/scapi_stage5_v61_episode_token.dll"
            episode_loader = root / "build/stage5/episodes/token/stage5_loader_v61_episode_token.exe"
            dynamic = _load_native_module(root, {
                "CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_gas_depletion.dll",
                "NEXT_CANDIDATE": "D:/api/build/stage5/scapi_stage5_v61_next_episode.dll",
            }, episode_spec_value=(episode_candidate, episode_loader))
            self.assertEqual(len(dynamic.loader_arguments(55, episode_candidate)), 3)


if __name__ == "__main__":
    unittest.main()
