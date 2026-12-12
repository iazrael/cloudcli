import { useSyncExternalStore } from 'react';

import type { ApprovalNoteStatus, PermissionNoteDeliveryStage } from '@/shared/types';

const STAGE_RANK: Record<PermissionNoteDeliveryStage, number> = {
  none: 0,
  queued_after_cards: 1,
  accepted_by_engine: 2,
  recorded_in_session: 3,
  read_by_model: 4,
  cancelled: 5,
  failed: 6,
};

const isTerminalInterruptStage = (stage: PermissionNoteDeliveryStage): boolean =>
  stage === 'failed' || stage === 'cancelled';

const MAX_ENTRIES_PER_SESSION = 10;
/** Sessions held in memory; beyond it the first-seen session is dropped (it re-hydrates on subscribe). */
const MAX_SESSIONS = 100;
/** Dismissed note ids kept against replayed events; beyond it the oldest dismissal is forgotten. */
const MAX_DISMISSED_NOTE_IDS = 200;
const EMPTY_LIST: ApprovalNoteStatus[] = [];

type Listener = () => void;

class ApprovalNoteStatusStore {
  private readonly bySession = new Map<string, ApprovalNoteStatus[]>();
  private readonly dismissed = new Set<string>();
  private readonly listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getForSession(sessionId: string | null | undefined): ApprovalNoteStatus[] {
    if (!sessionId) return EMPTY_LIST;
    return this.bySession.get(sessionId) ?? EMPTY_LIST;
  }

  applyEvent(status: ApprovalNoteStatus): void {
    const sessionId = status.sessionId;
    if (!sessionId || !status.noteId) return;
    if (this.dismissed.has(status.noteId) && !isTerminalInterruptStage(status.stage)) return;

    const current = this.bySession.get(sessionId) ?? [];
    const existingIndex = current.findIndex((item) => item.noteId === status.noteId);
    let next: ApprovalNoteStatus[];

    if (existingIndex >= 0) {
      const existing = current[existingIndex];
      // Do not regress a later stage (e.g. read_by_model) or overwrite a terminal
      // interrupt stage (cancelled/failed) on replayed older events.
      const keepExistingStage =
        isTerminalInterruptStage(existing.stage)
        || (STAGE_RANK[existing.stage] > STAGE_RANK[status.stage] && !isTerminalInterruptStage(status.stage));
      const merged: ApprovalNoteStatus = keepExistingStage
        ? {
            ...existing,
            transcriptStepIndex: existing.transcriptStepIndex ?? status.transcriptStepIndex,
          }
        : {
            ...existing,
            ...status,
            transcriptStepIndex: status.transcriptStepIndex ?? existing.transcriptStepIndex,
          };
      next = [...current];
      next[existingIndex] = merged;
    } else {
      next = [...current, status];
      if (next.length > MAX_ENTRIES_PER_SESSION) {
        next = next.slice(next.length - MAX_ENTRIES_PER_SESSION);
      }
    }

    this.bySession.set(sessionId, next);
    while (this.bySession.size > MAX_SESSIONS) {
      const oldest = this.bySession.keys().next().value;
      if (oldest === undefined) break;
      this.bySession.delete(oldest);
    }
    this.notify();
  }

  hydrateSession(sessionId: string, statuses: ApprovalNoteStatus[]): void {
    if (!sessionId || !Array.isArray(statuses) || statuses.length === 0) return;
    for (const status of statuses) {
      if (status && typeof status === 'object' && typeof status.noteId === 'string') {
        this.applyEvent({ ...status, sessionId });
      }
    }
  }

  dismiss(sessionId: string, noteId: string): void {
    if (!sessionId || !noteId) return;
    this.dismissed.add(noteId);
    while (this.dismissed.size > MAX_DISMISSED_NOTE_IDS) {
      const oldest = this.dismissed.values().next().value;
      if (oldest === undefined) break;
      this.dismissed.delete(oldest);
    }
    const current = this.bySession.get(sessionId);
    if (!current) return;
    const next = current.filter((item) => item.noteId !== noteId);
    if (next.length === current.length) return;
    if (next.length === 0) {
      this.bySession.delete(sessionId);
    } else {
      this.bySession.set(sessionId, next);
    }
    this.notify();
  }

  clearForTesting(): void {
    this.bySession.clear();
    this.dismissed.clear();
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const approvalNoteStatusStore = new ApprovalNoteStatusStore();

export function useApprovalNoteStatuses(sessionId: string | null | undefined): ApprovalNoteStatus[] {
  return useSyncExternalStore(
    approvalNoteStatusStore.subscribe,
    () => approvalNoteStatusStore.getForSession(sessionId),
    () => EMPTY_LIST,
  );
}
