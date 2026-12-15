# Whisper Desktop adapter provenance

Adapted on 2026-11-14 from [lingqi19850821's VASL AI Bridge](https://github.com/lingqi19850821/VASL-AI-Bridge), specifically `vasl_ai_bridge/voice.py`, `desktop_installation.py`, `whisper_cpp_native_worker.py`, and `whisper_desktop_worker.py`. The original project is licensed under AGPL-3.0. Its complete license is retained alongside these files. These adapters run independently of the upstream checkout.

controller.py restricts the original recorder/controller to Whisper Desktop, uses an explicit SCAPI-owned temporary directory, removes application storage and frozen-package dependencies, reports the recording limit and rejects oversized output without returning partial text. Native ABI validation and inference code are retained from the original workers. Only the child worker loads speech libraries or models.

The selected existing Desktop program identifies its installation; its GUI executable is never launched. No engine or model download is provided. Python 3.12 x64 and PySide6 QtMultimedia are required by the GUI recorder. The original workers need only the Python standard library and the installation's native dependencies.
