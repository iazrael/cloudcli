// Diagnostic only: same browser driver and double-RAF readiness, no application/network work.
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const args=['--disable-background-networking','--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
const browser=await chromium.launch({channel:'chrome',headless:true,args});
const samples=[];
try{
 for(const mobile of [false,true]){
  const ctx=await browser.newContext({viewport:mobile?{width:393,height:852}:{width:1440,height:900},locale:'en-US',reducedMotion:'no-preference',serviceWorkers:'block',isMobile:mobile,hasTouch:mobile});
  const page=await ctx.newPage();
  await page.setContent('<button data-id="a">A</button><button data-id="b">B</button><div role="log">ready</div><textarea></textarea><script>window.events=[];document.addEventListener("click",e=>{if(e.target.dataset.id){window.events.push(performance.now());document.querySelector("[role=log]").textContent=e.target.dataset.id;}});</script>');
  const click=async(id)=>{
   const l=page.locator('button[data-id="'+id+'"]'); if(mobile)await l.tap();else await l.click();
   await page.locator('[role=log]').filter({hasText:id}).waitFor();
   if(!(await page.locator('textarea').isEnabled()))throw Error('disabled control');
   return page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(performance.now()-window.events.at(-1))))));
  };
  for(let i=-5;i<60;i++){
   const st=performance.now(), first=await click('a'),second=await click('b'),ms=performance.now()-st;
   if(i>=0)samples.push({mobile,driverMs:ms,actualClickToReadyMs:first+second,first,second});
  }
  await ctx.close();
 }
}finally{await browser.close();}
const quantile=(rows,p)=>rows.slice().sort((a,b)=>a-b)[Math.ceil(rows.length*p)-1];
const stats=[false,true].map(m=>{const rows=samples.filter(r=>r.mobile===m);return {mobile:m,n:rows.length,driverP50:quantile(rows.map(r=>r.driverMs),.5),eventP50:quantile(rows.map(r=>r.actualClickToReadyMs),.5),driverP95:quantile(rows.map(r=>r.driverMs),.95),eventP95:quantile(rows.map(r=>r.actualClickToReadyMs),.95)};});
const report={node:process.version,scope:'No product or network; two real driver clicks/taps + immediate DOM text + enabled textarea + double requestAnimationFrame; diagnostic approximate harness overhead, not performance gate',stats,samples};
await writeFile(process.argv[2],JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(stats);
