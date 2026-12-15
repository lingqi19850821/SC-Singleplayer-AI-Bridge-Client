"""Offline multilingual E5 encoder. One UTF-8 JSON request per line."""

import argparse
import json
import os
from pathlib import Path
from queue import SimpleQueue
import sys
from threading import Thread


# Neutral text, identical in meaning across both languages. Raw multilingual E5
# cosines have a high language-specific floor even for unrelated short texts.
# Estimate that shared component once per prefix, never from a user's notes.
ANCHORS = (
    ('How do I do this?', 'What happens next?', 'When can this be used?',
     'Notes about the situation.', 'Find the available options.', 'The details are as follows.',
     'What is the best way?', 'Important information.'),
    ('如何操作？', '接下来会发生什么？', '什么情况下可以使用？', '相关情况的记录。',
     '查找可用的选项。', '具体内容如下。', '有什么好办法？', '重要信息。'),
)


class Encoder:
    def __init__(self, assets):
        os.environ.update(OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1",
                          MKL_NUM_THREADS="1", TOKENIZERS_PARALLELISM="false")
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        self.np = np
        self.tokenizer = Tokenizer.from_file(str(assets / "tokenizer.json"))
        self.tokenizer.no_truncation()
        self.tokenizer.no_padding()
        self.bos = self.tokenizer.token_to_id("<s>")
        self.eos = self.tokenizer.token_to_id("</s>")
        self.prefix = {kind: self.tokens(kind + ":") for kind in ("query", "passage")}
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(2, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.add_session_config_entry("session.inter_op.allow_spinning", "0")
        self.session = ort.InferenceSession(str(assets / "model.onnx"), options,
                                            providers=["CPUExecutionProvider"])
        self.uses_type_ids = any(item.name == "token_type_ids" for item in self.session.get_inputs())
        if self.bos is None or self.eos is None or self.session.get_outputs()[0].shape[-1] != 384:
            raise ValueError("incompatible_assets")

    def tokens(self, text):
        return self.tokenizer.encode(text, add_special_tokens=False).ids

    def chunks(self, kind, text):
        # Keep the tokenizer's actual whitespace handling at the prefix boundary.
        prefix = self.prefix[kind]
        tokens = self.tokens(kind + ": " + text)
        if tokens[:len(prefix)] != prefix:
            raise ValueError("unexpected_prefix")
        room = 512 - len(prefix) - 2
        start = len(prefix)
        for pos in range(start, max(start + 1, len(tokens)), room):
            payload = tokens[pos:pos + room]
            yield [self.bos, *prefix, *payload, self.eos], max(1, len(payload))

    def raw(self, kind, text):
        np = self.np
        total = np.zeros(384, dtype=np.float64)
        # No padding or cross-text dynamic quantization. Every token is attended.
        for ids, weight in self.chunks(kind, text):
            tokens = np.asarray([ids], dtype=np.int64)
            feed = {"input_ids": tokens, "attention_mask": np.ones_like(tokens)}
            if self.uses_type_ids:
                feed["token_type_ids"] = np.zeros_like(tokens)
            states = self.session.run(None, feed)[0][0]
            total += states.mean(axis=0) * weight
        norm = np.linalg.norm(total)
        if not np.isfinite(norm) or norm <= 0:
            raise ValueError("invalid_embedding")
        return total / norm

    def center(self):
        self.offset = {(kind, language): self.np.mean([self.raw(kind, s) for s in texts], axis=0)
                       for kind in self.prefix for language, texts in enumerate(ANCHORS)}

    def vector(self, kind, text):
        vector = self.raw(kind, text)
        if hasattr(self, 'offset'):
            language = int(any('\u3400' <= char <= '\u9fff' for char in text))
            vector -= self.offset[kind, language]
            vector /= self.np.linalg.norm(vector)
        return vector.tolist()


def owner_input():
    # The caller owns a dedicated pipe. Its loss must interrupt even a long
    # inference. Standalone batch mode drains input normally.
    lines = SimpleQueue()

    def read():
        try:
            for line in sys.stdin.buffer:
                lines.put(line)
        finally:
            os._exit(0)

    Thread(target=read, daemon=True).start()
    return iter(lines.get, None)


def process(encoder, line):
    try:
        request = json.loads(line.decode("utf-8"))
    except (ValueError, RecursionError):
        return {"id": None, "error": "invalid_json"}
    if not isinstance(request, dict) or not isinstance(request.get("id"), str):
        return {"id": None, "error": "invalid_request"}
    identifier = request["id"]
    kind = request.get("kind")
    texts = request.get("texts")
    if (kind not in ("query", "passage") or not isinstance(texts, list)
            or not all(isinstance(text, str) for text in texts)):
        return {"id": identifier, "error": "invalid_request"}
    try:
        vectors = [encoder.vector(kind, text) for text in texts]
        return {"id": identifier, "vectors": vectors}
    except Exception:
        return {"id": identifier, "error": "inference_failed"}


def emit(response):
    payload = json.dumps(response, allow_nan=False, separators=(",", ":"))
    sys.stdout.buffer.write(payload.encode("ascii") + b"\n")
    sys.stdout.buffer.flush()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--owned", action="store_true")
    parser.add_argument("--center", action="store_true")
    args = parser.parse_args()
    try:
        encoder = Encoder(args.assets)
        if args.center:
            encoder.center()
    except Exception as exc:
        print(f"E5 initialization failed ({type(exc).__name__})", file=sys.stderr)
        emit({"id": None, "error": "load_failed"})
        return 1
    # Import native runtimes before starting a blocking stdin read. On Windows
    # the C runtime may need the same descriptor lock during DLL startup.
    lines = owner_input() if args.owned else sys.stdin.buffer
    emit({"ready": True})
    for line in lines:
        emit(process(encoder, line))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(1)
