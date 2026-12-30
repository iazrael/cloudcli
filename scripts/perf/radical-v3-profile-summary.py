#!/usr/bin/env python3
"""Exclusive interval summaries of a CDP trace. Diagnostic only, never gate wall time."""
import json,sys
from collections import defaultdict
def merge(intervals):
 rows=sorted((a,b) for a,b in intervals if a<b);out=[]
 for a,b in rows:
  if out and a<=out[-1][1]:out[-1]=(out[-1][0],max(b,out[-1][1]))
  else:out.append((a,b))
 return out
def length(xs):return sum(b-a for a,b in merge(xs))
def clip(xs,s,e):return merge([(max(a,s),min(b,e)) for a,b in xs])
def joint(a,b):return merge([(max(x,u),min(y,v)) for x,y in a for u,v in b])
d=json.load(open(sys.argv[1]));trace=d['trace'];starts={};network=[];task=defaultdict(list);names={}
for e in trace:
 n=e.get('name','');args=e.get('args',{});data=args.get('data',{});key=(e.get('pid'),e.get('tid'));ts=e.get('ts',0)
 if n=='thread_name':names[key]=args.get('name')
 if n=='ResourceSendRequest':starts[(e.get('pid'),data.get('requestId'))]=ts
 if n=='ResourceFinish':
  a=starts.pop((e.get('pid'),data.get('requestId')),None)
  if a is not None:network.append((a,ts))
 # Selected concrete renderer activities; may be nested. Union avoids duplicate charge.
 if n in ['RunTask','ThreadControllerImpl::RunTask','FunctionCall','EvaluateScript','RunMicrotasks','EventDispatch','UpdateLayoutTree','Layout','Paint','PrePaint','FireAnimationFrame','TimerFire','ParseHTML','MinorGC','MajorGC'] and e.get('ph')=='X':task[key].append((ts,ts+e.get('dur',0)))
# Chromium navigation may swap renderers; use main-thread identified in metadata, not browser/network workers.
render=[i for k,rows in task.items() if names.get(k,'') in ['CrRendererMain','RendererMain'] for i in rows]
rows=[]
for w in d['win']:
 s,e=w['start']*1e6,w['end']*1e6
 net=clip(network,s,e);cpu=clip(render,s,e);inter=joint(net,cpu)
 r={'journey':w['name'],'profileWindowMs':(e-s)/1000,'networkUnionMs':length(net)/1000,'rendererObservedActivityUnionMs':length(cpu)/1000,'overlapMs':length(inter)/1000,'neitherMeasuredMs':max(0,(e-s-length(net)-length(cpu)+length(inter))/1000),'rendererThreadKnown':bool(render)}
 rows.append(r)
print(json.dumps({'warning':'Profile overhead; timestamp overlap only, not necessarily causal critical path. Selected renderer activity union is a lower bound, not all renderer tasks; neither measured can include unobserved CPU, scheduling, browser automation and user-agent work.','rows':rows},indent=2))
