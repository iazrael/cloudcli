#!/usr/bin/env python3
"""A/B CloudCLI's published npm entry point at two commits, on the same host.
Requires Node/npm, git and Python 3. Usage:
  python3 scripts/guards/radical-pack-ab.py <repo> <candidate-commit> <new-report-directory> [--base <ref>]
Always runs base's pack/fixture/comparator. No use of running instances, HOME data or provider accounts.
This is a behavior gate, NOT a speed benchmark or proof of complete feature equivalence.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


DEFAULT_BASE = 'main'
GUARDS = 'scripts/guards'
HARNESS = 'pack-smoke.mjs'
FIXTURE = 'fixture.pack.json'


def cli(*args, cwd=None, env=None):
    return subprocess.check_output(args, cwd=cwd, env=env, text=True).strip()


def run(source, base_ref, candidate, output, http_harness=None):
    source = source.resolve()
    def git(*args):
        return cli('git', '-C', source, *args)

    base_sha = git('rev-parse', '--verify', '--end-of-options', base_ref + '^{commit}')

    def resolve(ref):
        head = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
        if head == base_sha:
            raise ValueError('base and candidate must differ')
        subprocess.run(['git', '-C', source, 'merge-base', '--is-ancestor', base_sha, head], check=True)
        return head
    head = None if candidate == '-' else resolve(candidate)
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    with TemporaryDirectory(prefix='cloudcli-package-pair-') as scratch:
        tmp = Path(scratch)
        # Optional disposable npm content cache (no credentials/config). npm ci still verifies both locks.
        cache = Path(os.environ.get('CLOUDCLI_GUARD_NPM_CACHE', tmp / 'cache')).resolve()
        trusted = tmp / 'trusted'
        trusted.mkdir()
        # Unconditionally extract the measuring instruments and policy template from base_sha.
        # Keep the original whitespace: digests identify the bytes actually imported.
        for f in (HARNESS, FIXTURE, 'compare-guards.py', 'policy.pack.json'):
            contents = subprocess.check_output(['git', '-C', source, 'show', base_sha + ':' + GUARDS + '/' + f])
            (trusted / f).write_bytes(contents)
        policy = json.loads((trusted / 'policy.pack.json').read_text())
        policy.update(baseSHA=base_sha, harnessSHA256=hashlib.sha256((trusted / HARNESS).read_bytes()).hexdigest(),
                      fixtureManifestSHA256=hashlib.sha256((trusted / FIXTURE).read_bytes()).hexdigest())
        def write(name, data):
            (output / name).write_text(json.dumps(data, indent=2) + '\n')
        write('pinned-policy.json', policy)
        for name in ('base', 'candidate'):
            if name == 'candidate' and head is None:
                print('Baseline complete. Enter the candidate commit:', flush=True)
                head = resolve(input().strip())
            sha = base_sha if name == 'base' else head
            if name == 'candidate':
                write('environment.json', {'base': base_sha, 'candidate': head, 'node': cli('node', '--version'),
                      'npm': cli('npm', '--version'), 'platform': sys.platform})
            repo = tmp / name
            subprocess.run(['git', 'clone', '--local', '--no-hardlinks', '--no-checkout', '-q', source, repo], check=True)
            subprocess.run(['git', '-C', repo, 'checkout', '--detach', '-q', sha], check=True)
            home = tmp / ('home-' + name); home.mkdir()
            env = {'PATH': os.environ['PATH'], 'HOME': str(home), 'USERPROFILE': str(home),
                   'CI': 'true', 'HUSKY': '0', 'npm_config_userconfig': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
                   'ELECTRON_SKIP_BINARY_DOWNLOAD': '1', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD': '1',
                   'npm_config_cache': str(cache)}
            subprocess.run(['npm', 'ci', '--no-audit', '--no-fund'], cwd=repo, env=env, check=True, timeout=900)
            subprocess.run(['node', trusted / HARNESS, '--repo', repo, '--report', output / (name + '.json')],
                           env=env, cwd=repo, check=True, timeout=1800)
        compare = subprocess.run([sys.executable, trusted / 'compare-guards.py', output / 'pinned-policy.json',
                output / 'base.json', output / 'candidate.json', '--candidate-sha', head], capture_output=True, text=True)
        (output / 'comparison.json').write_text(compare.stdout)
        print(compare.stdout, end='')
        if compare.stderr:
            print(compare.stderr, file=sys.stderr, end='')
        if compare.returncode == 0 and http_harness:
            # This is a separate result: package test above runs installed tgz; timing
            # below uses the verified builds' same executable and authenticated HTTP.
            subprocess.run(['node', http_harness, '--expected-base', base_sha, tmp / 'base', tmp / 'candidate', output / 'http-pair.json'],
                           check=True, timeout=1800)
        return compare.returncode


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('repo', type=Path)
    p.add_argument('candidate', help='commit or - to read it on stdin after the baseline finishes')
    p.add_argument('output', type=Path)
    p.add_argument('--base', default=DEFAULT_BASE, help='baseline git ref to compare against (default: main)')
    p.add_argument('--http', action='store_true', help='also time a fixed set of authenticated UI API requests')
    a = p.parse_args()
    sys.exit(run(a.repo, a.base, a.candidate, a.output, Path(__file__).resolve().with_name('radical-http-ab.mjs') if a.http else None))
