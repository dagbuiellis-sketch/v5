import * as db from './database';

export interface PendingStagingItem {
  id: string;
  sourceChannelId: string;
  sourceMessageId: number;
  sourceFileId?: string;
  originalFileName: string;
  fileSize: number;
  category: string;
  parsedTitle: string;
  parsedYear?: number;
  issue: string;
  targetChannelId?: string;
  promptMessageIds?: number[];
  dmPromptMessageIds?: number[];
  createdAt: number;
}

export interface PendingAnnounceItem {
  id: string;
  fileData: any;
  issue: string;
  targetChannelId?: string;
  promptMessageIds?: number[];
  dmPromptMessageIds?: number[];
  createdAt: number;
}

export interface AdminCorrectionSession {
  type: 'staging' | 'announcement';
  correctionId: string;
  category: string;
  targetChannelId?: string;
  chatId?: string;
  userId?: string;
  promptMessageIds?: number[];
}

export interface PendingReannounceItem {
  id: string;
  fileData: any;
  targetChannelId: string;
  insertedFileIds: string[];
  createdAt: number;
}

const pendingStaging = new Map<string, PendingStagingItem>();
const pendingAnnounce = new Map<string, PendingAnnounceItem>();
const pendingReannounce = new Map<string, PendingReannounceItem>();
const fixSessions = new Map<string, AdminCorrectionSession>();

let hydrated = false;

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;

  try {
    const rows = db.getAllPendingCorrections();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        if (row.type === 'staging') {
          pendingStaging.set(row.id, parsed);
        } else if (row.type === 'announcement') {
          pendingAnnounce.set(row.id, parsed);
        } else if (row.type === 'reannounce') {
          pendingReannounce.set(row.id, parsed);
        }
      } catch {
        // Ignore malformed legacy payload
      }
    }

    const sessionRows = db.getAllFixSessions();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const row of sessionRows) {
      if (row.updated_at && row.updated_at < cutoff) {
        db.deleteFixSession(row.session_key);
        continue;
      }
      try {
        const parsed = JSON.parse(row.payload);
        fixSessions.set(row.session_key, parsed);
      } catch {
        // Ignore malformed session
      }
    }
  } catch {
    // Database might not be initialized yet during early import
    hydrated = false;
  }
}

function persistCorrection(id: string, type: 'staging' | 'announcement' | 'reannounce', record: any) {
  try {
    db.upsertPendingCorrection(id, type, JSON.stringify(record), record.createdAt || Date.now());
  } catch {
    // Non-fatal if called before DB ready
  }
}

export function createStagingCorrection(item: Omit<PendingStagingItem, 'id' | 'createdAt'>): PendingStagingItem {
  ensureHydrated();
  const id = `stg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const record: PendingStagingItem = {
    ...item,
    promptMessageIds: item.promptMessageIds ? [...item.promptMessageIds] : [],
    id,
    createdAt: Date.now(),
  };
  pendingStaging.set(id, record);
  persistCorrection(id, 'staging', record);
  return record;
}

export function getStagingCorrection(id: string): PendingStagingItem | undefined {
  ensureHydrated();
  return pendingStaging.get(id);
}

export function updateStagingCorrection(id: string, patch: Partial<PendingStagingItem>): PendingStagingItem | undefined {
  ensureHydrated();
  const cur = pendingStaging.get(id);
  if (!cur) return undefined;
  const updated = { ...cur, ...patch };
  pendingStaging.set(id, updated);
  persistCorrection(id, 'staging', updated);
  return updated;
}

export function removeStagingCorrection(id: string): boolean {
  ensureHydrated();
  const deleted = pendingStaging.delete(id);
  try {
    db.deletePendingCorrection(id);
  } catch {}
  return deleted;
}

export function getAllStagingCorrections(): PendingStagingItem[] {
  ensureHydrated();
  return Array.from(pendingStaging.values()).sort((a, b) => a.createdAt - b.createdAt);
}

export function getMatchingStagingCorrections(base: PendingStagingItem): PendingStagingItem[] {
  ensureHydrated();
  const baseTitle = base.parsedTitle.trim().toLowerCase();
  if (!baseTitle) return [base];
  return Array.from(pendingStaging.values()).filter(
    item =>
      item.category === base.category &&
      item.parsedTitle.trim().toLowerCase() === baseTitle
  );
}

export function clearAllStagingCorrections(): number {
  ensureHydrated();
  const count = pendingStaging.size;
  pendingStaging.clear();
  try {
    db.deletePendingCorrectionsByType('staging');
  } catch {}
  return count;
}

export function createAnnounceCorrection(
  fileData: any,
  issue: string,
  extra?: { targetChannelId?: string; promptMessageIds?: number[] }
): PendingAnnounceItem {
  ensureHydrated();
  const id = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const record: PendingAnnounceItem = {
    id,
    fileData,
    issue,
    targetChannelId: extra?.targetChannelId,
    promptMessageIds: extra?.promptMessageIds ? [...extra.promptMessageIds] : [],
    createdAt: Date.now(),
  };
  pendingAnnounce.set(id, record);
  persistCorrection(id, 'announcement', record);
  return record;
}

export function getAnnounceCorrection(id: string): PendingAnnounceItem | undefined {
  ensureHydrated();
  return pendingAnnounce.get(id);
}

export function updateAnnounceCorrection(id: string, patch: Partial<PendingAnnounceItem>): PendingAnnounceItem | undefined {
  ensureHydrated();
  const cur = pendingAnnounce.get(id);
  if (!cur) return undefined;
  const updated = { ...cur, ...patch };
  pendingAnnounce.set(id, updated);
  persistCorrection(id, 'announcement', updated);
  return updated;
}

export function removeAnnounceCorrection(id: string): boolean {
  ensureHydrated();
  const deleted = pendingAnnounce.delete(id);
  try {
    db.deletePendingCorrection(id);
  } catch {}
  return deleted;
}

export function trackCorrectionPromptMessage(
  type: 'staging' | 'announcement',
  correctionId: string,
  messageId?: number | null,
  isDm = false
) {
  if (!messageId) return;
  ensureHydrated();
  if (type === 'staging') {
    const rec = pendingStaging.get(correctionId);
    if (!rec) return;
    if (isDm) {
      rec.dmPromptMessageIds = Array.from(new Set([...(rec.dmPromptMessageIds || []), messageId]));
    } else {
      rec.promptMessageIds = Array.from(new Set([...(rec.promptMessageIds || []), messageId]));
    }
    pendingStaging.set(correctionId, rec);
    persistCorrection(correctionId, 'staging', rec);
  } else {
    const rec = pendingAnnounce.get(correctionId);
    if (!rec) return;
    if (isDm) {
      rec.dmPromptMessageIds = Array.from(new Set([...(rec.dmPromptMessageIds || []), messageId]));
    } else {
      rec.promptMessageIds = Array.from(new Set([...(rec.promptMessageIds || []), messageId]));
    }
    pendingAnnounce.set(correctionId, rec);
    persistCorrection(correctionId, 'announcement', rec);
  }
}

export function createPendingReannounce(
  fileData: any,
  targetChannelId: string,
  insertedFileIds: string[] = []
): PendingReannounceItem {
  ensureHydrated();
  const id = `reann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const record: PendingReannounceItem = {
    id,
    fileData,
    targetChannelId,
    insertedFileIds,
    createdAt: Date.now(),
  };
  pendingReannounce.set(id, record);
  persistCorrection(id, 'reannounce', record);
  return record;
}

