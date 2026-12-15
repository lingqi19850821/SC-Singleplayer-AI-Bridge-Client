# Windows build

Use a Windows x64 Python 3.12 environment with PySide6, PyInstaller, and pefile installed, and an existing Node.js 24 x64 executable. Build in a new output directory. The build reads this checkout and the explicitly supplied runtimes. It does not launch StarCraft or read pairing identities.

The Host build compiles its firewall helper with the Windows .NET Framework 4.x x64 C# compiler. The resulting `_internal/runtime/SCAPI-Firewall.exe` uses the Windows firewall API. Building and checking the packages do not create a firewall rule. Only the Host package includes the helper and its C# source.

Prepare the [local E5 runtime](RAG_MODELS.md) outside the checkout. Supply the complete directory to every Host build. The model and its interpreter go only into Host. Desktop builds need no local model.

```powershell
python packaging/build_windows.py --node (Get-Command node.exe).Source --output dist --rag-runtime ../runtime/rag
```

The command produces one ZIP for each machine role. The host includes a console Python for the local API workers. The builder looks in `sys.base_prefix` for a nonempty `LICENSE_PYTHON.txt` (Conda), then `LICENSE.txt` (standard Windows Python). Both packages include the selected file as `licenses/Python.txt`. Host also includes an identical copy at `_internal/runtime/python/LICENSE_PYTHON.txt`. Each package includes the source for that role and the shared code in `source.zip`. The [build guide](../docs/AI_BUILD_GUIDE.md), [player guide](../docs/USER_GUIDE.md#english), screenshots and packaging notes are available both beside the executable and inside the source archive. Extract either archive with its folder structure intact to read the guides offline. To build a single package, add `--role Host` or use `--role Desktop` without `--rag-runtime`. The output directory must not already contain a bundle of the same version.

```powershell
python packaging/test_packages.py dist
```

Use `--inspect-only` to check both ZIP layers, local links, anchors and screenshots without starting either application.

For a Host-only update, verify the embedded model, offline startup and save migration with the bundled Node executable. The optional `--api-root` also checks the operator grid against that separate API using an offline transport.

```powershell
python packaging/test_packages.py dist --role Host --check-save-context
```

## Internal test Host

The public Host enables automatic history cleanup by default with a 1 GiB threshold. For internal testing, add `--test-build` to both commands to default to keeping history. The flag changes only the staged Host profile and adds `-test` to the Host ZIP and its top-level folder. The checkout and the included `source.zip` retain the public profile. Use the same flag when rebuilding an internal Host from that source. Desktop uses the same package in both cases.

```powershell
python packaging/build_windows.py --role Host --test-build --node (Get-Command node.exe).Source --output dist --rag-runtime ../runtime/rag
python packaging/test_packages.py dist --role Host --test-build --inspect-only
```
