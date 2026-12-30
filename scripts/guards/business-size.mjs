// Measure first-party runtime source in a git tree, not the size of a working directory.
// TypeScript's parser handles TSX, regular expressions, templates and embedded comments.
import { execFileSync } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const limit = 256 * 1024 * 1024;

export function isRegularGitFileMode(mode) {
  return mode === '100644' || mode === '100755';
}

export function classify(path) {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return null;
  if (/(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures|scripts)\//.test(path) &&
      !/^scripts\/(?:self-update\.mjs|fix-node-pty\.js|update\/)/.test(path)) return null;
  if (/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(path)) return null;
  if (/^(?:src|server|shared|electron)\//.test(path)) return path.split('/')[0];
  if (/^public\/(?:asr-pcm-worklet|sw)\.js$/.test(path)) return 'browserRuntime';
  return /^scripts\/(?:self-update\.mjs|fix-node-pty\.js|update\/)/.test(path) ? 'installer' : null;
}

export function countSource(path, content) {
  const kind = ({'.tsx':ts.ScriptKind.TSX,'.jsx':ts.ScriptKind.JSX})[extname(path)] || ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, kind);
  const lines = new Set();
  let tokens = 0;
  function walk(node) {
    if (ts.isJSDoc(node) || node.kind === ts.SyntaxKind.EndOfFileToken) return;
    if (node.kind > ts.SyntaxKind.LastToken) {
      for (const child of node.getChildren(source)) walk(child);
      return;
    }
    const start = node.getStart(source);
    if (node.end <= start) return;
    tokens++;
    const first = source.getLineAndCharacterOfPosition(start).line;
    const last = source.getLineAndCharacterOfPosition(node.end - 1).line;
    for (let i = first; i <= last; i++) lines.add(i);
  }
  walk(source);
  return {files:1, sloc:lines.size, tokens};
}

function snapshot(ref) {
  const sha = execFileSync('git', ['rev-parse','--verify','--end-of-options',ref+'^{commit}'], {encoding:'utf8'}).trim();
  const files = execFileSync('git',['ls-tree','-rz','--full-tree',sha], {maxBuffer:limit})
    .toString().split('\0').filter(Boolean)
    .map(line => {
      const tab = line.indexOf('\t');
      const [mode, type, oid] = line.slice(0, tab).split(' ');
      return { mode, type, oid, path: line.slice(tab + 1) };
    })
    .filter(file => file.type === 'blob' && isRegularGitFileMode(file.mode))
    .map(file => ({ ...file, bucket: classify(file.path) }))
    .filter(file => file.bucket);
  const batch = execFileSync('git',['cat-file','--batch'], {input:files.map(f=>f.oid).join('\n')+'\n',maxBuffer:limit});
  const groups = {}, total = {files:0, sloc:0, tokens:0};
  let pos = 0;
  for (const {oid,path,bucket} of files) {
    const line = batch.indexOf(10,pos);
    const [id,type,bytes] = batch.toString('utf8',pos,line).split(' ');
    if (id !== oid || type !== 'blob') throw new Error('unexpected git object for '+path);
    pos = line+1;
    const counts = countSource(path, batch.toString('utf8',pos,pos+Number(bytes)));
    pos += Number(bytes)+1;
    const row = groups[bucket] ??= {files:0,sloc:0,tokens:0};
    for (const key of Object.keys(total)) {row[key]+=counts[key];total[key]+=counts[key];}
  }
  return {sha,total,groups};
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify((process.argv.length>2 ? process.argv.slice(2) : ['HEAD']).map(snapshot),null,2));
}