export function getPendingReannounce(id: string): PendingReannounceItem | undefined {
  ensureHydrated();
  return pendingReannounce.get(id);
}

export function removePendingReannounce(id: string): boolean {
  ensureHydrated();
  const deleted = pendingReannounce.delete(id);
  try {
    db.deletePendingCorrection(id);
  } catch {}
  return deleted;
}

export function setFixSession(keys: { userId?: string | number; chatId?: string | number }, session: AdminCorrectionSession) {
  ensureHydrated();
  const fullSession: AdminCorrectionSession = {
    ...session,
    userId: keys.userId !== undefined ? String(keys.userId) : session.userId,
    chatId: keys.chatId !== undefined ? String(keys.chatId) : session.chatId,
  };

  if (keys.userId !== undefined && String(keys.userId)) {
    const uk = `user:${keys.userId}`;
    fixSessions.set(uk, fullSession);
    try {
      db.upsertFixSession(uk, JSON.stringify(fullSession));
    } catch {}
  }

  if (keys.chatId !== undefined && String(keys.chatId)) {
    const ck = `chat:${keys.chatId}`;
    fixSessions.set(ck, fullSession);
    try {
      db.upsertFixSession(ck, JSON.stringify(fullSession));
    } catch {}
  }
}

export function getFixSessionForChat(chatId?: string | number | null): AdminCorrectionSession | undefined {
  ensureHydrated();
  if (chatId === undefined || chatId === null) return undefined;
  return fixSessions.get(`chat:${chatId}`);
}

export function getFixSessionForUser(userId?: string | number | null): AdminCorrectionSession | undefined {
  ensureHydrated();
  if (userId === undefined || userId === null) return undefined;
  return fixSessions.get(`user:${userId}`);
}

export function clearFixSession(opts?: { userId?: string | number; chatId?: string | number; correctionId?: string }) {
  ensureHydrated();
  const removeKey = (key: string) => {
    fixSessions.delete(key);
    try {
      db.deleteFixSession(key);
    } catch {}
  };

  if (opts?.userId !== undefined) {
    removeKey(`user:${opts.userId}`);
  }
  if (opts?.chatId !== undefined) {
    removeKey(`chat:${opts.chatId}`);
  }
  if (opts?.correctionId) {
    for (const [k, v] of Array.from(fixSessions.entries())) {
      if (v.correctionId === opts.correctionId) {
        removeKey(k);
      }
    }
  }
}

// Legacy aliases preserved for compatibility
export function setAdminSession(adminId: string, session: AdminCorrectionSession) {
  setFixSession({ userId: adminId, chatId: session.chatId }, session);
}

export function getAdminSession(adminId: string): AdminCorrectionSession | undefined {
  return getFixSessionForUser(adminId);
}

export function clearAdminSession(adminId: string): boolean {
  const existing = getFixSessionForUser(adminId);
  clearFixSession({ userId: adminId, chatId: existing?.chatId, correctionId: existing?.correctionId });
  return Boolean(existing);
}
