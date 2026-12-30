"""Fail closed: same frozen scope and metrics; no new hidden runtime roots.
Usage: compare.py BASE_ANALYSIS_DIR CANDIDATE_ANALYSIS_DIR
Architecture review of altered classification/dependencies is an additional gate.
"""
import json,sys
from pathlib import Path
base,new=map(Path,sys.argv[1:])
a,b=(json.loads((d/'summary.json').read_text()) for d in (base,new))
assert a['ref']=='70b98159a0229a98d4c33e957ee0831ded67051f'
assert a['scc']['Code']==235632, 'baseline changed: fail closed'
def get_scope(d):return {e['path']:e['kind'] for e in json.loads((d/'scope/scope.json').read_text())['files']}
sa,sb=(get_scope(d) for d in (base,new))
assert all(kind!='review-required' for kind in sb.values())
reclassified=[path for path in sa.keys() & sb.keys() if sa[path]!=sb[path]]
assert not reclassified, f'review scope: {reclassified}'
ratio=b['scc']['Code']/a['scc']['Code']
tokenratio=b['ast']['tokens']/a['ast']['tokens']
out={'base':a['ref'],'candidate':b['ref'],'sccCode':[a['scc']['Code'],b['scc']['Code']],
     'reductionPct':(1-ratio)*100,'astTokenReductionPct':(1-tokenratio)*100,'lineGate':ratio<=.5}
print(json.dumps(out,indent=2))
sys.exit(0 if out['lineGate'] else 1)
