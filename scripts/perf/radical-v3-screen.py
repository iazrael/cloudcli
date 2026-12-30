#!/usr/bin/env python3
"""Single ABBA batch screen, intentionally NOT the five-round acceptance gate.
prepare-source REPO SHA BASE_PREPARED_DIR NEW_DIR
screen source|package BASE_PREPARED_DIR CANDIDATE_PREPARED_DIR NEW_REPORT_DIR
Uses the already frozen six user journeys and deterministic runtime harness.
"""
import argparse,hashlib,json,math,os,pathlib,subprocess,sys,tempfile
P=pathlib.Path
HERE=P(__file__).resolve().parent
BASE='70b98159a0229a98d4c33e957ee0831ded67051f'
BROWSER_SHA='4ab0f3a9ad21e59a4ab3ce81c122910004a438812a8592edc3645f45a3d74772'
NAMES=['cold-restore','warm-switch','history-scroll-compose','file-tree','mobile-sidebar','agent-turn']
# Conservative screening veto only; not an equivalence test. Predeclared before candidate samples.
# Both opposite-order pair comparisons must cross relative and meaningful absolute thresholds.
ABS={'cold-restore':100.0,'warm-switch':20.0,'history-scroll-compose':20.0,'file-tree':20.0,'mobile-sidebar':20.0,'agent-turn':0.5}
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def cmd(args,cwd=None,env=None):return subprocess.check_output(args,cwd=cwd,env=env,text=True).strip()
def q(a,p):return sorted(a)[math.ceil(len(a)*p)-1]
def git(root,*args):return cmd(['git','-C',str(root),*args])
def toolchain():
 assert cmd(['node','-v'])=='v24.22.1' and cmd(['npm','-v'])=='11.19.1'
def source_info(directory):
 src=directory/'source'; commit=git(src,'rev-parse','HEAD'); assert not git(src,'status','--porcelain'),'dirty source'
 build=json.loads((src/'dist/build-info.json').read_text());assert build['commit']==commit and not build['dirty']
 lock=sha(src/'package-lock.json');installed=sha(src/'node_modules/.package-lock.json')
 # ABI sanity, not just a package manifest claim. Both use exact Node24.
 cmd(['node','-e',"const D=require('better-sqlite3');const d=new D(':memory:');if(d.prepare('SELECT 1 x').get().x!==1)process.exit(1);d.close()"],cwd=src)
 return {'sha':commit,'sourceLockSHA256':lock,'installedLockSHA256':installed,'root':src}
def package_info(directory):
 s=source_info(directory);p=json.loads((directory/'manifest.json').read_text())
 assert p['sha']==s['sha'] and p['node']=='v24.22.1' and p['npm']=='11.19.1'
 assert s['sourceLockSHA256']==p['sourceLockSHA256']
 assert sha(directory/'consumer/package-lock.json')==p['consumerLockSHA256']
 tgzs=list(directory.glob('*.tgz'));assert len(tgzs)==1 and sha(tgzs[0])==p['packageSHA256']
 name=json.loads((s['root']/'package.json').read_text())['name']
 root=directory/'consumer/node_modules'/name
 build=json.loads((root/'dist/build-info.json').read_text());assert build['commit']==p['sha'] and not build['dirty']
 installed=json.loads((directory/'consumer/package-lock.json').read_text())['packages']
 dep={k:(v.get('version'),v.get('integrity'),v.get('optional'),v.get('dev')) for k,v in installed.items() if k not in ['', 'node_modules/'+name]}
 p['dependencyGraphSHA256']=hashlib.sha256(json.dumps(dep,sort_keys=True).encode()).hexdigest()
 return {**s,**p,'root':root}
