"""Exercise staging, profile defaults and archive checks without building executables."""
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

PACKAGING = Path(__file__).resolve().parent
sys.path.insert(0, str(PACKAGING))
import build_windows as builder
from test_packages import inspect_archive


class HistoryBuild(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(TemporaryDirectory(prefix="Host 构建 "))).resolve()

    def inspect_fixture(self, role, staged=None, *, internal=False, layer=None, edit=None):
        """Only source files and Host workers are real. Never generate a runnable bundle."""
        source = io.BytesIO()
        builder.source_archive(source, role)
        if layer == "source":
            with ZipFile(source) as archive:
                files = {name: archive.read(name) for name in archive.namelist()}
            edit(files)
            source = io.BytesIO()
            with ZipFile(source, "w") as archive:
                for name, content in files.items():
                    archive.writestr(name, content)
        stem = builder.package_stem(role, "fixture", test_build=internal)
        placeholders = [f"SCAPI-{role}.exe", "_internal/runtime/node.exe"]
        placeholders.extend("_internal/shared/" + name for name in builder.SHARED)
        if role == "Host":
            placeholders.extend(["_internal/runtime/python/python.exe", "_internal/runtime/SCAPI-Firewall.exe"])
            placeholders.extend("_internal/runtime/rag/" + name for name in builder.RAG_REQUIRED)
        else:
            placeholders.extend(["SCAPI Voice Worker.exe", "_internal/shared/remote_frontend.mjs"])
        data = io.BytesIO()
        with ZipFile(data, "w") as fixture:
            fixture.writestr(f"{stem}/source.zip", source.getvalue())
            files = {name: (builder.ROOT / name).read_bytes() for name in builder.DISTRIBUTION_FILES}
            files["licenses/Python.txt"] = b"Python notice"
            if role == "Host":
                files["_internal/runtime/python/LICENSE_PYTHON.txt"] = files["licenses/Python.txt"]
            if layer == "bundle":
                edit(files)
            for name, content in files.items():
                fixture.writestr(f"{stem}/{name}", content)
            for name in placeholders:
                fixture.writestr(f"{stem}/{name}", b"fixture")
            if staged:
                for path in staged.rglob("*"):
                    if path.is_file():
                        fixture.write(path, f"{stem}/_internal/host/{path.relative_to(staged).as_posix()}")
        with ZipFile(data) as archive:
            self.assertEqual(inspect_archive(archive, role, rag=role == "Host", test_build=internal), stem)
            if role == "Host":
                with self.assertRaisesRegex(ValueError, "Unexpected Host history profile"):
                    inspect_archive(archive, role, rag=True, test_build=not internal)

    def test_python_license_uses_the_base_interpreter(self):
        standard = self.temp / "LICENSE.txt"
        conda = self.temp / "LICENSE_PYTHON.txt"
        with patch.object(sys, "base_prefix", str(self.temp)):
            with self.assertRaisesRegex(FileNotFoundError, "LICENSE_PYTHON.txt or LICENSE.txt"):
                builder.python_license()
            standard.write_bytes(b" \n")
            with self.assertRaises(FileNotFoundError):
                builder.python_license()
            standard.write_bytes(b"CPython license")
            self.assertEqual(builder.python_license(), standard)
            conda.write_bytes(b"Conda Python license")
            self.assertEqual(builder.python_license(), conda)
            standard.unlink()
            self.assertEqual(builder.python_license(), conda)

    def test_both_license_layouts_reach_the_worker_and_package(self):
        # Isolate the file copies from compiler, interpreter startup and network access.
        notices = self.temp / "notices"
        notices.mkdir()
        for filename in ("LGPL-3.0.txt", "GPL-3.0.txt", "Node.txt"):
            (notices / filename).write_bytes(b"fixture")
        metadata = Mock(files=())
        metadata.read_text.return_value = "fixture"
        for filename in ("LICENSE.txt", "LICENSE_PYTHON.txt"):
            prefix = self.temp / filename.removesuffix(".txt")
            prefix.mkdir()
            (prefix / "python.exe").touch()
            expected = f"Python notice from {filename}\r\n".encode()
            (prefix / filename).write_bytes(expected)
            with (self.subTest(filename=filename), patch.object(sys, "base_prefix", str(prefix)),
                  patch.dict(os.environ, SCAPI_BUILD_LICENSES=str(notices)),
                  patch.object(builder, "runtime_dlls", return_value=[]),
                  patch.object(builder, "urlopen", side_effect=AssertionError("network access")),
                  patch.object(builder.importlib.metadata, "distribution", return_value=metadata),
                  patch.object(subprocess, "run"),
                  patch.object(subprocess, "check_output", return_value="v24.0.0")):
                builder.copy_python_worker(prefix / "worker")
                builder.notices(prefix / "licenses", prefix / "node.exe")
                self.assertEqual((prefix / "worker/LICENSE_PYTHON.txt").read_bytes(), expected)
                self.assertEqual((prefix / "licenses/Python.txt").read_bytes(), expected)

    def test_python_notices_checked_for_both_roles(self):
        staged = self.temp / "host"
        builder.copy_host(staged)
        for role, host in (("Desktop", None), ("Host", staged)):
            with self.subTest(role=role), self.assertRaisesRegex(ValueError, "missing files.*licenses/Python"):
                self.inspect_fixture(role, host, layer="bundle", edit=lambda files: files.pop("licenses/Python.txt"))
            with self.subTest(role=role), self.assertRaisesRegex(ValueError, "Empty Python license"):
                self.inspect_fixture(role, host, layer="bundle", edit=lambda files: files.update({"licenses/Python.txt": b" "}))
        worker = "_internal/runtime/python/LICENSE_PYTHON.txt"
        with self.assertRaisesRegex(ValueError, "missing files.*LICENSE_PYTHON"):
            self.inspect_fixture("Host", staged, layer="bundle", edit=lambda files: files.pop(worker))
        with self.assertRaisesRegex(ValueError, "licenses differ"):
            self.inspect_fixture("Host", staged, layer="bundle", edit=lambda files: files.update({worker: b"other"}))

    def test_test_then_public_staging_leaves_source_public(self):
        original = builder.ROOT / "host/history_profile.mjs"
        before = original.read_bytes()
        self.assertEqual(before.strip(), b"export const HISTORY_PROFILE='public';")
        script = """
          import {HISTORY_PROFILE} from './history_profile.mjs';
          import {HistoryStore} from './history.mjs';
          const store = new HistoryStore({root:process.argv[1], profile:HISTORY_PROFILE});
          console.log(JSON.stringify(await store.status()));
        """
        for internal in (True, False):
            with self.subTest(internal=internal):
                staged = self.temp / ("internal" if internal else "public")
                if internal:
                    builder.copy_host(staged, test_build=True)
                else:
                    builder.copy_host(staged)
                info = json.loads(subprocess.check_output(
                    ["node", "--input-type=module", "-e", script, self.temp / "SCAPI"], cwd=staged))
                self.assertEqual(info["profile"], "test" if internal else "public")
                self.assertIs(info["enabled"], not internal)
                self.assertEqual(info["limit_mib"], 1024)
                self.assertEqual(before, original.read_bytes())
                self.inspect_fixture("Host", staged, internal=internal)

    def test_desktop_is_independent(self):
        self.inspect_fixture("Desktop")
        with self.assertRaisesRegex(ValueError, "Host only"):
            builder.package_stem("Desktop", "fixture", test_build=True)
        for role in ("Host", "Desktop"):
            analysis = Mock()
            with patch.dict(os.environ, SCAPI_BUILD_ROLE=role, SCAPI_BUILD_NODE="node.exe"):
                runpy.run_path(str(PACKAGING / "client.spec"), init_globals={
                    "SPECPATH": str(PACKAGING), "Analysis": analysis,
                    "PYZ": Mock(), "EXE": Mock(), "COLLECT": Mock()})
            self.assertEqual("history_settings" in analysis.call_args.kwargs["hiddenimports"], role == "Desktop")

    def test_offline_files_checked_in_both_layers(self):
        def append_link(files, link):
            files["README.md"] += b"\n[check](" + link + b")\n"

        for layer in ("bundle", "source"):
            for reason, edit in (
                ("PROJECT_INDEX", lambda files: files.update({"nested/Project_Index.json": b"{}"})),
                ("Missing distribution", lambda files: files.pop("docs/assets/pair-zh-Hant.png")),
                ("Invalid screenshot", lambda files: files.update({"docs/assets/host-en.png": b"bad"})),
                ("Broken local link", lambda files: append_link(files, b"host/missing.py")),
                ("Broken anchor", lambda files: append_link(files, b"docs/USER_GUIDE.md#missing")),
                ("files differ", lambda files: files.update({"NOTICE.md": b"different notice"})),
            ):
                with self.subTest(layer=layer, reason=reason), self.assertRaisesRegex(ValueError, reason):
                    self.inspect_fixture("Desktop", layer=layer, edit=edit)
        with self.assertRaisesRegex(ValueError, "Unexpected host source"):
            self.inspect_fixture("Desktop", layer="source", edit=lambda files: files.update({"Host/a.py": b"x"}))

    def test_no_local_index_dependency_or_unlisted_assets(self):
        checkout = self.temp / "checkout"
        builder.copy_documents(checkout)
        (checkout / "docs/assets/private.png").write_bytes(b"not for distribution")
        (checkout / "host/tests").mkdir(parents=True)
        (checkout / "host/host_app.py").touch()
        for case in ("test_rag_embed.py", "test_save_context_root.mjs"):
            (checkout / "host/tests" / case).touch()
        for present in (False, True):
            if present:
                (checkout / "PROJECT_INDEX.json").write_bytes(b"local")
            with self.subTest(present=present), patch.object(builder, "ROOT", checkout):
                for role in ("Desktop", "Host"):
                    source = io.BytesIO()
                    builder.source_archive(source, role)
                    with ZipFile(source) as archive:
                        names = set(archive.namelist())
                        self.assertNotIn("PROJECT_INDEX.json", names)
                        self.assertNotIn("docs/assets/private.png", names)
                        self.assertIn("packaging/RAG_MODELS.md", names)
                        self.assertIn("docs/AI_BUILD_GUIDE.md", names)
                        self.assertIn("docs/USER_GUIDE.md", names)
                        self.assertEqual(sum(name.endswith(".png") for name in names), 9)

    def test_distinct_names_and_no_overwrite(self):
        public = "SCAPI-Host-fixture-windows-x64"
        self.assertEqual(builder.package_stem("Host", "fixture"), public)
        self.assertEqual(builder.package_stem("Host", "fixture", test_build=True), public + "-test")
        prior = self.temp / (public + "-test.zip")
        prior.write_bytes(b"previous")
        with self.assertRaises(FileExistsError):
            builder.build("Host", Path("node.exe"), self.temp, "fixture", test_build=True)
        self.assertEqual(prior.read_bytes(), b"previous")

    def test_cli_selects_only_the_host(self):
        argv = ["build_windows.py", "--node", shutil.which("node"), "--rag-runtime", str(self.temp),
                "--output", str(self.temp)]
        for flags in ([], ["--test-build"]):
            with patch.object(sys, "argv", argv + flags), patch.object(builder, "build") as build, \
                    patch("sys.stdout", new_callable=io.StringIO):
                builder.main()
            self.assertEqual([(call.args[0], call.kwargs["test_build"]) for call in build.call_args_list],
                             [("Host", bool(flags)), ("Desktop", False)])


if __name__ == "__main__":
    unittest.main()
