// Recovery metadata only: this module never stores PCM, transcripts or authentication
// credentials. The server remains the source of truth for every delivery outcome.
const PREFIX = 'cloudcli.voiceReceipt.v1:';
const TTL_MS = 10 * 60 * 1000;
const LIMIT = 128;
const REQUEST_ID = /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PendingVoiceReceipt = { account: string; sessionId: string; clientRequestId: string; expiresAt: number };
const memoryFallback = new Map<string, PendingVoiceReceipt>();

function readEntries(): Map<string, PendingVoiceReceipt> {
  const now = Date.now();
  const entries = new Map<string, PendingVoiceReceipt>();
  // A storage-disabled browser still supports same-page recovery but cannot
  // promise persistence across a page reload.
  try {
    const keys = Array.from({length:localStorage.length}, (_,i) => localStorage.key(i));
    for (const key of keys) {
      if (!key?.startsWith(PREFIX)) continue;
      try {
        const value = JSON.parse(localStorage.getItem(key) || 'null');
        if (!value || typeof value.account !== 'string' || value.account.length > 128 ||
          typeof value.sessionId !== 'string' || value.sessionId.length > 256 ||
          typeof value.clientRequestId !== 'string' || !REQUEST_ID.test(value.clientRequestId) ||
          key !== PREFIX + value.clientRequestId || typeof value.expiresAt !== 'number' ||
          value.expiresAt <= now || value.expiresAt > now + TTL_MS) {
          localStorage.removeItem(key);
          continue;
        }
        // Select only the expected fields even if storage has been modified.
        entries.set(key, {account:value.account,sessionId:value.sessionId,clientRequestId:value.clientRequestId,expiresAt:value.expiresAt});
      } catch { localStorage.removeItem(key); }
    }
  } catch {
    console.warn('Unable to read pending voice receipts from browser storage');
  }
  for (const [key,value] of memoryFallback) {
    if (value.expiresAt <= now) memoryFallback.delete(key);
    else entries.set(key,value);
  }
  return entries;
}
function erase(key: string) {
  memoryFallback.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    console.warn('Unable to remove pending voice receipt from browser storage');
  }
}

/** Chat's local ASR recovery remembers an opaque finished request id, before sending finish. */
export function rememberVoiceReceipt(account:string,sessionId:string,clientRequestId:string) {
  if (!account || account.length > 128 || !sessionId || sessionId.length > 256 || !REQUEST_ID.test(clientRequestId)) return;
  const entries = [...readEntries()].sort(([,a],[,b])=>a.expiresAt-b.expiresAt);
  while (entries.length >= LIMIT) {
    const [key] = entries.shift()!;
    erase(key);
  }
  const entry = {account,sessionId,clientRequestId,expiresAt:Date.now()+TTL_MS};
  const key = PREFIX+clientRequestId;
  try {localStorage.setItem(key,JSON.stringify(entry));}
  catch {
    console.warn('Unable to save pending voice receipt to browser storage');
    memoryFallback.set(key, entry);
  }
}

/** Chat reads only pending receipts belonging to the currently authenticated account and session. */
export function readVoiceReceipt(account:string | null,sessionId:string | null) {
  if (!account) return undefined;
  const pending: PendingVoiceReceipt[] = [];
  for (const entry of readEntries().values()) {
    if (entry.account === account && entry.sessionId === sessionId) pending.push(entry);
  }
  return pending.sort((a,b)=>a.expiresAt-b.expiresAt)[0];
}

/** Chat forgets only the specific receipt after an explicit terminal server outcome. */
export function forgetVoiceReceipt(account:string,sessionId:string,clientRequestId:string) {
  const key = PREFIX+clientRequestId;
  const entry = readEntries().get(key);
  if (entry?.account === account && entry.sessionId === sessionId) erase(key);
}

/** Auth drops metadata of the previous account when it publishes a verified identity. */
export function retainVoiceReceipts(account:string) {
  for (const [key,entry] of readEntries()) if (entry.account !== account) erase(key);
}

/** Auth uses this during logout or session expiry, including when chat isn't mounted. */
export function clearVoiceReceipts() {
  memoryFallback.clear();
  try {
    const keys = Array.from({length:localStorage.length}, (_,i)=>localStorage.key(i));
    for (const key of keys) if (key?.startsWith(PREFIX)) localStorage.removeItem(key);
  } catch {
    console.warn('Unable to clear pending voice receipts from browser storage');
  }
}
