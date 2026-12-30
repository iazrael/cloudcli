"""Raw generated mutation score must not be empty or regress the frozen contract module.
Independent semantic review of survivors/no-coverage remains required."""
import json,sys
from collections import Counter
from pathlib import Path
def read(f):
 d=json.loads(Path(f).read_text())
 c=Counter(m['status'] for item in d['files'].values() for m in item['mutants'])
 n=sum(c.values())
 assert n>0 and not any(c[x] for x in ['CompileError','RuntimeError','Ignored','Timeout','Pending'])
 assert c['Killed']>0 and n==c['Killed']+c['Survived']+c['NoCoverage'], c
 return {'counts':dict(c),'score':c['Killed']/n}
a,b=(read(f) for f in sys.argv[1:])
assert a['counts']=={'Killed':214,'Survived':18,'NoCoverage':3}, a
print(json.dumps({'base':a,'candidate':b,'nonRegressing':b['score']>=a['score']},indent=2))
sys.exit(0 if b['score']>=a['score'] else 2)
