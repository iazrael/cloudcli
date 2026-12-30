// Primary source scope. Classify by responsibility, not by filename length.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const runtimeRoots = /^(?:src|server|shared|electron|public|scripts|docker|redirect-package)\//;
const languages = /\.(?:[cm]?[jt]sx?|css|scss|html|sql|py|sh|rs|go|swift|c|cpp|h|hpp)$/;
const runtimeInstaller = /^scripts\/(?:self-update\.mjs|fix-node-pty\.js|update\/)/;
const namedExclusions = /^(?:public\/generate-icons\.js|src\/shared\/rollupWarningFilter\.ts|src\/modules\/chat\/utils\/safariRegexCompat\.ts)$/;
export function classify(p) {
  if (!languages.test(p)) return 'asset-or-config';
  if (/(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures|test-fixtures|vendor|node_modules|dist|dist-server|generated|__generated__)\//.test(p) || /\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(p)) return 'test-generated-third-party';
  if (/^vitest\.(?:assert-shim|setup)\.ts$/.test(p)) return 'tooling';
  if (/^scripts\//.test(p) && !runtimeInstaller.test(p)) return 'tooling';
  if (/^electron\/scripts\//.test(p) || namedExclusions.test(p)) return 'tooling';
  if (runtimeRoots.test(p) || p === 'index.html') return 'business';
  if (/^(?:docs|\.github|\.agents|\.husky|\.claude)\//.test(p) || /(?:vite|vitest|tailwind|postcss|eslint|oxlint|commitlint)\.config\.[cm]?[jt]s$/.test(p)) return 'tooling';
  // Never silently exclude a new executable location.
  return 'review-required';
}
export function tree(ref) {
  return execFileSync('git',['ls-tree','-r','-z','--name-only',ref],{encoding:'utf8'}).split('\0').filter(Boolean);
}
if (process.argv[1].endsWith('/scope.mjs')) {
  const [ref,out] = process.argv.slice(2);
  if (!ref || !out) throw new Error('usage: scope.mjs REF NEW_DIR');
  const manifest=tree(ref).map(path=>({path,kind:classify(path)}));
  mkdirSync(out,{recursive:false});
  writeFileSync(join(out,'scope.json'),JSON.stringify({ref:execFileSync('git',['rev-parse',ref],{encoding:'utf8'}).trim(),files:manifest},null,2)+'\n');
  for (const f of manifest.filter(f=>f.kind==='business')) {
    const dest=join(out,'business',f.path);
    mkdirSync(dirname(dest),{recursive:true});
    writeFileSync(dest,execFileSync('git',['show',ref+':'+f.path],{maxBuffer:40*1024*1024}));
  }
  const pending=manifest.filter(f=>f.kind==='review-required');
  console.log({files:manifest.length,business:manifest.filter(f=>f.kind==='business').length,pending});
  if(pending.length)process.exitCode=2;
}
