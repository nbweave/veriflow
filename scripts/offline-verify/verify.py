#!/usr/bin/env python3
"""Finite source suites. No downloads, inherited DB URLs or remote Docker contexts.
Native lanes have effects: original Chromium and/or one disposable local PG17.
The tls lane runs node:test files; as root it runs them as an unprivileged uid.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
SUITES = json.loads((HERE / 'suites.json').read_text())
PG_IMAGE = 'postgres:17-alpine@sha256:979c4379dd698aba0b890599a6104e082035f98ef31d9b9291ec22f2b13059ca'
DB_KEYS = ('DATABASE_URL', 'CANONICAL_CONSISTENCY_TEST_DATABASE_URL',
           'EMAIL_VERIFICATION_TEST_DATABASE_URL', 'EMAIL_VERIFICATION_PRODUCER_TEST_DATABASE_URL',
           'EMAIL_VERIFICATION_PRODUCER_E2E_DATABASE_URL', 'EMAIL_VERIFICATION_OTP_E2E_DATABASE_URL',
           'EMAIL_VERIFICATION_OTP_REVIEW_DATABASE_URL')
# tls lane child uid/gid when the runner is root: Chromium's sandbox refuses
# uid 0 and --no-sandbox is not an acceptable workaround.
UNPRIVILEGED_ID = 65534
RUN = None
ENV = None
COMMANDS = []
TEST_RESULTS = []
BROWSER = None
PG = None

class Failure(Exception):
    pass

def need(ok, code):
    if not ok:
        raise Failure(code)

def command(argv, stem, timeout=30, acceptable=(0,)):
    """Bound only this command's logs/session; not a universal descendant jail."""
    logfile = RUN / (stem + '.log')
    deadline = time.monotonic() + timeout
    total = 0
    child = None
    try:
        with logfile.open('xb') as output:
            child = subprocess.Popen([str(x) for x in argv], cwd=ROOT, env=ENV,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, close_fds=True,
                                     start_new_session=True)
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while selector.get_map():
                    need(time.monotonic() < deadline, 'COMMAND_TIMEOUT_' + stem)
                    for key, _ in selector.select(.2):
                        raw = os.read(key.fileobj.fileno(), 65536)
                        if not raw:
                            selector.unregister(key.fileobj)
                            continue
                        need(total + len(raw) <= 8 * 1024 * 1024, 'COMMAND_LOG_BOUND_' + stem)
                        need(output.write(raw) == len(raw), 'COMMAND_LOG_WRITE')
                        total += len(raw)
                code = child.wait(timeout=max(.1, deadline - time.monotonic()))
        record = {'step': stem, 'exitCode': code, 'log': str(logfile), 'bytes': total}
        COMMANDS.append(record)
        need(code in acceptable, 'COMMAND_FAILED_' + stem)
        return logfile.read_bytes()
    except BaseException:
        if child is not None and child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=3)
        COMMANDS.append({'step': stem, 'status': 'FAILED_OR_INTERRUPTED',
                         'log': str(logfile), 'bytes': total,
                         'detachedBrowserReturn': 'UNKNOWN_IF_FORCED'})
        raise
    finally:
        if child is not None and child.stdout is not None:
            child.stdout.close()

def prepare(selected_lane):
    global RUN, ENV
    os.umask(0o077)
    for relative in ('.env', '.env.local', 'apps/api/.env', 'apps/worker/.env'):
        need(not (ROOT / relative).exists(), 'AMBIENT_DOTENV_' + relative)
    need(shutil.which('node'), 'NODE_MISSING')
    need((ROOT / 'node_modules/vitest/vitest.mjs').is_file(), 'INSTALL_WORKSPACE_DEPENDENCIES_FIRST')
    # The tls lane imports no workspace package build output.
    need(selected_lane == 'tls' or (ROOT / 'packages/shared/dist/index.js').is_file(), 'BUILD_SHARED_FIRST')
    RUN = Path(tempfile.mkdtemp(prefix='veriflow-offline-'))
    home = RUN / 'home'
    home.mkdir(mode=0o700)
    # Select the ordinary installed browser cache BEFORE replacing child HOME.
    cache = os.environ.get('PLAYWRIGHT_BROWSERS_PATH')
    if not cache:
        cache = str(Path(os.environ.get('XDG_CACHE_HOME', Path.home() / '.cache')) / 'ms-playwright')
    ENV = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': str(home),
           'TMPDIR': str(RUN), 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
           'TZ': 'UTC', 'CI': '1', 'NODE_ENV': 'test',
           'PLAYWRIGHT_BROWSERS_PATH': cache, 'NODE_OPTIONS': '--max-old-space-size=4096',
           'EMAIL_CONFIRMATION_E2E_BASELINE': '0'}
    for lane in ('unit', 'browser', 'pg', 'browserPg', 'tls'):
        need(type(SUITES[lane]) is list and len(set(SUITES[lane])) == len(SUITES[lane]), 'SUITE_SHAPE')
        for name in SUITES[lane]:
            need((ROOT / name).is_file() and name not in SUITES['held'], 'SUITE_FILE_MISSING_OR_HELD')
    print('Private evidence: ' + str(RUN), flush=True)

