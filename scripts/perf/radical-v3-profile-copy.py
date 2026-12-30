#!/usr/bin/env python3
"""Derive an explicitly INSTRUMENTED copy of the frozen browser runner.
Do not use its latency for acceptance. Profile data is from synthetic fixtures.
Output filename must reside beside frozen .mjs (ignored via a temp name or clean worktree).
"""
from pathlib import Path
import sys
source=Path(__file__).resolve().with_name('radical-browser-v3.mjs')
out=Path(sys.argv[1]).resolve()
assert out.parent==source.parent and not out.exists()
s=source.read_text()
s=s.replace("window.__perfLong=[];", """window.__perfLong=[];window.__v3Events=[];
 for(const type of ['click','wheel','input']) document.addEventListener(type,e=>{window.__v3Events.push({type,ts:performance.now(),trusted:e.isTrusted});},{capture:true,passive:true});""")
s=s.replace("const before=await meter(),netStart", "await page.evaluate(()=>{if(window.__v3Events)window.__v3Events.length=0;});const before=await meter(),netStart")
s=s.replace("msgCount:pageState.messages,", "msgCount:pageState.messages,eventTiming:await page.evaluate(()=>({events:window.__v3Events||[],ready:performance.now()})),")
s=s.replace("requestAnimationFrame(()=>requestAnimationFrame(r))));};", "requestAnimationFrame(()=>requestAnimationFrame(r))));await page.evaluate(()=>window.__v3Events?.push({type:'ready',ts:performance.now()}));};")

s=s.replace("const cdp=await ctx.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Performance.enable');", """const cdp=await ctx.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Performance.enable');
 const trace=[];cdp.on('Tracing.dataCollected',x=>trace.push(...x.value));
 await cdp.send('Tracing.start',{categories:'devtools.timeline,blink.user_timing,loading',transferMode:'ReportEvents'});
 await cdp.send('Profiler.enable');await cdp.send('Profiler.start');
 const win=[];
 const profile=async(label)=>{
  const done=new Promise(r=>cdp.once('Tracing.tracingComplete',r));await cdp.send('Tracing.end');await done;
  const cpu=(await cdp.send('Profiler.stop')).profile;
  const heap=await cdp.send('Runtime.getHeapUsage');
  await writeFile(out.replace(/\\.json$/,'')+'-'+label+'-PROFILE.json',JSON.stringify({trace,win,cpu,heap}),{flag:'wx'});
 };""")
s=s.replace("const ms=performance.now()-t,after=await meter();","const ms=performance.now()-t,after=await meter();win.push({name,start:before.Timestamp,end:after.Timestamp});")
s=s.replace("ready,nav,clickSession,visibleButton,wsReady","ready,nav,clickSession,visibleButton,profile,wsReady")
s=s.replace("await d.ctx.close();","await d.profile('desktop-'+block);await d.ctx.close();")
s=s.replace("await m.ctx.close();","await m.profile('mobile-'+block);await m.ctx.close();")
s=s.replace("const resource=JSON.parse", "if(process.env.V3_NODE_PROFILE==='1'){const clips=(await import('node:fs/promises')).readdir(home);for(const f of (await clips).filter(x=>x.endsWith('.cpuprofile'))){await writeFile(out.replace(/\\.json$/,'')+'-'+block+'-node-'+f,await readFile(path.join(home,f)),{flag:'wx'});}}\n   const resource=JSON.parse")
out.write_text(s)
