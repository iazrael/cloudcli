import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const ts=createRequire(resolve('package.json'))('typescript');
const dir=process.argv[2];
const manifest=JSON.parse(readFileSync(join(dir,'scope.json'),'utf8'));
const files=[], fingerprints=new Map();
function tokensOf(node,source,normalize) {
  const tokens=[];
  function walk(n) {
    if(ts.isJSDoc(n)||n.kind===ts.SyntaxKind.EndOfFileToken)return;
    if(n.kind>ts.SyntaxKind.LastToken) { for(const c of n.getChildren(source))walk(c);return; }
    const text=n.getText(source);
    tokens.push(normalize && (ts.isIdentifier(n)||ts.isLiteralExpression(n)) ? String(n.kind):text);
  }
  walk(node);
  return tokens;
}
for(const f of manifest.files.filter(f=>f.kind==='business' && /\.[cm]?[jt]sx?$/.test(f.path))) {
  const content=readFileSync(join(dir,'business',f.path),'utf8');
  const source=ts.createSourceFile(f.path,content,ts.ScriptTarget.Latest,true);
  const lines=new Set(); let tokens=0;
  function tokenWalk(n) {
    if(ts.isJSDoc(n)||n.kind===ts.SyntaxKind.EndOfFileToken)return;
    if(n.kind>ts.SyntaxKind.LastToken){ for(const c of n.getChildren(source))tokenWalk(c); return; }
    const start=n.getStart(source);
    if(start>=n.end)return;
    tokens++; for(let i=source.getLineAndCharacterOfPosition(start).line;i<=source.getLineAndCharacterOfPosition(n.end-1).line;i++)lines.add(i);
  }
  tokenWalk(source);
  const record={path:f.path,sloc:lines.size,tokens,functions:0,decisionSyntax:0,imports:[]};
  function visit(node){
    if([ts.SyntaxKind.IfStatement,ts.SyntaxKind.CaseClause,ts.SyntaxKind.ConditionalExpression,ts.SyntaxKind.CatchClause,ts.SyntaxKind.ForStatement,ts.SyntaxKind.ForOfStatement,ts.SyntaxKind.ForInStatement,ts.SyntaxKind.WhileStatement,ts.SyntaxKind.DoStatement,ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken].includes(node.kind)) record.decisionSyntax++;
    if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)){if(node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))record.imports.push(node.moduleSpecifier.text);}
    if(ts.isFunctionLike(node) && node.body){
      record.functions++;
      const start=source.getLineAndCharacterOfPosition(node.body.getStart(source)).line+1;
      const end=source.getLineAndCharacterOfPosition(node.body.end-1).line+1;
      if(end-start+1>=10){
        for(const normalized of [false,true]){
          const t=tokensOf(node.body,source,normalized);
          if(t.length<36)continue;
          const hash=(normalized?'normalized:':'exact:')+createHash('sha256').update(JSON.stringify(t)).digest('hex');
          if(!fingerprints.has(hash))fingerprints.set(hash,[]);
          fingerprints.get(hash).push({path:f.path,start,end,tokens:t.length});
        }
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(source);files.push(record);
}
console.log(JSON.stringify({ref:manifest.ref,typescript:ts.version,totals:Object.fromEntries(['sloc','tokens','functions','decisionSyntax'].map(k=>[k,files.reduce((n,f)=>n+f[k],0)])),files,cloneCandidates:[...fingerprints.entries()].filter(([_,v])=>v.length>1)},null,2));
