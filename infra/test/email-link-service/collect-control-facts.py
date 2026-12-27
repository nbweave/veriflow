#!/usr/bin/env python3
"""SYNTHETIC HARNESS (W1c): copy the sanitized control facts of PASSING full-service runs into committed evidence.

usage: python3 -I collect-control-facts.py <out-dir> <run-evidence-dir>...

One file per run, named <variant>-<namespace>.json. A run is taken only if run-scenario.sh recorded exit 0 for the
whole run, the driver and the observer. The facts are the driver's control-facts.json (codes, counts and statuses only,
see controls.cjs extractFacts); the record adds the run's provenance and the driver's own verdict. The output is
refused if it contains anything shaped like a mailbox address, a link token, a password or a certificate.
"""
import json
import os
import re
import sys

SECRETISH = re.compile(r"token=|/verify\?|@mail\.veriflow\.test|password|BEGIN CERT", re.I)


def load(run, name):
    with open(os.path.join(run, name), encoding="utf-8") as handle:
        return json.load(handle)


def main(out, runs):
    os.makedirs(out, exist_ok=True)
    for run in runs:
        facts, result, scen = load(run, "control-facts.json"), load(run, "result.json"), load(run, "scenario.json")
        variant = scen["variant"]
        if facts["variant"] != variant or (scen["runAllExit"], scen["driverExit"], scen["observerExit"]) != (0, 0, 0):
            raise SystemExit(f"REFUSED: {run} is not a passing run of its own variant")
        positive = variant in ("normal", "replay")
        verdict = result.get("positiveControl") if positive else result
        record = {
            "variant": variant,
            "source": {
                "namespace": scen["namespace"], "harnessCommit": scen["harnessCommit"], "sourceCommit": scen["sourceCommit"],
                "images": scen["images"], "driverExit": scen["driverExit"], "observerExit": scen["observerExit"],
                "elapsedSeconds": result.get("elapsedSeconds"), "controlKnobs": result.get("controlKnobs"),
                "mailScenario": result.get("mailScenario"),
            },
            "expected": {"EMAIL_VERIFIED": verdict["EMAIL_VERIFIED"], "VERIFIED_PUBLIC": verdict["VERIFIED_PUBLIC"],
                         "branch": verdict.get("branch")},
            "facts": facts,
        }
        if variant == "replay":
            record["replay"] = {k: v for k, v in result["replay"].items() if k != "verdict"}
        text = json.dumps(record, indent=2, sort_keys=True) + "\n"
        if SECRETISH.search(text):
            raise SystemExit(f"REFUSED: {run} facts contain a secret-shaped value")
        name = f"{variant}-{scen['namespace']}.json"
        with open(os.path.join(out, name), "w", encoding="utf-8") as handle:
            handle.write(text)
        print("wrote", name)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2:])