def browser_prerequisite():
    global BROWSER
    report = RUN / 'browser-prerequisite.json'
    command(['node', HERE / 'browser-info.mjs', report], 'browser-prerequisite', 45)
    need(report.is_file() and report.stat().st_size <= 1048576, 'BROWSER_REPORT_MISSING')
    BROWSER = json.loads(report.read_bytes())
    need(BROWSER.get('originalCloseResolved') is True and type(BROWSER.get('browserVersion')) is str,
         'BROWSER_IDENTITY_INCOMPLETE')
    print('Playwright ' + BROWSER['sdkVersion'] + '; actual Chromium ' + BROWSER['browserVersion'], flush=True)
    print('SDK-declared Chromium path: ' + BROWSER['resolvedSdkDeclaredExecutable']
          + '; launched process executable not observed', flush=True)

def run_tests(files, stem, unit=False, extra_args=()):
    report = RUN / (stem + '.json')
    argv = ['node', ROOT / 'node_modules/vitest/vitest.mjs', 'run', '--config', ROOT / 'vitest.config.ts',
            '--maxWorkers=1', '--no-file-parallelism', '--reporter=json', '--outputFile=' + str(report),
            *extra_args, *files]
    command(argv, stem, 600)
    need(report.is_file() and report.stat().st_size <= 16 * 1024 * 1024, 'VITEST_REPORT_MISSING_OR_OVERSIZE')
    data = json.loads(report.read_bytes())
    need(data.get('success') is True and data.get('numFailedTests') == 0, 'VITEST_RESULT_FAILED')
    seen = set()
    passed = 0
    skipped = []
    historical_not_applicable = []
    historical_seen = set()
    historical_expected = {(name, title) for name in files
                           for title in SUITES['historicalBaseOnlySkips'].get(name, [])}
    all_cases = set()
    for result in data.get('testResults', []):
        path = Path(result['name']).resolve()
        relative = str(path.relative_to(ROOT))
        need(relative in files and relative not in seen, 'VITEST_FILE_SELECTION')
        seen.add(relative)
        rows = result.get('assertionResults')
        need(type(rows) is list and rows, 'VITEST_EMPTY_FILE')
        for test in rows:
            title = test.get('title')
            need(type(title) is str, 'VITEST_TITLE')
            all_cases.add((relative, title))
            pair = (relative, title)
            if not unit and pair in historical_expected:
                need(ENV.get('EMAIL_CONFIRMATION_E2E_BASELINE') == '0', 'BASELINE_MODE_MUST_STAY_OFF')
                need(test.get('status') in ('pending', 'skipped'), 'HISTORICAL_BASE_CASE_RAN_ON_CURRENT_PRODUCT')
                need(pair not in historical_seen, 'DUPLICATE_HISTORICAL_BASE_CASE')
                historical_seen.add(pair)
                historical_not_applicable.append({'file': relative, 'title': title,
                    'classification': 'HISTORICAL_BASE_ONLY_NOT_APPLICABLE_TO_CURRENT_PRODUCT',
                    'countedAsPassed': False})
            elif test.get('status') == 'passed':
                passed += 1
            else:
                allowed = unit and title in SUITES['unitKnownSkips'].get(relative, [])
                need(allowed and test.get('status') in ('pending', 'skipped'), 'UNEXPECTED_SKIP_OR_FAILURE')
                skipped.append({'file': relative, 'title': title})
    need(seen == set(files) and passed > 0, 'VITEST_FILES_OR_TESTS_MISSING')
    need(historical_seen == historical_expected, 'HISTORICAL_BASE_CASE_MISSING')
    if unit:
        expected = {(f, title) for f, titles in SUITES['unitKnownSkips'].items() for title in titles}
        need(expected.issubset(all_cases), 'KNOWN_GATED_CASE_MISSING')
    TEST_RESULTS.append({'suite': stem, 'files': len(files), 'passed': passed,
                         'knownSkippedCases': skipped,
                         'historicalNotApplicableCases': historical_not_applicable,
                         'unexpectedSkips': 0,
                         'report': str(report)})
    print(stem + ': ' + str(passed) + ' passed, ' + str(len(skipped))
          + ' known unit skips, ' + str(len(historical_not_applicable))
          + ' historical base-only cases not applicable (not passes)', flush=True)

