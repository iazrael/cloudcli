"""Cross-check scc and AST totals; refuse silently missing files."""
from pathlib import Path
import json
import sys
from collections import Counter
d=Path(sys.argv[1])
def read(f):return json.loads((d/f).read_text())
scope=read('scope/scope.json')
scc=read('scc.json')
ast=read('ast.json')
expected=sum(f['kind']=='business' for f in scope['files'])
assert expected==sum(x['Count'] for x in scc), 'scc did not classify all source files'
result={'ref':scope['ref'],'scope_counts':dict(Counter(x['kind'] for x in scope['files'])),
        'scc':{k:sum(x[k] for x in scc) for k in ['Count','Code','Lines','Comment','Blank','Complexity']},
        'ast':ast['totals'],
        'jscpd':{name:read(name+'/jscpd-report.json')['statistics']['total'] for name in ['exact','renamed']},
        'knip_reported_files':len(read('knip.json')['issues']),
        'graph':{k:read('codegraph-status.json')[k] for k in ['fileCount','nodeCount','edgeCount']}}
print(json.dumps(result,indent=2))
