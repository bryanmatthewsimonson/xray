"""Run a client against X-Ray's v1 vectors using only the Python standard library."""

import argparse
import json
import subprocess
import sys
from pathlib import Path


def read_cases(directory):
    cases = {}
    for path in sorted(directory.glob("*.json")):
        group = json.loads(path.read_text(encoding="utf-8"))
        if group["version"] != 1 or not group["cases"]:
            raise ValueError(f"{path.name}: expected nonempty v1 cases")
        for case in group["cases"]:
            key = case["id"]
            if not isinstance(key, str) or not key or key in cases:
                raise ValueError(f"{path.name}: invalid or duplicate id {key!r}")
            cases[key] = {**case, "operation": group["operation"]}
    if not cases:
        raise ValueError(f"No vectors in {directory}")
    return cases


def same_json(left, right):
    # JSON distinguishes booleans from numbers. Python's True == 1 would
    # otherwise allow a client to pass some verification cases by accident.
    if isinstance(left, dict):
        return (isinstance(right, dict) and left.keys() == right.keys()
                and all(same_json(left[k], right[k]) for k in left))
    if isinstance(left, list):
        return (isinstance(right, list) and len(left) == len(right)
                and all(same_json(a, b) for a, b in zip(left, right)))
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    return left == right


def check(cases, responses):
    if not isinstance(responses, list):
        raise ValueError("Expected an array of responses")
    pending = set(cases)
    failures = []
    for row in responses:
        if not isinstance(row, dict) or set(row) != {"id", "result"}:
            raise ValueError("Every response needs exactly id and result")
        key = row["id"]
        if not isinstance(key, str) or key not in pending:
            raise ValueError(f"Unexpected or duplicate response id {key!r}")
        pending.remove(key)
        expected = cases[key]["expected"]
        if not same_json(expected, row["result"]):
            failures.append(f"{key}: expected {expected!r}, received {row['result']!r}")
    return failures + [f"{key}: missing response" for key in sorted(pending)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", action="append", help="limit to one operation (repeatable)")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- COMMAND [ARG ...]")
    args = parser.parse_args()
    command = args.command
    if command[:1] == ["--"]:
        command = command[1:]
    if not command:
        parser.error("supply a client command after --")

    cases = read_cases(Path(__file__).resolve().parent / "v1")
    if args.only:
        unknown = set(args.only) - {c["operation"] for c in cases.values()}
        if unknown:
            parser.error("unknown operations: " + ", ".join(sorted(unknown)))
        cases = {k: c for k, c in cases.items() if c["operation"] in args.only}
    requests = [{k: c[k] for k in ("id", "operation", "args")} for c in cases.values()]
    reply = subprocess.run(command, input=json.dumps(requests, ensure_ascii=False),
                           stdout=subprocess.PIPE, encoding="utf-8", check=True, timeout=60)
    failures = check(cases, json.loads(reply.stdout))
    for failure in failures:
        print(failure, file=sys.stderr)
    scope = ", ".join(args.only) if args.only else "full suite"
    print(f"X-Ray v1 ({scope}) — {len(cases) - len(failures)}/{len(cases)} passed")
    return int(bool(failures))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f"Conformance error: {error}")