def node_test_counts(rows, files):
    """Require each file's child harness summary, never just its pass wrapper."""
    need(rows and all(row['outcome'] == 'pass' and row['skip'] is False and row['todo'] is False
                      for row in rows), 'NODE_TEST_FAILED_SKIPPED_OR_EMPTY')
    per_file = {}
    summaries = {}
    for row in rows:
        if row['kind'] not in ('test', 'file-summary'):
            continue
        name = row['file'] or ''
        name = Path(name[len('file://'):] if name.startswith('file://') else name).resolve()
        need(name.is_relative_to(ROOT), 'NODE_TEST_FILE_OUTSIDE_ROOT')
        relative = str(name.relative_to(ROOT))
        need(relative in files, 'NODE_TEST_FILE_SELECTION')
        if row['kind'] == 'file-summary':
            need(relative not in summaries, 'NODE_TEST_DUPLICATE_FILE_SUMMARY')
            summaries[relative] = row['counts']
        else:
            per_file[relative] = per_file.get(relative, 0) + 1
    need(set(per_file) == set(files) == set(summaries), 'NODE_TEST_FILES_OR_TESTS_MISSING')
    for relative, count in per_file.items():
        summary = summaries[relative]
        need(type(summary.get('tests')) is int and summary['tests'] == count
             and type(summary.get('passed')) is int and summary['passed'] == count
             and all(summary.get(key) == 0 for key in ('failed', 'cancelled', 'skipped', 'todo')),
             'NODE_TEST_FILE_SUMMARY_MISMATCH')
    return per_file


def run_node_tests(files):
    """tls lane: node:test files in one serial invocation, every test must pass.
    No browser prerequisite launch: the selected browser file records its own
    sandboxed launch. As root, the child runs as UNPRIVILEGED_ID with its own
    0700 HOME/TMPDIR, because the RUN directory is private to this runner."""
    global ENV
    for tool in ('openssl', 'certutil'):
        need(shutil.which(tool, path=ENV['PATH']), 'PREREQUISITE_MISSING_' + tool)
    need(Path('/bin/sh').is_file() and Path('/proc/self/stat').is_file(), 'PREREQUISITE_MISSING_SH_OR_PROC')
    privileged = os.geteuid() == 0
    prefix = []
    if privileged:
        setpriv = shutil.which('setpriv', path=ENV['PATH'])
        need(setpriv, 'PREREQUISITE_MISSING_setpriv')
        prefix = [setpriv, '--reuid=' + str(UNPRIVILEGED_ID), '--regid=' + str(UNPRIVILEGED_ID),
                  '--clear-groups', '--']
    child = Path(tempfile.mkdtemp(prefix='veriflow-tls-child-'))
    (child / 'home').mkdir(mode=0o700)
    if privileged:
        for path in (child, child / 'home'):
            os.chown(path, UNPRIVILEGED_ID, UNPRIVILEGED_ID)
    results = child / 'node-test.jsonl'
    tls_evidence = child / 'normal-tls-evidence.json'
    argv = [*prefix, shutil.which('node', path=ENV['PATH']), '--test', '--test-concurrency=1',
            '--test-reporter=spec', '--test-reporter-destination=stdout',
            '--test-reporter=' + str(HERE / 'node-test-jsonl-reporter.mjs'),
            '--test-reporter-destination=' + str(results), *files]
    parent_env = ENV
    ENV = {**parent_env, 'HOME': str(child / 'home'), 'TMPDIR': str(child),
           'NORMAL_TLS_EVIDENCE_FILE': str(tls_evidence)}
    try:
        command(argv, 'tls-node-test', 600)
    finally:
        ENV = parent_env
        for source in (results, tls_evidence):
            if source.is_file() and not source.is_symlink() and source.stat().st_size <= 16 * 1024 * 1024:
                shutil.copyfile(source, RUN / source.name)
    need((RUN / results.name).is_file(), 'NODE_TEST_REPORT_MISSING')
    rows = [json.loads(line) for line in (RUN / results.name).read_text().splitlines() if line.strip()]
    per_file = node_test_counts(rows, files)
    normal_tls = None
    if 'infra/test/normal-tls/normal-tls-proxy.test.mjs' in files:
        need((RUN / tls_evidence.name).is_file(), 'NORMAL_TLS_EVIDENCE_MISSING')
        recorded = json.loads((RUN / tls_evidence.name).read_bytes())
        need(type(recorded.get('browserVersion')) is str, 'NORMAL_TLS_BROWSER_IDENTITY_MISSING')
        normal_tls = {key: recorded.get(key) for key in
                      ('node', 'playwright', 'playwrightBrowsersPath', 'browserVersion', 'observedExecutable',
                       'observedArgv', 'openssl', 'certutil', 'nss', 'uid')}
        normal_tls['cases'] = [{key: case.get(key) for key in
                                ('case', 'status', 'navigationError', 'securityDetails', 'proxyLog',
                                 'originHttpRequests', 'nssListing')} for case in recorded.get('cases', [])]
    TEST_RESULTS.append({'suite': 'tls', 'files': len(files), 'passed': sum(per_file.values()),
                         'passedPerFile': per_file, 'knownSkippedCases': [], 'unexpectedSkips': 0,
                         'childUid': UNPRIVILEGED_ID if privileged else os.geteuid(), 'childDir': str(child),
                         'report': str(RUN / results.name), 'normalTls': normal_tls})
    print('tls: ' + str(sum(per_file.values())) + ' passed in ' + str(len(per_file)) + ' files; child uid '
          + str(TEST_RESULTS[-1]['childUid']), flush=True)
    if normal_tls:
        print('Playwright ' + str(normal_tls['playwright']) + '; sandboxed Chromium ' + normal_tls['browserVersion']
              + ' at ' + str(normal_tls['observedExecutable']), flush=True)

