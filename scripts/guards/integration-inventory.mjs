import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const [base, candidate, report] = process.argv.slice(2);
assert(base && candidate && report);
function inventory(root) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const read = file => readFileSync(path.join(root, file));
  assert.equal(JSON.parse(read('dist/build-info.json')).commit, sha);
  const pkg = JSON.parse(read('package.json'));
  const packages = Object.entries(JSON.parse(read('package-lock.json')).packages).filter(([name]) => name);
  const entries = Array.from(read('dist/index.html').toString().matchAll(/(?:src|href)="((?:\.\/|\/)?assets\/[^"<>]+\.js)"/g), m => m[1]);
  assert(entries.length > 0);
  const files = [...new Set(entries)].map(name => read('dist/' + name.replace(/^(\.\/|\/)/, '')));
  return {
    sha, lockNodes: packages.length, lockNonDevNodes: packages.filter(([,p]) => !p.dev).length,
    directRuntimeDependencies: Object.keys(pkg.dependencies ?? {}).length,
    initialJsFiles: files.length, initialJsBytes: files.reduce((sum, file) => sum + file.length, 0),
    initialJsGzipBytes: files.reduce((sum, file) => sum + gzipSync(file).length, 0)
  };
}
const result = { baseline: inventory(base), candidate: inventory(candidate) };
assert.equal(result.baseline.sha, process.env.BASE_SHA);
assert.equal(result.candidate.sha, process.env.CANDIDATE_SHA);
writeFileSync(report, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(result));
