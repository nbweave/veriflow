#!/usr/bin/env python3
"""Recorded image/CID checks for this synthetic runner, not a Docker/OS attestation."""
import argparse
import json
import re
import subprocess
import sys

IMAGE = re.compile(r"sha256:[0-9a-f]{64}\Z")
CID = re.compile(r"[0-9a-f]{64}\Z")
REQUIRED = {"api": "app", "worker": "worker", "fixture": "fixture"}
SERVICES = (*REQUIRED, "mail", "postgres", "redis", "fixture-tls")
FORMAT = ('{"Id":{{json .Id}},"Image":{{json .Image}},'
          '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
          '"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
          '"user":{{json .Config.User}},"networks":{{json .NetworkSettings.Networks}},'
          '"ports":{{json .HostConfig.PortBindings}},'
          '"exitCode":{{json .State.ExitCode}},"running":{{json .State.Running}}}')


class Refusal(Exception):
    def __init__(self, code, docker_exit=None):
        super().__init__(code)
        self.docker_exit = docker_exit


def need(value, code):
    if not value:
        raise Refusal(code)


def read(path):
    with open(path, "rb") as handle:
        raw = handle.read(1024 * 1024 + 1)
    need(len(raw) <= 1024 * 1024, "JSON_BOUND")
    return json.loads(raw)


def write(path, value):
    with open(path, "x") as handle:
        json.dump(value, handle, indent=2)
        handle.write("\n")


def docker(*args):
    result = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=20)
    if result.returncode != 0:
        raise Refusal("DOCKER_NONZERO", result.returncode)
    need(len(result.stdout) <= 1024 * 1024, "DOCKER_OUTPUT_BOUND")
    return result.stdout.strip()


def image_ids(value):
    need(type(value) is dict and value.get("schema") == "elk-validated-images/v1", "VALIDATED_IMAGES_REQUIRED")
    for role in REQUIRED.values():
        need(isinstance(value["images"][role], str) and IMAGE.fullmatch(value["images"][role]), "IMAGE_ID")
    return value["images"]


def images(args):
    value = read(args.manifest)
    need(value.get("schema") == "elk-image-build/v1" and value.get("synthetic") is True, "IMAGE_MANIFEST")
    source = value["sourceCommit"]
    need(isinstance(source, str) and re.fullmatch(r"[0-9a-f]{40}", source), "SOURCE_COMMIT")
    ids = {role: value["images"][role]["id"] for role in REQUIRED.values()}
    normalized = {"schema": "elk-validated-images/v1", "sourceCommit": source, "images": ids,
                  "browser": {"headlessShellSha256": value["browser"]["headlessShellSha256"]}}
    image_ids(normalized)
    need(isinstance(normalized["browser"]["headlessShellSha256"], str)
         and re.fullmatch(r"[0-9a-f]{64}", normalized["browser"]["headlessShellSha256"]), "BROWSER_HASH")
    for want in ids.values():
        have = docker("image", "inspect", "--format", "{{.Id}}", want)
        need(have == want, "IMAGE_INSPECT_ID")
        revision = docker("image", "inspect", "--format",
                          '{{index .Config.Labels "org.opencontainers.image.revision"}}', want)
        need(revision == source, "IMAGE_REVISION")
    write(args.output, normalized)


