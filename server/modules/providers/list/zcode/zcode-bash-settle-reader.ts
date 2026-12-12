import fsSync from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { getZCodeDatabasePath } from './zcode-data-root.js';
import { readZCodeBackgroundTaskNotice } from './zcode-live-event-normalizer.js';

/**
 * One settled background command read out of the session store, with the row
 * id history spells (`message_id_part_id`) so a settlement frame built from it
 * and the persisted row fold into one on reload.
 */
export type ZCodeBackgroundSettlement = {
  rowId: string;
  taskId: string;
  toolUseId?: string;
  status: 'completed' | 'failed' | 'stopped';
  summary?: string;
};

/**
 * Reads a session's settled background-command notifications out of ZCode's
 * SQLite store.
 *
 * Why a store read at all: the engine injects the `<task-notification>`
 * message provider-context-only — the model's context and this store are the
 * only places it lands, and no session event is ever published for it — so
 * the store row is the only settlement signal that exists. The query
 * pre-filters parts by the marker text and the strict parser (same function
 * the live normalizer uses) rejects anything that merely quotes a block, so
 * only genuine settlement rows come back.
 */
export function readZCodeBackgroundSettlements(providerSessionId: string): ZCodeBackgroundSettlement[] {
  const dbPath = getZCodeDatabasePath();
  const dbExists = fsSync.existsSync(dbPath);
  if (!dbExists) {
    console.log(`[DEBUG-bash-settle] reader: db missing at ${dbPath}`);
    return [];
  }
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    console.log(`[DEBUG-bash-settle] reader: db open failed at ${dbPath}`);
    return [];
  }
    return [];
  }

  try {
    const rows = db.prepare(`
      SELECT m.id AS message_id, p.id AS part_id, p.data AS part_data
      FROM message m
      JOIN part p
        ON p.session_id = m.session_id
       AND p.message_id = m.id
      WHERE m.session_id = ?
        AND p.data LIKE '%<task-notification>%'
      ORDER BY COALESCE(m.time_created, 0), m.sequence, p.sequence
      LIMIT 200
    `).all(providerSessionId) as Array<{ message_id: string; part_id: string; part_data: string | null }>;

    const settlements: ZCodeBackgroundSettlement[] = [];
    for (const row of rows) {
      let text = '';
      try {
        const part = JSON.parse(row.part_data ?? '') as unknown;
        text = typeof part === 'object' && part !== null
          ? String((part as { text?: unknown }).text ?? '')
          : String(part ?? '');
      } catch {
        text = row.part_data ?? '';
      }
      const notice = readZCodeBackgroundTaskNotice(text);
      if (!notice) {
        continue;
      }
      settlements.push({
        rowId: `${row.message_id}_${row.part_id}`,
        taskId: notice.taskId,
        ...(notice.toolUseId ? { toolUseId: notice.toolUseId } : {}),
        status: notice.status,
        ...(notice.summary ? { summary: notice.summary } : {}),
      });
    }
    console.log(`[DEBUG-bash-settle] reader: rows=${rows.length} parsed=${settlements.length}`);
    return settlements;
  } catch {
    return [];
  } finally {
    db.close();
  }
}
