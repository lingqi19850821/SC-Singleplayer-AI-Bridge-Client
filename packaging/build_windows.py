"""Build independent Windows archives from the public checkout and installed runtimes."""
import argparse
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
SHARED = ("secure_transport.mjs", "protocol.mjs", "desktop_identity.mjs", "create-identity.ps1")
ROOT_FILES = ("README.md", "NOTICE.md", "LICENSE", "VERSION")
GUIDES = ("docs/AI_BUILD_GUIDE.md", "docs/USER_GUIDE.md",
          "packaging/README.md", "packaging/RAG_MODELS.md")
SCREENSHOTS = tuple(f"docs/assets/{view}-{locale}.png"
                    for view in ("desktop", "host", "pair")
                    for locale in ("en", "zh-Hans", "zh-Hant"))
DISTRIBUTION_FILES = ROOT_FILES + GUIDES + SCREENSHOTS
PRODUCT_SUFFIXES = {".py", ".mjs", ".md", ".json", ".ps1", ".txt"}
BUILD_EXCLUDE = {"__pycache__", "tests", ".git", ".pytest_cache", "node_modules"}
RAG_REQUIRED = {
    "python.exe", "python312._pth", "python312.dll", "python312.zip", "model.onnx",
    "tokenizer.json", "sources.json", "config.json", "LICENSE.txt", "E5-LICENSE.txt",
    "tokenizers-LICENSE.txt", "MSVC-LICENSE.txt", "numpy/__init__.py",
    "onnxruntime/capi/onnxruntime_pybind11_state.pyd", "tokenizers/tokenizers.pyd",
}
RAG_WORKERS = {"rag_client.mjs", "rag_worker.mjs", "rag_embed.py", "rag_notes.py"}


def rag_files(directory):
    """Enumerate only a prepared runtime, never a user profile or linked subtree."""
    if directory.is_symlink() or directory.is_junction() or not directory.is_dir():
        raise ValueError(f"Expected a local runtime directory: {directory}")
    files = {}
    for path in directory.rglob("*"):
        relative = path.relative_to(directory)
        if path.is_symlink() or path.is_junction():
            raise ValueError(f"Unexpected link in RAG runtime: {relative}")
        if "__pycache__" in relative.parts or path.suffix.casefold() in {".pyc", ".pyo"}:
            continue
        if (path.name.casefold() in {".git", ".cache", ".env", "build", "project_index.json", "host-identity",
                                    "desktop-identity", "host-data", "auth.json", "host-paths.json"}
                or path.suffix.casefold() in {".pem", ".pfx", ".key", ".log", ".jsonl", ".db",
                                              ".sqlite", ".sqlite3", ".sav", ".scm", ".scx"}):
            raise ValueError(f"Unexpected non-runtime content: {relative}")
        if path.is_file():
            files[relative.as_posix()] = path
    missing = {name for name in RAG_REQUIRED if name not in files or not files[name].stat().st_size}
    if missing:
        raise ValueError(f"Incomplete RAG runtime: {sorted(missing)}")
    return files


def copy_tree(source, destination, *, source_archive=False):
    """Copy product code only. Personal certificates, profiles and logs are never inputs."""
    for path in sorted(source.rglob("*")):
        relative = path.relative_to(source)
        if any(part in BUILD_EXCLUDE for part in relative.parts):
            continue
        if path.is_symlink() or path.is_junction():
            raise ValueError(f"Unexpected linked source: {path}")
        if not path.is_file() or path.name.casefold() in {"backend.mjs", "project_index.json"}:
            continue
        if not source_archive and (path.name.startswith("test_") or path.name.endswith(".test.mjs")):
            continue
        if (path.name != "LICENSE" and path.suffix not in PRODUCT_SUFFIXES
                and not (source_archive and path.suffix in {".spec", ".cs"})):
            continue
        dest = destination / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)


def runtime_dlls(start, prefix):
    """Follow the actual PE import table; copy only dependencies present in this installation."""
    import pefile

    locations = (prefix, prefix / "DLLs", prefix / "Library/bin")
    resolved = {}
    remaining = list(start)
    while remaining:
        path = remaining.pop()
        with pefile.PE(str(path), fast_load=True) as pe:
            pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"]])
            imports = getattr(pe, "DIRECTORY_ENTRY_IMPORT", ())
            for entry in imports:
                name = entry.dll.decode("ascii")
                if name.casefold() in resolved:
                    continue
                found = next((directory / name for directory in locations if (directory / name).is_file()), None)
                if found:
                    resolved[name.casefold()] = found
                    remaining.append(found)
    return resolved.values()


def python_license():
    """Use the build interpreter's license, including when running in a venv."""
    prefix = Path(sys.base_prefix)
    # Prefer Conda's Python-specific notice over any generic environment license.
    for name in ("LICENSE_PYTHON.txt", "LICENSE.txt"):
        path = prefix / name
        if path.is_file() and path.read_bytes().strip():
            return path
    raise FileNotFoundError(f"Expected a nonempty LICENSE_PYTHON.txt or LICENSE.txt in {prefix}")


