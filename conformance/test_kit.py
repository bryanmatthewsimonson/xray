"""Exercise the public process interface and independently check wire bytes."""

import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path

from run import check, read_cases

HERE = Path(__file__).resolve().parent
RUNNER = [sys.executable, str(HERE / "run.py")]


class ClientTests(unittest.TestCase):
    def test_sdk(self):
        subprocess.run([*RUNNER, "--", "node", str(HERE.parent / "tools/conformance-client.mjs")],
                       check=True)

    def test_independent_hashes(self):
        subprocess.run([*RUNNER, "--only", "canonicalArticleHash", "--only", "articleDTag",
                        "--", sys.executable, str(HERE / "hash_client.py")], check=True)

    def test_client_cannot_skip_all_cases(self):
        for output in ("[]", "null", "not JSON"):
            with self.subTest(output=output):
                result = subprocess.run([*RUNNER, "--only", "articleDTag", "--", sys.executable,
                                         "-c", "import sys; sys.stdin.read(); print(sys.argv[1])", output],
                                        capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                if output == "[]":
                    self.assertIn("d.story: missing response", result.stderr)

    def test_match_by_id_including_null_and_boolean_types(self):
        cases = {"a": {"expected": None}, "b": {"expected": [True, {"confidence": 1}]}}
        a = {"id": "a", "result": None}
        b = {"id": "b", "result": [True, {"confidence": 1.0}]}
        self.assertEqual(check(cases, [b, a]), [])
        for bad in ([1, {"confidence": 1}], [True], [True, {"confidence": True}]):
            self.assertTrue(check(cases, [a, {"id": "b", "result": bad}])[0].startswith("b:"))
        for bad in ([a, a], [{"id": "a"}], [{"id": "other", "result": None}]):
            with self.assertRaises(ValueError):
                check(cases, bad)


class WireTests(unittest.TestCase):
    def test_event_ids_and_capture_references(self):
        cases = read_cases(HERE / "v1")
        for key, case in cases.items():
            if case["operation"] != "verifyEvent" or not case["expected"]:
                continue
            event, = case["args"]
            fields = [0, event["pubkey"], event["created_at"], event["kind"],
                      event["tags"], event["content"]]
            serialized = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
            self.assertEqual(hashlib.sha256(serialized.encode("utf-8")).hexdigest(), event["id"], key)

        capture, = cases["wire.30023-capture-article"]["args"]
        tags = {tag[0]: tag[1] for tag in capture["tags"]}
        header = cases["header.signed-capture"]
        body = cases["hash.signed-capture"]
        self.assertEqual(header["args"], [capture["content"]])
        self.assertEqual(body["args"], [header["expected"]])
        self.assertEqual(body["expected"], tags["x"])
        self.assertEqual(cases["d.story"]["args"], [tags["r"]])
        self.assertEqual(cases["d.story"]["expected"], tags["d"])


if __name__ == "__main__":
    unittest.main()
