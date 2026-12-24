import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import { getConnection } from '@/modules/database/index.js';
import { deliverFollowup } from '@/modules/notifications/index.js';
import { scheduledJobsSettingsService } from '@/modules/scheduled-jobs/index.js';
import { broadcastBotsChanged } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

import { planFollowups, type FollowupRunner } from './bot-followup-planner.service.js';
import type { BotRunRegistry } from './bot-run-registry.service.js';

const minute = 60000;
const retries = [5, 15, 60];
const kinds = ['question', 'memory', 'report', 'screen', 'review'] as const;
type Item = {
  id: string;
  owner: number;
  bot: string;
  kind: (typeof kinds)[number];
  goal: string;
  due: number | null;
  anchor: number;
  stop: number | null;
  zone: string;
  minutes: number;
  version: number;
  sample: string | null;
  state: string;
  failures: number;
  reminders: number;
  lease: number;
};
type Sample = { value: number; boot?: number; rises?: number; date?: string; ids?: string[] };
type Outcome = { message: string; notify?: boolean; sample?: Sample; done?: boolean; waiting?: boolean };
type Scope = { bot: string; owner: number; source?: string };

/** Interactive turn ownership is supplied by the authenticated websocket, never by tool input. */
export const followupTurns = new Map<string, Scope & { generation: number }>();

