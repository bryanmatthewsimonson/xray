"""Minimal independent adapter for the two hashing operations."""

import hashlib
import json
import re
import sys

# ECMAScript whitespace and line terminators differ from Python's default
# rstrip set (notably U+FEFF and U+0085).
END_SPACE = ("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
             "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute(operation, text):
    if operation == "articleDTag":
        return digest(text)[:16]
    if operation == "canonicalArticleHash":
        lines = text.replace("\r\n", "\n").split("\n")
        body = "\n".join(line.rstrip(" \t") for line in lines)
        body = re.sub(r"\n{3,}", "\n\n", body)
        return digest(body.rstrip(END_SPACE))
    raise ValueError(f"Unsupported operation {operation}")


if __name__ == "__main__":
    requests = json.loads(sys.stdin.buffer.read())
    print(json.dumps([{"id": row["id"], "result": compute(row["operation"], *row["args"])}
                      for row in requests]))
