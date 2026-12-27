"""Focused FAKE-Docker controls. No daemon, image, service, TLS, browser or database is executed."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
SOURCE = "1" * 40
IMAGES = {"app": "sha256:" + "a" * 64, "worker": "sha256:" + "b" * 64,
          "fixture": "sha256:" + "c" * 64}

FAKE = r'''
import io,json,os,pathlib,signal,sys,tarfile,time
tool=pathlib.Path(sys.argv[0]).name; a=sys.argv[1:]; root=pathlib.Path(os.environ['FAKE_ROOT'])
statefile=root/'state.json'; state=json.loads(statefile.read_text()) if statefile.exists() else {}
mode=os.environ['FAKE_MODE']; repo=pathlib.Path(os.environ['FAKE_REPO'])
images={'app':'sha256:'+'a'*64,'worker':'sha256:'+'b'*64,'fixture':'sha256:'+'c'*64}
services=['api','worker','fixture','mail','postgres','redis','fixture-tls']
cids={s:str(i+1)*64 for i,s in enumerate(services)}
def save():statefile.write_text(json.dumps(state))
def out(value):print(value);sys.exit(0)
if tool=='sleep' or tool=='chown':sys.exit(0)
if tool=='openssl':
 if a[:2]==['rand','-hex']:out('0123456789abcdef'[:int(a[2])*2])
 out('q'*128)
if tool=='node':
 p=pathlib.Path(a[1]);p.mkdir(parents=True,exist_ok=True)
 for n in ['key','cert','ca']:(p/n).write_text('FAKE-ONLY-'+n)
 out(json.dumps({'leafKeyFile':str(p/'key'),'leafCertFile':str(p/'cert'),'caCertFile':str(p/'ca'),'caFingerprint256':'f'*64}))
if tool=='git':
 if 'status' in a:sys.exit(0)
 if '--show-toplevel' in a:out(str(repo))
 if 'archive' in a:
  with tarfile.open(fileobj=sys.stdout.buffer,mode='w|') as tar:
   for name in ['infra/test/email-link-service','infra/test/isolated-e2e/worker-entrypoint.sh','infra/test/isolated-e2e/Caddyfile','infra/security/playwright-seccomp.json','apps/api/prisma/migrations']:
    tar.add(repo/name,arcname=name)
  sys.exit(0)
 if 'rev-parse' in a:out('1'*40)
 raise RuntimeError('UNEXPECTED_FAKE_GIT')
if tool!='docker':raise RuntimeError('UNEXPECTED_FAKE_TOOL')
with (root/'docker.jsonl').open('a') as f:f.write(json.dumps(a)+'\n')
if a[:2]==['image','inspect']:
 selected=a[-1]
 if mode=='image-nonzero':sys.exit(17)
 if selected in images.values():
  if '.Id' in a[a.index('--format')+1]:out(selected)
  out('1'*40)
 # Baseline mutable tags are initially right, then drift at startup.
 role='app' if selected.startswith('elk-app:') else 'worker' if selected.startswith('elk-worker:') else 'fixture'
 if '.Id' in ' '.join(a):out(images[role])
 out('1'*40)
if a[0]=='compose':
 ns=a[a.index('-p')+1];envfile=pathlib.Path(a[a.index('--env-file')+1]);state['ns']=ns
 values=dict(l.split('=',1) for l in envfile.read_text().splitlines() if '=' in l)
 run=pathlib.Path(values['ELK_RUN']);state['run']=str(run);save()
 command=a[a.index('--env-file')+2:]
 if command[0]=='--profile':command=command[2:]
 if command[0]=='up':
  state['up']=True;state['selectedSubnet']=values['ELK_SUBNET'];state['startupImages']={s:values[k] for s,k in [('api','ELK_APP_TAG'),('worker','ELK_WORKER_TAG'),('fixture','ELK_FIXTURE_TAG')]};save()
  if mode.startswith('trap-') and not state.get('signalled'):
   state['signalled']=True;save();os.kill(os.getppid(),signal.SIGTERM);time.sleep(.2)
  if 'worker' in command:
   (run/'artifacts/worker-heartbeat.json').write_text('{"ready":true}')
  sys.exit(0)
 if command[0]=='down':
  state['downCalled']=True
  if mode.endswith('down-fail'):save();sys.exit(19)
  state['up']=False;save();sys.exit(0)
 if command[0]=='logs':out('{"ready":true} elk-fixture-start')
 if command[0]=='ps':
  service=command[-1];post=state.get('driverRan',False); phase='post' if post else 'pre'
  if '-a' in command and service=='api':
   if mode==phase+'-ps-nonzero':sys.exit(13)
   if mode==phase+'-missing':sys.exit(0)
   if mode==phase+'-multiple':out(cids[service]+'\n'+'e'*64)
   if mode=='post-cid' and post:out('d'*64)
  out(cids[service])
 if command[0]=='run':
  if '/harness/run-email-link.cjs' in command:
   state['driverRan']=True;save();(run/'evidence/driver.json').write_text('{"fakeDriverExit":0}')
  sys.exit(0)
 raise RuntimeError('UNEXPECTED_FAKE_COMPOSE')
if a[0]=='inspect':
 cid=a[-1];post=state.get('driverRan',False);phase='post' if post else 'pre';service=next((s for s,c in cids.items() if c==cid),'api')
 fmt=a[a.index('--format')+1] if '--format' in a else a[a.index('-f')+1] if '-f' in a else None
 if fmt and 'Health' in fmt:out('healthy')
 if fmt and '.State.Running' in fmt and '"Id"' not in fmt:out('true')
 if mode==phase+'-inspect-nonzero' and service=='api':sys.exit(14)
 image=images.get({'api':'app','worker':'worker','fixture':'fixture'}.get(service,''),'sha256:'+'f'*64)
 if service=='api' and (mode==phase+'-mismatch' or (mode=='tag-drift' and state.get('startupImages',{}).get('api','').startswith('elk-'))):image='sha256:'+'e'*64
 project='foreign' if mode==phase+'-project' and service=='api' else state.get('ns','elk01234567')
 actualservice='other' if mode==phase+'-service' and service=='api' else service
 info={'Id':cid,'Image':image,'project':project,'service':actualservice,'user':'1000:1000','networks':{},'ports':{},'exitCode':0,'running':True}
 if fmt:out(json.dumps(info))
 # Original inline collector's full-inspect representation, DATA only.
 out(json.dumps([{'Id':cid,'Image':image,'Config':{'User':'1000:1000'},'NetworkSettings':{'Networks':{}},'HostConfig':{'PortBindings':{}},'State':{'ExitCode':0,'Running':True}}]))
if a[0]=='exec':sys.exit(0)
kind='containers' if a[0]=='ps' else 'networks' if a[:2]==['network','ls'] else 'volumes' if a[:2]==['volume','ls'] else None
if kind:
 if '--filter' not in a:sys.exit(0) # initial free-network check, no external discovery
 selector=a[a.index('--filter')+1]
 if state.get('downCalled') and kind=='volumes' and selector.startswith('label='):
  if mode.endswith('receipt-fail'):
   filename='cleanup.json' if mode.endswith('final-receipt-fail') else 'cleanup-before-removal.json'
   (root/'evidence'/('nomail-'+state['ns'])/filename).mkdir(exist_ok=True)
 if mode.startswith('namespace-') and not state.get('up') and kind=='containers':
  if mode=='namespace-unknown' and selector.startswith('label='):sys.exit(21)
  if mode=='namespace-malformed' and selector.startswith('name='):out('invalid-container-output')
  if mode=='namespace-name' and selector.startswith('name='):out('e'*12)
  if mode=='namespace-project' and selector.startswith('label='):out('e'*12)
  if mode=='namespace-both':out('e'*12)
 if mode.endswith('census-fail') and state.get('downCalled') and kind=='containers':sys.exit(21)
 if mode.endswith('leftover') and state.get('downCalled') and kind=='containers':out('e'*12)
 sys.exit(0)
raise RuntimeError('UNEXPECTED_FAKE_DOCKER')
'''


class RunnerBindings(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='elk-binding-control-')
        self.root = Path(self.tmp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        for tool in ('docker', 'git', 'node', 'openssl', 'sleep', 'chown'):
            path = self.bin / tool
            path.write_text('#!' + sys.executable + '\n' + textwrap.dedent(FAKE))
            path.chmod(0o700)
        self.env = {'PATH': str(self.bin) + ':/usr/bin:/bin',
                    'LANG': 'C.UTF-8', 'FAKE_ROOT': str(self.root), 'FAKE_REPO': str(REPO),
                    'FAKE_MODE': 'match'}
        self.manifest = self.root / 'manifest.json'
        self.manifest.write_text(json.dumps({'schema': 'elk-image-build/v1', 'synthetic': True,
            'sourceCommit': SOURCE, 'images': {k: {'id': v, 'tag': 'elk-' + k + ':old'} for k, v in IMAGES.items()},
            'browser': {'headlessShellSha256': 'f' * 64}}))

    def tearDown(self):
        self.tmp.cleanup()

    def run_runner(self, mode, baseline=False):
        self.env['FAKE_MODE'] = mode
        runner = HERE / 'run-scenario.sh'
        if baseline:
            runner = self.root / 'baseline.sh'
            # Read the committed predecessor as source, never execute a real Docker call.
            raw = subprocess.check_output(['/usr/bin/git', '-C', str(REPO), 'show',
                                            'e337752cf87b5b4f461481b697bf02bdeb08d78f:infra/test/email-link-service/run-scenario.sh'],
                                           env={'PATH': '/usr/bin:/bin', 'GIT_OPTIONAL_LOCKS': '0'})
            runner.write_bytes(raw)
        result = subprocess.run(['/bin/bash', str(runner), 'nomail', str(self.manifest),
                                 str(self.root / 'runs'), str(self.root / 'evidence')], env=self.env,
                                capture_output=True, text=True, timeout=40)
        evidence = next((self.root / 'evidence').iterdir())
        cleanup_path = evidence / 'cleanup.json'
        cleanup = json.loads(cleanup_path.read_text()) if cleanup_path.is_file() else None
        state = json.loads((self.root / 'state.json').read_text()) if (self.root / 'state.json').exists() else {}
        return result, evidence, cleanup, state

    def test_positive_real_entrypoint_uses_immutable_ids_and_checks_both_phases(self):
        result, evidence, cleanup, state = self.run_runner('match')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(state['driverRan'])
        self.assertEqual(state['startupImages'], {'api': IMAGES['app'], 'worker': IMAGES['worker'], 'fixture': IMAGES['fixture']})
        for filename in ('containers-before-driver.json', 'containers.json'):
            self.assertTrue(json.loads((evidence / filename).read_text())['_binding']['passed'])
        self.assertEqual(cleanup['cleanupStatus'], 'COMPLETE')
        pre_remove = json.loads((evidence / 'cleanup-before-removal.json').read_text())
        self.assertEqual(pre_remove['removalObservation'], 'NOT_YET_OBSERVED')
        self.assertEqual(pre_remove['composeDownExit'], 0)
        self.assertFalse((self.root / 'runs/elk01234567').exists())

    def test_initial_union_collision_or_unknown_never_owns_or_runs_compose(self):
        for mode in ('namespace-name', 'namespace-project', 'namespace-both', 'namespace-unknown', 'namespace-malformed'):
            with self.subTest(mode=mode):
                self.tearDown(); self.setUp()
                result, evidence, cleanup, state = self.run_runner(mode)
                self.assertNotEqual(result.returncode, 0)
                calls = [json.loads(line) for line in (self.root / 'docker.jsonl').read_text().splitlines()]
                self.assertFalse(any(call[0] == 'compose' for call in calls))
                self.assertFalse(state.get('downCalled', False))
                self.assertFalse(cleanup['namespaceOwned'])
                self.assertTrue((self.root / 'runs/elk01234567').exists())
                census = json.loads((evidence / 'namespace-before.json').read_text())
                self.assertFalse(census['confirmedEmpty'])
                if mode == 'namespace-both':
                    self.assertEqual(census['remaining']['containers'], 1)  # union, not double-counted
                if mode in ('namespace-unknown', 'namespace-malformed'):
                    self.assertIsNone(census['remaining']['containers'])

    def test_explicit_single_subnet_and_invalid_input(self):
        self.env['ELK_SUBNET'] = '172.30.147.0/24'
        result, evidence, _, state = self.run_runner('match')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(state['selectedSubnet'], '172.30.147.0/24')
        self.assertEqual(json.loads((evidence / 'network-selected.json').read_text())['subnet'], '172.30.147.0/24')
        self.tearDown(); self.setUp()
        self.env['ELK_SUBNET'] = '172.30.0.0/16'
        result, _, cleanup, state = self.run_runner('match')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(state.get('up', False))
        self.assertFalse(state.get('downCalled', False))
        self.assertTrue(cleanup['namespaceOwned'])  # empty namespace, but setup never reached lifecycle commands

    def test_pre_bindings_refuse_before_driver(self):
        for suffix in ('mismatch', 'missing', 'multiple', 'inspect-nonzero', 'ps-nonzero', 'project', 'service'):
            with self.subTest(suffix=suffix):
                # Each complete runner action has its own fresh fake namespace/state/evidence.
                self.tearDown(); self.setUp()
                result, evidence, cleanup, state = self.run_runner('pre-' + suffix)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(state.get('driverRan', False))
                self.assertFalse(json.loads((evidence / 'containers-before-driver.json').read_text())['_binding']['passed'])
                self.assertTrue(state['downCalled'])

    def test_post_bindings_fail_even_after_driver_zero(self):
        for suffix in ('mismatch', 'missing', 'multiple', 'inspect-nonzero', 'ps-nonzero', 'project', 'service', 'cid'):
            with self.subTest(suffix=suffix):
                self.tearDown(); self.setUp()
                result, evidence, cleanup, state = self.run_runner('post-' + suffix)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(state['driverRan'])
                scenario = json.loads((evidence / 'scenario.json').read_text())
                self.assertEqual(scenario['driverExit'], 0)
                self.assertEqual(scenario['runAllExit'], 0)
                self.assertNotEqual(scenario['imageBindingExit'], 0)
                self.assertTrue(state['downCalled'])

    def test_mutable_tag_drift_cannot_change_startup(self):
        result, _, _, state = self.run_runner('tag-drift')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(state['startupImages']['api'], IMAGES['app'])

    def test_predecessor_drift_is_a_fake_control_reproduction_only(self):
        result, evidence, _, _ = self.run_runner('tag-drift', baseline=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(json.loads((evidence / 'containers.json').read_text())['api']['imageMatchesRecorded'])

    def test_predecessor_failed_census_falsely_removed_run_in_fake_control(self):
        result, _, cleanup, _ = self.run_runner('census-fail', baseline=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(cleanup['remaining']['containers'], 0)
        self.assertFalse((self.root / 'runs/elk01234567').exists())

    def test_normal_cleanup_unknown_or_nonempty_preserves_run(self):
        for mode in ('down-fail', 'census-fail', 'leftover', 'receipt-fail'):
            with self.subTest(mode=mode):
                self.tearDown(); self.setUp()
                result, _, cleanup, state = self.run_runner(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(state['driverRan'])
                self.assertEqual(cleanup['cleanupStatus'], 'INCOMPLETE_OR_UNKNOWN')
                self.assertIsNone(cleanup['runDirRemoveExit'])
                self.assertTrue((self.root / 'runs/elk01234567').exists())
                self.assertFalse(cleanup['runDirSecretsDeleted'])
                if mode == 'census-fail':
                    self.assertIsNone(cleanup['remaining']['containers'])

    def test_trap_cleanup_preserves_unknowns_and_propagates_signal(self):
        for mode in ('trap-down-fail', 'trap-census-fail', 'trap-leftover', 'trap-receipt-fail', 'trap-match'):
            with self.subTest(mode=mode):
                self.tearDown(); self.setUp()
                result, _, cleanup, state = self.run_runner(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(cleanup['teardownPath'], 'trap')
                self.assertEqual(cleanup['interrupted'], 'SIGTERM')
                self.assertEqual(cleanup['exitStatus'], 143)
                self.assertTrue(state['downCalled'])
                self.assertEqual((self.root / 'runs/elk01234567').exists(), mode != 'trap-match')

    def test_final_cleanup_receipt_failure_is_nonzero_with_safe_pre_receipt_retained(self):
        for mode in ('final-receipt-fail', 'trap-final-receipt-fail'):
            with self.subTest(mode=mode):
                self.tearDown(); self.setUp()
                result, evidence, cleanup, state = self.run_runner(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertIsNone(cleanup)
                self.assertTrue((evidence / 'cleanup-before-removal.json').is_file())
                self.assertTrue(state['downCalled'])

    def test_manifest_and_real_image_inspect_nonzero_refuse(self):
        self.env['FAKE_MODE'] = 'image-nonzero'
        out = self.root / 'validated.json'
        run = subprocess.run([sys.executable, '-I', str(HERE / 'image-bindings.py'), 'images',
                              str(self.manifest), str(out)], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertFalse(out.exists())
        self.env['FAKE_MODE'] = 'match'
        manifest = json.loads(self.manifest.read_text()); manifest['images']['app']['id'] = 'mutable:tag'
        self.manifest.write_text(json.dumps(manifest))
        before = (self.root / 'docker.jsonl').read_bytes()
        run = subprocess.run([sys.executable, '-I', str(HERE / 'image-bindings.py'), 'images',
                              str(self.manifest), str(out)], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual((self.root / 'docker.jsonl').read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