def prepare(repo,commit,base,out):
 toolchain();out.mkdir(parents=True,exist_ok=False);baseinfo=source_info(base)
 assert baseinfo['sha']==BASE
 commit=git(repo,'rev-parse','--verify',commit+'^{commit}')
 subprocess.run(['git','-C',str(repo),'merge-base','--is-ancestor',BASE,commit],check=True)
 src=out/'source'
 subprocess.run(['git','clone','--local','--no-hardlinks','--no-checkout','-q',str(repo),str(src)],check=True)
 subprocess.run(['git','checkout','--detach','-q',commit],cwd=src,check=True)
 assert sha(src/'package-lock.json')==baseinfo['sourceLockSHA256'],'source lock changed; do not reuse dependencies'
 # A private APFS copy-on-write checkout. Not symlink/hardlink and no shared mutable dependency tree.
 assert sys.platform=='darwin','prebuilt source copy supported on this macOS benchmark host'
 subprocess.run(['cp','-cR',str(baseinfo['root']/'node_modules'),str(src/'node_modules')],check=True)
 assert sha(src/'node_modules/.package-lock.json')==baseinfo['installedLockSHA256']
 home=out/'home';home.mkdir()
 env={'PATH':os.environ['PATH'],'HOME':str(home),'USERPROFILE':str(home),'CI':'true','HUSKY':'0','GIT_CONFIG_NOSYSTEM':'1','npm_config_userconfig':os.devnull,'CLOUDCLI_SKIP_KEYCHAIN':'1','CLOUDCLI_ANTIGRAVITY_SKIP_KEYCHAIN':'1','ELECTRON_SKIP_BINARY_DOWNLOAD':'1','PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD':'1'}
 subprocess.run(['npm','run','build'],cwd=src,env=env,check=True)
 i=source_info(out);assert i['installedLockSHA256']==baseinfo['installedLockSHA256']
 (out/'screen-source-manifest.json').write_text(json.dumps({k:str(v) if isinstance(v,P) else v for k,v in i.items()},indent=2)+'\n')
 print('PREPARED',commit,'source dependency tree COW-copied from verified base; not a production package acceptance.')
