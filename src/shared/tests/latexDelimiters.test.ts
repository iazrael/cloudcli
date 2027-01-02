import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import { normalizeLatexDelimiters } from '@/shared/latexDelimiters';

describe('normalizeLatexDelimiters', () => {
  test('rewrites inline \\(…\\) and display \\[…\\] delimiters into $$ form', () => {
    assert.equal(
      normalizeLatexDelimiters(String.raw`Inline \(x + y\) value.`),
      'Inline $$ x + y $$ value.',
    );
    assert.equal(
      normalizeLatexDelimiters(String.raw`\[` + '\nE = mc^2\n' + String.raw`\]`),
      '$$\nE = mc^2\n$$',
    );
    assert.equal(
      normalizeLatexDelimiters(String.raw`\[a^2 + b^2 = c^2\]`),
      '$$\na^2 + b^2 = c^2\n$$',
    );
  });

  test('ignores escaped \\$$ runs when masking existing $$ math', () => {
    assert.equal(
      normalizeLatexDelimiters(String.raw`Literal \$$ and inline \(x = 1\)`),
      String.raw`Literal \$$ and inline $$ x = 1 $$`,
    );
    assert.equal(
      normalizeLatexDelimiters(String.raw`Triple \\\$$ and inline \(y = 2\)`),
      String.raw`Triple \\\$$ and inline $$ y = 2 $$`,
    );
    // An escaped backslash before `$$` leaves `$$` unescaped, so inner `\(` stays protected.
    assert.equal(
      normalizeLatexDelimiters(String.raw`\\$$\text{\(x\)}$$ and \(z = 3\)`),
      String.raw`\\$$\text{\(x\)}$$ and $$ z = 3 $$`,
    );
  });

  test('does not let unclosed prose starting with $$ mask later LaTeX, while genuine unclosed $$ fences still mask', () => {
    const prose = '$$ is the PID of the shell.\nAnd ' + String.raw`\(x = 1\)` + ' is math.';
    assert.equal(
      normalizeLatexDelimiters(prose),
      '$$ is the PID of the shell.\nAnd $$ x = 1 $$ is math.',
    );

    const unclosedDisplayMath = '$$\n' + String.raw`\text{\(x\)}` + '\n';
    assert.equal(normalizeLatexDelimiters(unclosedDisplayMath), unclosedDisplayMath);
  });

  test('respects fenced code blocks inside blockquotes and closes them when quote depth drops', () => {
    const closedInQuote = [
      '> ```tex',
      '> ' + String.raw`\(quoted\)`,
      '> ```',
      String.raw`\(outside\)`,
    ].join('\n');
    assert.equal(
      normalizeLatexDelimiters(closedInQuote),
      [
        '> ```tex',
        '> ' + String.raw`\(quoted\)`,
        '> ```',
        '$$ outside $$',
      ].join('\n'),
    );

    const endedByQuoteDrop = [
      '> ```tex',
      '> ' + String.raw`\(still-code\)`,
      '',
      String.raw`\(after-quote\)`,
    ].join('\n');
    assert.equal(
      normalizeLatexDelimiters(endedByQuoteDrop),
      [
        '> ```tex',
        '> ' + String.raw`\(still-code\)`,
        '',
        '$$ after-quote $$',
      ].join('\n'),
    );
  });

  test('moves trailing text after a display \\] onto a new line and normalizes later delimiters', () => {
    const input = [
      String.raw`\[`,
      'E = mc^2',
      String.raw`\]   where \(c\) is light speed.`,
    ].join('\n');

    assert.equal(
      normalizeLatexDelimiters(input),
      [
        '$$',
        'E = mc^2',
        '$$',
        'where $$ c $$ is light speed.',
      ].join('\n'),
    );
  });
});
