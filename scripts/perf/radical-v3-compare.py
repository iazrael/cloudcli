#!/usr/bin/env python3
"""Frozen browser metrics comparison, plus strict full-experiment gate.
Input: ordered ABBA report file list in each round; see manifest example.
A missing or incomplete core scenario is not a pass.
"""
import json,sys,math,random
from pathlib import Path
NAMES=['cold-restore','warm-switch','history-scroll-compose','file-tree','mobile-sidebar','agent-turn']
def q(rows,p):
 return sorted(rows)[math.ceil(len(rows)*p)-1]
def ratio(rows,p):
 return q(rows[0],p)/q(rows[1],p)
def geom(values):return math.exp(sum(math.log(v) for v in values)/len(values))
def main():
 m=json.loads(Path(sys.argv[1]).read_text());root=Path(sys.argv[1]).resolve().parent
 b=m['base'];c=m['candidate'];assert b!=c and b=='70b98159a0229a98d4c33e957ee0831ded67051f'
 blocks={k:[] for k in NAMES}
 env=None
 runtimeDigest=None
 incomplete=[]
 for roundindex,round_ in enumerate(m['rounds']):
  assert len(round_)==4
  per={k:[[],[]] for k in NAMES}
  for tag,s in zip(round_,[0,1,1,0]):
   r=json.loads((root/tag['browser']).read_text())
   assert r['sha']==[b,c][s] and r['seedBase']==b
   current=[r[k] for k in ['machine','os','node','runnerSHA','coldBlocks','warmRepetitions']]
   if env is None:env=current
   assert current==env
   assert r['runnerSHA']==m['sha256']['radical-browser-v3.mjs'] and r.get('packageDigest')==m['packages'][['A','B'][s]]['packageSHA256']
   if r['coldBlocks']!=3 or r['warmRepetitions']!=4 or not r.get('packageDigest') or r.get('smoke') or any(x.get('throughput') for x in r['observations']):incomplete.append('browser block not exact frozen profile')
   for k in NAMES[:-1]:
    per[k][s].extend(o['ms'] for blk in r['observations'] for o in blk['results'] if o['name']==k)
   if tag.get('runtime'):
    a=json.loads((root/tag['runtime']).read_text())
    assert a['sha']==[b,c][s]
    if runtimeDigest is None:runtimeDigest=a['digest']
    assert a['digest']==runtimeDigest and a['fixtureSHA256']==m['sha256']['turn-trace.mts'],'runtime contract or fixture changed'
    per['agent-turn'][s].extend(a['agentTurnMs'])
   else:incomplete.append('missing agent-turn evidence')
  for name,values in per.items():
   if values[0] and values[1]:
    assert len(values[0])==len(values[1])
    blocks[name].append(values)
 def combine(selected,k,side):
  return [v for i in selected for v in blocks[k][i][side]]
 rnd=random.Random(823465)
 metrics={}
 for k,pairs in blocks.items():
  n=len(pairs)
  if n==0:continue
  allrows=range(n);a=combine(allrows,k,0);d=combine(allrows,k,1)
  if (k=='cold-restore' and len(a)<30) or (k!='cold-restore' and len(a)<100):incomplete.append(k+' insufficient samples')
  stats={}
  for p in [.5,.95,.99]:
   r=[ratio([combine(indices:=rnd.choices(range(n),k=n),k,0),combine(indices,k,1)],p) for _ in range(2000)]
   stats['p'+str(int(p*100))]={'baseMs':q(a,p),'candidateMs':q(d,p),'speedup':q(a,p)/q(d,p),'speedup95ci':[q(r,.025),q(r,.975)]}
  metrics[k]={'samplesPerSide':len(a),'rounds':n,**stats}
 if len(m['rounds'])!=5:incomplete.append('requires five complete ABBA rounds')
 if len(metrics)!=len(NAMES):incomplete.append('one or more main journeys unavailable')
 aggregate=None
 if all(len(blocks[k])==len(m['rounds']) and blocks[k] for k in NAMES):
  ratios=[]
  for _ in range(2000):
   ii=rnd.choices(range(len(m['rounds'])),k=len(m['rounds']))
   ratios.append(geom([ratio([combine(ii,k,0),combine(ii,k,1)],.5) for k in NAMES]))
  aggregate={'p50GeometricSpeedup':geom([metrics[k]['p50']['speedup'] for k in NAMES]),'speedup95ci':[q(ratios,.025),q(ratios,.975)]}
 # Throughput SLA and report must be separately registered and verified; cannot infer from latency.
 tpairs=[]
 for tags in m.get('throughputRounds',[]):
  assert len(tags)==4
  pair=[[],[]]
  for tag,side in zip(tags,[0,1,1,0]):
   r=json.loads((root/tag).read_text());assert r['sha']==[b,c][side]
   assert r['runnerSHA']==env[3] and r['node']==env[2] and r.get('packageDigest') and not r.get('smoke')
   for block in r['observations']:
    rates=[x['operationsPerSecond'] for x in block['throughput'] if x['clients'] in [1,4] and x['planned']==30*x['clients'] and x['errorRate']<=.01 and x['p95']<=2000]
    assert len(block['throughput'])==2 and rates,'throughput SLA failed'
    pair[side].append(max(rates))
  assert len(pair[0])==len(pair[1]) and pair[0]
  tpairs.append(pair)
 throughput=None
 if len(tpairs)!=5:incomplete.append('no five-round frozen-SLA concurrent throughput evidence')
 else:
  def tp(indices,side):return [x for i in indices for x in tpairs[i][side]]
  indices=list(range(5))
  samples=[q(tp(j:=rnd.choices(indices,k=5),1),.5)/q(tp(j,0),.5) for _ in range(2000)]
  throughput={'baseOpsPerSecond':q(tp(indices,0),.5),'candidateOpsPerSecond':q(tp(indices,1),.5),'speedup95ci':[q(samples,.025),q(samples,.975)]}
  if throughput['speedup95ci'][0]<2:incomplete.append('throughput has not met 2x lower bound')
 passed=not incomplete and aggregate and aggregate['speedup95ci'][0]>=2 and all(metrics[k]['p95']['speedup95ci'][0]>=2 for k in NAMES)
 print(json.dumps({'verdict':'PASS' if passed else 'NOT_PROVEN','aggregate':aggregate,'throughput':throughput,'metrics':metrics,'incomplete':sorted(set(incomplete))},indent=2))
 return 0 if passed else 2
if __name__=='__main__':sys.exit(main())