def containers(args):
    ids = image_ids(read(args.images))
    need(re.fullmatch(r"elk[0-9a-f]{8}", args.project), "PROJECT_NAME")
    before = None
    errors = []
    if args.before:
        try:
            before = read(args.before)
            need(before["_binding"]["passed"] is True and before["_binding"]["project"] == args.project,
                 "BEFORE_BINDING_INVALID")
        except (OSError, ValueError, KeyError, TypeError, Refusal):
            errors.append({"service": None, "code": "BEFORE_BINDING_INVALID"})
    out = {}
    for service in SERVICES:
        try:
            found = docker("compose", "-p", args.project, "-f", args.compose, "--env-file", args.env,
                           "ps", "-a", "-q", service).split()
            if not found and service not in REQUIRED:
                out[service] = None
                continue
            need(len(found) == 1 and CID.fullmatch(found[0]), "EXACT_ONE_CID_REQUIRED")
            cid = found[0]
            info = json.loads(docker("inspect", "--format", FORMAT, cid))
            need(info["Id"] == cid, "CONTAINER_ID_MISMATCH")
            need(info["project"] == args.project and info["service"] == service, "COMPOSE_LABEL_MISMATCH")
            want = ids[REQUIRED[service]] if service in REQUIRED else None
            out[service] = {"containerId": cid, "imageId": info["Image"],
                            "imageMatchesRecorded": info["Image"] == want if want else None,
                            "user": info["user"], "networks": sorted(info["networks"] or {}),
                            "ports": info["ports"] or {}, "exitCode": info["exitCode"], "running": info["running"]}
            if want:
                need(info["Image"] == want, "IMAGE_MISMATCH")
                if args.before:
                    need(before is not None and before[service]["containerId"] == cid, "CID_CHANGED_OR_UNBOUND")
        except (OSError, ValueError, KeyError, TypeError, Refusal, subprocess.SubprocessError) as error:
            code = str(error) if isinstance(error, Refusal) else "INSPECT_OR_RECORD_ERROR"
            errors.append({"service": service, "code": code,
                           "dockerExitCode": error.docker_exit if isinstance(error, Refusal) else None})
            out.setdefault(service, {"bindingError": code})
    out["_binding"] = {"project": args.project, "checkpoint": "after" if args.before else "before",
                       "passed": not errors, "errors": errors}
    write(args.output, out)
    need(not errors, "CONTAINER_BINDING_FAILED")


def census(args):
    """Counts are known only after a successful exact-namespace query; never turn an error into zero."""
    need(re.fullmatch(r"elk[0-9a-f]{8}", args.project), "PROJECT_NAME")
    queries = {"containers": ["ps", "-a"], "networks": ["network", "ls"], "volumes": ["volume", "ls"]}
    selectors = {"name": f"name=^/?{args.project}($|-)",
                 "project": f"label=com.docker.compose.project={args.project}"}
    remaining, commands = {}, {}
    for kind, query in queries.items():
        found, known = set(), True
        commands[kind] = {}
        for label, selector in selectors.items():
            code, count = None, None
            try:
                result = subprocess.run(["docker", *query, "--filter", selector, "-q"],
                                        capture_output=True, text=True, timeout=20)
                code = result.returncode
                if code == 0 and len(result.stdout) <= 1024 * 1024:
                    lines = result.stdout.split()
                    valid = all(re.fullmatch(r"[0-9a-f]{12,64}", line) for line in lines) if kind != "volumes" else all(
                        re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", line) for line in lines)
                    if valid:
                        count = len(lines)
                        found.update(lines)
            except (OSError, subprocess.SubprocessError):
                pass
            known = known and count is not None
            commands[kind][label] = {"exitCode": code, "count": count}
        remaining[kind] = len(found) if known else None
    complete = all(count is not None for count in remaining.values())
    empty = complete and all(count == 0 for count in remaining.values())
    write(args.output, {"namespace": args.project, "complete": complete,
                        "remaining": remaining, "commands": commands, "confirmedEmpty": empty})
    need(empty, "CLEANUP_INCOMPLETE_OR_UNKNOWN")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    image = commands.add_parser("images")
    image.add_argument("manifest")
    image.add_argument("output")
    check = commands.add_parser("containers")
    for name in ("images", "project", "compose", "env", "output"):
        check.add_argument(name)
    check.add_argument("--before")
    cleanup = commands.add_parser("census")
    cleanup.add_argument("project")
    cleanup.add_argument("output")
    args = parser.parse_args()
    try:
        {"images": images, "containers": containers, "census": census}[args.command](args)
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Refusal, subprocess.SubprocessError) as error:
        # Never print Docker stderr, Config.Env or arbitrary exception/manifest text.
        print(str(error) if isinstance(error, Refusal) else "IMAGE_BINDING_SETUP_ERROR", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
