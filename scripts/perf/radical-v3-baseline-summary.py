#!/usr/bin/env python3
"""Describe the standalone baseline without declaring acceptance; verify sampled blocks."""
import json,math,hashlib,random,statistics,sys
from pathlib import Path
root=Path(sys.argv[1]).resolve();m=json.loads((root/'manifest.json').read_text())
assert m['baselineOnly'] and m['base']=='70b98159a0229a98d4c33e957ee0831ded67051f'
names=['cold-restore','warm-switch','history-scroll-compose','file-tree','mobile-sidebar','agent-turn']
rows={x:[] for x in names};resources=[];digests=set()
files={}
def load(rel):
 p=root/rel;v=json.loads(p.read_text());files[rel]=hashlib.sha256(p.read_bytes()).hexdigest();return v
for block in m['baselineBlocks']:
 b=load(block['browser']);a=load(block['runtime'])
 assert b['sha']==a['sha']==m['base'];assert b['runnerSHA']==m['sha256']['radical-browser-v3.mjs'];assert b['packageDigest']==m['packages']['A']['packageSHA256'];assert not b['smoke'] and b['isolatedProviders']=='version-only stubs; macOS keychain disabled'
 assert b['coldBlocks']==3 and b['warmRepetitions']==4
 assert a['fixtureSHA256']==m['sha256']['turn-trace.mts'];digests.add(a['digest'])
 for name in names[:-1]:
  batch=[r for o in b['observations'] for r in o['results'] if r['name']==name]
  assert len(batch)==(3 if name=='cold-restore' else 12)
  rows[name].append(batch)
 assert len(a['agentTurnMs'])==12
 rows['agent-turn'].append([{'ms':x} for x in a['agentTurnMs']]);resources.extend(o['resource'] for o in b['observations'])
rng=random.Random(823465)
def q(v,p):return sorted(v)[math.ceil(len(v)*p)-1]
def describe(blocks,key):
 a=[key(r) for block in blocks for r in block]
 stats={}
 for p in [.5,.95,.99]:
  boot=[q([key(r) for j in rng.choices(range(len(blocks)),k=len(blocks)) for r in blocks[j]],p) for _ in range(1500)]
  stats['p'+str(round(p*100))]={'value':q(a,p),'95CI':[q(boot,.025),q(boot,.975)]}
 return {'n':len(a),**stats}
metrics={x:describe(rows[x],lambda r:r['ms']) for x in names}
resourcesSummary={k:statistics.median(r[k] for r in resources) for k in ['userCPUTime','systemCPUTime','maxRSS']}
attribution={}
for k in names[:-1]:
 flat=[x for group in rows[k] for x in group]
 net=[sum(y['ms'] for y in x['network']) for x in flat]
 attribution[k]={'medianNetworkSumMs':statistics.median(net),'networkSumToElapsedUpperBoundMedian':statistics.median(min(1,n/x['ms']) for x,n in zip(flat,net)),'medianRendererTaskMs':statistics.median(x['taskMs'] for x in flat),'medianRendererScriptMs':statistics.median(x['scriptMs'] for x in flat),'medianRendererLayoutMs':statistics.median(x['layoutMs'] for x in flat),'medianRequestCount':statistics.median(x['requests'] for x in flat),'medianEncodedTransferBytes':statistics.median(x['encodedBytes'] for x in flat),'medianDOM':statistics.median(x['dom'] for x in flat),'medianJSHeap':statistics.median(x['heap'] for x in flat),'note':'Network sum counts overlapping requests multiple times; upper bound on elapsed network-only elimination, no causal decomposition.'}
throughput=[]
for f in m.get('baselineThroughput',[]):
 v=load(f);assert v['sha']==m['base'] and v['runnerSHA']==m['sha256']['radical-browser-v3.mjs']
 for o in v['observations']:
  t=o['throughput'];assert len(t)==2
  qualified=[x['operationsPerSecond'] for x in t if x['p95'] is not None and x['p95']<=2000 and x['errorRate']<=.01]
  throughput.append({'maxQualified':max(qualified) if qualified else None,'load':[{k:x[k] for k in ['clients','planned','successes','errorRate','p95','operationsPerSecond']} for x in t]})
out={'complete':len(m['baselineBlocks'])==10 and len(throughput)==10 and len(digests)==1,'runtimeContractDigests':sorted(digests),'coldProcesses':len(rows['cold-restore'])*3,'warmSampleCount':len(rows['warm-switch'])*12,'metrics':metrics,'throughput':throughput,'coldServerStartup':describe(rows['cold-restore'],lambda x:x['serverMs']),'resourceMedian':resourcesSummary,'attribution':attribution,'rawSHA256':files,'notice':'Baseline only: no candidate; no performance acceptance verdict. Bootstrap samples entire independent measurement blocks. P99 cold exploratory.'}
print(json.dumps(out,indent=2))
sys.exit(0 if out['complete'] else 2)
