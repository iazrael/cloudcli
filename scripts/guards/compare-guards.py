#!/usr/bin/env python3
"""Compare two contract/benchmark JSON files to a separately reviewed JSON policy.
No network, third-party dependencies, or reads of repo/user config. See docs/archive/平台运维-安全与开发工具_2026-12-25.md.
Exit 0=meets gates, 1=regression, 2=invalid/inconclusive (do not merge)."""
import argparse, json, math, random, re, statistics, sys

def check(x, msg):
    if not x: raise ValueError(msg)
def q(xs, percentile):
    return sorted(xs)[math.ceil(percentile*len(xs))-1]
def number(x):
    return type(x) in (int,float) and math.isfinite(x)
def mapping(x):
    return isinstance(x,dict) and len(x)>0
def read_json(path):
    def nodups(pairs):
        d={}
        for k,v in pairs:
            check(k not in d, 'duplicate key: '+k); d[k]=v
        return d
    with open(path, encoding='utf-8') as f: return json.load(f,object_pairs_hook=nodups)

def compare(rule, a, b, candidate_sha):
    check(all(isinstance(i,dict) and i.get('schema')==1 for i in (rule,a,b)), 'expected schema 1')
    check(all(isinstance(i.get('sha'),str) and re.fullmatch('[a-f0-9]{40}',i['sha']) for i in (a,b)), 'invalid commit SHA')
    check(isinstance(candidate_sha,str) and re.fullmatch('[a-f0-9]{40}',candidate_sha), 'invalid trusted candidate SHA')
    check(b['sha']==candidate_sha, 'candidate report is not the expected revision')
    check(a['sha']!=b['sha'], 'identical commits cannot verify a candidate')
    check(a.get('sha')==rule.get('baseSHA'), 'base SHA differs from frozen policy')
    check(mapping(a.get('env')) and a['env']==b.get('env'), 'A/B environment or fixtures differ')
    for k in ('machine','os','node','browser','fixtureManifestSHA256','harnessSHA256','mode','seed'):
        check(isinstance(a['env'].get(k),str) and a['env'][k].strip(), 'missing env.'+k)
    for k in ('fixtureManifestSHA256','harnessSHA256'):
        expected=rule.get(k)
        check(isinstance(expected,str) and re.fullmatch('[a-f0-9]{64}',expected), 'policy must pin '+k)
        check(a['env'][k]==expected, 'report does not match pinned '+k)
    contracts=rule.get('contracts')
    check(isinstance(contracts,list) and contracts and all(isinstance(x,str) and x for x in contracts)
          and len(contracts)==len(set(contracts)), 'invalid contract requirements')
    metrics=rule.get('metrics')
    check(mapping(metrics), 'empty metric policy')
    for run in (a,b):
        check(mapping(run.get('contracts')) and set(run['contracts'])==set(contracts), 'missing or unreviewed contracts')
        check(mapping(run.get('metrics')) and set(run['metrics'])==set(metrics), 'missing or unreviewed metrics')
        for k,h in run['contracts'].items():
            check(isinstance(h,str) and re.fullmatch('[a-f0-9]{64}',h), 'invalid contract digest '+k)
        check(run.get('failures')==[] and run.get('unexpectedSkips')==[], 'failed or unexpectedly skipped fixture(s)')
    failures=[]; unknown=[]; rows=[]
    for k in contracts:
        if a['contracts'][k]!=b['contracts'][k]: failures.append('contract: '+k)
    for k,m in metrics.items():
        ax=a['metrics'][k]; bx=b['metrics'][k]
        if m.get('kind')=='size':
            check(all(type(n) is int and n>=0 for n in (ax,bx)), 'invalid byte count '+k)
            if bx>ax: failures.append('size: '+k)
            rows.append(dict(metric=k,baseline=ax,candidate=bx,deltaBytes=bx-ax))
            continue
        check(m.get('kind')=='paired' and m.get('q') in (0.5,0.95), 'invalid paired rule '+k)
        eps=m.get('margin'); nmin=m.get('minPairs')
        check(number(eps) and 0<=eps<=0.05, 'noise margin outside 0–5% '+k)
        check(type(nmin) is int and nmin>=(100 if m['q']==.95 else 30), 'insufficient minimum pairs '+k)
        check(mapping(ax) and mapping(bx) and ax.keys()==bx.keys() and len(ax)>=nmin, 'insufficient or non-matching pair IDs '+k)
        keys=sorted(ax)
        check(all(number(z[t]) and z[t]>0 for t in keys for z in (ax,bx)), 'invalid positive measurement '+k)
        def ratio(keys): return q([bx[t] for t in keys],m['q'])/q([ax[t] for t in keys],m['q'])
        rng=random.Random(4818)
        draws=[ratio(rng.choices(keys,k=len(keys))) for _ in range(2000)]
        lo=q(draws,.025); hi=q(draws,.975); point=ratio(keys)
        rows.append(dict(metric=k,pairs=len(keys),q=m['q'],baseline=q(list(ax.values()),m['q']),
                         candidate=q(list(bx.values()),m['q']),ratio=point,low=lo,high=hi,noiseMargin=eps))
        if lo>1: failures.append('repeatable slowdown: '+k)
        elif hi>1+eps: unknown.append('too noisy: '+k)
    code=1 if failures else 2 if unknown else 0
    return code,dict(verdict=['PASS','REGRESSION','INCONCLUSIVE'][code],baseline=a['sha'],candidate=b['sha'],
                     metrics=rows,failures=failures,inconclusive=unknown)
if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    for n in ('policy','base','candidate'): parser.add_argument(n)
    parser.add_argument('--candidate-sha',required=True,help='expected commit from trusted git/CI checkout; never read it from the report')
    args=parser.parse_args()
    try:
        result,report=compare(*[read_json(x) for x in (args.policy,args.base,args.candidate)], args.candidate_sha)
    except (ValueError,KeyError,TypeError,AttributeError,OSError,OverflowError,IndexError) as e:
        result,report=2,{'verdict':'INVALID','error':str(e)}
    print(json.dumps(report,ensure_ascii=False,indent=2)); sys.exit(result)