def copy_python_worker(dest):
    prefix = Path(sys.base_prefix)
    dest.mkdir(parents=True)
    exe = prefix / "python.exe"
    # These imports support the game API, local TLS, image encoding, persistence and IPC.
    names = ("_ctypes", "_socket", "_ssl", "_sqlite3", "_hashlib", "_queue",
             "_decimal", "_multiprocessing", "_overlapped", "_asyncio", "select",
             "_bz2", "_lzma", "pyexpat", "unicodedata", "winsound")
    extensions = [prefix / "DLLs" / (name + ".pyd") for name in names]
    extensions = [item for item in extensions if item.is_file()]
    for path in [exe, *extensions, *runtime_dlls([exe, *extensions], prefix)]:
        shutil.copyfile(path, dest / path.name)
    shutil.copyfile(python_license(), dest / "LICENSE_PYTHON.txt")
    lib = prefix / "Lib"
    ignored = {"site-packages", "test", "tests", "__pycache__", "idlelib", "tkinter",
               "ensurepip", "venv", "turtledemo"}
    with ZipFile(dest / "python312.zip", "w", compression=ZIP_DEFLATED) as archive:
        for item in sorted(lib.rglob("*.py")):
            relative = item.relative_to(lib)
            if not any(part in ignored for part in relative.parts):
                archive.write(item, str(relative))
    environment = {**os.environ, "PATH": os.environ["SystemRoot"] + "/System32",
                   "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1"}
    environment.pop("PYTHONHOME", None)
    environment.pop("PYTHONPATH", None)
    subprocess.run([str(dest / "python.exe"), "-c",
                    "import ctypes,sqlite3,ssl,socket,subprocess,json,threading,concurrent.futures,zlib; "
                    "assert sqlite3.connect(':memory:').execute('select 1').fetchone()==(1,)"],
                   check=True, env=environment, cwd=dest)


def notices(dest, node):
    dest.mkdir()
    shutil.copyfile(python_license(), dest / "Python.txt")
    node_version = subprocess.check_output([str(node), "--version"], text=True).strip()
    qt_license_dir = Path(os.environ["SCAPI_BUILD_LICENSES"]) if os.environ.get("SCAPI_BUILD_LICENSES") else None
    local = node.with_name("LICENSE")
    if not local.is_file() and qt_license_dir:
        local = qt_license_dir / "Node.txt"
    if local.is_file():
        shutil.copyfile(local, dest / "Node.txt")
    else:
        with urlopen(f"https://raw.githubusercontent.com/nodejs/node/{node_version}/LICENSE", timeout=30) as response:
            (dest / "Node.txt").write_bytes(response.read())
    for package in ("PySide6", "PySide6_Essentials", "PySide6_Addons", "shiboken6", "PyInstaller"):
        dist = importlib.metadata.distribution(package)
        for entry in dist.files or ():
            if "/licenses/" in entry.as_posix().lower() or entry.name.lower() in {"license.txt", "copying.txt"}:
                source = Path(dist.locate_file(entry))
                if source.is_file():
                    shutil.copyfile(source, dest / (package + "-" + entry.name))
        (dest / (package + "-metadata.txt")).write_text(dist.read_text("METADATA"), encoding="utf-8")
    # The public checkout's license is also part of the source archive.
    shutil.copyfile(ROOT / "LICENSE", dest / "Client-AGPL-3.0.txt")
    for filename, short in (("LGPL-3.0.txt", "lgpl"), ("GPL-3.0.txt", "gpl")):
        if qt_license_dir:
            shutil.copyfile(qt_license_dir / filename, dest / filename)
        else:
            with urlopen(f"https://www.gnu.org/licenses/{short}-3.0.txt", timeout=30) as response:
                (dest / filename).write_bytes(response.read())


def copy_documents(destination):
    """Use the same explicit set for both roles and both ZIP layers."""
    for name in DISTRIBUTION_FILES:
        source = ROOT / name
        if source.resolve() != source or not source.is_file():
            raise ValueError(f"Missing or linked distribution file: {name}")
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)


def source_archive(path, role):
    with tempfile.TemporaryDirectory() as temp:
        tree = Path(temp) / "source"
        tree.mkdir()
        for name in (role.lower(), "shared", "packaging"):
            copy_tree(ROOT / name, tree / name, source_archive=True)
        copy_documents(tree)
        if role == "Host":
            # These two offline checks are referenced by the shipped build guide.
            checks = tree / "host/tests"
            checks.mkdir()
            for case in ("test_rag_embed.py", "test_save_context_root.mjs"):
                shutil.copyfile(ROOT / "host/tests" / case, checks / case)
        with ZipFile(path, "w", ZIP_DEFLATED) as archive:
            for item in sorted(tree.rglob("*")):
                if item.is_file():
                    archive.write(item, item.relative_to(tree))


