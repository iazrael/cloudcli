import { describe, expect, it } from 'vitest';

import { formatViewerDisplayPath } from '@/shared/utils';

describe('formatViewerDisplayPath', () => {
  it('shows paths inside the active project relative to the project root, folding deep ones to first/…/last-2', () => {
    expect(
      formatViewerDisplayPath(
        '/Users/azrael/workspaces/cloudcli/src/modules/code-editor/CodeEditorHeader.tsx',
        '/Users/azrael/workspaces/cloudcli',
      ),
    ).toBe('src/…/code-editor/CodeEditorHeader.tsx');

    expect(
      formatViewerDisplayPath(
        '/Users/azrael/workspaces/cloudcli/src/commands/run.ts',
        '/Users/azrael/workspaces/cloudcli/',
      ),
    ).toBe('src/commands/run.ts');

    expect(
      formatViewerDisplayPath(
        'C:\\Users\\Alice\\Proj\\src\\modules\\editor\\deep\\app.ts',
        'c:\\users\\alice\\proj\\',
      ),
    ).toBe('src/…/deep/app.ts');

    expect(
      formatViewerDisplayPath(
        'C:\\Users\\Alice\\Proj\\src\\app.ts',
        'c:\\users\\alice\\proj\\',
      ),
    ).toBe('src/app.ts');
  });

  it('does not falsely match sibling directories sharing the same prefix', () => {
    expect(
      formatViewerDisplayPath(
        '/Users/azrael/workspaces/cloudcli-other/src/a/b.ts',
        '/Users/azrael/workspaces/cloudcli',
      ),
    ).toBe('~/workspaces/…/a/b.ts');
  });

  it('keeps short already-relative paths clean and folds deep ones like absolute project paths', () => {
    expect(formatViewerDisplayPath('src/shared/utils.ts', '/repo')).toBe('src/shared/utils.ts');
    expect(formatViewerDisplayPath('./src/shared/utils.ts', '/repo')).toBe('src/shared/utils.ts');
    expect(formatViewerDisplayPath('./', '/repo')).toBe('.');
    expect(formatViewerDisplayPath('src/modules/code-editor/CodeEditorHeader.tsx', '/repo')).toBe(
      'src/…/code-editor/CodeEditorHeader.tsx',
    );
    expect(formatViewerDisplayPath('a/b/c/d/e.ts', '/repo')).toBe('a/…/d/e.ts');
  });

  it('collapses home prefixes to ~ and folds deep external paths to first/…/last-2', () => {
    expect(
      formatViewerDisplayPath(
        '/Users/azrael/.gemini/antigravity/brain/d0310275/plan.md',
        '/Users/azrael/workspaces/cloudcli',
      ),
    ).toBe('~/.gemini/…/d0310275/plan.md');

    expect(
      formatViewerDisplayPath(
        '/home/alice/.config/app/nested/settings.json',
        '/home/alice/repo',
      ),
    ).toBe('~/.config/…/nested/settings.json');

    expect(
      formatViewerDisplayPath(
        'C:\\Users\\alice\\.gemini\\antigravity\\brain\\plan.md',
        'D:\\repo',
      ),
    ).toBe('~/.gemini/…/brain/plan.md');

    expect(
      formatViewerDisplayPath('~/.gemini/antigravity/brain/d0310275/plan.md', '/repo'),
    ).toBe('~/.gemini/…/d0310275/plan.md');

    // Three or fewer segments under home need no middle ellipsis.
    expect(formatViewerDisplayPath('/Users/azrael/.claude/plans/foo.md', '/repo')).toBe(
      '~/.claude/plans/foo.md',
    );
    expect(formatViewerDisplayPath('/Users/azrael/Desktop/shot.png', '/repo')).toBe(
      '~/Desktop/shot.png',
    );
  });

  it('folds deep non-home external absolute paths on POSIX and Windows', () => {
    expect(formatViewerDisplayPath('/var/folders/ab/cd/T/screenshot.png', '/repo')).toBe(
      '/var/…/T/screenshot.png',
    );
    expect(formatViewerDisplayPath('/tmp/sub/report.html', '/repo')).toBe('/tmp/sub/report.html');
    expect(formatViewerDisplayPath('D:\\data\\archive\\2026\\q4\\report.pdf', 'C:\\repo')).toBe(
      'D:/data/…/q4/report.pdf',
    );
    expect(formatViewerDisplayPath('D:\\data\\report.pdf', 'C:\\repo')).toBe('D:/data/report.pdf');
  });

  it('abbreviates remote URLs by dropping protocol/query/hash and folding deep paths', () => {
    expect(formatViewerDisplayPath('https://example.test/image.png')).toBe('example.test/image.png');
    expect(formatViewerDisplayPath('https://example.test/img/photo.png?size=full#top')).toBe(
      'example.test/img/photo.png',
    );
    expect(
      formatViewerDisplayPath('https://cdn.example.com/v1/uploads/2026/photo.png?token=abc'),
    ).toBe('cdn.example.com/…/2026/photo.png');
    expect(formatViewerDisplayPath('//cdn.example.com/a/b/c/d.png')).toBe('cdn.example.com/…/c/d.png');
    expect(formatViewerDisplayPath('https://example.test/')).toBe('example.test');
  });

  it('handles empty strings and root edge cases safely', () => {
    expect(formatViewerDisplayPath('', '/repo')).toBe('');
    expect(formatViewerDisplayPath('   ', '/repo')).toBe('');
    expect(formatViewerDisplayPath('/', '/repo')).toBe('/');
    expect(formatViewerDisplayPath('C:\\', 'D:\\repo')).toBe('C:/');
    expect(formatViewerDisplayPath('/repo', '/repo')).toBe('.');
  });
});
