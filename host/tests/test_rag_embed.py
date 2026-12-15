"""Offline checks of the actual packaged E5 process, using only synthetic input."""

import json
import math
import os
from pathlib import Path
import subprocess
import unittest


HOST = Path(os.environ.get("SCAPI_TEST_HOST_ROOT", Path(__file__).resolve().parents[1])).resolve()
DEFAULT_RUNTIME = HOST.parent / "runtime"
RAG = Path(os.environ.get("SCAPI_RAG_RUNTIME", DEFAULT_RUNTIME / "rag")).resolve()
COMMAND = [RAG / "python.exe", "-B", "-u", HOST / "rag_embed.py", "--assets"]


def encode(identifier, kind, texts):
    return json.dumps(dict(id=identifier, kind=kind, texts=texts), ensure_ascii=False).encode()


def cosine(a, b):
    return sum(x * y for x, y in zip(a, b, strict=True))


class TestOfflineEmbeddings(unittest.TestCase):
    def invoke(self, *lines, assets=RAG, center=False):
        env = {"SystemRoot": os.environ["SystemRoot"], "PATH": os.environ["SystemRoot"] + r"\System32",
               "PYTHONHOME": "X:/nonexistent", "PYTHONPATH": "X:/nonexistent"}
        return subprocess.run([*COMMAND, assets, *(["--center"] if center else [])],
                              input=b"\n".join(lines) + b"\n" if lines else b"",
                              capture_output=True, env=env, cwd=HOST, timeout=60)

    def replies(self, *lines, **options):
        result = self.invoke(*lines, **options)
        self.assertEqual(result.returncode, 0, result.stderr)
        ready, *replies = map(json.loads, result.stdout.splitlines())
        self.assertEqual(ready, {"ready": True})
        self.assertEqual(len(replies), len(lines))
        for reply in replies:
            for vector in reply.get("vectors", []):
                self.assertEqual(len(vector), 384)
                self.assertTrue(all(map(math.isfinite, vector)))
                self.assertAlmostEqual(cosine(vector, vector), 1.0, places=6)
        return replies

    def test_centered_queries_reject_same_language_distractors(self):
        docs = ["An airplane carries passengers over a lake.", "补给站在右边。", "热键可以将部队分组。"]
        queries = ["用飞机运送乘客越过湖面", "How do hotkeys group soldiers?", "trigger solar eclipse"]
        rows, questions = self.replies(encode("d", "passage", docs), encode("q", "query", queries), center=True)
        scores = [[cosine(q, p) for p in rows["vectors"]] for q in questions["vectors"]]
        self.assertGreater(scores[0][0], max(scores[0][1:]))
        self.assertGreater(scores[1][2], max(scores[1][:2]))
        self.assertLess(max(scores[2]), 0.375)

    def test_multilingual_retrieval_and_batch_order(self):
        docs = ["Repair damaged buildings using nearby workers.",
                "Large cargo ships transport passengers across oceans.",
                "Bananas grow in tropical climates."]
        queries = ["如何修复受损建筑？", "海上客运交通", "¿Dónde crecen los plátanos?"]
        passages, questions, repeat, different = self.replies(
            encode("文档", "passage", docs), encode("9007199254740993", "query", queries),
            encode("repeat", "query", queries[:1]), encode("other", "passage", queries[:1]))
        self.assertEqual(passages["id"], "文档")
        self.assertEqual(questions["id"], "9007199254740993")
        self.assertEqual(len(passages["vectors"]), len(docs))
        self.assertEqual(len(questions["vectors"]), len(queries))
        for idx, query in enumerate(questions["vectors"]):
            scores = [cosine(query, doc) for doc in passages["vectors"]]
            self.assertEqual(scores.index(max(scores)), idx, scores)
        first = questions["vectors"][0]
        self.assertAlmostEqual(cosine(first, repeat["vectors"][0]), 1.0, places=6)
        self.assertLess(cosine(first, different["vectors"][0]), 0.999999)

    def test_same_first_550_words_different_tail(self):
        start = "building " * 550
        [response] = self.replies(encode("long", "passage", [start * 2, start + "bananas " * 550]))
        a, b = response["vectors"]
        self.assertLess(cosine(a, b), 0.999)

    def test_malformed_then_valid_and_empty_batches(self):
        result = self.replies(
            b"\xff", b"{", b"null", encode(12, "query", ["query"]), encode("k", "other", ["x"]),
            encode("t", "query", ["valid", None]), encode("e", "passage", []),
            encode("ok", "query", ["", "文字\n\nnewline", "A" * 5]))
        self.assertEqual(result[:2], [{"id": None, "error": "invalid_json"}] * 2)
        self.assertEqual(result[2:4], [{"id": None, "error": "invalid_request"}] * 2)
        self.assertEqual(result[4:6], [{"id": key, "error": "invalid_request"} for key in ("k", "t")])
        self.assertEqual(result[6], {"id": "e", "vectors": []})
        self.assertEqual(result[7]["id"], "ok")
        self.assertEqual(len(result[7]["vectors"]), 3)

    def test_missing_assets_no_false_ready_and_clean_restart(self):
        failed = self.invoke(encode("secret", "query", ["private"]), assets=RAG / "missing")
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(json.loads(failed.stdout), {"id": None, "error": "load_failed"})
        self.assertNotIn(b"private", failed.stderr)
        [after] = self.replies(encode("after", "query", ["a new request"]))
        self.assertEqual(after["id"], "after")
        self.assertEqual(len(after["vectors"]), 1)

    def test_eof_with_no_requests(self):
        self.assertEqual(self.replies(), [])


if __name__ == "__main__":
    unittest.main()