def build_firewall_helper(runtime):
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    if not compiler.is_file():
        raise FileNotFoundError(f"Windows .NET Framework 4.x C# compiler is required for Host: {compiler}")
    subprocess.run([str(compiler), "/nologo", "/noconfig", "/target:winexe", "/platform:x64",
                    "/optimize+", "/warnaserror+", "/reference:System.dll",
                    "/reference:System.Core.dll", "/reference:Microsoft.CSharp.dll",
                    f"/out:{runtime / 'SCAPI-Firewall.exe'}",
                    str(ROOT / "host/firewall/ScapiFirewall.cs")], check=True)


def package_stem(role, version, *, test_build=False):
    if test_build and role != "Host":
        raise ValueError("--test-build is for Host only")
    return f"SCAPI-{role}-{version}-windows-x64" + ("-test" if test_build else "")


def copy_host(destination, *, test_build=False):
    copy_tree(ROOT / "host", destination)
    profile = destination / "history_profile.mjs"
    if profile.read_text(encoding="utf-8").strip() != "export const HISTORY_PROFILE='public';":
        raise ValueError("The Host checkout must use the public history profile")
    if test_build:
        profile.write_text("export const HISTORY_PROFILE='test';\n", encoding="utf-8")


def build(role, node, output, version, rag_runtime=None, *, test_build=False):
    stem = package_stem(role, version, test_build=test_build)
    destination = output / (stem + ".zip")
    if destination.exists():
        raise FileExistsError(destination)
    if rag_runtime is not None and role != "Host":
        raise ValueError("The local RAG runtime belongs only in the Host package")
    if role == "Host" and rag_runtime is None:
        raise ValueError("The Host requires --rag-runtime")
    assets = rag_files(rag_runtime) if rag_runtime is not None else {}
    if assets:
        for worker in RAG_WORKERS:
            if not (ROOT / "host" / worker).is_file():
                raise FileNotFoundError(worker)
    with tempfile.TemporaryDirectory(dir=output) as temp:
        work = Path(temp)
        environment = {**os.environ, "SCAPI_BUILD_ROLE": role, "SCAPI_BUILD_NODE": str(node),
                       "PYTHONDONTWRITEBYTECODE": "1", "PYINSTALLER_CONFIG_DIR": str(work / "pyi-cache")}
        subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--log-level", "WARN",
                        "--distpath", str(work / "dist"), "--workpath", str(work / "work"),
                        str(ROOT / "packaging/client.spec")], cwd=ROOT, env=environment, check=True)
        bundle = work / "dist" / ("SCAPI-" + role)
        data = bundle / "_internal"
        shared = data / "shared"
        shared.mkdir(exist_ok=True)
        shared_files = list(SHARED)
        if role == "Desktop":
            shared_files.append("remote_frontend.mjs")
        else:
            copy_host(data / "host", test_build=test_build)
            build_firewall_helper(data / "runtime")
            copy_python_worker(data / "runtime/python")
        for name in shared_files:
            shutil.copyfile(ROOT / "shared" / name, shared / name)
        copy_documents(bundle)
        notices(bundle / "licenses", node)
        source_archive(bundle / "source.zip", role)
        with ZipFile(work / "bundle.zip", "w", ZIP_DEFLATED) as archive:
            for item in sorted(bundle.rglob("*")):
                if item.is_file():
                    archive.write(item, Path(stem) / item.relative_to(bundle))
            # Keep the E5 interpreter and native libraries out of PyInstaller's
            # import analysis and out of the game API worker's search path.
            for name, path in sorted(assets.items()):
                archive.write(path, f"{stem}/_internal/runtime/rag/{name}")
        # Publish complete bytes without overwriting an earlier package.
        os.link(work / "bundle.zip", destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--role", choices=("Host", "Desktop"))
    parser.add_argument("--test-build", action="store_true",
                        help="Build an internal Host with history auto-cleanup off by default")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--rag-runtime", type=Path, help="Prepared local E5 runtime (required when building Host)")
    args = parser.parse_args()
    if args.rag_runtime is not None and args.role == "Desktop":
        parser.error("--rag-runtime is for Host only")
    if args.test_build and args.role == "Desktop":
        parser.error("--test-build is for Host only")
    if os.name != "nt" or sys.maxsize <= 2**32 or sys.version_info[:2] != (3, 12):
        parser.error("Use Windows x64 Python 3.12")
    python_license()  # Check before creating the output or running PyInstaller.
    node = args.node.resolve(strict=True)
    node_version = subprocess.check_output([str(node), "--version"], text=True).strip()
    if not node_version.startswith("v24."):
        parser.error("Node.js 24 required")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    version = (ROOT / "VERSION").read_text(encoding="ascii").strip()
    for role in (args.role,) if args.role else ("Host", "Desktop"):
        print(build(role, node, output, version, args.rag_runtime if role == "Host" else None,
                    test_build=args.test_build and role == "Host"), flush=True)


if __name__ == "__main__":
    main()