def docker(*args, stem, timeout=30, acceptable=(0,)):
    need(PG is not None, 'PG_CONTEXT_MISSING')
    return command([PG['docker'], '--config', PG['dockerConfig'], '--host',
                    'unix:///var/run/docker.sock', *args], stem, timeout, acceptable)

def pg_fixture():
    global PG
    executable = shutil.which('docker')
    need(executable, 'DOCKER_MISSING')
    config = RUN / 'docker-config'
    config.mkdir(mode=0o700)
    token = secrets.token_hex(8)
    PG = {'docker': executable, 'dockerConfig': str(config), 'token': token,
          'container': None, 'name': 'ec_pg_' + token, 'password': secrets.token_hex(24), 'databases': []}
    image = json.loads(docker('image', 'inspect', PG_IMAGE, stem='pg-cached-image'))
    need(type(image) is list and len(image) == 1 and image[0].get('Os') == 'linux', 'PG_IMAGE_IDENTITY')
    PG['imageId'] = image[0]['Id']
    password = RUN / 'pg-password'
    password.write_text(PG['password'])
    # World-readable file is within private0700 RUN and mounted as one read-only
    # file, so image's named postgres UID can read it without adding capabilities.
    password.chmod(0o444)
    migrations = ROOT / 'apps/api/prisma/migrations'
    sql = sorted(migrations.glob('*/migration.sql'))
    need(sql and all(p.is_file() and not p.is_symlink() for p in sql), 'MIGRATION_INPUTS')
    PG['migrationInputs'] = [{'path': str(p.relative_to(ROOT)),
                              'sha256': hashlib.sha256(p.read_bytes()).hexdigest()} for p in sql]
    created = docker('create', '--pull=never', '--name', 'ec_pg_' + token,
                     '--label', 'veriflow.offline.fixture=' + token, '--network=bridge',
                     '--publish', '127.0.0.1::5432', '--user=postgres', '--read-only',
                     '--cap-drop=ALL', '--security-opt=no-new-privileges',
                     '--cpus=1', '--memory=768m', '--memory-swap=768m', '--shm-size=128m',
                     '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m,mode=1777',
                     # Pinned Alpine image postgres user is70:70. Both the image
                     # init SQL client and final server use the standard socket.
                     '--tmpfs', '/var/run/postgresql:rw,nosuid,nodev,noexec,size=16m,mode=3775,uid=70,gid=70',
                     '--log-driver=local', '--log-opt=max-size=1m', '--log-opt=max-file=1', '--log-opt=compress=false',
                     '--mount', 'type=bind,src=' + str(password) + ',dst=/run/ec-password,readonly',
                     '--mount', 'type=bind,src=' + str(migrations) + ',dst=/migrations,readonly',
                     '--env', 'PGDATA=/tmp/ec-pgdata', '--env', 'POSTGRES_USER=ec_owner',
                     '--env', 'POSTGRES_DB=postgres', '--env', 'POSTGRES_PASSWORD_FILE=/run/ec-password',
                     '--env', 'POSTGRES_INITDB_ARGS=--auth-local=trust --auth-host=scram-sha-256',
                     PG_IMAGE, 'postgres', '-c', 'unix_socket_directories=/var/run/postgresql',
                     stem='pg-create')
    identifier = created.decode().strip()
    need(len(identifier) == 64 and all(c in '0123456789abcdef' for c in identifier), 'PG_CONTAINER_ID')
    PG['container'] = identifier
    docker('start', identifier, stem='pg-start')
    deadline = time.monotonic() + 45
    ready = False
    sequence = 0
    while time.monotonic() < deadline:
        sequence += 1
        state = json.loads(docker('inspect', '--format', '{{json .State}}', identifier,
                                  stem='pg-startup-state-' + str(sequence),
                                  timeout=min(5, max(.1, deadline - time.monotonic()))))
        need(type(state) is dict and type(state.get('Running')) is bool,
             'PG_STARTUP_STATE_UNKNOWN')
        PG['startupLastState'] = {key: state.get(key) for key in
                                  ('Status', 'Running', 'ExitCode', 'Pid', 'OOMKilled')}
        need(state['Running'], 'PG_EXITED_DURING_STARTUP')
        # Final PID1 postgres first, then readiness; never accept the entrypoint's
        # temporary init server as final service readiness.
        comm = docker('exec', identifier, 'cat', '/proc/1/comm',
                      stem='pg-pid1-' + str(sequence), acceptable=(0, 1),
                      timeout=min(5, max(.1, deadline - time.monotonic())))
        if comm.strip() == b'postgres':
            status = docker('exec', identifier, 'pg_isready', '-h', '/var/run/postgresql', '-U', 'ec_owner', '-d', 'postgres',
                            stem='pg-ready-' + str(sequence), acceptable=(0, 1, 2, 3),
                            timeout=min(5, max(.1, deadline - time.monotonic())))
            if COMMANDS[-1].get('exitCode') == 0 and b'accepting connections' in status:
                ready = True
                break
        time.sleep(.3)
    need(ready, 'PG_READY_DEADLINE')
    inspected = json.loads(docker('inspect', identifier, stem='pg-config-read'))[0]
    ports = inspected['NetworkSettings']['Ports']
    bindings = ports.get('5432/tcp')
    need(ports.keys() == {'5432/tcp'} and type(bindings) is list and len(bindings) == 1
         and bindings[0]['HostIp'] == '127.0.0.1', 'PG_NOT_LOOPBACK_ONLY')
    need(inspected['Image'] == PG['imageId'] and inspected['Config']['Labels'].get('veriflow.offline.fixture') == token,
         'PG_OWNERSHIP')
    PG['port'] = int(bindings[0]['HostPort'])
    need(0 < PG['port'] < 65536, 'PG_PORT')
    version = docker('exec', identifier, 'psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1',
                     '-h', '/var/run/postgresql', '-U', 'ec_owner', '-d', 'postgres', '-c', 'SHOW server_version_num',
                     stem='pg-version')
    need(version.strip().isdigit() and 170000 <= int(version.strip()) < 180000, 'PG_NOT_17')
    PG['serverVersionNum'] = int(version.strip())
    return sql

