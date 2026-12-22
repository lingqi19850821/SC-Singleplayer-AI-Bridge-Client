# Build SC Singleplayer AI Bridge Client from source

Use this guide when a player gives you the [Client](../README.md#english) and [API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) source trees. You will build the API in place on the game PC and create two Windows x64 ZIPs. Host runs on the game PC. Desktop runs on the controller PC.

Work within the player's authorization. A build can finish without launching StarCraft, signing in, pairing the PCs or changing firewall rules. Leave those steps to [player setup](USER_GUIDE.md#english) unless requested.

## 1. Locate the tools and source trees

The examples use one PowerShell session on the game PC. Start in the Client root with the API checkout beside it at its **final path**. Adjust the paths to the actual checkouts and tools. Record both source revisions and the Client `VERSION` for updates.

| Task | Requirements |
| --- | --- |
| API | Windows x64 Python 3.12 with the standard library and **32-bit x86 TinyCC** with its headers and libraries |
| Client | Windows x64 Python 3.12 with PySide6, PyInstaller and pefile, plus Node.js 24 x64 |
| Host | The Windows .NET Framework 4.x x64 C# compiler for the firewall helper and the local E5 runtime from step 3 |

For a setup that also works when the player double-clicks Host, put the complete x86 TinyCC distribution in `<API root>\.tools\tcc\` with `tcc.exe` at that level. The build below looks there first, then checks PATH. You can also assign absolute tool paths directly. For Desktop alone, skip the API and TinyCC variables, the compiler check and steps 2 and 3.

```powershell
$ErrorActionPreference = 'Stop'
$Client = (Get-Location).Path
$Api = (Resolve-Path -LiteralPath '..\SC-Singleplayer-AI-Bridge').Path
$Python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
$Tcc = Join-Path $Api '.tools\tcc\tcc.exe'
if (-not (Test-Path -LiteralPath $Tcc -PathType Leaf)) {
    $Tcc = (Get-Command tcc.exe -CommandType Application | Select-Object -First 1).Source
}
$NodeExe = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
& $Python -B -c "import sys, struct, PySide6, PyInstaller, pefile; assert sys.version_info[:2] == (3, 12) and struct.calcsize('P') == 8; sys.path.insert(0, 'packaging'); from build_windows import python_license; print(sys.executable, python_license())"
if ($LASTEXITCODE -ne 0) { throw 'Check Python, packages and the base Python license file' }
$NodeInfo = & $NodeExe -p "process.version + ' ' + process.arch"
if ($LASTEXITCODE -ne 0 -or $NodeInfo -notmatch '^v24\.\d+\.\d+ x64$') { throw 'Check Node.js 24 x64' }
Get-Item -LiteralPath "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
```

If packages are missing and installation is authorized, run `& $Python -m pip install PySide6 PyInstaller pefile` in the selected build environment and repeat the check. The check uses the same license lookup as the packager. It looks in `sys.base_prefix` for a nonempty `LICENSE_PYTHON.txt` (Conda), then `LICENSE.txt` (standard Windows Python). If both are missing or empty, select a complete Python installation.

The default build can fetch [component notices](../NOTICE.md) over HTTPS. For offline packaging, set `SCAPI_BUILD_LICENSES` to a directory containing `LGPL-3.0.txt` and `GPL-3.0.txt`. Add the matching `Node.txt` there if no `LICENSE` sits beside `node.exe`.

## 2. Build the API where Host will use it

Follow the [API integration guide](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md). Build **v69 / ABI 27** from one revision of the Python sources, native sources, loaders and cleanup tools. Earlier v63, v64, v65, v66, v67 and v68 builds also used ABI 27 and may lack current features.

```powershell
Set-Location -LiteralPath $Api
& $Python -B -c "from scapi import Stage5, SelectionTicket, ButtonTicket, TargetTicket, ProductionTicket, CargoTicket; from scapi.player_runtime import ReadyRuntime; from scapi.experience import ExperienceStore, execute_role_experience; print('API imports OK')"
if ($LASTEXITCODE -ne 0) { throw 'API import failed' }
& $Python -B tools/build_native.py --tcc $Tcc
if ($LASTEXITCODE -ne 0) { throw 'Native build failed' }
Get-ChildItem -LiteralPath build/stage5
```

Check for protocol version `27`, `compiled_only: true`, `game_started: false` and both pairs in `build/stage5/`.

| DLL | Loader |
| --- | --- |
| `scapi_stage5_v69_selected_path.dll` | `stage5_loader_v69_selected_path.exe` |
| `scapi_stage5_v69_next_episode.dll` | `stage5_loader_v69_next_episode.exe` |

The [native builder](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/tools/build_native.py) checks PE32/x86 and embeds each DLL's absolute path in its loader. Choose a short local API folder. Both the fixed outputs and the files created for later episodes must fit the Win32 path limit. The API automatically shortens episode filenames when needed. If the builder reports that the episode path is still too long, rebuild from a fresh checkout in a shorter final location. **Do not move the outputs or overwrite a resident DLL.** If a target or build lock exists, identify its owner and preserve it. For a new build, use a fresh API checkout at its intended location. A custom output directory does not change Host discovery.

## 3. Prepare Host retrieval

Every Host build requires a complete [multilingual E5 CPU runtime](../packaging/RAG_MODELS.md). Reuse a prepared directory by setting `$Rag` to its absolute path and skipping preparation. Otherwise `packaging/prepare_rag.py` downloads pinned sources over HTTPS, checks their hashes and runs a local embedding probe. For an offline build, point `$Cache` to a complete cache and add `--offline` to the preparation command.

```powershell
Set-Location -LiteralPath $Client
$Work = Join-Path (Split-Path $Client -Parent) ("scapi-" + (New-Guid).ToString())
$Rag = Join-Path $Work 'runtime\rag'
$Cache = Join-Path (Split-Path $Client -Parent) 'build-embed\cache'
& $Python -B packaging/prepare_rag.py --output $Rag --cache $Cache
if ($LASTEXITCODE -ne 0) { throw 'Check the E5 cache and choose an unused output path' }
```

Run the worker tests against the chosen directory. Keep caches, profiles and linked directories out of it.

```powershell
Set-Location -LiteralPath $Client
$env:SCAPI_TEST_HOST_ROOT = Join-Path $Client 'host'
$env:SCAPI_RAG_RUNTIME = $Rag
& $Python -B host/tests/test_rag_embed.py -v
if ($LASTEXITCODE -ne 0) { throw 'E5 worker tests failed' }
```

During play, note search in `host/rag_worker.mjs` can fall back to keywords while the index warms up or the encoder is slow. This fallback does not waive the Host build requirement.

## 4. Package and check both applications

From the Client root, use a fresh writable output directory on a volume that supports hard links. The [public build](../packaging/README.md) uses the public history profile with automatic cleanup enabled by default at 1 GiB. Reserve `--test-build` for internal Host builds and their matching checks.

```powershell
Set-Location -LiteralPath $Client
$OutDir = Join-Path $Client ("dist\" + (New-Guid).ToString())
& $Python -B packaging/build_windows.py --node $NodeExe --output $OutDir --rag-runtime $Rag
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed. Preserve any partial outputs and retry in a new directory' }
& $Python -B packaging/test_packages.py $OutDir --check-save-context --api-root $Api
if ($LASTEXITCODE -ne 0) { throw 'Package checks failed. Do not deploy' }
Get-ChildItem -LiteralPath $OutDir -Filter '*.zip'
```

For one role, add `--role Host` or `--role Desktop` to both commands. Desktop alone needs no API, TinyCC, C# compiler or E5. Omit `--rag-runtime $Rag`, `--check-save-context` and `--api-root $Api` for Desktop alone.

Read the results from `packaging/test_packages.py` for each role. Expect `ok: true` for offline startup. For Host, verify `offline_embedding_dimensions` is 384, `save_context` covers migration with the bundled Node executable and `public_api_grid` confirms the separate API's grid through a simulated transport. For archive inspection alone, replace both integration options with `--inspect-only` and expect `archive_ok: true`. Neither check proves a live game session or account access.

## 5. Install or update

**For updates**, confirm the old session has stopped and Host reports successful withdrawal before switching versions. Keep the old folders for rollback. Preserve game saves, pairing, voice settings and `%LOCALAPPDATA%\SCAPI`, including `host-data`. Check the actual shortcut and any custom `--paths` file used by `host/host_app.py`.

1. Extract `SCAPI-Host-<version>-windows-x64.zip` on the game PC and `SCAPI-Desktop-<version>-windows-x64.zip` on the controller PC into fresh folders. Keep each executable with its `_internal` directory. Both packages include Node. Host also includes Python for API workers, E5 and the firewall helper. Each `source.zip` covers one role.
2. Supply the API, original StarCraft 1.05 x86 and Codex separately on the game PC. Host needs account access and a native `codex.exe` that supports `app-server --stdio`. Automatic discovery in `host/coordinator.mjs` checks `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` first, then PATH. Host includes native Computer Use for menus and briefings. The player responds to Computer Use requests in Desktop on the controller PC. The requested app runs on the game PC.
3. To review saved paths before the backend starts, run `.\SCAPI-Host.exe --no-autostart` from the extracted Host folder. Select the local `StarCraft.exe` using an absolute path on a local drive under 260 characters. Select the API root containing `scapi/`, `tools/` and `build/stage5/`. Reselect the executable if the game moves.
4. On the controller PC use `SCAPI-Desktop.exe`. Follow the [player guide](USER_GUIDE.md#english) to pair new installations and recheck firewall access if the Host folder changes. Review Windows firewall prompts on the game PC. For optional dictation, supply Whisper Desktop with its native libraries and multilingual `ggml-large-v3.bin` beside the program. If automatic discovery fails, select the program and model in Desktop voice settings.

### Check TinyCC for everyday launches

When Host prepares a new episode using the previous session (`next_from` in `host/player_session_native.py`), the API compiles a fresh loader. Keep TinyCC and its headers and libraries on the game PC even after the initial build.

At runtime, `host/game_api.mjs` uses an explicit `SCAPI_TCC` pointing to an existing file first, then `.tools\tcc\tcc.exe` under the selected API root. It does not search PATH for TinyCC. If using a separate installation, set the Windows user environment variable `SCAPI_TCC` to the full path of the x86 `tcc.exe` before launching Host. Check for an outdated override if Host picks the wrong compiler. A PowerShell assignment such as `$env:SCAPI_TCC = $Tcc` only reaches this shell and its children. A later double-click in Explorer will not inherit it.

Report the selected paths, produced ZIPs, checks and any failures separately. State which installation, connection, gameplay and shutdown steps remain unverified.
