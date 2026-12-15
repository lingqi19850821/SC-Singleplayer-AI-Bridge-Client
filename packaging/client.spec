# Build one Windows role using its own entry point and import graph.
from pathlib import Path
import os
import sys

root = Path(SPECPATH).parent
role = os.environ["SCAPI_BUILD_ROLE"]
desktop = role == "Desktop"
source = root / ("desktop" if desktop else "host")
entry = source / ("desktop_entry.py" if desktop else "host_app.py")
node = Path(os.environ["SCAPI_BUILD_NODE"])
roles = ["app", "desktop_setup", "history_settings", "voice_settings", "voice_desktop.controller",
         "voice_desktop.desktop_installation", "voice_desktop.whisper_desktop_worker",
         "voice_desktop.whisper_cpp_native_worker"] if desktop else []
binaries = [(str(node), "runtime")]
for dependency in ("ffi.dll", "libbz2.dll"):
    library = Path(sys.base_prefix) / "Library/bin" / dependency
    if library.is_file():
        binaries.append((str(library), "."))
a = Analysis([str(entry)], pathex=[str(source)], binaries=binaries,
             datas=[], hiddenimports=roles, hookspath=[], runtime_hooks=[],
             excludes=["tkinter", "PyQt5", "PyQt6", "PySide2", "IPython",
                       "matplotlib", "pandas", "numpy", "pytest"], noarchive=False)
pyz = PYZ(a.pure)
name = "SCAPI-" + role
gui = EXE(pyz, a.scripts, [], exclude_binaries=True, name=name,
          console=False, strip=False, upx=False)
executables = [gui]
if desktop:
    executables.append(EXE(pyz, a.scripts, [], exclude_binaries=True,
                          name="SCAPI Voice Worker", console=True, strip=False, upx=False))
coll = COLLECT(*executables, a.binaries, a.datas, strip=False, upx=False, name=name)