def run_pg_files(files):
    sql = pg_fixture()
    for index, name in enumerate(files, 1):
        database = 'ec_' + PG['token'] + '_' + str(index)
        PG['databases'].append(database)
        docker('exec', PG['container'], 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
               '-h', '/var/run/postgresql', '-U', 'ec_owner', '-d', 'postgres', '-c', 'CREATE DATABASE "' + database + '"',
               stem='pg-create-db-' + str(index))
        argv = ['exec', PG['container'], 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
                '-h', '/var/run/postgresql', '-U', 'ec_owner', '-d', database]
        for path in sql:
            argv += ['-f', '/migrations/' + str(path.relative_to(ROOT / 'apps/api/prisma/migrations'))]
        docker(*argv, stem='pg-migrate-' + str(index), timeout=90)
        # No outer --single-transaction: migration files own their transactions.
        url = 'postgresql://ec_owner:' + quote(PG['password'], safe='') + '@127.0.0.1:' + str(PG['port']) + '/' + database
        for key in DB_KEYS:
            ENV[key] = url
        run_tests([name], 'pg-file-' + str(index))
        for key in DB_KEYS:
            ENV.pop(key, None)

def stop_pg():
    if PG is None or PG['container'] is None:
        return
    identifier = PG['container']
    obj = json.loads(docker('inspect', identifier, stem='pg-before-stop'))[0]
    need(obj['Config']['Labels'].get('veriflow.offline.fixture') == PG['token']
         and obj['Image'] == PG['imageId'], 'REFUSE_UNOWNED_PG_STOP')
    errors = []
    try:
        docker('logs', identifier, stem='pg-server-log')
    except BaseException as error:
        errors.append(error)
    # A log read failure must not suppress this exact owned container stop.
    try:
        docker('stop', '--time=10', identifier, stem='pg-owned-stop', timeout=15)
    except BaseException as error:
        errors.append(error)
    try:
        final = json.loads(docker('inspect', identifier, stem='pg-after-stop'))[0]
        need(final['State']['Running'] is False and final['State']['Pid'] == 0, 'PG_STOP_UNKNOWN')
        PG['stopped'] = True
        PG['finalExitCode'] = final['State']['ExitCode']
        need(final['State']['ExitCode'] == 0 and final['State'].get('OOMKilled') is False,
             'PG_STOP_NONZERO_OR_OOM')
    except BaseException as error:
        errors.append(error)
    # Keep exact exited container/logs; tmpfs data is intentionally disposable.
    if errors:
        raise errors[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('lane', nargs='?', default='unit', choices=('unit', 'browser', 'pg', 'browser-pg', 'tls'))
    parser.add_argument('--only', action='append', default=[], metavar='EXACT_MANIFEST_FILE',
                        help='Repeat for a literal nonunit lane file; execution retains manifest order.')
    args = parser.parse_args()
    lane_key = 'browserPg' if args.lane == 'browser-pg' else args.lane
    frozen_files = SUITES[lane_key]
    need(not args.only or args.lane != 'unit', 'ONLY_NOT_ALLOWED_FOR_UNIT')
    need(len(args.only) == len(set(args.only)), 'DUPLICATE_ONLY_FILE')
    need(all(name in frozen_files for name in args.only), 'ONLY_FILE_OUTSIDE_FROZEN_LANE')
    selected_files = [name for name in frozen_files if not args.only or name in args.only]
    need(bool(selected_files), 'EMPTY_FILE_SELECTION')
    selection_mode = 'FULL_FROZEN_LANE' if selected_files == frozen_files else 'PARTIAL_FROZEN_LANE_SUBSET'
    prepare(args.lane)
    first = None
    try:
        if args.lane == 'unit':
            run_tests(selected_files, 'unit', unit=True)
        elif args.lane == 'tls':
            run_node_tests(selected_files)
        else:
            browser_prerequisite()
            if args.lane == 'browser':
                for index, name in enumerate(selected_files, 1):
                    run_tests([name], 'browser-file-' + str(index))
            else:
                run_pg_files(selected_files)
    except BaseException as error:
        first = str(error) if isinstance(error, Failure) else type(error).__name__
    finally:
        try:
            stop_pg()
        except BaseException as error:
            if first is None:
                first = str(error) if isinstance(error, Failure) else type(error).__name__
    public_pg = {k: v for k, v in PG.items() if k != 'password'} if PG else None
    result = {'status': 'PASS_SELECTED_OFFLINE_SUITE' if first is None else 'FAIL',
              'lane': args.lane, 'selectionMode': selection_mode,
              'selectedFiles': selected_files, 'fullLaneFiles': frozen_files,
              'notSelectedFiles': [name for name in frozen_files if name not in selected_files],
              'baselineMode': 'CURRENT_PRODUCT_BASELINE_ENV_0',
              'firstFailure': first, 'commands': COMMANDS,
              'tests': TEST_RESULTS, 'browserPrerequisite': BROWSER, 'postgres': public_pg,
              'heldNativeInputExcluded': SUITES['held'], 'evidenceRoot': str(RUN)}
    (RUN / 'summary.json').write_text(json.dumps(result, indent=2) + '\n')
    print(result['status'] + '; summary ' + str(RUN / 'summary.json'), flush=True)
    return 0 if first is None else 1

if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Failure as error:
        print('Prerequisite/refusal: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
