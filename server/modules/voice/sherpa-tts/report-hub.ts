import { randomUUID } from 'node:crypto';

import type { RunOutcomeReason } from '@/shared/types.js';

type Client = {
  owner: number;
  seen: number;
  interaction: number;
  active: boolean;
  wait?: (offer: string | null) => void;
};
type Receipt = {
  owner: number;
  client: string;
  allowed: () => boolean;
  text: string;
  deadline: number;
  state: 'queued' | 'offered' | 'claimed' | 'playing';
  abort: AbortController;
};
const ttl = 15_000,
  lease = 12_000;
// Only already-claimed reports may spend the longer native inference budget.
export const reportSynthesisBudget = 45_000;
const generic = '本轮回复已结束。',
  failed = '这次任务没能完成，请查看错误信息。';
/** Reject rather than truncate: clipping can reverse the meaning of a result. */
export function safeSummary(text: unknown): text is string {
  return (
    typeof text === 'string' &&
    text.trim() === text &&
    text.length > 0 &&
    Array.from(text).length <= 50 &&
    !/[\p{Cc}\p{Cf}`<>/@\\=]|(?:\b(?:https?|www|token|password|secret|bearer)\b|(?:gh[pousr]_|sk-|xox[bpa]-)[a-z0-9_-]+|[a-z0-9_-]{24,}|[0-9]{8,}|(?:密钥|密码|验证码|令牌)[:：])|[a-z0-9_-]+\.[a-z]{2,}/iu.test(
      text,
    )
  );
}
/** Per-process volatile delivery. No eligible live poll means no offer or inference; nothing is replayed. */
export class ReportHub {
  private clients = new Map<string, Client>();
  private receipts = new Map<string, Receipt>();
  constructor(private readonly clock = Date.now) {}
  private purge() {
    const now = this.clock();
    for (const [key, c] of this.clients) if (now - c.seen > ttl) this.leave(c.owner, key);
    for (const [key, r] of this.receipts)
      if (r.deadline <= now) {
        r.abort.abort();
        this.receipts.delete(key);
      }
  }
  register(owner: number) {
    this.purge();
    if (this.clients.size >= 256 || [...this.clients.values()].filter((c) => c.owner === owner).length >= 12)
      throw Error('busy');
    const id = randomUUID();
    this.clients.set(id, { owner, seen: this.clock(), interaction: this.clock(), active: false });
    return id;
  }
  leave(owner: number, key: string) {
    const c = this.clients.get(key);
    if (!c || c.owner !== owner) return;
    c.wait?.(null);
    this.clients.delete(key);
    for (const [id, r] of this.receipts)
      if (r.client === key) {
        r.abort.abort();
        this.receipts.delete(id);
      }
  }
  // A playing receiver is still present. A disconnected or hidden page never recovers its old queue.
  pulse(owner: number, key: string, interacted: boolean) {
    this.purge();
    const client = this.clients.get(key);
    if (!client || client.owner !== owner || !client.active) throw Error('expired');
    client.seen = this.clock();
    if (interacted) client.interaction = client.seen;
  }
  poll(owner: number, key: string, interacted: boolean, signal: AbortSignal) {
    this.purge();
    const c = this.clients.get(key);
    if (!c || c.owner !== owner) throw Error('expired');
    if (signal.aborted) return Promise.resolve(null);
    c.wait?.(null);
    c.active = true;
    c.seen = this.clock();
    if (interacted) c.interaction = c.seen;
    for (const [id, r] of this.receipts) {
      if (r.client === key && r.state === 'queued') {
        if (!r.allowed()) {
          r.abort.abort();
          this.receipts.delete(id);
          continue;
        }
        r.state = 'offered';
        r.deadline = this.clock() + lease;
        return Promise.resolve(id);
      }
    }
    return new Promise<string | null>((resolve) => {
      const done = (offer: string | null) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onClose);
        if (c.wait === done) delete c.wait;
        resolve(offer);
      };
      const onClose = () => done(null);
      const timer = setTimeout(onClose, 8000);
      c.wait = done;
      signal.addEventListener('abort', onClose, { once: true });
    });
  }
  /** Return a capability bound to the host's actual run closure, never to a client-supplied run id. */
  begin(owner: number, allowed: () => boolean) {
    this.purge();
    const hasListener = [...this.clients.values()].some((c) => c.owner === owner && c.active);
    const allow = () => {
      try {
        return allowed();
      } catch {
        return false;
      }
    };
    const started = this.clock();
    let text: string | undefined,
      ended = false;
    const report = (value: unknown) => {
      if (
        !hasListener ||
        ended ||
        this.clock() - started > 4 * 3600_000 ||
        text ||
        !safeSummary(value) ||
        !allow() ||
        ![...this.clients.values()].some((c) => c.owner === owner && this.clock() - c.seen < ttl)
      )
        return false;
      text = value;
      return true;
    };
    const finish = (outcome: RunOutcomeReason) => {
      if (ended) return;
      ended = true;
      this.purge();
      if (outcome === 'client_abort' || outcome === 'superseded' || this.receipts.size >= 64) return;
      const winner = [...this.clients]
        .filter(([, c]) => c.owner === owner && c.active)
        .sort((a, b) => b[1].interaction - a[1].interaction)[0];
      if (!winner || !allow()) return;
      if ([...this.receipts.values()].filter((r) => r.client === winner[0] && r.state === 'queued').length >= 3)
        return;
      const immediate = Boolean(winner[1].wait);
      const id = randomUUID();
      this.receipts.set(id, {
        owner,
        client: winner[0],
        allowed: allow,
        text: outcome === 'engine_completed' ? (text ?? generic) : failed,
        deadline: this.clock() + (immediate ? lease : 30_000),
        state: immediate ? 'offered' : 'queued',
        abort: new AbortController(),
      });
      winner[1].wait?.(id);
    };
    return { report, finish, canReport: hasListener };
  }
  claim(owner: number, key: string, id: string) {
    this.purge();
    const r = this.receipts.get(id);
    if (!r || r.owner !== owner || r.client !== key || r.state !== 'offered' || !r.allowed())
      throw Error('expired');
    r.state = 'claimed';
    r.deadline = this.clock() + reportSynthesisBudget;
    return {
      text: r.text,
      signal: r.abort.signal,
      valid: () => {
        this.purge();
        return this.receipts.get(id) === r && r.deadline > this.clock() && r.allowed();
      },
    };
  }
  ack(owner: number, key: string, id: string, phase: string) {
    this.purge();
    const r = this.receipts.get(id);
    if (!r || r.owner !== owner || r.client !== key) return;
    if (phase === 'playing' && r.state === 'claimed') {r.state = 'playing';r.deadline=this.clock()+30_000;}
    if (phase === 'ended' || phase === 'error') {
      r.abort.abort();
      this.receipts.delete(id);
    }
  }
}
/** Singleton for authenticated voice connections and the run dispatch coordinator. */
export const reportHub = new ReportHub();
