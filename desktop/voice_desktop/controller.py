"""Bounded microphone recording and cancellable, entirely local transcription."""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import shutil
import sys
import tempfile
import wave

from PySide6.QtCore import QCoreApplication, QMicrophonePermission, QObject, QProcess, QProcessEnvironment, QTimer, Signal, Qt, qVersion
from PySide6.QtMultimedia import QtAudio, QAudioFormat, QAudioSource, QMediaDevices

from .desktop_installation import resolve_desktop_dll


SAMPLE_RATE = 16000
MAX_RECORD_SECONDS = 120
MAX_PCM_BYTES = SAMPLE_RATE * 2 * MAX_RECORD_SECONDS
MAX_TRANSCRIPTION_SECONDS = 600
MAX_TRANSCRIPT_BYTES = 65536
MAX_RESPONSE_BYTES = 131072  # Transcript plus bounded native diagnostics.


class VoiceError(ValueError):
    """A local speech configuration or recording cannot be used."""


@dataclass(frozen=True)
class DesktopConfig:
    program_path: str = ""
    model_path: str = ""
    language: str = "auto"
    dll_path: str = ""
    desktop_implementation: str = ""


def _local_path(value: str, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise VoiceError(f"Choose a local {label} in Voice settings.")
    if "://" in value or value.startswith(("\\\\", "//")):
        raise VoiceError(f"The {label} must be a local filesystem path.")
    return Path(value).expanduser().resolve()


def resolve_desktop_config(config: DesktopConfig) -> DesktopConfig:
    if config.language not in {"auto", "zh", "en"}:
        raise VoiceError("Unsupported speech language identifier.")
    program = _local_path(config.program_path, "Whisper Desktop program")
    model = _local_path(config.model_path, "speech model")
    if not (program.is_file() or program.is_dir()):
        raise VoiceError("The selected Whisper Desktop installation does not exist.")
    if not model.is_file():
        raise VoiceError("The selected local speech model file does not exist.")
    try:
        dll = resolve_desktop_dll(program)
    except (ValueError, OSError) as error:
        raise VoiceError(str(error)) from error
    if config.language == "auto" and dll.implementation != "whisper_cpp_native":
        raise VoiceError("This older Whisper Desktop DLL does not support automatic transcription. Choose a compatible installation or an explicit spoken language.")
    return DesktopConfig(str(program), str(model), config.language, str(dll.path.resolve()), dll.implementation)


def validate_wav(path: Path) -> int:
    try:
        with wave.open(str(path), "rb") as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getcomptype()) != (1, 2, SAMPLE_RATE, "NONE"):
                raise VoiceError("Speech input must be 16 kHz mono PCM16 WAV.")
            frames = audio.getnframes()
            if not 1600 <= frames <= SAMPLE_RATE * MAX_RECORD_SECONDS:
                raise VoiceError("Record between 0.1 seconds and two minutes of speech.")
            return frames
    except (OSError, EOFError, wave.Error) as exc:
        raise VoiceError("The local speech recording could not be read.") from exc


def build_transcription_command(config: DesktopConfig, audio: Path, output_prefix: Path) -> tuple[str, list[str], bytes]:
    config = resolve_desktop_config(config)
    request = {"dll_path": config.dll_path, "model_path": config.model_path,
               "audio_path": str(audio), "language": config.language}
    worker_name = ("whisper_cpp_native_worker.py" if config.desktop_implementation == "whisper_cpp_native"
                   else "whisper_desktop_worker.py")
    if getattr(sys, "frozen", False):
        # A frozen sys.executable is the GUI bootloader, not a Python interpreter.
        # The console worker shares bundled libraries and retains JSON stdio.
        worker_exe = Path(sys.executable).with_name("SCAPI Voice Worker.exe")
        if not worker_exe.is_file():
            raise VoiceError("The bundled speech worker is missing. Extract the complete SCAPI Beta folder again.")
        mode = "cpp" if config.desktop_implementation == "whisper_cpp_native" else "desktop"
        return str(worker_exe), ["--voice-worker", mode], json.dumps(request, ensure_ascii=False).encode("utf-8")
    worker = Path(__file__).with_name(worker_name)
    python = Path(sys.executable)
    if python.name.lower() == "pythonw.exe":
        python = python.with_name("python.exe")
    if not python.is_file():
        raise VoiceError("The local Python speech worker could not be found.")
    return str(python), ["-I", "-B", "-X", "utf8", str(worker)], json.dumps(request, ensure_ascii=False).encode("utf-8")


