# Component notices

SC Singleplayer AI Bridge Client is distributed under the GNU Affero General Public License, version 3 only. See [LICENSE](LICENSE). Keep this notice and the corresponding source with redistributions.

The Windows bundles use Python (PSF license), Node.js (MIT and the third-party notices in its release license), Qt for Python / PySide6 and Shiboken (LGPLv3 option), and the PyInstaller bootloader (GPL with the PyInstaller exception). The build collects their notices under `licenses/`. Qt libraries are separate, replaceable files in each bundle. Corresponding client source and build instructions accompany each executable distribution. Framework and tool sources are available from [CPython](https://github.com/python/cpython), [Node.js](https://github.com/nodejs/node), [Qt](https://download.qt.io/official_releases/qt/), [Qt for Python](https://code.qt.io/cgit/pyside/pyside-setup.git/) and [PyInstaller](https://github.com/pyinstaller/pyinstaller).

StarCraft and its assets are the property of Blizzard Entertainment. Players supply their own game. The public game API, Codex, Whisper Desktop and speech weights are separate installations.

Host includes a local multilingual E5 encoder and its own CPU runtime. See [model and runtime notices](packaging/RAG_MODELS.md) in the corresponding source archive and the notices and source manifest under `_internal/runtime/rag/`. Desktop uses no embedding runtime.
