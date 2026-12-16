"""Records what emet-py's redaction and masking return, so this SDK's tests compare against Python's own output.

Run it with a checkout of emet-py (https://github.com/FUSEis/emet-py) at the commit to match:

    uv run --project ../emet-py python scripts/record-vectors.py ../emet-py

The inputs are kept by hand: the first column of each case in redaction_vectors.json, and masking_inputs.json. The
expected outputs are always written by this script. Every value is synthetic.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

FIXTURES = Path(__file__).resolve().parent.parent / "tests" / "fixtures"
EMET_KEY = "ab12CD34.0123456789abcdefABCDEF0123456789"


def read(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text("utf-8"))


def write(name: str, value: Any) -> None:
    (FIXTURES / name).write_text(json.dumps(value, indent=1) + "\n", "utf-8")


def redaction_vectors(old: dict[str, Any]) -> dict[str, Any]:
    from emet_sdk import _redact as r

    nested = json.loads(json.dumps(old["scrub"]["in"]))
    # JSON has no infinity; the test puts it back the same way
    nested["nested"][0]["n"] = float("inf")
    scrub = r.Scrubber((EMET_KEY,))
    out = scrub(nested)
    return {
        "redact": [[text, *r.redact(text)] for text, *_ in old["redact"]],
        "redact_with_key": [[text, *r.redact(text, (EMET_KEY,))] for text, *_ in old["redact_with_key"]],
        "clean": [[text, r.clean_text(text)] for text, _ in old["clean"]],
        "media": [[kind, data, r.media_descriptor(kind, data)] for kind, data, _ in old["media"]],
        "keys": [[key, bool(r.SENSITIVE_KEY.match(key))] for key, _ in old["keys"]],
        "base64_run": [[text, bool(r.BASE64_RUN.match(text))] for text, _ in old["base64_run"]],
        "scrub": {"in": old["scrub"]["in"], "out": out, "count": scrub.redactions},
    }


def masking_vectors(inputs: dict[str, Any]) -> dict[str, Any]:
    from emet_sdk import Redaction
    from emet_sdk._envelope import build_envelope
    from emet_sdk._redact import Scrubber
    from tests.fixtures import load_turn

    rules = {name: Redaction(key=inputs["key"], **options) for name, options in inputs["rules"].items()}

    def text(name: str, value: str) -> dict[str, Any]:
        counts: dict[str, int] = {}
        return {"rules": name, "in": value, "out": rules[name].text(value, counts), "counts": counts}

    def scrubbed(name: str, value: Any) -> dict[str, Any]:
        scrub = Scrubber((), rules[name])
        out = scrub(value)
        return {"rules": name, "in": value, "out": out, "counts": scrub.counts, "redactions": scrub.redactions}

    def envelope(name: str, fixture: str) -> dict[str, Any]:
        built = build_envelope(load_turn(read(f"{fixture}.spans.json")), (), rules[name], inputs["service_name"])
        # Each SDK names itself
        del built["resource"]["telemetry.sdk.name"], built["resource"]["telemetry.sdk.version"]
        return {"rules": name, "fixture": fixture, "envelope": built}

    return {
        "key": inputs["key"],
        "service_name": inputs["service_name"],
        "rules": inputs["rules"],
        "placeholders": {name: rule.placeholder_names for name, rule in rules.items() if rule.placeholder_names},
        "text": [text(name, value) for name, values in inputs["text"].items() for value in values],
        "scrub": [scrubbed(name, value) for name, values in inputs["scrub"].items() for value in values],
        "envelopes": [envelope(name, fixture) for name in inputs["envelopes"] for fixture in inputs["fixtures"]],
    }


def main() -> None:
    emet_py = Path(sys.argv[1]).resolve()
    sys.path[:0] = [str(emet_py / "src"), str(emet_py)]
    commit = subprocess.run(
        ["git", "-C", str(emet_py), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()
    write("redaction_vectors.json", redaction_vectors(read("redaction_vectors.json")))
    write("masking_vectors.json", {"emet_py": commit, **masking_vectors(read("masking_inputs.json"))})


if __name__ == "__main__":
    main()
