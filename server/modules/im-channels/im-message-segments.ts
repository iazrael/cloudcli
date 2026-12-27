/**
 * Split a reply for reading on a small screen. Callers choose their own limits
 * and markup renderer. No transport, storage or platform policy lives here.
 */
export function splitReadableMessage(
  text: string,
  { min, target, max }: { min: number; target: number; max: number },
  renderProse?: (text: string) => string,
): string[] {
  if (![min, target, max].every(Number.isSafeInteger) || min < 1 || min > target || target > max) {
    throw new RangeError('Invalid message segment limits');
  }
  const result: string[] = [];
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const split = (source: string, code: boolean) => {
    const rendered = code ? source : renderProse?.(source) || source;
    const units = Array.from(graphemes.segment(rendered), part => part.segment);
    let start = 0;
    while (start < units.length) {
      let end = units.length;
      if (end - start > (code ? max : target)) {
        const limit = Math.min(end, start + max);
        let best = -1;
        for (let i = start + min; i <= limit; i++) {
          // A late full stop should not leave a bubble containing just one or two words.
          if (i < units.length && units.length - i < Math.ceil(min / 3)) continue;
          const c = units[i - 1];
          let rank = 0;
          if (c === '\n') rank = units[i - 2] === '\n' ? 5 : 4;
          else if (!code) {
            if (/[。！？!?；;]/u.test(c) || (c === '.' && /\s/.test(units[i] ?? ''))) rank = 3;
            else if (/[，、,：:]/u.test(c)) rank = 2;
            else if (/\s/u.test(c)) rank = 1;
          }
          if (!rank) continue;
          const score = rank * max - Math.abs(i - start - target);
          if (score > best) {
            best = score;
            end = i;
          }
        }
        if (best < 0 && end > limit) {
          const remaining = end - start;
          end = start + Math.ceil(remaining / Math.ceil(remaining / target));
        }
      }
      const piece = units.slice(start, end).join('');
      if (piece.trim()) result.push(code ? piece.trimEnd() : piece.trim());
      start = end;
    }
  };
  // Keep short fenced blocks whole, and prefer complete lines within long blocks.
  const body = text.trim();
  if (!body) return [];
  if (body.length <= target && !renderProse) return [body];
  let offset = 0;
  for (const block of body.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm)) {
    split(body.slice(offset, block.index), false);
    const fenced = block[0];
    split(renderProse ? fenced.slice(fenced.indexOf('\n') + 1, fenced.lastIndexOf('\n')) : fenced, true);
    offset = block.index + block[0].length;
  }
  split(body.slice(offset), false);
  return result;
}