/** Shared REST and MCP command validation. */
export const followupInput = z
  .object({
    action: z.enum([
      'enable',
      'disable',
      'list',
      'create',
      'pause',
      'resume',
      'cancel',
      'answer',
      'later',
      'read',
      'complete',
    ]),
    id: z.string().uuid().optional(),
    version: z.number().int().positive().optional(),
    goal: z.string().trim().min(1).max(500).optional(),
    kind: z.enum(kinds).optional(),
    due: z.string().datetime({ offset: true }).optional(),
    stop: z.string().datetime({ offset: true }).optional(),
    zone: z.string().max(80).optional(),
    minutes: z.number().int().min(30).max(43200).optional(),
    answer: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

function reject(message: string): never {
  throw new AppError(message, { code: 'FOLLOWUP_INVALID', statusCode: 400 });
}

function access({ bot, owner }: Scope) {
  const row = getConnection()
    .prepare(
      `SELECT b.project_path path, s.enabled
    FROM bots b JOIN projects p ON p.project_path=b.project_path AND p.isArchived=0 JOIN users u ON u.id=? AND u.is_active=1
    LEFT JOIN bot_followup_settings s ON s.bot=b.bot_id AND s.owner=u.id
    WHERE b.bot_id=? AND b.status='active'`,
    )
    .get(owner, bot) as { path: string; enabled: number } | undefined;
  if (!row) reject('当前用户或 Bot 不可用');
  return { ...row, enabled: !!row.enabled, scheduler: scheduledJobsSettingsService.isEnabled() };
}

function log(item: Item, now: number, message: string, next: number | null, notify = false, reply = false) {
  getConnection()
    .prepare(
      `INSERT INTO bot_followup_events(item,version,planned,at,message,next,speaker,unread,delivery,retry)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      item.id,
      item.version,
      item.due,
      now,
      message,
      next,
      reply ? 'user' : notify ? 'bot' : null,
      +notify,
      notify ? 'pending' : 'local',
      notify ? now : null,
    );
}

// The shared Bot summary cache must never carry another user's unread state.
/** Adds private unread badges only at the authenticated REST boundary. */
export function withFollowupCounts<T extends { botId: string }>(bots: T[], owner: number) {
  if (!Number.isSafeInteger(owner) || owner <= 0) return bots;
  const rows = getConnection()
    .prepare(
      `SELECT i.bot,COUNT(*) n FROM bot_followup_events e
    JOIN bot_followups i ON e.item=i.id WHERE i.owner=? AND e.unread=1 GROUP BY i.bot`,
    )
    .all(owner) as { bot: string; n: number }[];
  const counts = new Map(rows.map((row) => [row.bot, row.n]));
  return bots.map((bot) => (counts.has(bot.botId) ? { ...bot, followupUnread: counts.get(bot.botId) } : bot));
}

/** Entry point for authenticated workbench requests and current interactive Bot calls. */
export function manageFollowups(scope: Scope, raw: unknown, now = Date.now()) {
  const result = followupInput.safeParse(raw);
  if (!result.success) reject('请检查跟进参数、时间和间隔');
  const input = result.data;
  const { bot, owner, source } = scope;
  const db = getConnection();
  const board = db.transaction(() => {
    const status = access(scope);
    const action = input.action;
    let id = input.id;
    if (action === 'enable' || action === 'disable') {
      if (action === 'enable' && input.zone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: input.zone });
        } catch (error) {
          if (error instanceof RangeError) reject('时区无效');
          throw error;
        }
      }
      if (source) reject('请在工作台手动开关主动跟进');
      if (action === 'enable' && !status.scheduler) reject('请先开启定时任务');
      db.prepare(
        `INSERT INTO bot_followup_settings(bot,owner,enabled) VALUES(?,?,?)
        ON CONFLICT(bot,owner) DO UPDATE SET enabled=excluded.enabled`,
      ).run(bot, owner, +(action === 'enable'));
      if (action === 'enable' && !status.enabled) {
        db.prepare(
          `INSERT INTO bot_followup_plans(bot,owner,zone,due) VALUES(?,?,?,?)
          ON CONFLICT(bot,owner) DO UPDATE SET zone=excluded.zone,due=excluded.due,generation=generation+1,failures=0,lease=0`,
        ).run(bot, owner, input.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, now);
      }
    } else if (action !== 'list') {
      if (['create', 'later', 'resume'].includes(action) && !(status.enabled && status.scheduler))
        reject('主动跟进或定时任务未开启');
      const due = input.due ? Date.parse(input.due) : null;
      if (action === 'create') {
        if (!input.goal || !input.kind || !input.zone || !due || due <= now)
          reject('需要目标、检查方式、时区和未来时间');
        try {
          new Intl.DateTimeFormat('en', { timeZone: input.zone });
        } catch (error) {
          if (error instanceof RangeError) reject('时区无效');
          throw error;
        }
        const stop = input.stop ? Date.parse(input.stop) : null;
        if (stop !== null && !(stop > due)) reject('截止时间必须晚于首次检查');
        id = randomUUID();
        db.prepare(
          `INSERT INTO bot_followups(id,bot,owner,source,goal,kind,zone,due,anchor,stop,minutes,state)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,'active')`,
        ).run(
          id,
          bot,
          owner,
          source ?? null,
          input.goal,
          input.kind,
          input.zone,
          due,
          due,
          stop,
          input.minutes ?? (input.kind === 'memory' ? 120 : 1440),
        );
      } else {
        const item = db
          .prepare('SELECT * FROM bot_followups WHERE bot=? AND owner=? AND id=?')
          .get(bot, owner, id ?? '') as Item | undefined;
        if (!item) reject('找不到跟进事项');
        if (input.version !== item.version) reject('事项已更新，请刷新');
        if (action === 'read') {
          db.prepare(
            "UPDATE bot_followup_events SET unread=0,retry=NULL,delivery=CASE WHEN retry IS NULL THEN delivery ELSE 'cancelled' END WHERE item=?",
          ).run(id);
        } else {
          if (['done', 'cancelled'].includes(item.state)) reject('事项已更新或结束，请刷新');
          if (action === 'answer' && !input.answer) reject('请填写回复');
          const next = action === 'later' || action === 'resume' ? due : null;
          if (
            ['later', 'resume'].includes(action) &&
            (!next || next <= now || (item.stop && next > item.stop))
          )
            reject('请选择截止前的未来时间');
          const state = next
            ? 'active'
            : action === 'pause'
              ? 'paused'
              : action === 'cancel'
                ? 'cancelled'
                : 'done';
          db.prepare(
            `UPDATE bot_followups SET state=?,due=?,anchor=?,lease=0,version=version+1,reason='',failures=0,reminders=0 WHERE id=?`,
          ).run(state, next, next, id);
          db.prepare(
            "UPDATE bot_followup_events SET unread=0,retry=NULL,delivery=CASE WHEN retry IS NULL THEN delivery ELSE 'cancelled' END WHERE item=?",
          ).run(id);
          log(
            item,
            now,
            action === 'answer' ? String(input.answer) : action,
            next,
            false,
            action === 'answer',
          );
        }
      }
    }
    // Manual changes invalidate any in-flight model snapshot, including proposals without an ID.
    if (!['list', 'read', 'enable', 'disable'].includes(action)) {
      db.prepare(
        'UPDATE bot_followup_plans SET generation=generation+1 WHERE bot=? AND owner=? AND lease>0',
      ).run(bot, owner);
    }
    const { enabled, scheduler } = access(scope);
    const items = db
      .prepare(
        `SELECT id,goal,kind,zone,due,stop,minutes,state,version,reason FROM bot_followups
      WHERE bot=? AND owner=? ORDER BY due IS NULL,due`,
      )
      .all(bot, owner);
    if (source) return { enabled, scheduler, now, id, items, events: [] };
    const events = db
      .prepare(
        `SELECT e.* FROM bot_followup_events e JOIN bot_followups i ON e.item=i.id
      WHERE i.bot=? AND i.owner=? AND (e.speaker IS NOT NULL OR e.seq IN (SELECT seq FROM bot_followup_events WHERE item=i.id ORDER BY seq DESC LIMIT 40)) ORDER BY e.seq DESC`,
      )
      .all(bot, owner);
    const plan = db
      .prepare('SELECT due,failures,last_run AS lastRun FROM bot_followup_plans WHERE bot=? AND owner=?')
      .get(bot, owner);
    return { enabled, scheduler, now, id, items, events, plan };
  })();
  if (input.action !== 'list') broadcastBotsChanged(bot, 'followup');
  return board;
}

async function observe(item: Item, root: string, now: number): Promise<Outcome> {
  const previous = item.sample ? (JSON.parse(item.sample) as Sample) : null;
  const run = promisify(execFile);
  const options = { timeout: 5000, maxBuffer: 1024 * 1024 };
  if (item.kind === 'review') throw new Error('需要模型复查');
  if (item.kind === 'question') {
    const question = item.reminders
      ? (getConnection()
          .prepare(
            "SELECT message FROM bot_followup_events WHERE item=? AND speaker='bot' ORDER BY seq DESC LIMIT 1",
          )
          .get(item.id) as { message: string } | undefined)
      : undefined;
    return { message: question?.message ?? item.goal, notify: true, waiting: true };
  }
  if (item.kind === 'memory') {
    const { stdout } = await run('/bin/ps', ['-axo', 'rss=,ucomm='], options);
    const values = stdout
      .split('\n')
      .map((line) => line.match(/^\s*(\d+)\s+mds_stores\s*$/))
      .filter(Boolean);
    if (!values.length) throw new Error('没有 mds_stores 样本');
    const value = Math.round(values.reduce((sum, m) => sum + Number(m?.[1]), 0) / 1024);
    const boot = Number(
      (await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'], options)).stdout.match(/sec = (\d+)/)?.[1],
    );
    if (!boot) throw new Error('未取得开机时间');
    const rises = previous?.boot === boot && value > previous.value ? (previous.rises ?? 0) + 1 : 0;
    return {
      message: `mds_stores RSS ${value} MB，连续上涨 ${rises} 次`,
      sample: { value, boot, rises },
      notify: rises === 3,
    };
  }
  if (item.kind === 'screen') {
    const { stdout } = await run('/usr/sbin/netstat', ['-an', '-p', 'tcp'], options);
    const lines = stdout.split('\n').filter((line) => /^tcp/.test(line));
    if (!lines.length) throw new Error('无 TCP 数据');
    const value = +lines.some((line) => /\.5900\s.*LISTEN/.test(line));
    return {
      message: value ? '5900 仍在监听' : '5900 未监听，无法据此确认屏幕共享设置',
      sample: { value },
      notify: previous ? previous.value !== value : !value,
      done: !value,
    };
  }
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: item.zone }).format(now);
  const file = join(await realpath(root), 'reports', 'daily', date.slice(0, 7), date + '.md');
  if ((await realpath(file)) !== file) throw new Error('报告路径异常');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 512000) throw new Error('报告无效');
    const lines = (await handle.readFile('utf8')).split('\n').filter((line) => /job-homes/i.test(line));
    const ids = [
      ...new Set(
        lines.flatMap((line) => {
          const table = line.match(/^\s*\|\s*(\d+)\s*\|.*job-homes\/.*\.pm2/i);
          if (table) return [table[1]];
          return [...line.matchAll(/\bPID\s*[:：=#]?\s*(\d+)/gi)].map((m) => m[1]);
        }),
      ),
    ];
    if (
      !ids.length &&
      !lines.some((line) => /job-homes.{0,32}(?:无新增|新增\s*0)|未发现.{0,16}job-homes/i.test(line))
    )
      throw new Error('报告缺少明确的 PM2 数据');
    const added = ids.filter((id) => !previous?.ids?.includes(id));
    return {
      message: `${date}.md job-homes PID ${ids.join(', ') || '无'}，${previous ? '新增 ' + added.length : '建立基线'}`,
      sample: { date, ids, value: ids.length },
      notify: !!previous && added.length > 0,
    };
  } finally {
    await handle.close();
  }
}

async function check(item: Item, now: number) {
  const db = getConnection();
  const status = access(item);
  if (!status.enabled || !status.scheduler || !item.due) return;
  const lease = now + 2 * minute;
  if (
    !db
      .prepare('UPDATE bot_followups SET lease=? WHERE id=? AND version=? AND lease<=?')
      .run(lease, item.id, item.version, now).changes
  )
    return;
  let outcome: Outcome;
  let failures = 0;
  try {
    outcome =
      item.stop && now > item.stop + minute
        ? item.state === 'waiting'
          ? { waiting: true, message: '已过提醒期限，保留待答' }
          : { done: true, notify: true, message: '已过截止时间，未能按计划执行' }
        : await observe(item, status.path, now);
  } catch (error) {
    failures = item.failures + 1;
    const reason = error instanceof Error && !('code' in error) ? error.message : '无法读取指定数据';
    outcome = { message: '检查失败：' + reason, notify: failures > retries.length };
  }
  db.transaction(() => {
    const current = access(item);
    if (!current.enabled || !current.scheduler) return;
    const paused = failures > retries.length;
    const interval = item.minutes * minute;
    const slots = Math.max(1, Math.floor((now - item.anchor) / interval) + 1);
    let next: number | null = paused
      ? null
      : failures
        ? now + retries[failures - 1] * minute
        : Math.max(now + 30 * minute, item.anchor + slots * interval);
    if (outcome.waiting) next = item.reminders >= 1 ? null : now + interval;
    if (item.stop && next && next > item.stop) {
      if (outcome.waiting) next = null;
      else if (item.stop - now >= 30 * minute && !failures) next = item.stop;
      else {
        outcome.done = true;
        outcome.notify = true;
        outcome.message += '，观察期结束';
      }
    }
    if (outcome.done) next = null;
    const state = outcome.done ? 'done' : paused ? 'paused' : outcome.waiting ? 'waiting' : 'active';
    const reason = paused ? '连续检查失败，已暂停' : failures ? outcome.message : '';
    const changed = db
      .prepare(
        `UPDATE bot_followups SET version=version+1,lease=0,state=?,due=?,failures=?,reason=?,
      sample=COALESCE(?,sample),reminders=reminders+? WHERE id=? AND version=? AND lease=?`,
      )
      .run(
        state,
        next,
        failures,
        reason,
        outcome.sample ? JSON.stringify(outcome.sample) : null,
        outcome.waiting ? 1 : 0,
        item.id,
        item.version,
        lease,
      );
    if (changed.changes)
      log(
        item,
        now,
        ((item.due ?? now) < now - minute ? '逾期补查 · ' : '') + outcome.message,
        next,
        outcome.notify,
      );
  })();
  if (outcome.notify) broadcastBotsChanged(item.bot, 'followup');
}

type Notice = { seq: number; owner: number; bot: string; zone: string; attempts: number };
async function deliver(now: number, send: typeof deliverFollowup) {
  const db = getConnection();
  const pending = db
    .prepare(
      `SELECT e.seq,e.attempts,i.owner,i.bot,i.zone FROM bot_followup_events e
    JOIN bot_followups i ON e.item=i.id JOIN bot_followup_settings s USING(bot,owner)
    JOIN users u ON u.id=i.owner JOIN bots b ON b.bot_id=i.bot JOIN projects p ON p.project_path=b.project_path AND p.isArchived=0
    WHERE e.unread=1 AND e.retry<=? AND s.enabled=1 AND u.is_active=1 AND b.status='active'`,
    )
    .all(now) as Notice[];
  const groups = new Map<string, Notice[]>();
  for (const notice of pending) {
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', timeZone: notice.zone }).format(now),
    );
    if (hour < 8 || hour >= 22) continue;
    const key = notice.owner + '/' + notice.bot;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(notice);
  }
  await Promise.all(
    [...groups.values()].map(async (group) => {
      if (!scheduledJobsSettingsService.isEnabled()) return;
      const until = now + 2 * minute;
      const claimed = group.filter(
        (n) =>
          db.prepare('UPDATE bot_followup_events SET retry=? WHERE seq=? AND retry<=?').run(until, n.seq, now)
            .changes,
      );
      if (!claimed.length) return;
      let result = 'failed';
      try {
        result = await send(claimed[0].owner);
      } catch (error) {
        console.error('[Bot followup] channel failed', error instanceof Error ? error.name : 'unknown');
      }
      for (const n of claimed) {
        const retry =
          result === 'failed' && n.attempts < retries.length ? now + retries[n.attempts] * minute : null;
        db.prepare(
          'UPDATE bot_followup_events SET attempts=attempts+1,delivery=?,retry=? WHERE seq=? AND retry=?',
        ).run(result, retry, n.seq, until);
      }
    }),
  );
}

/** Scheduled poll uses the same per-Bot lock as interactive turns. No model runs here. */
export async function pollFollowups(
  registry: BotRunRegistry,
  allowed: (id: string) => boolean,
  now = Date.now(),
  send = deliverFollowup,
  run?: FollowupRunner,
) {
  if (!scheduledJobsSettingsService.isEnabled()) return;
  const items = getConnection()
    .prepare(
      `SELECT i.* FROM bot_followups i JOIN bot_followup_settings s USING(bot,owner)
    JOIN users u ON u.id=i.owner WHERE i.kind<>'review' AND i.due<=? AND i.lease<=? AND i.state IN ('active','waiting')
    AND s.enabled=1 AND u.is_active=1 ORDER BY i.due`,
    )
    .all(now, now) as Item[];
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    if (!groups.has(item.bot)) groups.set(item.bot, []);
    groups.get(item.bot)?.push(item);
  }
  await Promise.all(
    [...groups].map(async ([bot, group]) => {
      if (!allowed(bot)) return;
      const lease = registry.tryAcquire(bot, { source: 'scheduled', sessionId: '' });
      if (!lease) {
        for (const item of group)
          getConnection()
            .prepare(
              "UPDATE bot_followups SET reason='Bot 忙，等待补查' WHERE id=? AND version=? AND reason=''",
            )
            .run(item.id, item.version);
        return;
      }
      try {
        for (const item of group) await check(item, now);
      } finally {
        lease.release();
      }
    }),
  );
  await planFollowups(registry, allowed, now, run);
  await deliver(now, send);
}
