#!/usr/bin/env python3
"""Replay the three reviewed backend fixtures after the pristine package A/B.
This deliberately modifies only disposable test checkouts after their package
evidence was recorded. A baseline receives the same fixtures, with old B1
query-count expectations. B2 and B3 assert real migration and journal behavior.
"""
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

base, candidate, report = map(lambda x: Path(x).resolve(), sys.argv[1:])
fixture_sha = os.environ['FIXTURE_SHA']
files = (
    'server/modules/projects/tests/projects-with-sessions-fetch.service.test.ts',
    'server/modules/database/tests/projects.db.integration.test.ts',
    'server/modules/execution/tests/execution-kernel.test.ts',
)
names = (
    'worker parents preserve the original per-session lookup across HTTP pages and large archives',
    'startup backfills missing legacy project paths once and preserves existing project metadata',
    'JSONL execution journal preserves exact UTF-8 event bytes and truncation',
)
pattern = '|'.join(names)
def git(cwd, *args):
    return subprocess.check_output(['git', '-C', str(cwd), *args], text=True)

def run(repo, expect_old, sha):
    assert git(repo, 'rev-parse', 'HEAD').strip() == sha
    assert git(repo, 'status', '--porcelain').strip() == ''
    original = {file: (repo / file).read_bytes() for file in files}
    try:
        for i, file in enumerate(files):
            text = git(candidate, 'show', f'{fixture_sha}:{file}')
            if i == 0:
                # Record actual counters from the pinned fixture, not values assumed
                # from the revision label. The fixture retains its own assertions.
                edits = [
                    ("assert.equal(countParentQueries() - before, 1,",
                     "t.diagnostic('guard-b1: ' + (countParentQueries() - before)); "
                     "assert.equal(countParentQueries() - before, " + ("limit" if expect_old else "1") + ","),
                    ("assert.equal(countParentQueries() - before, 2,",
                     "t.diagnostic('guard-b1: ' + (countParentQueries() - before)); "
                     "assert.equal(countParentQueries() - before, " + ("520" if expect_old else "2") + ","),
                ]
                for old, new in edits:
                    assert text.count(old) == 1, old
                    text = text.replace(old, new)
            (repo / file).write_text(text, encoding='utf-8')
        # Project path filters reject system temporary directories. Use a disposable
        # subdirectory of the runner workspace instead, never the operator's home.
        with tempfile.TemporaryDirectory(prefix='b-fixture-', dir=repo.parent) as root:
            root = Path(root)
            home = root / 'home'
            tmp = root / 'tmp'
            home.mkdir()
            tmp.mkdir()
            env = {
                'PATH': os.environ['PATH'], 'HOME': str(home), 'USERPROFILE': str(home),
                'TMPDIR': str(tmp), 'DATABASE_PATH': str(home / 'auth.db'),
                'XDG_CONFIG_HOME': str(home / 'config'), 'XDG_DATA_HOME': str(home / 'data'),
                'CI': 'true', 'GIT_CONFIG_NOSYSTEM': '1',
            }
            cmd = ['node', 'node_modules/tsx/dist/cli.mjs', '--tsconfig', 'server/tsconfig.json',
                   '--test', '--test-concurrency=1', '--test-reporter=tap',
                   '--test-name-pattern=' + pattern, *files]
            res = subprocess.run(cmd, cwd=repo, env=env, text=True, capture_output=True, timeout=180)
            if res.returncode:
                # Emit diagnostics only in the normal CI log, not downloadable artifacts.
                print(res.stdout[-7000:], res.stderr[-3000:], file=sys.stderr)
                raise SystemExit(res.returncode)
            for name in names:
                assert any(line.startswith('ok ') and line.endswith(' - ' + name)
                           for line in res.stdout.splitlines()), f'fixture did not pass: {name}'
            counts = [int(n) for n in re.findall(r'(?m)^# guard-b1: (\d+)$', res.stdout)]
            assert counts == ([20, 200, 520] if expect_old else [1, 1, 2]), 'missing or unexpected SQL count observation'
            return {'sha': sha, 'b1VerifiedParentQueries': counts,
                    'b2StartupMigrationIntegrityAndIdempotence': 'PASS',
                    'b3JournalByteEquivalence': 'PASS'}
    finally:
        for file, contents in original.items():
            (repo / file).write_bytes(contents)
        assert git(repo, 'status', '--porcelain').strip() == '', 'fixture checkout not restored'

result = {'fixtureSHA': fixture_sha, 'baseline': run(base, True, os.environ['BASE_SHA']),
          'candidate': run(candidate, False, os.environ['CANDIDATE_SHA'])}
assert result['baseline']['sha'] != result['candidate']['sha']
with report.open('x', encoding='utf-8') as out:
    json.dump(result, out, indent=2)
    out.write('\n')
print(json.dumps(result))
