import { describe, expect, it } from 'vitest';

import { extractToolResultText } from '@/modules/chat/tools/configs/toolConfigs';

/**
 * The Codex SDK wraps MCP text blocks in an object
 * (`{content: [{type: "text", ...}], structured_content}`). Fork's flattener is
 * `extractToolResultText`, reached both by the Default result panel and by the
 * combined row's inline output — the unwrapping only applies to `mcp__*`
 * tools, and only when nothing would be lost in doing so.
 */

const WRAPPED_TEXT = JSON.stringify({
  content: [
    { type: 'text', text: 'Node.js documentation\nPath module' },
    { type: 'text', text: 'Zero-length path segments are ignored.' },
  ],
  structured_content: null,
});

describe('extractToolResultText with wrapped MCP results', () => {
  it('unwraps Codex MCP text blocks with their original line breaks', () => {
    expect(extractToolResultText({ content: WRAPPED_TEXT }, 'mcp__parallel__web_fetch')).toBe(
      'Node.js documentation\nPath module\nZero-length path segments are ignored.',
    );
  });

  it('shows documentation results once when the text repeats the structured response', () => {
    const result = { results: [{ url: 'https://nodejs.org/api/path.html', title: 'Path | Node.js' }] };
    const displayText = JSON.stringify(result, null, 2);
    const content = JSON.stringify({
      content: [{ type: 'text', text: displayText }],
      structured_content: { results: [{ title: 'Path | Node.js', url: 'https://nodejs.org/api/path.html' }] },
    });
    const output = extractToolResultText({ content }, 'mcp__parallel__web_fetch');
    expect(output).toBe(displayText);
    expect(output).not.toContain('structured_content');
  });

  it.each([
    {
      description: 'an unsafe integer ID',
      text: '{"id":9007199254740993}',
      structuredContent: { id: 9007199254740992 },
    },
    {
      description: 'a rounded decimal',
      text: '{"value":0.100000000000000001}',
      structuredContent: { value: 0.1 },
    },
    {
      description: 'a decimal that rounds to a safe integer',
      text: '{"value":1.0000000000000001}',
      structuredContent: { value: 1 },
    },
  ])('keeps the full output for $description', ({ text, structuredContent }) => {
    const content = JSON.stringify({
      content: [{ type: 'text', text }],
      structured_content: structuredContent,
    });
    expect(extractToolResultText({ content }, 'mcp__parallel__web_fetch')).toBe(content);
  });

  it('keeps the full output when a wrapper contains a non-text block', () => {
    const content = JSON.stringify({
      content: [{ type: 'text', text: 'Public documentation' }, { type: 'resource_link', uri: 'https://nodejs.org/' }],
      structured_content: null,
    });
    expect(extractToolResultText({ content }, 'mcp__parallel__web_fetch')).toBe(content);
  });

  it('keeps structured fields that do not appear in the text', () => {
    const content = JSON.stringify({
      content: [{ type: 'text', text: 'Public documentation' }],
      structured_content: { uri: 'https://nodejs.org/' },
    });
    expect(extractToolResultText({ content }, 'mcp__parallel__web_fetch')).toBe(content);
  });

  it('continues to unwrap existing flat MCP text blocks', () => {
    const content = JSON.stringify([{ type: 'text', text: 'Public documentation\nNode.js API' }]);
    expect(extractToolResultText({ content }, 'mcp__parallel__web_fetch')).toBe('Public documentation\nNode.js API');
  });

  it('leaves unrelated JSON output of a non-MCP tool intact', () => {
    const content = JSON.stringify({ content: [{ type: 'text', text: 'Public documentation' }] });
    expect(extractToolResultText({ content }, 'CustomTool')).toBe(content);
  });

  it('does not unwrap for tools outside the mcp__ namespace', () => {
    expect(extractToolResultText({ content: WRAPPED_TEXT }, 'CustomTool')).toBe(WRAPPED_TEXT);
  });

  it('also unwraps camelCase structuredContent when identical to text', () => {
    const payload = { status: 'proposed', botId: 'bot-1', count: 3 };
    const text = JSON.stringify(payload);
    const content = JSON.stringify({
      content: [{ type: 'text', text }],
      structuredContent: payload,
    });
    expect(extractToolResultText({ content }, 'mcp__cloudcli-bot__bot_profile_propose')).toBe(text);
  });
});

