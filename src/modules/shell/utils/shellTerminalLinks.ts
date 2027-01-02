import type { IBuffer, IBufferLine, IBufferRange, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

const MAX_WRAPPED_WINDOW_CHARS = 2048;
const MAX_EXTRACTED_LINKS = 24;
const HTTP_URL_REGEX = /(https?):\/\/[^\s"'<>`]+/gi;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

type XtermCoreCell = {
  bg?: number;
  hasExtendedAttrs?: () => boolean;
  extended?: {
    urlId?: number;
  };
};

const XTERM_BG_HAS_EXTENDED_FLAG = 0x10000000;

function readCellOscUrlId(cell: XtermCoreCell): number | null {
  const hasExtended = cell.hasExtendedAttrs
    ? cell.hasExtendedAttrs()
    : typeof cell.bg === 'number'
      ? (cell.bg & XTERM_BG_HAS_EXTENDED_FLAG) !== 0
      : Boolean(cell.extended?.urlId);
  if (!hasExtended) {
    return null;
  }
  const urlId = cell.extended?.urlId;
  return typeof urlId === 'number' && urlId > 0 ? urlId : null;
}

type XtermCoreBufferLine = {
  getTrimmedLength?: () => number;
  hasContent?: (index: number) => boolean;
  loadCell?: (index: number, cell: XtermCoreCell) => void;
};

type XtermWithLinkCore = Terminal & {
  _core?: {
    _renderService?: {
      dimensions?: {
        css?: {
          cell?: {
            width?: number;
            height?: number;
          };
        };
      };
    };
    _linkProviderService?: {
      linkProviders?: ILinkProvider[];
    };
    _bufferService?: {
      buffer?: {
        lines?: {
          get?: (index: number) => XtermCoreBufferLine | undefined;
        };
      };
    };
    _oscLinkService?: {
      getLinkData?: (linkId: number) => { uri?: string } | undefined;
    };
  };
};

export type TextLinkSegment =
  | { kind: 'text'; value: string }
  | { kind: 'link'; value: string; href: string };

/**
 * Validates that a terminal URL uses `http:` or `https:` without control characters.
 * Preserves the original raw string so OAuth query tokens are never re-encoded.
 */
export function sanitizeTerminalHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.host) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/** Extracts a concise host label for display inside link action surfaces. */
export function formatTerminalLinkHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

/** Extracts the path/query/hash suffix after the host so compact rows avoid repeating the domain. */
export function formatTerminalLinkPath(url: string): string {
  try {
    const parsed = new URL(url);
    const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return suffix === '/' ? '' : suffix;
  } catch {
    return '';
  }
}

/** Opens a validated `http(s)` terminal link in a new tab with opener isolation. */
export function openTerminalLinkSafely(rawUrl: string): boolean {
  const safeUrl = sanitizeTerminalHttpUrl(rawUrl);
  if (!safeUrl || typeof window === 'undefined') {
    return false;
  }
  const popup = window.open(safeUrl, '_blank', 'noopener,noreferrer');
  if (popup) {
    try {
      popup.opener = null;
    } catch {
      // Cross-origin opener assignment may throw in strict sandboxes.
    }
    return true;
  }
  return false;
}

function trimMatchedUrlCandidate(raw: string): string {
  let candidate = raw;
  const pairs: Array<[string, string]> = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ];

  let changed = true;
  while (changed && candidate.length > 0) {
    changed = false;
    const last = candidate[candidate.length - 1]!;
    if (/[.,;:!?'"~]/.test(last)) {
      candidate = candidate.slice(0, -1);
      changed = true;
      continue;
    }
    for (const [open, close] of pairs) {
      if (last === close) {
        let openCount = 0;
        let closeCount = 0;
        for (const ch of candidate) {
          if (ch === open) openCount += 1;
          else if (ch === close) closeCount += 1;
        }
        if (closeCount > openCount) {
          candidate = candidate.slice(0, -1);
          changed = true;
        }
      }
    }
  }
  return candidate;
}

/** Splits a plain text block into alternating text and validated HTTP(S) link segments. */
export function splitTextWithHttpUrls(text: string): TextLinkSegment[] {
  if (!text) {
    return [];
  }
  const segments: TextLinkSegment[] = [];
  const regex = new RegExp(HTTP_URL_REGEX.source, HTTP_URL_REGEX.flags);
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const rawMatch = match[0];
    const trimmedCandidate = trimMatchedUrlCandidate(rawMatch);
    const safeUrl = sanitizeTerminalHttpUrl(trimmedCandidate);
    if (!safeUrl) {
      continue;
    }
    const start = match.index;
    const end = start + trimmedCandidate.length;
    if (start > lastIndex) {
      segments.push({ kind: 'text', value: text.slice(lastIndex, start) });
    }
    segments.push({ kind: 'link', value: trimmedCandidate, href: safeUrl });
    lastIndex = end;
    if (regex.lastIndex > end) {
      regex.lastIndex = end;
    }
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

function isPositionInRange(range: IBufferRange, col1Based: number, line1Based: number): boolean {
  if (line1Based < range.start.y || line1Based > range.end.y) {
    return false;
  }
  if (line1Based === range.start.y && col1Based < range.start.x) {
    return false;
  }
  if (line1Based === range.end.y && col1Based > range.end.x) {
    return false;
  }
  return true;
}

function queryRegisteredLinkProvidersAtCell(
  terminal: Terminal,
  line1Based: number,
  col1Based: number,
): string | null {
  const providers = (terminal as XtermWithLinkCore)._core?._linkProviderService?.linkProviders;
  if (!Array.isArray(providers) || providers.length === 0) {
    return null;
  }

  for (const provider of providers) {
    let matchedUrl: string | null = null;
    try {
      provider.provideLinks(line1Based, (links: ILink[] | undefined) => {
        if (!Array.isArray(links)) {
          return;
        }
        for (const link of links) {
          if (link?.range && isPositionInRange(link.range, col1Based, line1Based)) {
            const safeUrl = sanitizeTerminalHttpUrl(link.text);
            if (safeUrl) {
              matchedUrl = safeUrl;
              return;
            }
          }
        }
      });
    } catch {
      // Ignore third-party or partially mocked provider failures and continue to fallbacks.
    }
    if (matchedUrl) {
      return matchedUrl;
    }
  }

  return null;
}

function queryOscLinkAtCell(
  terminal: Terminal,
  line0Based: number,
  col0Based: number,
): string | null {
  const core = (terminal as XtermWithLinkCore)._core;
  const line = core?._bufferService?.buffer?.lines?.get?.(line0Based);
  const oscLinkService = core?._oscLinkService;
  const getLinkData = oscLinkService?.getLinkData;
  if (!line?.loadCell || !oscLinkService || typeof getLinkData !== 'function') {
    return null;
  }
  const cell: XtermCoreCell = {};
  try {
    line.loadCell(col0Based, cell);
  } catch {
    return null;
  }
  const urlId = readCellOscUrlId(cell);
  if (!urlId) {
    return null;
  }
  const uri = getLinkData.call(oscLinkService, urlId)?.uri;
  return uri ? sanitizeTerminalHttpUrl(uri) : null;
}

function getWrappedLineWindow(
  buffer: IBuffer,
  centerLine0Based: number,
): { lines: string[]; startLine0Based: number } {
  const centerLine = buffer.getLine(centerLine0Based);
  if (!centerLine) {
    return { lines: [], startLine0Based: centerLine0Based };
  }

  const lines: string[] = [];
  let startLine = centerLine0Based;
  let endLine = centerLine0Based;
  const centerText = centerLine.translateToString(true);

  if (centerLine.isWrapped && centerText[0] !== ' ') {
    let charCount = 0;
    let cursor = centerLine0Based;
    while (cursor > 0 && charCount < MAX_WRAPPED_WINDOW_CHARS) {
      cursor -= 1;
      const prevLine = buffer.getLine(cursor);
      if (!prevLine) {
        break;
      }
      const prevText = prevLine.translateToString(true);
      charCount += prevText.length;
      lines.push(prevText);
      startLine = cursor;
      if (!prevLine.isWrapped || prevText.includes(' ')) {
        break;
      }
    }
    lines.reverse();
  }

  lines.push(centerText);

  let forwardChars = 0;
  while (forwardChars < MAX_WRAPPED_WINDOW_CHARS) {
    endLine += 1;
    const nextLine = buffer.getLine(endLine);
    if (!nextLine || !nextLine.isWrapped) {
      break;
    }
    const nextText = nextLine.translateToString(true);
    forwardChars += nextText.length;
    lines.push(nextText);
    if (nextText.includes(' ')) {
      break;
    }
  }

  return { lines, startLine0Based: startLine };
}

function mapStringOffsetToBufferCell(
  buffer: IBuffer,
  startLine0Based: number,
  startCol0Based: number,
  charOffset: number,
): [number, number] {
  const nullCell = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : null;
  let lineIdx = startLine0Based;
  let colIdx = startCol0Based;
  let remaining = charOffset;

  while (remaining > 0) {
    const line: IBufferLine | undefined = buffer.getLine(lineIdx);
    if (!line) {
      return [-1, -1];
    }

    if (nullCell && typeof line.getCell === 'function') {
      const lineLength = line.length;
      for (let col = colIdx; col < lineLength; col += 1) {
        const cell = line.getCell(col, nullCell);
        if (!cell) {
          continue;
        }
        const chars = cell.getChars();
        const width = cell.getWidth();
        if (width > 0) {
          remaining -= chars.length || 1;
          if (col === lineLength - 1 && chars === '') {
            const nextLine = buffer.getLine(lineIdx + 1);
            if (nextLine?.isWrapped) {
              const nextFirstCell = nextLine.getCell(0, nullCell);
              if (nextFirstCell && nextFirstCell.getWidth() === 2) {
                remaining += 1;
              }
            }
          }
        }
        if (remaining < 0) {
          return [lineIdx, col];
        }
      }
      lineIdx += 1;
      colIdx = 0;
    } else {
      const text = line.translateToString(true);
      const avail = text.length - colIdx;
      if (remaining < avail) {
        return [lineIdx, colIdx + remaining];
      }
      remaining -= Math.max(0, avail);
      lineIdx += 1;
      colIdx = 0;
    }
  }

  return [lineIdx, colIdx];
}

/** Public-API fallback that resolves wrapped plain-text HTTP(S) URLs at a 0-based buffer cell. */
export function findPlainTextUrlAtCell(
  terminal: Terminal,
  bufferLine0Based: number,
  col0Based: number,
): string | null {
  const buffer = terminal.buffer?.active;
  if (!buffer) {
    return null;
  }

  const { lines, startLine0Based } = getWrappedLineWindow(buffer, bufferLine0Based);
  if (lines.length === 0) {
    return null;
  }

  const combined = lines.join('');
  const regex = new RegExp(HTTP_URL_REGEX.source, HTTP_URL_REGEX.flags);
  let match: RegExpExecArray | null;

  while ((match = regex.exec(combined)) !== null) {
    const trimmedCandidate = trimMatchedUrlCandidate(match[0]);
    const safeUrl = sanitizeTerminalHttpUrl(trimmedCandidate);
    if (!safeUrl) {
      continue;
    }

    const [startLine, startCol] = mapStringOffsetToBufferCell(
      buffer,
      startLine0Based,
      0,
      match.index,
    );
    const [endLine, endColExclusive] = mapStringOffsetToBufferCell(
      buffer,
      startLine,
      startCol,
      trimmedCandidate.length,
    );
    if (startLine < 0 || startCol < 0 || endLine < 0 || endColExclusive < 0) {
      continue;
    }

    const endColInclusive = endColExclusive > 0 ? endColExclusive - 1 : 0;
    const adjustedEndLine = endColExclusive > 0 ? endLine : Math.max(startLine, endLine - 1);
    const range: IBufferRange = {
      start: { x: startCol + 1, y: startLine + 1 },
      end: {
        x: endColExclusive > 0 ? endColInclusive + 1 : Math.max(1, terminal.cols),
        y: adjustedEndLine + 1,
      },
    };
    if (isPositionInRange(range, col0Based + 1, bufferLine0Based + 1)) {
      return safeUrl;
    }
  }

  return null;
}

/**
 * Resolves the terminal link (OSC 8 first, wrapped plain-text URL fallback) located at
 * a viewport client coordinate `(clientX, clientY)`.
 */
export function resolveTerminalLinkAtClientPoint(
  terminal: Terminal,
  clientX: number,
  clientY: number,
): string | null {
  const buffer = terminal.buffer?.active;
  const screenEl =
    terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? terminal.element;
  if (!buffer || !screenEl || terminal.cols <= 0 || terminal.rows <= 0) {
    return null;
  }

  const rect = screenEl.getBoundingClientRect();
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return null;
  }

  const cellDimensions = (terminal as XtermWithLinkCore)._core?._renderService?.dimensions?.css?.cell;
  const cellWidth =
    typeof cellDimensions?.width === 'number' && cellDimensions.width > 0
      ? cellDimensions.width
      : rect.width / terminal.cols;
  const cellHeight =
    typeof cellDimensions?.height === 'number' && cellDimensions.height > 0
      ? cellDimensions.height
      : rect.height / terminal.rows;

  if (cellWidth <= 0 || cellHeight <= 0) {
    return null;
  }

  const col0Based = Math.max(
    0,
    Math.min(terminal.cols - 1, Math.floor((clientX - rect.left) / cellWidth)),
  );
  const viewportRow0Based = Math.max(
    0,
    Math.min(terminal.rows - 1, Math.floor((clientY - rect.top) / cellHeight)),
  );
  const bufferLine0Based = buffer.viewportY + viewportRow0Based;
  if (bufferLine0Based < 0 || bufferLine0Based >= buffer.length) {
    return null;
  }

  const providerMatch = queryRegisteredLinkProvidersAtCell(
    terminal,
    bufferLine0Based + 1,
    col0Based + 1,
  );
  if (providerMatch) {
    return providerMatch;
  }

  const oscMatch = queryOscLinkAtCell(terminal, bufferLine0Based, col0Based);
  if (oscMatch) {
    return oscMatch;
  }

  return findPlainTextUrlAtCell(terminal, bufferLine0Based, col0Based);
}

function collectOscLinksForLine(
  terminal: Terminal,
  line0Based: number,
): { urls: string[]; coveredCols: Set<number> } {
  const urls: string[] = [];
  const coveredCols = new Set<number>();
  const core = (terminal as XtermWithLinkCore)._core;
  const coreLine = core?._bufferService?.buffer?.lines?.get?.(line0Based);
  const oscLinkService = core?._oscLinkService;
  const getLinkData = oscLinkService?.getLinkData;

  if (coreLine?.loadCell && oscLinkService && typeof getLinkData === 'function') {
    const trimmedLength = coreLine.getTrimmedLength?.() ?? terminal.cols;
    const cell: XtermCoreCell = {};
    let lastUrlId = 0;
    for (let col = 0; col < trimmedLength; col += 1) {
      cell.bg = 0;
      cell.extended = undefined;
      try {
        coreLine.loadCell(col, cell);
      } catch {
        break;
      }
      const urlId = readCellOscUrlId(cell);
      if (urlId) {
        coveredCols.add(col);
        if (urlId !== lastUrlId) {
          lastUrlId = urlId;
          const uri = getLinkData.call(oscLinkService, urlId)?.uri;
          const safeUrl = uri ? sanitizeTerminalHttpUrl(uri) : null;
          if (safeUrl) {
            urls.push(safeUrl);
          }
        }
      } else {
        lastUrlId = 0;
      }
    }
    if (urls.length > 0) {
      return { urls, coveredCols };
    }
  }

  const providers = core?._linkProviderService?.linkProviders;
  if (Array.isArray(providers) && providers.length > 0) {
    // Provider 0 is xterm's built-in OscLinkProvider; collect only single-line OSC ranges first.
    const firstProvider = providers[0];
    if (firstProvider) {
      try {
        firstProvider.provideLinks(line0Based + 1, (links: ILink[] | undefined) => {
          if (!Array.isArray(links)) {
            return;
          }
          for (const link of links) {
            const safeUrl = sanitizeTerminalHttpUrl(link.text);
            if (!safeUrl || !link.range) {
              continue;
            }
            urls.push(safeUrl);
            if (link.range.start.y === line0Based + 1 && link.range.end.y === line0Based + 1) {
              for (let col = link.range.start.x - 1; col <= link.range.end.x - 1; col += 1) {
                coveredCols.add(col);
              }
            }
          }
        });
      } catch {
        // Ignore provider errors and fall back to plain-text scanning.
      }
    }
  }

  return { urls, coveredCols };
}

function readUncoveredPlainTextForLine(
  buffer: IBuffer,
  line: IBufferLine,
  coveredCols: Set<number>,
): string {
  if (coveredCols.size === 0) {
    return line.translateToString(true);
  }
  const nullCell = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : null;
  if (nullCell && typeof line.getCell === 'function') {
    let result = '';
    for (let col = 0; col < line.length; col += 1) {
      const cell = line.getCell(col, nullCell);
      if (!cell || cell.getWidth() === 0) {
        continue;
      }
      if (coveredCols.has(col)) {
        result += ' ';
      } else {
        result += cell.getChars() || ' ';
      }
    }
    return result.trimEnd();
  }
  const raw = line.translateToString(true);
  let result = '';
  for (let i = 0; i < raw.length; i += 1) {
    result += coveredCols.has(i) ? ' ' : raw[i]!;
  }
  return result.trimEnd();
}

/**
 * Extracts unique HTTP(S) links across a `[fromLine0Based, toLineExclusive)` buffer slice,
 * returning newest links first. OSC 8 links take precedence so hard-wrapped CLI links stay intact.
 */
export function extractTerminalLinksInRange(
  terminal: Terminal | null,
  fromLine0Based: number,
  toLineExclusive: number,
): string[] {
  if (!terminal?.buffer?.active) {
    return [];
  }
  const buffer = terminal.buffer.active;
  const start = Math.max(0, fromLine0Based);
  const end = Math.min(buffer.length, toLineExclusive);
  if (start >= end) {
    return [];
  }

  const orderedUrls: string[] = [];
  let logicalLine = '';
  const flushLogicalLine = () => {
    if (!logicalLine) {
      return;
    }
    for (const seg of splitTextWithHttpUrls(logicalLine)) {
      if (seg.kind === 'link') {
        orderedUrls.push(seg.href);
      }
    }
    logicalLine = '';
  };

  for (let lineIdx = start; lineIdx < end; lineIdx += 1) {
    const line = buffer.getLine(lineIdx);
    const { urls: oscUrls, coveredCols } = collectOscLinksForLine(terminal, lineIdx);
    if (!line) {
      flushLogicalLine();
      if (oscUrls.length > 0) {
        orderedUrls.push(...oscUrls);
      }
      continue;
    }

    const plainText = readUncoveredPlainTextForLine(buffer, line, coveredCols);
    if (line.isWrapped && coveredCols.size === 0 && logicalLine) {
      logicalLine += plainText;
    } else {
      flushLogicalLine();
      if (oscUrls.length > 0) {
        orderedUrls.push(...oscUrls);
      }
      logicalLine = plainText;
    }
  }
  flushLogicalLine();

  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let i = orderedUrls.length - 1; i >= 0; i -= 1) {
    const url = orderedUrls[i]!;
    if (seen.has(url)) {
      continue;
    }
    seen.add(url);
    newestFirst.push(url);
    if (newestFirst.length >= MAX_EXTRACTED_LINKS) {
      break;
    }
  }
  return newestFirst;
}