def run(mode,base,candidate,out):
 toolchain();assert sha(HERE/'radical-browser-v3.mjs')==BROWSER_SHA
 assert 'PLAYWRIGHT_MODULE' in os.environ
 runtime=P(os.environ['V3_RUNTIME_HARNESS']).resolve();assert runtime.is_file()
 # Pin the immutable runtime fixture to the baseline manifest rather than a caller-supplied test.
 manifest=P(os.environ['V3_FROZEN_BASELINE_MANIFEST']).resolve()
 m=json.loads(manifest.read_text());assert m['base']==BASE and m['sha256']['turn-trace.mts']==sha(runtime)
 assert m['sha256']['radical-browser-v3.mjs']==BROWSER_SHA
 fn=source_info if mode=='source' else package_info
 inputs=[fn(base),fn(candidate)]
 assert inputs[0]['sha']==BASE and inputs[1]['sha']!=BASE
 for key in ('sourceLockSHA256','installedLockSHA256'):
  assert inputs[0][key]==inputs[1][key],key+' differs'
 if mode=='package':assert inputs[0]['dependencyGraphSHA256']==inputs[1]['dependencyGraphSHA256']
 out.mkdir(parents=True,exist_ok=False)
 fixed=out/'turn-trace.mts';fixed.write_bytes(runtime.read_bytes());assert sha(fixed)==m['sha256']['turn-trace.mts']
 blocks=[];contract=None
 def save(): (out/'screen-manifest.json').write_text(json.dumps({'mode':mode,'baseline':inputs[0]['sha'],'candidate':inputs[1]['sha'],'frozenManifestSHA256':sha(manifest),'browserSHA256':BROWSER_SHA,'runtimeSHA256':sha(fixed),'inputs':[{k:v for k,v in i.items() if k not in ['root','packageRoot']} for i in inputs],'blocks':blocks,'policy':'ABBA single-screen only; never final 5-round acceptance. Veto 20% relative and absolute meaningful delta in both opposite-order pairs.'},indent=2)+'\n')
 for j,s in enumerate([0,1,1,0]):
  p=inputs[s];label=f'screen-{j}-'+('B' if s else 'A');browser=out/(label+'-browser.json');runtimeOut=out/(label+'-runtime.json')
  env=os.environ.copy()
  for k in ['V3_THROUGHPUT','V3_SMOKE','V3_NODE_PROFILE','V3_PACKAGE_SHA256']:env.pop(k,None)
  env['V3_SEED_REPO']=str(inputs[0]['root'])
  if mode=='package':env['V3_PACKAGE_SHA256']=p['packageSHA256']
  subprocess.run(['node',str(HERE/'radical-browser-v3.mjs'),str(p['root']),str(browser),'3','4'],env=env,check=True)
  b=json.loads(browser.read_text());assert b['sha']==p['sha'] and b['runnerSHA']==BROWSER_SHA and b['coldBlocks']==3 and b['warmRepetitions']==4 and not b['smoke']
  src=[base,candidate][s]/'source';runtimeRows=[];digest=[];lat=[]
  for _ in range(3):
   with tempfile.TemporaryDirectory(prefix='cloudcli-screen-turn-') as home:
    bin=P(home)/'bin';bin.mkdir();sec=bin/'security';sec.write_text('#!/bin/sh\nexit 44\n');sec.chmod(0o700)
    e={'PATH':str(bin)+':'+os.environ['PATH'],'HOME':home,'USERPROFILE':home,'CI':'true','GIT_CONFIG_NOSYSTEM':'1','BENCH_ROUNDS':'4','BENCH_WARMUP':'5','CLOUDCLI_SYNC_MANAGED_MCP':'false','CLOUDCLI_SKIP_KEYCHAIN':'1','CLOUDCLI_ANTIGRAVITY_SKIP_KEYCHAIN':'1'}
    r=json.loads(cmd([str(src/'node_modules/.bin/tsx'),'--tsconfig','server/tsconfig.json',str(fixed)],cwd=src,env=e).splitlines()[-1]);runtimeRows.append(r)
    samples=r['samples'];measured=[x for x in samples if not x['warmup']];assert len(measured)==4
    lat.extend(x['wallMs'] for x in measured);digest.extend(x.get('digest',r.get('digest')) for x in samples)
  assert len(set(digest))==1 and digest[0]
  if contract is None:contract=digest[0]
  assert contract==digest[0],'gateway trace contract differs between revisions'
  runtimeOut.write_text(json.dumps({'sha':p['sha'],'fixtureSHA256':sha(fixed),'digest':contract,'agentTurnMs':lat,'raw':runtimeRows},indent=2)+'\n')
  blocks.append({'side':s,'browser':browser.name,'runtime':runtimeOut.name});save()
 def data(block,name):
  if name=='agent-turn':return json.loads((out/block['runtime']).read_text())['agentTurnMs']
  x=json.loads((out/block['browser']).read_text())
  return [r['ms'] for o in x['observations'] for r in o['results'] if r['name']==name]
 results={};veto=[]
 for name in NAMES:
  groups=[data(b,name) for b in blocks]
  assert all(len(g)==(3 if name=='cold-restore' else 12) for g in groups)
  stats={'A':{},'B':{},'paired':{}}
  a=groups[0]+groups[3];b=groups[1]+groups[2]
  for p in [.5,.95,.99]:
   k='p'+str(round(p*100));stats['A'][k]=q(a,p);stats['B'][k]=q(b,p)
   pairs=[(q(groups[0],p),q(groups[1],p)),(q(groups[3],p),q(groups[2],p))]
   stats['paired'][k]=[{'baseMs':x,'candidateMs':y,'ratio':x/y} for x,y in pairs]
   if p<.99 and all(y>=1.2*x and y-x>=ABS[name] for x,y in pairs):veto.append(name+' '+k+' reproducible gross slowdown')
  results[name]=stats
 result={'verdict':'SCREEN_VETO' if veto else 'SCREEN_NO_GROSS_REGRESSION','warnings':veto,'results':results,'contractDigest':contract,'notice':'Only two paired blocks, no reliable equivalence/CI or final 2x claims; mechanism-specific tests and full 5xABBA still required. Cold P95/P99 exploratory. No throughput claim.'}
 (out/'screen-comparison.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))
 return 2 if veto else 0
if __name__=='__main__':
 ap=argparse.ArgumentParser(description=__doc__);sub=ap.add_subparsers(dest='cmd',required=True)
 p=sub.add_parser('prepare-source')
 for x in ['repo','commit','base','out']:p.add_argument(x)
 p=sub.add_parser('screen');p.add_argument('mode',choices=['source','package'])
 for x in ['base','candidate','out']:p.add_argument(x)
 a=ap.parse_args()
 if a.cmd=='prepare-source':prepare(P(a.repo).resolve(),a.commit,P(a.base).resolve(),P(a.out).resolve())
 else:sys.exit(run(a.mode,P(a.base).resolve(),P(a.candidate).resolve(),P(a.out).resolve()))
