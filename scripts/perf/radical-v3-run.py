#!/usr/bin/env python3
"""Independent, serial end-to-end ABBA runner. Invoke from the frozen harness checkout.
  python3 radical-v3-run.py REPO BASE_SHA CANDIDATE_SHA NEW_REPORT_DIR
Candidate '-' collects a standalone baseline, not a comparison PASS.
Requires exact Node24/npm11 and Playwright+Chrome, no credentials or real provider.
"""
import hashlib,json,os,pathlib,subprocess,sys,tempfile
P=pathlib.Path
HERE=P(__file__).resolve().parent
FROZEN_BASE='70b98159a0229a98d4c33e957ee0831ded67051f'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def command(args,env=None,cwd=None):
 return subprocess.check_output(args,env=env,cwd=cwd,text=True).strip()
def main():
 repo=P(sys.argv[1]).resolve();base=sys.argv[2];candidate=sys.argv[3];out=P(sys.argv[4]).resolve()
 assert base==FROZEN_BASE
 out.mkdir(parents=True,exist_ok=False)
 assert command(['node','-v'])=='v24.22.1' and command(['npm','-v'])=='11.19.1'
 assert 'PLAYWRIGHT_MODULE' in os.environ,'PLAYWRIGHT_MODULE must point to independent installed Playwright'
 runtime=P(os.environ.get('V3_RUNTIME_HARNESS',str(HERE.parent/'experiment/facts/runtime/turn-trace.mts'))).resolve()
 assert runtime.is_file(), 'frozen runtime fixture not found'
 assert not os.environ.get('V3_SMOKE') and not os.environ.get('V3_NODE_PROFILE')
 m={'schema':1,'base':base,'candidate':None if candidate=='-' else candidate,'rounds':[],'throughputRounds':[],'sha256':{p.name:sha(p) for p in [HERE/'radical-browser-v3.mjs',HERE/'radical-v3-package.py',HERE/'radical-v3-compare.py',runtime]},'baselineOnly':candidate=='-'}
 packages={};packageDirs={}
 for key,commit in [('A',base),('B',candidate)]:
  if commit=='-':continue
  existing=os.environ.get('V3_EXISTING_BASE') if key=='A' else None
  manifest_dir=P(existing).resolve() if existing else out/('package-'+key)
  if not existing:subprocess.run([sys.executable,str(HERE/'radical-v3-package.py'),str(repo),commit,str(manifest_dir)],check=True)
  packageDirs[key]=manifest_dir
  p=json.loads((manifest_dir/'manifest.json').read_text());packages[key]=p
  lock=json.loads((manifest_dir/'consumer/package-lock.json').read_text())
  name=json.loads((manifest_dir/'source/package.json').read_text())['name']
  depGraph={k:(v.get('version'),v.get('integrity'),v.get('optional'),v.get('dev')) for k,v in lock['packages'].items() if k not in ['', 'node_modules/'+name]}
  dg=hashlib.sha256(json.dumps(depGraph,sort_keys=True).encode()).hexdigest()
  if p.get('runtimeDependencyTreeSHA256'):assert dg==p['runtimeDependencyTreeSHA256']
  p['runtimeDependencyTreeSHA256']=dg
  assert sha(manifest_dir/'consumer/package-lock.json')==p['consumerLockSHA256']
  assert sha(manifest_dir/'source/package-lock.json')==p['sourceLockSHA256']
  tgzs=list(manifest_dir.glob('*.tgz'));assert len(tgzs)==1 and sha(tgzs[0])==p['packageSHA256']
  assert p['sha']==command(['git','-C',str(repo),'rev-parse',commit+'^{commit}'])
  if key=='B':m['candidate']=p['sha']
 if candidate!='-':
  assert packages['A']['runtimeDependencyTreeSHA256']==packages['B']['runtimeDependencyTreeSHA256'],'consumer dependency graph differs: cannot attribute timings to business-code refactor'
 m['packages']={k:{k:v for k,v in p.items() if k!='packageRoot'} for k,p in packages.items()}
 def save(): (out/'manifest.json').write_text(json.dumps(m,indent=2)+'\n')
 def block(side,label,throughput=False):
  p=packages[side];browser=out/(label+'-browser.json');runtimeOut=out/(label+'-runtime.json')
  env=os.environ.copy()
  for k in ['V3_THROUGHPUT','V3_SMOKE','V3_NODE_PROFILE']:env.pop(k,None)
  env.update(V3_PACKAGE_SHA256=p['packageSHA256'],V3_SEED_REPO=packages['A']['packageRoot'])
  if throughput:env['V3_THROUGHPUT']='1'
  subprocess.run(['node',str(HERE/'radical-browser-v3.mjs'),p['packageRoot'],str(browser),'3' if not throughput else '1','4'],env=env,check=True)
  if throughput:return browser.name
  runtimeRows=[];digests=[];lat=[]
  source=packageDirs[side]/'source'
  for i in range(3):
   with tempfile.TemporaryDirectory(prefix='cloudcli-turn-perf-') as home:
    bin=P(home)/'bin';bin.mkdir();sec=bin/'security';sec.write_text('#!/bin/sh\nexit 44\n');sec.chmod(0o700)
    e={'PATH':str(bin)+':'+os.environ['PATH'],'HOME':home,'CLOUDCLI_SKIP_KEYCHAIN':'1','CLOUDCLI_ANTIGRAVITY_SKIP_KEYCHAIN':'1','USERPROFILE':home,'CI':'true','GIT_CONFIG_NOSYSTEM':'1','BENCH_ROUNDS':'4','BENCH_WARMUP':'5','CLOUDCLI_SYNC_MANAGED_MCP':'false'}
    raw=command([str(source/'node_modules/.bin/tsx'),'--tsconfig','server/tsconfig.json',str(runtime)],cwd=source,env=e)
    r=json.loads(raw.splitlines()[-1]);runtimeRows.append(r)
    samples=r['samples']
    measured=[x for x in samples if not x['warmup']]
    assert len(measured)==4
    lat.extend(x['wallMs'] for x in measured);digests.extend(x.get('digest',r.get('digest')) for x in samples)
  assert len(set(digests))==1 and digests[0],'runtime contract drift inside block'
  runtimeOut.write_text(json.dumps({'sha':p['sha'],'fixtureSHA256':sha(runtime),'digest':digests[0],'agentTurnMs':lat,'raw':runtimeRows},indent=2)+'\n')
  return {'browser':browser.name,'runtime':runtimeOut.name}
 if candidate=='-':
  m['baselineBlocks']=[]
  for i in range(10):
   m['baselineBlocks'].append(block('A',f'base-{i}'));save()
  m['baselineThroughput']=[]
  for i in range(10):
   m['baselineThroughput'].append(block('A',f'base-throughput-{i}',True));save()
  print('BASELINE ONLY: no candidate, no performance pass')
  return 2
 for i in range(5):
  m['rounds'].append([])
  for j,side in enumerate('ABBA'):
   m['rounds'][-1].append(block(side,f'round-{i}-{j}-{side}'));save()
 for i in range(5):
  m['throughputRounds'].append([])
  for j,side in enumerate('ABBA'):
   m['throughputRounds'][-1].append(block(side,f'throughput-{i}-{j}-{side}',True));save()
 result=subprocess.run([sys.executable,str(HERE/'radical-v3-compare.py'),str(out/'manifest.json')],capture_output=True,text=True)
 (out/'comparison.json').write_text(result.stdout)
 print(result.stdout);print(result.stderr,file=sys.stderr)
 return result.returncode
if __name__=='__main__':sys.exit(main())
