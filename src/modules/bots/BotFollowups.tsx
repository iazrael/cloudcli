import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellRing } from 'lucide-react';

import { api } from '@/shared/api';

type Item = {
  id: string;
  version: number;
  goal: string;
  state: string;
  kind: string;
  minutes: number;
  due: number | null;
  stop: number | null;
  reason: string;
  zone: string;
};
type Entry = {
  speaker?: string;
  seq: number;
  item: string;
  message: string;
  delivery: string;
  at: number;
  unread: number;
  planned: number | null;
  next: number | null;
};
type Board = { now: number; enabled: boolean; scheduler: boolean; items: Item[]; events: Entry[] };
const field = 'w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-xs';
const action = 'rounded-md px-1.5 py-1 text-primary hover:bg-muted disabled:opacity-50';
const format = (time: number, zone: string) =>
  new Date(time).toLocaleString(undefined, { timeZone: zone, dateStyle: 'short', timeStyle: 'short' });

/** Owner-specific follow-up inbox and schedule controls in the Bot workbench. */
export function BotFollowups({ botId, goals }: { botId: string; goals: string[] }) {
  const { t } = useTranslation('bots', { keyPrefix: 'follow' });
  // The server owns status, records and unread counts.
  const [board, setBoard] = useState<Board>();
  // Keep failed actions visible until the user retries.
  const [error, setError] = useState('');
  // Prevent concurrent mutations while a save is in flight.
  const [saving, setSaving] = useState(false);
  // Prevent a late poll from overwriting a newer response.
  const request = useRef(0);
  // Keep user edits intact while the periodic refresh replaces the server snapshot.
  const goalField = useRef<HTMLInputElement>(null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const send = useCallback(
    async (body: Record<string, unknown>) => {
      const serial = ++request.current;
      const mutation = body.action !== 'list';
      if (mutation) setSaving(true);
      try {
        const response = await api.bots.followups(botId, body);
        const payload = await response.json();
        if (!response.ok || !payload.data)
          throw new Error(
            typeof payload.error === 'string' ? payload.error : payload.error?.message || t('error'),
          );
        if (serial === request.current) {
          setBoard(payload.data);
          if (mutation) setError('');
        }
        return true;
      } catch (reason) {
        if (serial === request.current) setError(reason instanceof Error ? reason.message : t('error'));
        return false;
      } finally {
        if (mutation) setSaving(false);
      }
    },
    [botId, t],
  );
  useEffect(() => {
    if (saving) return;
    const load = () => void send({ action: 'list' });
    load();
    const timer = window.setInterval(load, 30000);
    return () => window.clearInterval(timer);
  }, [send, saving]);
  const overdue = (item: Item) =>
    item.state === 'active' || item.state === 'waiting' ? !!item.due && item.due < (board?.now ?? 0) : false;
  const messages = board?.events.filter((e) => e.speaker || e.unread) ?? [];
  const unread = board?.events.filter((e) => e.unread) ?? [];
  return (
    <fieldset disabled={saving} className="min-w-0 space-y-2 rounded-xl border bg-background p-2.5 text-xs">
      <div className="flex items-center justify-between">
        <strong className="flex items-center gap-1.5">
          <BellRing className="size-3.5 text-primary" />
          {t('title')}
        </strong>
        {board && (
          <button
            type="button"
            className={action}
            disabled={!board.scheduler && !board.enabled}
            onClick={() => {
              if (!board.enabled || window.confirm(t('confirm')))
                void send({ action: board.enabled ? 'disable' : 'enable' });
            }}
          >
            {t(board.enabled ? 'disable' : 'enable')}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {board && !board.scheduler && <p>{t('disabled')}</p>}
      {board && (
        <>
          {board.enabled && (
            <div className="flex flex-wrap gap-2 text-muted-foreground">
              {['active', 'waiting'].map((state) => (
                <span key={state}>
                  {t(state)} {board.items.filter((i) => i.state === state).length}
                </span>
              ))}
              <span>
                {t('overdue')} {board.items.filter(overdue).length}
              </span>
            </div>
          )}
          {messages.length > 0 && (
            <details open={unread.length > 0} className="space-y-1 rounded-lg bg-primary/5 p-2">
              <summary className="cursor-pointer font-medium">
                {t('thread')} · {unread.length} {t('unread')}
              </summary>
              <div className="max-h-60 space-y-2 overflow-y-auto">
                {messages.map((e) => (
                  <div
                    key={e.seq}
                    className={
                      e.speaker === 'user'
                        ? 'ml-5 break-words rounded-lg bg-primary/10 p-2'
                        : 'mr-4 break-words rounded-lg bg-background p-2'
                    }
                  >
                    <button
                      type="button"
                      className="block text-left text-[11px] text-primary"
                      onClick={() =>
                        document.getElementById('follow-' + e.item)?.scrollIntoView({ block: 'center' })
                      }
                    >
                      {format(e.at, zone)} · {board.items.find((i) => i.id === e.item)?.goal} ↗
                    </button>
                    {e.message}
                    {!!e.unread && (
                      <button
                        type="button"
                        className={action}
                        onClick={() =>
                          void send({
                            action: 'read',
                            id: e.item,
                            version: board.items.find((i) => i.id === e.item)?.version,
                          })
                        }
                      >
                        {t('read')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
          {board.enabled && board.scheduler && (
            <details>
              <summary className="cursor-pointer py-1 text-primary">＋ {t('add')}</summary>
              <form
                className="space-y-2"
                onSubmit={async (event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = Object.fromEntries(new FormData(form));
                  const ok = await send({
                    action: 'create',
                    ...data,
                    zone,
                    minutes: Number(data.minutes),
                    due: new Date(String(data.due)).toISOString(),
                    stop: data.stop ? new Date(String(data.stop)).toISOString() : undefined,
                  });
                  if (ok) {
                    form.reset();
                    form.closest('details')?.removeAttribute('open');
                  }
                }}
              >
                {goals
                  .filter((goal) => !board.items.some((item) => item.goal === goal))
                  .map((goal, i) => (
                    <button
                      type="button"
                      key={i}
                      className="block w-full truncate rounded-md bg-muted px-2 py-1 text-left"
                      onClick={() => {
                        if (goalField.current) {
                          goalField.current.value = goal;
                          goalField.current.focus();
                        }
                      }}
                    >
                      ＋ {goal}
                    </button>
                  ))}
                <input
                  ref={goalField}
                  className={field}
                  name="goal"
                  required
                  maxLength={500}
                  list={'goals-' + botId}
                  placeholder={t('goal')}
                />
                <datalist id={'goals-' + botId}>
                  {goals.map((goal, i) => (
                    <option key={i} value={goal} />
                  ))}
                </datalist>
                <select name="kind" className={field}>
                  {['question', 'memory', 'report', 'screen'].map((k) => (
                    <option key={k} value={k}>
                      {t(k)}
                    </option>
                  ))}
                </select>
                <p className="text-muted-foreground">{t('rule')}</p>
                <label className="block">
                  {t('due')} · {zone}
                  <input className={field} name="due" required type="datetime-local" />
                </label>
                <label className="block">
                  {t('minutes')}
                  <input
                    className={field}
                    type="number"
                    name="minutes"
                    min={30}
                    max={43200}
                    required
                    defaultValue={1440}
                  />
                </label>
                <label className="block">
                  {t('stop')}
                  <input className={field} name="stop" type="datetime-local" />
                </label>
                <button className="rounded-md bg-primary px-3 py-2 text-primary-foreground">
                  {t('save')}
                </button>
              </form>
            </details>
          )}
          {board.items.map((item) => {
            const { id, version, state } = item;
            const events = board.events.filter((e) => e.item === id);
            const closed = ['done', 'cancelled'].includes(state);
            return (
              <article id={'follow-' + id} key={id} className="space-y-1.5 break-words border-t pt-2">
                <div className="flex items-start justify-between gap-2">
                  <strong className="min-w-0">{item.goal}</strong>
                  <span
                    className={overdue(item) ? 'shrink-0 text-destructive' : 'shrink-0 text-muted-foreground'}
                  >
                    {t(overdue(item) ? 'overdue' : state)}
                  </span>
                </div>
                <div className="text-muted-foreground">{t(item.kind)}</div>
                {item.due && state !== 'paused' && (
                  <div>
                    {t('due')} {format(item.due, item.zone)} · {item.zone}
                  </div>
                )}
                {!item.due && state === 'waiting' && <div>{t('noMore')}</div>}
                <div className="text-[11px] text-muted-foreground">
                  {t('minutes')} {item.minutes}
                  {item.stop ? ' · ' + t('stop') + ' ' + format(item.stop, item.zone) : ''}
                </div>
                {item.reason && <p className="text-amber-600">{item.reason}</p>}
                {events[0] && (
                  <p>
                    {events[0].speaker
                      ? events[0].message
                      : t(events[0].message, { defaultValue: events[0].message })}
                  </p>
                )}
                <details>
                  <summary className="cursor-pointer text-muted-foreground">
                    {t('history')} · {events.length}
                  </summary>
                  {events.map((e) => (
                    <div key={e.seq} className="my-1 rounded bg-muted/50 p-2">
                      {e.planned && <p>{format(e.planned, item.zone)} →</p>}
                      {format(e.at, item.zone)} · {t(e.delivery)}
                      <br />
                      {e.speaker ? e.message : t(e.message, { defaultValue: e.message })}
                      {e.next && (
                        <p>
                          {t('due')} {format(e.next, item.zone)}
                        </p>
                      )}
                    </div>
                  ))}
                </details>
                {!closed && (
                  <>
                    {state === 'waiting' && (
                      <form
                        className="flex gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void send({
                            action: 'answer',
                            id,
                            version,
                            answer: new FormData(e.currentTarget).get('answer'),
                          });
                        }}
                      >
                        <input
                          required
                          maxLength={1000}
                          className={field}
                          name="answer"
                          aria-label={t('answer')}
                        />
                        <button className={action + ' shrink-0'}>{t('answer')}</button>
                      </form>
                    )}
                    <div className="flex flex-wrap gap-1">
                      {board.enabled && board.scheduler && (
                        <details className="max-w-full">
                          <summary className={action + ' cursor-pointer'}>
                            {t(state === 'paused' ? 'resume' : 'later')}
                          </summary>
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              const form = e.currentTarget;
                              void send({
                                id,
                                version,
                                action: 'later',
                                due: new Date(String(new FormData(form).get('due'))).toISOString(),
                              }).then((ok) => {
                                if (ok) form.closest('details')?.removeAttribute('open');
                              });
                            }}
                          >
                            <label>
                              {zone}
                              <input required name="due" type="datetime-local" className={field} />
                            </label>
                            <button className={action}>{t('save')}</button>
                          </form>
                        </details>
                      )}
                      {(state === 'paused' ? ['complete', 'cancel'] : ['pause', 'complete', 'cancel']).map(
                        (name) => (
                          <button
                            type="button"
                            key={name}
                            className={action}
                            onClick={() => void send({ action: name, id, version })}
                          >
                            {t(name)}
                          </button>
                        ),
                      )}
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </>
      )}
    </fieldset>
  );
}
