/** Run independent history contract tests (and optionally Stryker) in a disposable clean clone. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
const {values:a}=parseArgs({options:{repo:{type:'string'},scratch:{type:'string'},out:{type:'string'},'stryker-tools':{type:'string'},original:{type:'boolean',default:false},'identity-edge':{type:'boolean',default:false}}});
assert(a.repo&&a.scratch&&a.out);const repo=path.resolve(a.repo),out=path.resolve(a.out),temp=fs.mkdtempSync(path.join(a.scratch,'pagination-')),clone=path.join(temp,'clone');
const sha=execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim();
execFileSync('git',['clone','--quiet','--shared','--no-checkout',repo,clone]);execFileSync('git',['checkout','--quiet','--detach',sha],{cwd:clone});fs.symlinkSync(path.join(repo,'node_modules'),path.join(clone,'node_modules'));
const target='src/modules/chat/tests/sessionMessagePagination.independent.test.ts';const existing='src/modules/chat/tests/sessionMessagePagination.test.ts';
if(!a.original)fs.copyFileSync(fileURLToPath(new URL('./pagination.property.test.ts',import.meta.url)),path.join(clone,target));
const files=a.original?[existing]:[existing,target];
assert(!(a.original&&a['identity-edge']),'supplementary edge gate is separate from the original suite');
const edge='src/modules/chat/tests/sessionMessagePagination.identity-edge.test.ts';if(a['identity-edge']){fs.copyFileSync(fileURLToPath(new URL('./pagination.identity-edge.test.ts',import.meta.url)),path.join(clone,edge));files.push(edge);}
fs.writeFileSync(path.join(clone,'vitest.stryker.verify.ts'),`import base from './vitest.config';\nimport {defineConfig} from 'vitest/config';\nexport default defineConfig({...base,test:{...base.test,include:${JSON.stringify(files)}}});\n`);
execFileSync('git',['add','vitest.stryker.verify.ts',...(!a.original?[target]:[]),...(a['identity-edge']?[edge]:[])],{cwd:clone});
const env={...process.env,HOME:path.join(temp,'home'),USERPROFILE:path.join(temp,'home'),CI:'true'};fs.mkdirSync(env.HOME);
const run=(args,log)=>{const r=spawnSync(process.execPath,args,{cwd:clone,env,encoding:'utf8',maxBuffer:16<<20,timeout:600000});fs.writeFileSync(log,r.stdout+r.stderr);assert.equal(r.status,0,(r.stdout+r.stderr).slice(-5000));};
run(['node_modules/vitest/vitest.mjs','run','--config','vitest.stryker.verify.ts','--maxWorkers=1'],out+'.vitest.log');
if(a['stryker-tools']){
 const toolsDir=path.resolve(a['stryker-tools']);const config={mutate:['src/modules/chat/utils/sessionMessagePagination.ts'],testRunner:'vitest',plugins:[path.join(toolsDir,'node_modules/@stryker-mutator/vitest-runner/dist/src/index.js')],vitest:{related:false,configFile:'vitest.stryker.verify.ts'},coverageAnalysis:'perTest',concurrency:2,reporters:['clear-text','json'],jsonReporter:{fileName:out+'.stryker.json'},checkers:[],thresholds:{high:100,low:0,break:0},timeoutMS:5000,timeoutFactor:2};
 fs.writeFileSync(path.join(clone,'stryker.verify.json'),JSON.stringify(config));run([path.join(toolsDir,'node_modules/@stryker-mutator/core/bin/stryker.js'),'run','stryker.verify.json'],out+'.stryker.log');
 const report=JSON.parse(fs.readFileSync(out+'.stryker.json'));const status={};for(const f of Object.values(report.files))for(const m of f.mutants)status[m.status]=(status[m.status]||0)+1;console.log({sha,status,original:a.original,identityEdge:a['identity-edge']});
 assert((status.Killed||0)+(status.Survived||0)+(status.NoCoverage||0)>0,'no valid generated mutations');
}
console.log('Independent pagination contracts PASS',sha,'artifacts',temp);
