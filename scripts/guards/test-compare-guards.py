#!/usr/bin/env python3
"""Offline comparator unit tests; synthetic data only, never measures CloudCLI."""
from copy import deepcopy
import importlib.util, json, pathlib, subprocess, sys, tempfile, unittest
spec=importlib.util.spec_from_file_location('gate',pathlib.Path(__file__).with_name('compare-guards.py'))
gate=importlib.util.module_from_spec(spec);spec.loader.exec_module(gate)
class TestCompare(unittest.TestCase):
    def setUp(self):
        self.policy=dict(schema=1,baseSHA='a'*40,harnessSHA256='d'*64,fixtureManifestSHA256='c'*64,contracts=['replay'],metrics={'latency':dict(kind='paired',q=.95,minPairs=100,margin=.03),'pack':dict(kind='size')})
        self.a=dict(schema=1,sha='a'*40,env=dict(machine='machine-1',os='x',node='22',browser='pinned',fixtureManifestSHA256='c'*64,harnessSHA256='d'*64,mode='cold',seed='812'),
                    failures=[],unexpectedSkips=[],contracts={'replay':'e'*64},
                    metrics={'latency':{str(i):100.0 for i in range(100)},'pack':300})
        self.b=deepcopy(self.a);self.b['sha']='b'*40
    def result(self): return gate.compare(self.policy,self.a,self.b,'b'*40)[0]
    def test_identical(self): self.assertEqual(self.result(),0)
    def test_fast(self):
        self.b['metrics']['latency']={str(i):70 for i in range(100)};self.assertEqual(self.result(),0)
    def test_slow(self):
        self.b['metrics']['latency']={str(i):101 for i in range(100)};self.assertEqual(self.result(),1)
    def test_tail(self):
        self.b['metrics']['latency']={str(i):125 if i<5 else 100 for i in range(100)};self.assertEqual(self.result(),2)
    def test_contract_delta(self):
        self.b['contracts']['replay']='f'*64;self.assertEqual(self.result(),1)
    def test_pack(self):
        self.b['metrics']['pack']+=1;self.assertEqual(self.result(),1)
    def test_missing(self):
        del self.b['metrics']['pack']
        with self.assertRaises(ValueError): self.result()
    def test_skip(self):
        self.b['unexpectedSkips']=['macOS']
        with self.assertRaises(ValueError): self.result()
    def test_dirty_env(self):
        self.b['env']['os']='different'
        with self.assertRaises(ValueError): self.result()
    def test_unpaired(self):
        del self.b['metrics']['latency']['0']
        with self.assertRaises(ValueError): self.result()
    def test_nonfinite(self):
        self.b['metrics']['latency']['0']=float('nan')
        with self.assertRaises(ValueError): self.result()
    def test_cli_missing_or_wrong_candidate(self):
        with tempfile.TemporaryDirectory() as folder:
            paths=[]
            for key,value in [('policy',self.policy),('base',self.a),('candidate',self.b)]:
                path=pathlib.Path(folder)/key; path.write_text(json.dumps(value)); paths.append(str(path))
            prefix=[sys.executable,gate.__file__,*paths]
            for args in ([],['--candidate-sha','bad'],['--candidate-sha','e'*40]):
                result=subprocess.run([*prefix,*args],capture_output=True,text=True)
                self.assertEqual(result.returncode,2,result.stdout)
            self.assertEqual(subprocess.run([*prefix,'--candidate-sha','b'*40],capture_output=True).returncode,0)
    def test_workflow_propagates_comparison_status(self):
        # Execute the actual compare step with the runner's default bash -e.
        root=pathlib.Path(__file__).resolve().parents[2]
        workflow=(root/'.github/workflows/slim-integration.yml').read_text()
        step=workflow.split('id: compare',1)[1].split('      - ',1)[0]
        script=step.split('run: |',1)[1]
        with tempfile.TemporaryDirectory() as folder:
            work=pathlib.Path(folder)
            guards=work/'trusted/scripts/guards'
            guards.mkdir(parents=True)
            (guards/'compare-guards.py').symlink_to(gate.__file__)
            (guards/'policy.pack.json').write_text(json.dumps(self.policy))
            reports=work/'reports'
            reports.mkdir()
            (reports/'base.json').write_text(json.dumps(self.a))
            for size,status,verdict in [(300,0,'PASS'),(301,1,'REGRESSION'),(None,2,'INVALID')]:
                with self.subTest(verdict=verdict):
                    self.b['metrics']['pack']=size
                    (reports/'candidate.json').write_text(json.dumps(self.b))
                    result=subprocess.run(['bash','-e','-c','CANDIDATE_SHA=' + self.b['sha'] + '\n' + script],
                                          cwd=work,capture_output=True,text=True)
                    self.assertEqual(result.returncode,status,result.stderr)
                    self.assertEqual(json.loads((reports/'comparison.json').read_text())['verdict'],verdict)
    def test_equal_but_untrusted_harness_or_fixture(self):
        for key in ('harnessSHA256','fixtureManifestSHA256'):
            with self.subTest(key=key):
                self.a['env'][key]=self.b['env'][key]='f'*64
                with self.assertRaisesRegex(ValueError,'pinned'): self.result()
                self.a['env'][key]=self.b['env'][key]=self.policy[key]
    def test_old_baseline_report_after_main_advances(self):
        self.policy['baseSHA']='c'*40
        with self.assertRaisesRegex(ValueError,'base SHA differs'): self.result()
    def test_missing_policy_pin(self):
        del self.policy['harnessSHA256']
        with self.assertRaisesRegex(ValueError,'pin'): self.result()
if __name__=='__main__': unittest.main()
