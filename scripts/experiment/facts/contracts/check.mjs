// One-off migration gate: ensure every moved wire shape matches BOTH historical
// definitions and both supported barrels still export it. Ignores formatting / JSDoc.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const [base, candidate] = process.argv.slice(2);
assert.ok(base && candidate, 'Usage: node scripts/guards/check-shared-contracts.mjs <base> <candidate>');
const printer = ts.createPrinter({ removeComments: true });
function source(ref, path) {
  const text = execFileSync('git', ['show', ref + ':' + path], {encoding:'utf8', maxBuffer:8 * 1024**2});
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}
function aliases(src) {
  return new Map(src.statements.filter(ts.isTypeAliasDeclaration).map(n => [n.name.text, n]));
}
function signature(node) {
  assert.ok(node, 'missing source declaration');
  const block=printer.printNode(ts.EmitHint.Unspecified,node.type,node.getSourceFile());
  const scanner=ts.createScanner(ts.ScriptTarget.Latest,true,ts.LanguageVariant.Standard,block);
  const tokens=[];
  for (let kind; (kind=scanner.scan()) !== ts.SyntaxKind.EndOfFileToken;) {
    tokens.push([kind,scanner.getTokenValue()]);
  }
  return tokens;
}
const paths = ['src/shared/types.ts','server/shared/types.ts'];
const before = paths.map(path => aliases(source(base,path)));
const after = paths.map(path => source(candidate,path));
let checked=0;
for(const file of ['bot-contracts','im-contracts','common-wire-contracts']) {
  const definitions = aliases(source(candidate,'shared/protocol/'+file+'.ts'));
  assert.ok(definitions.size, 'empty protocol file '+file);
  for(const [name,decl] of definitions) {
    for(let i=0;i<paths.length;i++) {
      assert.deepEqual(signature(decl),signature(before[i].get(name)),paths[i]+': '+name);
      const exported=after[i].statements.some(n=>ts.isExportDeclaration(n)&&n.isTypeOnly&&
        n.moduleSpecifier?.text.replace(/\.js$/,'').endsWith('/protocol/'+file)&&
        n.exportClause?.elements?.some(e=>e.name.text===name&&!e.propertyName));
      assert.ok(exported, 'barrel no longer exports '+name+' at '+paths[i]);
    }
    checked++;
  }
}
assert.equal(checked,52);
console.log(checked+' shared declarations match both sides at baseline and keep their existing exports.');
