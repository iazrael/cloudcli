// The transcript protocol uses literal, case-sensitive tags without attributes.
// An empty tag is present; a missing or unterminated tag is absent.
function readTag(content: string, name: string): string | null {
  const open = content.indexOf(`<${name}>`);
  if (open < 0) return null;
  const start = open + name.length + 2;
  const end = content.indexOf(`</${name}>`, start);
  return end < 0 ? null : content.slice(start, end);
}

/** Decodes Claude's slash-command envelope for the chat transcript and conversation search. */
export function readClaudeLocalCommand(content: string) {
  if (!content.includes('<command-')) return null;
  const name = readTag(content, 'command-name');
  const message = readTag(content, 'command-message');
  const args = readTag(content, 'command-args');
  if (name === null && message === null && args === null) return null;
  const base = name?.trim() || message?.trim() || '';
  const suffix = args?.trim();
  return {
    commandName: name ?? '', commandMessage: message ?? '', commandArgs: args ?? '',
    text: base && suffix ? `${base} ${suffix}` : base,
  };
}

/** Empty stdout still marks a Claude command output row, in both search and history. */
export function readClaudeCommandStdout(content: string): string | null {
  return readTag(content, 'local-command-stdout');
}
