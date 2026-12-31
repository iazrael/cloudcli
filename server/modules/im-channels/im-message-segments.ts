/**
 * Split a reply for reading on a small screen. Callers choose their own limits
 * and markup renderer. No transport, storage or platform policy lives here.
 * Without a renderer the markup is kept verbatim and fenced blocks are
 * re-fenced per piece, so every message renders as one balanced block.
 */

// Markdown headings (ATX or a standalone bold line) are found on the source
// text because the markup renderer strips heading marks. A heading always
// starts a new message, and a message must never end on a heading line.
const headingLine = /^(?: {0,3}#{1,6}[ \t]+\S.*| {0,3}\*\*[^*\n]+\*\*)[ \t]*$/;
const fenceOpen = /^ {0,3}(`{3,}|~{3,})/;
const fenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Splits a Markdown or plain-text reply into mobile-readable chunks without breaking headings or fences.
 * Consumers: `im-dispatcher.service.ts`, `im-conversation-router.service.ts`, `im-weixin-media.service.ts`, and IM tests.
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
  const split = (source: string, code: boolean, out: string[] = result) => {
    const rendered = code ? source : renderProse?.(source) || source;
    const units = Array.from(graphemes.segment(rendered), part => part.segment);
    const renderedLines = rendered.split('\n');
    // Map source heading lines onto rendered lines by content, so the render
    // step may reshape anything except heading lines themselves.
    const headingAt = new Set<number>();
    if (!code) {
      const plain = (line: string) => (renderProse ? renderProse(line) : line).trim().replace(/[ \t]+/gu, ' ');
      let inFence = false;
      let cursor = 0;
      for (const line of source.split('\n')) {
        if (inFence) {
          if (fenceClose.test(line)) inFence = false;
        } else if (fenceOpen.test(line)) inFence = true;
        else if (headingLine.test(line)) {
          const want = plain(line);
          const at = renderedLines.findIndex((l, j) => j >= cursor && l.trim().replace(/[ \t]+/gu, ' ') === want);
          if (at >= 0) {
            headingAt.add(at);
            cursor = at + 1;
          }
        }
      }
    }
    // Unit offset of each rendered line, used only when headings exist.
    let lineStarts: number[] | null = null;
    const lineAt = (unit: number) => {
      if (!lineStarts) {
        const starts = [0];
        for (let u = 0; u < units.length; u++) if (units[u].includes('\n')) starts.push(u + 1);
        lineStarts = starts;
      }
      const starts = lineStarts;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= unit) lo = mid; else hi = mid - 1;
      }
      return lo;
    };
    const nearestLine = (from: number, step: number) => {
      for (let l = from; l >= 0 && l < renderedLines.length; l += step) {
        if (renderedLines[l].trim()) return l;
      }
      return -1;
    };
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
          if (headingAt.size) {
            // A heading line may only be preceded by a message break, never followed by one.
            if (headingAt.has(nearestLine(lineAt(i - 1), -1))) continue;
            if (c === '\n' && headingAt.has(nearestLine(lineAt(i), 1))) rank = 6;
          }
          if (!rank) {
            if (c === '\n') rank = units[i - 2] === '\n' ? 5 : 4;
            else if (!code) {
              if (/[。！？!?；;]/u.test(c) || (c === '.' && /\s/.test(units[i] ?? ''))) rank = 3;
              else if (/[，、,：:]/u.test(c)) rank = 2;
              else if (/\s/u.test(c)) rank = 1;
            }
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
      if (piece.trim()) out.push(code ? piece.trimEnd() : piece.trim());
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
    if (renderProse) {
      split(fenced.slice(fenced.indexOf('\n') + 1, fenced.lastIndexOf('\n')), true);
    } else {
      // Markup platforms keep fences: reopen the fence in every piece so each
      // message carries one complete, independently renderable block.
      const header = fenced.slice(0, fenced.indexOf('\n'));
      const pieces: string[] = [];
      split(fenced.slice(fenced.indexOf('\n') + 1, fenced.lastIndexOf('\n')), true, pieces);
      const marks = fenceOpen.exec(header)?.[1] ?? '```';
      for (const piece of pieces) result.push(`${header}\n${piece}\n${marks}`);
    }
    offset = block.index + block[0].length;
  }
  split(body.slice(offset), false);
  return result;
}
