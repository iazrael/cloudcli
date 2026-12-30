#!/usr/bin/env python3
"""Create a clean, isolated npm consumer for exactly one git commit."""
import json,hashlib,os,subprocess,sys
from pathlib import Path
BASE='70b98159a0229a98d4c33e957ee0831ded67051f'
def run(args,cwd,env): return subprocess.check_output(args,cwd=cwd,env=env,text=True).strip()
repo=Path(sys.argv[1]).resolve()
sha=sys.argv[2]
out=Path(sys.argv[3]).resolve()
out.mkdir(parents=True,exist_ok=False)
home=out/'home';home.mkdir()
env={'PATH':os.environ['PATH'],'HOME':str(home),'USERPROFILE':str(home),'CI':'true','HUSKY':'0','npm_config_userconfig':os.devnull,'ELECTRON_SKIP_BINARY_DOWNLOAD':'1','PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD':'1','GIT_CONFIG_NOSYSTEM':'1','npm_config_cache':os.environ.get('CLOUDCLI_GUARD_NPM_CACHE',str(out/'cache'))}
sha=run(['git','-C',str(repo),'rev-parse','--verify','--end-of-options',sha+'^{commit}'],out,env)
subprocess.run(['git','-C',str(repo),'merge-base','--is-ancestor',BASE,sha],check=True,env=env)
src=out/'source'
subprocess.run(['git','clone','--local','--no-hardlinks','--no-checkout','-q',str(repo),str(src)],check=True,env=env)
subprocess.run(['git','checkout','--detach','-q',sha],cwd=src,env=env,check=True)
subprocess.run(['npm','ci','--no-audit','--no-fund'],cwd=src,env=env,check=True)
subprocess.run(['npm','run','build'],cwd=src,env=env,check=True)
assert not run(['git','status','--porcelain'],src,env)
consumer=out/'consumer';consumer.mkdir()
(consumer/'package.json').write_text('{"name":"perf-fixture-consumer","version":"1.0.0","private":true}')
tgz=out/json.loads(run(['npm','pack','--ignore-scripts','--json','--pack-destination',str(out)],src,env))[0]['filename']
subprocess.run(['npm','install','--no-audit','--no-fund','--prefer-offline','--omit=dev','--save-exact',str(tgz)],cwd=consumer,env=env,check=True)
name=json.loads((src/'package.json').read_text())['name']
installed=consumer/'node_modules'/name
build=json.loads((installed/'dist/build-info.json').read_text());assert build['commit']==sha and build['dirty'] is False
lock=json.loads((consumer/'package-lock.json').read_text())
deps={k:(v.get('version'),v.get('integrity'),v.get('optional'),v.get('dev')) for k,v in lock['packages'].items() if k not in ['', 'node_modules/'+name]}
m={'sha':sha,'runtimeDependencyTreeSHA256':hashlib.sha256(json.dumps(deps,sort_keys=True).encode()).hexdigest(),'node':run(['node','-v'],src,env),'npm':run(['npm','-v'],src,env),'sourceLockSHA256':hashlib.sha256((src/'package-lock.json').read_bytes()).hexdigest(),'consumerLockSHA256':hashlib.sha256((consumer/'package-lock.json').read_bytes()).hexdigest(),'packageSHA256':hashlib.sha256(tgz.read_bytes()).hexdigest(),'packageBytes':tgz.stat().st_size,'packageRoot':str(installed)}
(out/'manifest.json').write_text(json.dumps(m,indent=2)+'\n');print(json.dumps(m))
