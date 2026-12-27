#!/usr/bin/env python3
"""SYNTHETIC HARNESS (W1): scan everything a run would publish for that run's own generated secrets.

usage: python3 -I scan-evidence.py <run-dir> <staged-dir> <evidence-dir>

run-scenario.sh stages every evidence file (receipts, results, oracles, observer output, the driver-role task output
that may carry ELK_DEBUG_ERRORS stacks, ...) in a private 0700 dir inside the run dir. This scanner builds the run's
secret list from the run dir itself (synthetic passwords and session secret, every value of the service env files
including the bare PostgreSQL password, the worker callback token, the fixture store's link tokens, session ids and
password hashes, the mail TLS key) and counts each value, plus the verification token pattern, in:

  - every staged file: a clean file is copied into <evidence-dir>; a file with any hit is WITHHELD (never copied);
  - the service logs and the compose down log: counted and reported only (they stay private, as before).

It writes <evidence-dir>/log-scan.json (counts and file names only, never a value). Exit 0 when nothing was withheld,
1 when at least one staged file was withheld, 2 on a usage or setup error (then nothing is published).
"""
import json
import os
import re
import shutil
import stat
import sys

MIN_SECRET_LENGTH = 16
TOKEN_PATTERN = re.compile(rb"token=[A-Za-z0-9_-]{8,}")
SECRET_FILES = (('operator-password', 'private/operator-password'),
                ('fixture-session-secret', 'fixture-private/fixture-session-secret'),
                ('mailbox-password', 'private/mailbox-password'),
                ('worker-callback-token', 'private/worker-callback-token'),
                ('original-account-password', 'private/original-account-password'))
ENV_FILES = ('postgres.env', 'api.env', 'worker.env', 'driver.env')
MAX_FILE_BYTES = 64 * 1024 * 1024


def read_text(path):
    with open(path, 'rb') as handle:
        return handle.read().decode('utf-8', errors='replace')


def secrets_of(run):
    """(kind, value) pairs of every generated secret this run holds; values shorter than MIN_SECRET_LENGTH are not
    scannable without false hits (none of the generated ones is that short)."""
    found = []
    for kind, rel in SECRET_FILES:
        path = os.path.join(run, rel)
        if os.path.isfile(path):
            found.append((kind, read_text(path).strip()))
    for name in ENV_FILES:
        path = os.path.join(run, 'env', name)
        if not os.path.isfile(path):
            continue
        for line in read_text(path).splitlines():
            if '=' not in line:
                continue
            key, value = line.split('=', 1)
            value = value.strip()
            found.append(('env:' + key.strip(), value))
            # The bare password inside a connection string, not only the whole URL.
            match = re.match(r'^[a-z]+://[^:/@]+:([^@]+)@', value)
            if match:
                found.append(('env:' + key.strip() + ':password', match.group(1)))
    store_dir = os.path.join(run, 'fixture-data')
    if os.path.isdir(store_dir):
        for name in sorted(os.listdir(store_dir)):
            if not name.endswith('.json') or name == 'oracle.json':
                continue
            try:
                store = json.loads(read_text(os.path.join(store_dir, name)))
            except ValueError:
                continue
            if not isinstance(store, dict):
                continue
            for item in store.get('verifications') or []:
                if isinstance(item, dict):
                    found += [('fixture:verification-' + k, item[k]) for k in ('token', 'code') if isinstance(item.get(k), str)]
            for item in store.get('decoyLinks') or []:
                if isinstance(item, dict) and isinstance(item.get('token'), str):
                    found.append(('fixture:decoy-token', item['token']))
            for item in store.get('sessions') or []:
                if isinstance(item, dict) and isinstance(item.get('id'), str):
                    found.append(('fixture:session-id', item['id']))
            for item in store.get('users') or []:
                if isinstance(item, dict) and isinstance(item.get('passwordHash'), str):
                    found.append(('fixture:password-hash', item['passwordHash']))
    key_path = os.path.join(run, 'mail-private', 'tls.key')
    if os.path.isfile(key_path):
        found += [('mail-tls-key', line.strip()) for line in read_text(key_path).splitlines()
                  if line.strip() and not line.startswith('-----')]
    unique, seen = [], set()
    for kind, value in found:
        if len(value) >= MIN_SECRET_LENGTH and value not in seen:
            seen.add(value)
            unique.append((kind, value))
    return unique


def scan_bytes(data, needles):
    return sum(data.count(needle) for needle in needles), len(TOKEN_PATTERN.findall(data))


def scan_file(path, needles):
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
        return None
    with open(path, 'rb') as handle:
        return scan_bytes(handle.read(), needles)


def main(argv):
    if len(argv) != 4:
        sys.stderr.write('usage: scan-evidence.py <run-dir> <staged-dir> <evidence-dir>\n')
        return 2
    run, staged, evidence = argv[1:]
    if not (os.path.isdir(run) and os.path.isdir(staged) and os.path.isdir(evidence)):
        sys.stderr.write('scan-evidence: missing directory\n')
        return 2
    secrets = secrets_of(run)
    needles = [value.encode() for _, value in secrets]
    kinds = {}
    for kind, _ in secrets:
        kinds[kind] = kinds.get(kind, 0) + 1
    report = {'schema': 'elk-secret-scan/v2', 'secretValuesScanned': len(secrets),
              'secretKinds': dict(sorted(kinds.items())),
              'secretHitsPerLog': {}, 'verificationTokenPatternHitsPerLog': {},
              'downLog': None, 'evidenceFiles': {}, 'published': [], 'withheld': []}
    logs = os.path.join(run, 'logs')
    if os.path.isdir(logs):
        for name in sorted(os.listdir(logs)):
            counts = scan_file(os.path.join(logs, name), needles)
            if counts is not None:
                report['secretHitsPerLog'][name], report['verificationTokenPatternHitsPerLog'][name] = counts
    down = os.path.join(run, 'down.log')
    if os.path.isfile(down):
        hits, tokens = scan_file(down, needles)
        report['downLog'] = {'secretHits': hits, 'tokenPatternHits': tokens}
    for name in sorted(os.listdir(staged)):
        source = os.path.join(staged, name)
        counts = scan_file(source, needles)
        if counts is None:
            # Not a regular bounded file: never published.
            report['evidenceFiles'][name] = {'secretHits': None, 'tokenPatternHits': None, 'published': False}
            report['withheld'].append(name)
            continue
        hits, tokens = counts
        clean = hits == 0 and tokens == 0
        report['evidenceFiles'][name] = {'secretHits': hits, 'tokenPatternHits': tokens, 'published': clean}
        if clean:
            target = os.path.join(evidence, name)
            if os.path.lexists(target):
                os.unlink(target)
            shutil.copyfile(source, target)
            os.chmod(target, 0o644)
            report['published'].append(name)
        else:
            report['withheld'].append(name)
    with open(os.path.join(evidence, 'log-scan.json'), 'w') as handle:
        json.dump(report, handle, indent=2)
        handle.write('\n')
    return 1 if report['withheld'] else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
