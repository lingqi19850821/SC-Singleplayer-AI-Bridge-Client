"""Assemble a private Win64 E5 worker. Only this build step uses the network."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

REVISION = "761b726dd34fb83930e26aab4e9ac3899aa1fa78"
E5 = f"https://huggingface.co/Xenova/multilingual-e5-small/resolve/{REVISION}"
WHEELS = "https://files.pythonhosted.org/packages"
# Destination, URL, SHA-256. A missing destination denotes an archive.
SOURCES = [
    ("model.onnx", f"{E5}/onnx/model_int8.onnx",
     "4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c"),
    ("tokenizer.json", f"{E5}/tokenizer.json",
     "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"),
    ("config.json", f"{E5}/config.json",
     "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1"),
    ("Xenova.md", f"{E5}/README.md",
     "561a19594636657fe033f8b4427a7743b5f6f3a12f16cecc5f286feca0453245"),
    ("E5-LICENSE.txt", "https://raw.githubusercontent.com/microsoft/unilm/master/LICENSE",
     "904dc4d8749877f1dba1cda48200d2462dccbeb7c134d5e4ef6fa75e0198c8fe"),
    ("multilingual-e5-small.md", "https://huggingface.co/intfloat/multilingual-e5-small/"
     "resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3/README.md",
     "0038de97aee16258cecbad7ffda4b4febd6953e747a00e0ddbc8e6ed241e9c1c"),
    ("tokenizers-LICENSE.txt", "https://raw.githubusercontent.com/huggingface/tokenizers/v0.22.1/LICENSE",
     "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"),
    (None, "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip",
     "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"),
    (None, f"{WHEELS}/20/12/38679034af332785aac8774540895e234f4d07f7545804097de4b666afd8/"
     "packaging-25.0-py3-none-any.whl",
     "29572ef2b1f17581046b3a2227d5c611fb25ec70ca1ba8554b24b0e69331a484"),
    (None, f"{WHEELS}/21/3b/134d04268ab8e35853cd007582076429b45d60d6abb1036d159be9c50342/"
     "msvc_runtime-14.44.35112-cp312-cp312-win_amd64.whl",
     "32f9c706009e16ccc319d6947ce3bffe20e5192bee52b18cf48313f9e7bedfbe"),
    (None, f"{WHEELS}/c0/b4/569d298f9fc4d286c11c45e85d9ffa9e877af12ace98af8cab52396e8f46/"
     "onnxruntime-1.23.2-cp312-cp312-win_amd64.whl",
     "25de5214923ce941a3523739d34a520aac30f21e631de53bba9174dc9c004435"),
    (None, f"{WHEELS}/b3/46/e33a8c93907b631a99377ef4c5f817ab453d0b34f93529421f42ff559671/"
     "tokenizers-0.22.1-cp39-abi3-win_amd64.whl",
     "65fd6e3fb11ca1e78a6a93602490f134d1fdeb13bcef99389d5102ea318ed138"),
    (None, f"{WHEELS}/2d/57/8aeaf160312f7f489dea47ab61e430b5cb051f59a98ae68b7133ce8fa06a/"
     "numpy-2.3.5-cp312-cp312-win_amd64.whl",
     "86945f2ee6d10cdfd67bcb4069c1662dd711f7e2a4343db5cecec06b87cf31aa"),
]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(cache, name, url, expected, offline):
    target = cache / name
    if not target.exists():
        if offline:
            raise FileNotFoundError(target)
        with tempfile.TemporaryDirectory(dir=cache) as work:
            part = Path(work) / name
            with urlopen(url, timeout=120) as source, part.open("xb") as out:
                shutil.copyfileobj(source, out)
            if digest(part) != expected:
                raise ValueError(f"Download hash mismatch for {name}")
            part.replace(target)
    if digest(target) != expected:
        raise ValueError(f"Cache hash mismatch for {target}")
    return target


def assemble(dest, cache, offline):
    receipts = []
    for output, url, expected in SOURCES:
        name = output if url.endswith(("/LICENSE", "/README.md")) else url.split("/")[-1]
        source = fetch(cache, name, url, expected, offline)
        receipts.append(dict(file=output or name, url=url, sha256=expected))
        if output:
            shutil.copyfile(source, dest / output)
            continue
        with ZipFile(source) as archive:
            if not name.startswith("msvc_runtime-"):
                archive.extractall(dest)
                continue
            for path in archive.namelist():
                if path.endswith("/licenses/LICENSE"):
                    (dest / "MSVC-LICENSE.txt").write_bytes(archive.read(path))
                elif "/data/Scripts/" in path and path.endswith(".dll"):
                    (dest / Path(path).name).write_bytes(archive.read(path))
    (dest / "sources.json").write_text(json.dumps(receipts, indent=2), encoding="utf-8")
    worker = Path(__file__).resolve().parents[1] / "host/rag_embed.py"
    request = b'{"id":"probe","texts":["offline"],"kind":"query"}\n'
    result = subprocess.run(
        [dest / "python.exe", "-B", "-u", worker, "--assets", dest],
        input=request, capture_output=True, timeout=60,
        env={**os.environ, "PATH": os.environ["SystemRoot"] + r"\System32"},
    )
    if result.returncode:
        raise RuntimeError(f"Offline probe failed ({result.returncode}): {result.stdout!r} {result.stderr!r}")
    ready, response = map(json.loads, result.stdout.splitlines())
    if ready != {"ready": True} or response["id"] != "probe" or len(response["vectors"][0]) != 384:
        raise RuntimeError("Unexpected offline probe response")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="New runtime/rag directory")
    parser.add_argument("--cache", type=Path, required=True, help="Private source download cache")
    parser.add_argument("--offline", action="store_true", help="Require all archives in cache")
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists():
        parser.error(f"Refusing to replace {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    args.cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp) / "rag"
        stage.mkdir()
        assemble(stage, args.cache, args.offline)
        stage.rename(output)
    print(f"Verified offline worker at {output}")


if __name__ == "__main__":
    main()
