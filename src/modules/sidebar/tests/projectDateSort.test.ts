import { expect, test } from 'vitest';

import { getAllSessions, sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import type { Project, ProjectSession } from '@/shared/types';

function project(projectId: string, sessions: ProjectSession[], isStarred = false): Project {
  return { projectId, fullPath: '/' + projectId, displayName: projectId, sessions, isStarred };
}

test('date sorts by all sessions, independent of pin order; stars, equal dates and untouched input remain stable', () => {
  const a = project('a', [{id: 'pin', isPinned: true, lastActivity: '2022-01-01'}, {id: 'new', created_at: '2025-01-01'}]);
  const b = project('b', [{id: 'old', createdAt: '2024-01-01'}]);
  const empty = project('z', []);
  const invalid = project('y', [{id: 'nan', lastActivity: 'garbage'}, {id: 'neg', createdAt: '1960-01-01'}]);
  const star = project('s', [], true);
  const original = [empty, invalid, b, star, a];
  expect(sortProjects(original, 'date')).toEqual([star, a, b, empty, invalid]);
  expect(original).toEqual([empty, invalid, b, star, a]);
  expect(getAllSessions(a).map(s => s.id)).toEqual(['pin', 'new']);
  // A newer session arrives from the backend under a previously seen project ID.
  const replacement = {...b, sessions: [{id: 'newer', lastActivity: '2026-01-01'}]};
  expect(sortProjects([a, replacement], 'date')).toEqual([replacement, a]);
});

test('date order matches a reference when opening Projects with twenty loaded sessions per project', () => {
  const repeat = process.env.CLOUDCLI_BENCH_REPLAY === '1' ? 12 : 1;
  const cold: number[] = [], refresh: number[] = [];
  for (let run = 0; run < repeat; run++) {
    const rows = Array.from({length: 200}, (_, i) => {
      const rank = (i * 97) % 200;
      const sessions = Array.from({length: 20}, (_, j) => ({
        id: String(j), isPinned: j === 0, lastActivity: new Date(Date.UTC(2026, 0, rank + 1, 0, j)).toISOString(),
      }));
      return project(String(i), sessions);
    });
    const expected = [...rows].sort((a, b) => ((Number(b.projectId) * 97) % 200) - ((Number(a.projectId) * 97) % 200));
    let start = performance.now();
    const first = sortProjects(rows, 'date');
    cold.push(performance.now() - start);
    start = performance.now();
    const second = sortProjects([...rows], 'date');
    refresh.push(performance.now() - start);
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  }
  if (repeat > 1) {
    console.log('Date sort ms (one warmup, 11 samples)', {
      cold: cold.slice(1).sort((a, b) => a - b),
      refresh: refresh.slice(1).sort((a, b) => a - b),
    });
  }
});