class MicrophoneRecorder(QObject):
    """Capture PCM in memory; access to the microphone begins only at start()."""

    recorded = Signal(bytes)
    failed = Signal(str)
    limit_reached = Signal(str)

    def __init__(self, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self._source: QAudioSource | None = None
        self._device = None
        self._pcm = bytearray()
        self._stopping = False
        self._starting = False
        self._startup_error = None
        self.last_diagnostic: dict = {}
        self._timer = QTimer(self)
        self._timer.setSingleShot(True)
        self._timer.timeout.connect(self._limit_stop)

    @property
    def active(self) -> bool:
        return self._source is not None

    def start(self) -> None:
        if self.active:
            raise VoiceError("A recording is already in progress.")
        device = QMediaDevices.defaultAudioInput()
        if device.isNull():
            raise VoiceError("No microphone is available. Check Windows microphone settings.")
        audio_format = QAudioFormat()
        audio_format.setSampleRate(SAMPLE_RATE)
        audio_format.setChannelCount(1)
        audio_format.setSampleFormat(QAudioFormat.SampleFormat.Int16)
        app = QCoreApplication.instance()
        permission = app.checkPermission(QMicrophonePermission()) if app else None
        preferred = device.preferredFormat()
        self.last_diagnostic = {
            "qt_version": qVersion(), "device": device.description(),
            "permission_status": permission.name if permission is not None else "Unavailable",
            "requested_format": {"rate": SAMPLE_RATE, "channels": 1, "sample_format": "Int16"},
            "preferred_format": {"rate": preferred.sampleRate(), "channels": preferred.channelCount(),
                                 "sample_format": preferred.sampleFormat().name},
            "states": [], "bytes_captured": 0,
        }
        if permission == Qt.PermissionStatus.Denied:
            self.last_diagnostic["failure"] = "PermissionDenied"
            raise VoiceError("Microphone permission was denied by the system. Check Windows microphone permission.")
        if not device.isFormatSupported(audio_format):
            raise VoiceError("This microphone does not support 16 kHz mono PCM16 recording.")
        self._pcm.clear()
        source = QAudioSource(device, audio_format, self)
        source.setBufferSize(SAMPLE_RATE * 2)
        self._source = source
        source.stateChanged.connect(self._audio_state_changed)
        self._starting = True
        self._startup_error = None
        try:
            self._device = source.start()
        except Exception:
            self.cancel()
            raise
        finally:
            self._starting = False
        error = self._startup_error or source.error()
        self.last_diagnostic["start_returned_io"] = self._device is not None
        self.last_diagnostic["start_error"] = error.name
        self.last_diagnostic["start_state"] = source.state().name
        if self._device is None or error != QtAudio.Error.NoError:
            message = self._audio_error_message(error, "could not start")
            self.last_diagnostic["failure"] = message
            self.cancel()
            raise VoiceError(message)
        self._device.readyRead.connect(self._read_audio)
        self._timer.start(MAX_RECORD_SECONDS * 1000)

    def _audio_state_changed(self, state) -> None:
        if self._source is None or self._stopping:
            return
        error = self._source.error()
        self.last_diagnostic.setdefault("states", []).append({"state": state.name, "error": error.name})
        if state == QtAudio.State.StoppedState and error != QtAudio.Error.NoError:
            if self._starting:
                # stop() clears Qt's error and can invalidate the returned IO
                # pointer. Never tear down inside the native start() call.
                self._startup_error = error
                return
            self.last_diagnostic["runtime_error"] = error.name
            message = self._audio_error_message(error, "stopped")
            self.last_diagnostic["failure"] = message
            self.cancel()
            self.failed.emit(message)

    def _audio_error_message(self, error, action: str) -> str:
        explanation = {
            QtAudio.Error.OpenError: "The audio device could not be opened. Check the selected microphone, another app using it, and device format.",
            QtAudio.Error.IOError: "Reading the microphone failed. Check whether the device was disconnected or changed.",
            QtAudio.Error.FatalError: "The audio device is unavailable. Check the microphone connection and Windows audio settings.",
        }.get(error, "The audio backend did not provide a usable recording stream.")
        device = self.last_diagnostic.get("device", "Default microphone")
        return f"Microphone {action}: {error.name} ({device}; 16000 Hz mono Int16). {explanation}"

    def _read_audio(self) -> None:
        if self._device is None:
            return
        remaining = MAX_PCM_BYTES - len(self._pcm)
        self._pcm.extend(bytes(self._device.readAll())[:remaining])
        self.last_diagnostic["bytes_captured"] = len(self._pcm)
        if len(self._pcm) >= MAX_PCM_BYTES and not self._stopping:
            self._limit_stop()

    def _limit_stop(self) -> None:
        self.limit_reached.emit("Recording reached the two-minute limit; the captured audio will be transcribed into the draft.")
        self.stop()

    def stop(self) -> None:
        if not self.active or self._stopping:
            return
        self._stopping = True
        self._read_audio()
        pcm = bytes(self._pcm[:len(self._pcm) // 2 * 2])
        self.cancel()
        if len(pcm) < 3200:
            self.failed.emit("The recording was too short. Hold Record for at least a moment.")
        else:
            self.recorded.emit(pcm)

    def cancel(self) -> None:
        self._timer.stop()
        self._stopping = True
        if self._source is not None:
            source, self._source = self._source, None
            source.stop()
            source.deleteLater()
        self._device = None
        self._pcm.clear()
        self._stopping = False


class VoiceController(QObject):
    """One recording/process at a time. Transcripts are drafts, never requests."""

    state_changed = Signal(str)
    transcript_ready = Signal(str)
    failed = Signal(str)
    limit_reached = Signal(str)

    def __init__(self, directory: Path, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self.directory = Path(directory)
        self.recorder = MicrophoneRecorder(self)
        self.recorder.recorded.connect(self._recorded)
        self.recorder.failed.connect(self._fail)
        self.recorder.limit_reached.connect(self.limit_reached)
        self._process: QProcess | None = None
        self._retired_processes: set[QProcess] = set()
        self._config: DesktopConfig | None = None
        self._work_directory: Path | None = None
        self._stdout = bytearray()
        self._stderr = bytearray()
        self._pending_request = b""
        self._closed = False
        self.last_transcription_diagnostic: dict = {}
        self.state = "idle"
        self._timer = QTimer(self)
        self._timer.setSingleShot(True)
        self._timer.timeout.connect(self._timed_out)

    @property
    def active(self) -> bool:
        return self.state != "idle"

    def _set_state(self, state: str) -> None:
        self.state = state
        self.state_changed.emit(state)

    def start(self, config: DesktopConfig = DesktopConfig()) -> None:
        if self._closed or self.active:
            raise VoiceError("Speech input is unavailable or already active.")
        self._config = resolve_desktop_config(config)
        self._set_state("recording")
        try:
            self.recorder.start()
        except Exception:
            self._set_state("idle")
            raise

    def stop(self) -> None:
        if self.state == "recording":
            self.recorder.stop()

    def _new_work_directory(self) -> Path:
        self.directory.mkdir(parents=True, exist_ok=True)
        self._work_directory = Path(tempfile.mkdtemp(prefix="recording-", dir=self.directory))
        return self._work_directory

    def _recorded(self, pcm: bytes) -> None:
        try:
            work = self._new_work_directory()
            audio = work / "recording.wav"
            with wave.open(str(audio), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(SAMPLE_RATE)
                handle.writeframes(pcm)
            self._transcribe(audio)
        except Exception as exc:
            self._fail(str(exc))

    def transcribe_wav(self, path: Path, config: DesktopConfig = DesktopConfig()) -> None:
        """Use a synthetic/existing WAV without opening the microphone."""
        if self._closed or self.active:
            raise VoiceError("Speech input is unavailable or already active.")
        self._config = resolve_desktop_config(config)
        validate_wav(path)
        try:
            work = self._new_work_directory()
            audio = work / "recording.wav"
            shutil.copyfile(path, audio)
            self._transcribe(audio)
        except Exception:
            self._cleanup()
            self._set_state("idle")
            raise

    def _transcribe(self, audio: Path) -> None:
        validate_wav(audio)
        program, arguments, request = build_transcription_command(self._config, audio, self._work_directory / "transcript")
        self.last_transcription_diagnostic = {"backend": "whisper_desktop", "program": self._config.program_path,
                                              "model": self._config.model_path, "language": self._config.language,
                                              "worker_program": program, "dll_path": self._config.dll_path,
                                              "desktop_implementation": self._config.desktop_implementation}
        self._stdout.clear()
        self._stderr.clear()
        process = QProcess(self)
        environment = QProcessEnvironment.systemEnvironment()
        for name in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
            environment.insert(name, "1")
        environment.insert("PYTHONUTF8", "1")
        process.setProcessEnvironment(environment)
        process.setWorkingDirectory(str(self._work_directory))
        process.setProgram(program)
        process.setArguments(arguments)
        process.readyReadStandardOutput.connect(lambda: self._read_stdout() if self._process is process else None)
        process.readyReadStandardError.connect(lambda: self._read_stderr() if self._process is process else None)
        process.finished.connect(lambda code, status: self._finished(code, status) if self._process is process else None)
        process.errorOccurred.connect(lambda error: self._process_error(error) if self._process is process else None)
        self._pending_request = request
        process.started.connect(lambda: self._write_request() if self._process is process else None)
        self._process = process
        self._set_state("transcribing")
        self._timer.start(MAX_TRANSCRIPTION_SECONDS * 1000)
        process.start()

    def _write_request(self) -> None:
        if self._process:
            if self._pending_request:
                self._process.write(self._pending_request)
            self._process.closeWriteChannel()
        self._pending_request = b""

    def _read_stdout(self) -> None:
        if self._process:
            chunk = bytes(self._process.readAllStandardOutput())
            if len(self._stdout) + len(chunk) > MAX_RESPONSE_BYTES:
                self._fail("The speech program returned an oversized response; no transcript was added.")
                return
            self._stdout.extend(chunk)

    def _read_stderr(self) -> None:
        if self._process:
            remaining = 16384 - len(self._stderr)
            self._stderr.extend(bytes(self._process.readAllStandardError())[:remaining])

    def _process_error(self, error) -> None:
        if error == QProcess.ProcessError.FailedToStart and self._process:
            self._fail("The local speech program could not start. Check Voice settings.")

    def _finished(self, exit_code: int, exit_status) -> None:
        if self._process is None:
            return
        self._read_stdout()
        if self._process is None:
            return
        self._read_stderr()
        self._timer.stop()
        try:
            if exit_status != QProcess.ExitStatus.NormalExit or exit_code != 0:
                message = "Local speech recognition failed. Check the Whisper Desktop installation and model."
                try:
                    message = json.loads(self._stdout.decode("utf-8")).get("error", message)
                except (ValueError, UnicodeError, AttributeError):
                    pass
                raise VoiceError(message)
            response = json.loads(self._stdout.decode("utf-8"))
            if not isinstance(response, dict):
                raise VoiceError("The speech program returned an invalid response.")
            text = response.get("text", "")
            if isinstance(response.get("diagnostic"), dict):
                self.last_transcription_diagnostic["worker"] = response["diagnostic"]
            if not isinstance(text, str):
                raise VoiceError("The speech program returned an invalid transcript.")
            if len(text.encode("utf-8")) > MAX_TRANSCRIPT_BYTES:
                raise VoiceError("The speech program returned an oversized transcript; no transcript was added.")
            text = text.strip()
            self._cleanup()
            self._set_state("idle")
            if text:
                self.transcript_ready.emit(text)
            else:
                self.failed.emit("No speech was recognized. Your existing draft is unchanged.")
        except Exception as exc:
            self._fail(str(exc))

    def _timed_out(self) -> None:
        self._fail("Local speech recognition exceeded ten minutes and was stopped. Your draft is unchanged.")

    def _fail(self, message: str) -> None:
        self.cancel()
        if not self._closed:
            self.failed.emit(message)

    def _cleanup(self) -> None:
        self._timer.stop()
        self._pending_request = b""
        work, self._work_directory = self._work_directory, None
        if self._process:
            process, self._process = self._process, None
            # Detach the old generation before killing. Its queued callbacks
            # also check process identity and cannot consume a newer result.
            for signal in (process.readyReadStandardOutput, process.readyReadStandardError,
                           process.finished, process.errorOccurred, process.started):
                signal.disconnect()
            if process.state() != QProcess.ProcessState.NotRunning:
                self._retired_processes.add(process)

                def retired_finished(*_args) -> None:
                    if process not in self._retired_processes:
                        return
                    self._retired_processes.discard(process)
                    self._remove_work_directory(work)
                    process.deleteLater()

                process.finished.connect(retired_finished)
                process.errorOccurred.connect(
                    lambda error: retired_finished() if error == QProcess.ProcessError.FailedToStart else None)
                # Cancellation can arrive while the process is still Starting.
                process.started.connect(process.kill)
                process.kill()
                return
            process.deleteLater()
        self._remove_work_directory(work)

    def _remove_work_directory(self, work: Path | None) -> None:
        if work is not None:
            # This is an owned mkdtemp directory under the recording directory.
            # Never delete the original WAV, user's model, or arbitrary paths.
            if work.resolve().parent == self.directory.resolve() and work.name.startswith("recording-"):
                shutil.rmtree(work, ignore_errors=True)

    def cancel(self) -> None:
        self.recorder.cancel()
        self._cleanup()
        self._set_state("idle")

    def close(self) -> None:
        self._closed = True
        self.cancel()
