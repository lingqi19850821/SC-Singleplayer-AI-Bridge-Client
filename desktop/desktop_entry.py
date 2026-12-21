"""Public Windows Desktop entry with graphical pairing and connection reuse."""
from __future__ import annotations

import argparse
import ctypes
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

REQUIRED_NODE_MAJOR = 24


class StartupError(ValueError):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise StartupError(message)


def bundled_client_dir():
    from preferences import resource_root
    return resource_root() / "shared"


def run_voice_worker(name):
    if name == "desktop":
        from voice_desktop.whisper_desktop_worker import main as worker_main
    elif name == "cpp":
        from voice_desktop.whisper_cpp_native_worker import main as worker_main
    else:
        raise StartupError(f"不支持的语音工作进程：{name}")
    return worker_main()


def default_remote_config(environ=None):
    environ = os.environ if environ is None else environ
    local = environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(local) / "SCAPI" / "desktop-identity" / "connection.json"


def node_major_version(candidate):
    """Return the executable's major version, or None when it cannot be probed."""
    try:
        completed = subprocess.run(
            [str(candidate), "--version"], capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=10, check=False,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.fullmatch(r"\s*v(\d+)\..*", completed.stdout or "", re.DOTALL) if not completed.returncode else None
    return int(match.group(1)) if match else None


def installed_node_candidates():
    seen = set()
    for name in ("ProgramW6432", "ProgramFiles", "LOCALAPPDATA"):
        value = os.environ.get(name)
        if not value:
            continue
        base = Path(value)
        if name == "LOCALAPPDATA":
            base = base / "Programs"
        candidate = base / "nodejs" / "node.exe"
        if candidate not in seen:
            seen.add(candidate)
            yield candidate


def resolve_node(explicit=""):
    if explicit:
        candidate = explicit if Path(explicit).is_file() else shutil.which(explicit)
        if not candidate:
            raise StartupError(f"Node.js executable not found: {explicit}")
        major = node_major_version(candidate)
        if major != REQUIRED_NODE_MAJOR:
            reported = f"v{major}" if major is not None else "unreadable version"
            raise StartupError(f"Node.js {REQUIRED_NODE_MAJOR} required. {candidate}: {reported}")
        return str(candidate)
    if getattr(sys, "frozen", False):
        bundled = Path(sys._MEIPASS) / "runtime" / "node.exe"
        if bundled.is_file():
            return str(bundled)
        raise StartupError("运行文件不完整，请重新解压台式端。")
    # Consult PATH only if a standard installation could not provide Node 24.
    for candidate in installed_node_candidates():
        if candidate.is_file() and node_major_version(candidate) == REQUIRED_NODE_MAJOR:
            return str(candidate)
    path_node = shutil.which("node")
    if path_node and node_major_version(path_node) == REQUIRED_NODE_MAJOR:
        return str(path_node)
    raise StartupError(f"Node.js {REQUIRED_NODE_MAJOR} not found. Install it or pass --node with the path to node.exe.")


def startup_options(argv=None):
    parser = _Parser(description=__doc__)
    parser.add_argument("--node", default="")
    parser.add_argument("--remote-config", default="")
    parser.add_argument("--voice-config", default="")
    parser.add_argument("--setup", action="store_true")
    options = parser.parse_args(argv)
    if options.remote_config:
        config = Path(options.remote_config)
        if (not config.is_absolute() or not config.is_file() or
                options.setup and config.name.lower() != "connection.json"):
            raise StartupError("--remote-config must point to an existing absolute connection.json path.")
    return options


def identity_candidates(config=""):
    if config:
        return [Path(config).parent]
    return [default_remote_config().parent]


def identity_status(runner):
    from PySide6.QtCore import QEventLoop
    result = {}
    failures = []
    loop = QEventLoop()

    def completed(_operation, status):
        result.update(status)
        loop.quit()

    def failed(message):
        failures.append(message)
        loop.quit()

    runner.completed.connect(completed)
    runner.failed.connect(failed)
    try:
        runner.request("status")
        if runner.busy:
            loop.exec()
    finally:
        runner.completed.disconnect(completed)
        runner.failed.disconnect(failed)
    return result, failures


def select_connection(node, config="", *, setup=False, parent=None):
    from desktop_setup import DesktopSetupDialog, IdentityRunner
    from PySide6.QtWidgets import QDialog
    # Also preserve the documented explicit config of any filename. The
    # remote transport validates it before dialing; the GUI writes only its
    # standard connection.json using the local identity service.
    if config and not setup and Path(config).name.lower() != "connection.json":
        return config
    script = bundled_client_dir() / "desktop_identity.mjs"
    if not script.is_file():
        raise StartupError("运行文件不完整，请重新解压台式端。")
    directories = identity_candidates(config)
    existing = [directory for directory in directories if directory.exists()]
    fallback = None
    for directory in existing or directories[:1]:
        runner = IdentityRunner(node, script, directory, parent)
        status, failures = identity_status(runner)
        candidate = status.get("connection_config_path")
        if status.get("config_valid") is True and isinstance(candidate, str) and Path(candidate).is_absolute():
            if fallback is not None:
                fallback[0].deleteLater()
            if not setup:
                runner.deleteLater()
                return candidate
            fallback = (runner, status, failures)
            break
        if fallback is None or (status.get("identity_ready") and not fallback[1].get("identity_ready")):
            if fallback is not None:
                fallback[0].deleteLater()
            fallback = (runner, status, failures)
        else:
            runner.deleteLater()

    runner, status, failures = fallback
    dialog = DesktopSetupDialog(runner, status, parent)
    if failures:
        dialog.failed(failures[-1])
    try:
        return dialog.connection_config_path if dialog.exec() == QDialog.DialogCode.Accepted else ""
    finally:
        dialog.deleteLater()
        runner.deleteLater()


def show_startup_error(message):
    """Keep startup failures visible even with pythonw or a missing Qt install."""
    title = "SCAPI Desktop could not start"
    try:
        from ui_text import localize, translate
        title, message = translate("SCAPI 台式机启动失败"), localize(str(message))
    except ImportError:
        pass
    try:
        from PySide6.QtWidgets import QApplication, QMessageBox
        application = QApplication.instance() or QApplication(sys.argv[:1])
        QMessageBox.critical(None, title, str(message))
        # Keep the QApplication alive through the modal dialog above.
        del application
    except Exception:
        if os.name == "nt":
            ctypes.windll.user32.MessageBoxW(None, str(message), title, 0x10)
        else:
            print(f"{title}: {message}", file=sys.stderr)


def run_offline_smoke(report_path):
    """Offline executable verification: render GUI and verify bundled assets without connecting."""
    import json
    from desktop_setup import DesktopSetupDialog
    from PySide6.QtCore import QObject, Signal
    destination = Path(report_path)
    if not destination.is_absolute():
        raise StartupError("--smoke-test 需要绝对路径。")
    import app
    resources = bundled_client_dir()
    node = resolve_node()
    fake_config = str(destination.parent / "offline-smoke-connection.json")
    options = app.parse_args(["--remote-config", fake_config, "--node", node])
    application = app.QApplication.instance() or app.QApplication(sys.argv[:1])
    app.configure_application(application)
    options.preferences_path = str(destination.parent / "offline-smoke-preferences.json")
    options.voice_config = str(destination.parent / "offline-smoke-voice.json")
    window = app.MainWindow(options)
    class OfflineIdentityRunner(QObject):
        completed = Signal(str, dict)
        failed = Signal(str)
        busy = False

    setup = DesktopSetupDialog(OfflineIdentityRunner())
    setup.show()
    window.show()
    application.processEvents()
    checks = {
        "node_exists": Path(node).is_file(),
        "remote_frontend_exists": (resources / "remote_frontend.mjs").is_file(),
        "secure_transport_exists": (resources / "secure_transport.mjs").is_file(),
        "pairing_helper_exists": (resources / "desktop_identity.mjs").is_file(),
        "identity_generator_exists": (resources / "create-identity.ps1").is_file(),
        "settings_button_exists": hasattr(window, "settings_button"),
        "pairing_window_visible": setup.isVisible(),
        "six_player_tabs": window.tabs.count() == 6,
        "script_library_tab": (window.tabs.indexOf(window.script_library) == 5
                               and window.script_library.roles.count() == 3
                               and window.script_library.source.isReadOnly()),
        "voice_worker_exists": (Path(sys.executable).with_name("SCAPI Voice Worker.exe").is_file()
                                if getattr(sys, "frozen", False) else True),
        "window_visible": window.isVisible(),
        "remote_mode": bool(window.remote_mode),
        "backend_idle": not window.backend.is_running(),
        "has_isolated_scope_checkbox": hasattr(window, "isolated_scope_checkbox"),
        "has_start_mission_button": hasattr(window, "start_mission_button"),
        "has_next_mission_button": hasattr(window, "next_mission_button"),
    }
    report = {"ok": all(checks.values()), "checks": checks, "frozen": bool(getattr(sys, "frozen", False)),
              "node": node, "resources": str(resources)}
    destination.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    setup.close()
    window.close()
    application.processEvents()
    return 0 if report["ok"] else 1


def main(argv=None):
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if len(raw_argv) == 2 and raw_argv[0] == "--voice-worker":
        return run_voice_worker(raw_argv[1])
    if len(raw_argv) == 2 and raw_argv[0] == "--smoke-test":
        try:
            return run_offline_smoke(raw_argv[1])
        except Exception as error:
            show_startup_error(str(error))
            return 2
    try:
        raw_options = startup_options(raw_argv)
        import app
        from preferences import load_preferences, preferences_path
        from ui_text import set_language
        application = app.QApplication.instance() or app.QApplication(sys.argv[:1])
        application.setApplicationName("SCAPI Desktop")
        app.configure_application(application)
        set_language(load_preferences(preferences_path()).language)
        node = resolve_node(raw_options.node)
        config = select_connection(node, raw_options.remote_config, setup=raw_options.setup)
        if raw_options.setup or not config:
            return 0
        options = app.parse_args(["--node", node, "--remote-config", config, "--voice-config", raw_options.voice_config])
        window = app.MainWindow(options)
        if Path(config).name.lower() == "connection.json":
            window.connection_settings = lambda: select_connection(
                node, window.options.remote_config, setup=True, parent=window)
        window.show()
        # Connect the paired frontend. Login, role creation and game control
        # still require explicit player actions.
        from PySide6.QtCore import QTimer
        QTimer.singleShot(0, window.initialize)
        return application.exec()
    except Exception as error:
        show_startup_error(str(error))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
