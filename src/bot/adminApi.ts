import express, { Express, Request, Response } from 'express';
import net from 'node:net';
import { pino } from 'pino';
import { bot } from './client';
import * as db from './database';
import { getTmdbApiKey, getTMDBDetails, searchTMDBCandidatesWithDiagnostics, testTmdbConnection } from './tmdb';
import { deleteAnnouncementsByTitle, reannounceAll, retryAnnounce, syncAnnouncements } from './handlers/announcer';
import { retrySingleFailedDelivery } from './handlers/admin';
import { verifyOrHealChannelFile } from './renamer';
import { syncSqliteToFirestore } from '../services/firebaseService';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

const VALID_CATEGORIES = new Set(['movies', 'series', 'anime', 'games']);

function isAllowedCorsOrigin(origin?: string): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:' && (u.hostname.endsWith('.run.app') || u.hostname === 'aistudio.google.com')) {
      return true;
    }
    if ((u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isDisallowedRelayHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(n => parseInt(n, 10));
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVersion === 6) {
    if (host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      return isDisallowedRelayHost(host.slice(7));
    }
  }
  return false;
}

function validateOracleRelayTarget(targetUrl: string, apiPath: string): { ok: true; fullUrl: string } | { ok: false; error: string } {
  let parsedBase: URL;
  try {
    parsedBase = new URL(targetUrl.trim());
  } catch {
    return { ok: false, error: 'Enter a valid Oracle server URL starting with http:// or https://' };
  }

  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// server addresses are allowed.' };
  }
  if (parsedBase.username || parsedBase.password) {
    return { ok: false, error: 'Server URL must not include embedded credentials.' };
  }
  if (isDisallowedRelayHost(parsedBase.hostname)) {
    return { ok: false, error: 'Localhost and private network addresses cannot be used for remote relay.' };
  }

  const trimmedPath = String(apiPath || '').trim();
  if (!trimmedPath.startsWith('/api/') || trimmedPath.includes('..') || trimmedPath.includes('@') || /^\/api\/oracle-relay/i.test(trimmedPath)) {
    return { ok: false, error: 'Invalid API endpoint path.' };
  }

  const basePath = parsedBase.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    fullUrl: `${parsedBase.origin}${basePath}${trimmedPath}`,
  };
}

function isBotReady(): boolean {
  return Boolean(process.env.BOT_TOKEN && bot?.telegram);
}

export function registerAdminApi(app: Express) {
  app.use(express.json({ limit: '2mb' }));

  // Scoped CORS headers for AI Studio direct HTTPS connections
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (isAllowedCorsOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin!);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  // Remote Oracle Relay (allows HTTPS AI Studio preview to reach an HTTP Oracle server cleanly)
  app.post('/api/oracle-relay', async (req: Request, res: Response) => {
    const { targetUrl, method, path: apiPath, body } = req.body || {};
    const upperMethod = String(method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(upperMethod)) {
      return res.status(400).json({ error: 'Unsupported relay method.' });
    }

    const validated = validateOracleRelayTarget(String(targetUrl || ''), String(apiPath || ''));
    if (validated.ok === false) {
      return res.status(400).json({ error: validated.error });
    }

    try {
      const timeoutMs = String(apiPath || '').startsWith('/api/health') ? 10000 : 25000;
      const fetchOpts: RequestInit = {
        method: upperMethod,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (upperMethod !== 'GET' && body !== undefined) {
        fetchOpts.body = JSON.stringify(body);
      }

      const upstream = await fetch(validated.fullUrl, fetchOpts);
      const rawText = await upstream.text();
      let json: any = null;
      try {
        json = rawText ? JSON.parse(rawText) : {};
      } catch {
        json = { error: rawText || `Oracle returned HTTP ${upstream.status}` };
      }

      return res.status(upstream.status).json(json);
    } catch (err: any) {
      const msg = err?.name === 'TimeoutError'
        ? 'Timed out reaching Oracle. Make sure port 3000 is open in both Oracle Cloud Security Lists and Ubuntu iptables, and that the container is running.'
        : `Could not reach Oracle server: ${err?.message || 'Connection failed'}`;
      return res.status(502).json({ error: msg });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      bot: Boolean(bot.botInfo),
      botConfigured: Boolean(process.env.BOT_TOKEN),
      mtprotoConfigured: Boolean(process.env.API_ID && process.env.API_HASH),
      tmdbConfigured: Boolean(getTmdbApiKey()),
      forceSubEnabled: db.getConfig('FORCE_SUB_ENABLED') !== 'false' && db.getConfig('FORCE_SUB_ENABLED') !== 'off',
    });
  });

  app.get('/api/stats', (_req, res) => {
    try {
      const stats = db.getStats();
      res.json(stats);
    } catch (e: any) {
      logger.error({ err: e }, 'Failed to fetch stats');
      res.status(500).json({ error: 'Failed to fetch stats', details: e?.message });
    }
  });

  app.get('/api/admin/overview', (_req, res) => {
    try {
      const stats = db.getStats();
      const titles = db.getAdminLibraryOverview();
      const broken = db.getBrokenFilesList(1);
      const gaps = db.getAllSeriesGaps();
      const pendingFailedCount = db.getUnresolvedFailedCount();
      const requests = db.getAdminRequests(200);
      const forceSubVal = db.getConfig('FORCE_SUB_ENABLED');

      res.json({
        stats: {
          ...stats,
          totalTitles: titles.length,
          pendingFailedCount,
          brokenFileCount: broken.total,
          gapTitleCount: gaps.length,
          pendingRequestCount: requests.length,
        },
        runtime: {
          botOnline: Boolean(bot.botInfo),
          botConfigured: Boolean(process.env.BOT_TOKEN),
          mtprotoConfigured: Boolean(process.env.API_ID && process.env.API_HASH),
          tmdbConfigured: Boolean(getTmdbApiKey()),
          forceSubEnabled: forceSubVal !== 'false' && forceSubVal !== 'off',
        },
        titles,
      });
    } catch (err: any) {
      logger.error({ err }, 'Admin overview error');
      res.status(500).json({ error: err?.message || 'Failed to load admin overview' });
    }
  });

  app.get('/api/admin/title', (req, res) => {
    const category = String(req.query.category || '').trim().toLowerCase();
    const title = String(req.query.title || '').trim();
    if (!VALID_CATEGORIES.has(category) || !title) {
      return res.status(400).json({ error: 'Valid category and title are required.' });
    }

    const detail = db.getAdminTitleDetail(category, title);
    if (!detail) {
      return res.status(404).json({ error: 'Title not found in database.' });
    }
    res.json(detail);
  });

  app.patch('/api/admin/title', async (req, res) => {
    try {
      const { oldTitle, oldCategory, updates, reannounce } = req.body || {};
      const cat = String(oldCategory || '').trim().toLowerCase();
      if (!VALID_CATEGORIES.has(cat) || !String(oldTitle || '').trim()) {
        return res.status(400).json({ error: 'Valid oldTitle and oldCategory are required.' });
      }

      const nextCategory = updates?.category !== undefined ? String(updates.category).trim().toLowerCase() : cat;
      if (!VALID_CATEGORIES.has(nextCategory)) {
        return res.status(400).json({ error: 'Invalid category.' });
      }

      const cleanUpdates: any = {};
      if (updates?.title !== undefined) cleanUpdates.title = String(updates.title).trim();
      if (updates?.category !== undefined) cleanUpdates.category = nextCategory;
      if (updates?.year !== undefined) {
        const y = updates.year === null || updates.year === '' ? null : parseInt(String(updates.year), 10);
        cleanUpdates.year = Number.isFinite(y) ? y : null;
      }
      if (updates?.tmdb_id !== undefined) {
        const tid = updates.tmdb_id === null || updates.tmdb_id === '' ? null : parseInt(String(updates.tmdb_id), 10);
        cleanUpdates.tmdb_id = Number.isFinite(tid) ? tid : null;
      }
      if (updates?.poster_url !== undefined) cleanUpdates.poster_url = updates.poster_url ? String(updates.poster_url).trim() : null;
      if (updates?.overview !== undefined) cleanUpdates.overview = updates.overview ? String(updates.overview).trim() : null;
      if (updates?.rating !== undefined) cleanUpdates.rating = updates.rating ? String(updates.rating).trim() : null;
      if (updates?.genres !== undefined) cleanUpdates.genres = updates.genres ? String(updates.genres).trim() : null;
      if (updates?.age_rating !== undefined) cleanUpdates.age_rating = updates.age_rating ? String(updates.age_rating).trim() : null;
      if (updates?.status !== undefined) cleanUpdates.status = updates.status ? String(updates.status).trim() : null;
      if (updates?.runtime !== undefined) cleanUpdates.runtime = updates.runtime ? String(updates.runtime).trim() : null;

      const result = db.updateTitleMetadata(String(oldTitle), cat, cleanUpdates);
      const detail = db.getAdminTitleDetail(result.category, result.title);

      let announced = false;
      if (reannounce && detail && isBotReady()) {
        await deleteAnnouncementsByTitle(String(oldTitle), cat).catch(() => {});
        const rep = detail.files[0];
        if (rep) {
          await retryAnnounce({ ...rep, _forceReannounce: true, _verifyAll: true });
          announced = true;
        }
      }

      res.json({ ok: true, changes: result.changes, detail, announced });
    } catch (err: any) {
      logger.error({ err }, 'Failed to update title metadata');
      res.status(500).json({ error: err?.message || 'Failed to update title metadata' });
    }
  });

  app.delete('/api/admin/title', async (req, res) => {
    try {
      const category = String(req.body?.category || req.query.category || '').trim().toLowerCase();
      const title = String(req.body?.title || req.query.title || '').trim();
      const deleteAnnouncement = Boolean(req.body?.deleteAnnouncement);

      if (!VALID_CATEGORIES.has(category) || !title) {
        return res.status(400).json({ error: 'Valid category and title are required.' });
      }

      if (deleteAnnouncement && isBotReady()) {
        await deleteAnnouncementsByTitle(title, category).catch(() => {});
      }

      db.deleteMediaByTitle(title, category);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete title' });
    }
  });

  app.delete('/api/admin/title/season', (req, res) => {
    const category = String(req.body?.category || '').trim().toLowerCase();
    const title = String(req.body?.title || '').trim();
    const season = parseInt(String(req.body?.season), 10);
    if (!VALID_CATEGORIES.has(category) || !title || !Number.isInteger(season)) {
      return res.status(400).json({ error: 'Valid title, category, and season number are required.' });
    }
    const result = db.deleteSeasonFiles(title, season, category);
    res.json({ ok: true, ...result });
  });

  app.delete('/api/admin/title/quality', (req, res) => {
    const category = String(req.body?.category || '').trim().toLowerCase();
    const title = String(req.body?.title || '').trim();
    const quality = String(req.body?.quality || '').trim();
    const season = req.body?.season !== undefined && req.body?.season !== null ? parseInt(String(req.body.season), 10) : null;
    if (!VALID_CATEGORIES.has(category) || !title || !quality) {
      return res.status(400).json({ error: 'Valid title, category, and quality are required.' });
    }
    const result = db.deleteQualityFiles(title, category, quality, Number.isInteger(season as number) ? season : null);
    res.json({ ok: true, ...result });
  });

  app.patch('/api/admin/file/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid file ID.' });
    }

    const body = req.body || {};
    const updates: any = {};
    if (body.title !== undefined) updates.title = String(body.title).trim();
    if (body.category !== undefined) {
      const cat = String(body.category).trim().toLowerCase();
      if (!VALID_CATEGORIES.has(cat)) return res.status(400).json({ error: 'Invalid category.' });
      updates.category = cat;
    }
    if (body.year !== undefined) {
      updates.year = body.year === '' || body.year === null ? null : parseInt(String(body.year), 10);
    }
    if (body.quality !== undefined) updates.quality = String(body.quality).trim() || 'Unknown';
    if (body.audio_type !== undefined) updates.audio_type = String(body.audio_type).trim().toUpperCase() || null;
    if (body.season !== undefined) {
      updates.season = body.season === '' || body.season === null ? null : parseInt(String(body.season), 10);
    }
    if (body.episode !== undefined) {
      updates.episode = body.episode === '' || body.episode === null ? null : parseInt(String(body.episode), 10);
    }
    if (body.part_number !== undefined) {
      updates.part_number = body.part_number === '' || body.part_number === null ? null : parseInt(String(body.part_number), 10);
    }
    if (body.part_total !== undefined) {
      updates.part_total = body.part_total === '' || body.part_total === null ? null : parseInt(String(body.part_total), 10);
    }
    if (body.file_name !== undefined) updates.file_name = body.file_name ? String(body.file_name).trim() : null;

    const updated = db.updateFileRow(id, updates);
    if (!updated) {
      return res.status(404).json({ error: 'File row not found.' });
    }
    res.json({ ok: true, file: updated });
  });

  app.delete('/api/admin/file/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid file ID.' });
    }

    const existing = db.getFileById(id);
    if (!existing) {
      return res.status(404).json({ error: 'File not found.' });
    }

    const deleteStorage = Boolean(req.body?.deleteStorage);
    if (deleteStorage && existing.channel_id && existing.message_id && isBotReady()) {
      await bot.telegram.deleteMessage(existing.channel_id, existing.message_id).catch(() => {});
    }

    const result = db.deleteFileById(id);
    res.json({ ok: true, ...result });
  });

  app.get('/api/admin/tmdb/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || 'movies').trim().toLowerCase();
    if (!q) {
      return res.status(400).json({ error: 'Search query is required.' });
    }

    try {
      const diag = await searchTMDBCandidatesWithDiagnostics(
        q,
        VALID_CATEGORIES.has(category) ? category : 'movies',
        8
      );
      res.json(diag);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'TMDB search failed' });
    }
  });

  app.get('/api/admin/tmdb/test', async (_req, res) => {
    const result = await testTmdbConnection();
    res.json(result);
  });

  app.post('/api/admin/tmdb/apply', async (req, res) => {
    try {
      const { oldTitle, category, candidate, reannounce } = req.body || {};
      const cat = String(category || '').trim().toLowerCase();
      if (!VALID_CATEGORIES.has(cat) || !String(oldTitle || '').trim() || !candidate) {
        return res.status(400).json({ error: 'oldTitle, valid category, and candidate are required.' });
      }

      let meta: any = {
        title: candidate.title,
        year: candidate.year ?? null,
        poster_url: candidate.poster_url ?? null,
        overview: candidate.overview ?? null,
        rating: candidate.rating ?? null,
        genres: candidate.genres ?? null,
        tmdb_id: candidate.tmdb_id ?? null,
        age_rating: candidate.age_rating ?? null,
        status: candidate.status ?? null,
        runtime: candidate.runtime ?? null,
        episode_count: candidate.episode_count ?? null,
      };

      if (candidate.tmdb_id && (candidate.media_type === 'movie' || candidate.media_type === 'tv')) {
        const detailed = await getTMDBDetails(Number(candidate.tmdb_id), candidate.media_type);
        if (detailed) {
          meta = { ...meta, ...detailed };
        }
      }

      const updated = db.updateTitleMetadata(String(oldTitle), cat, {
        title: meta.title || String(oldTitle),
        year: meta.year ?? null,
        tmdb_id: meta.tmdb_id ?? null,
        poster_url: meta.poster_url ?? null,
        overview: meta.overview ?? null,
        rating: meta.rating ?? null,
        genres: meta.genres ?? null,
        age_rating: meta.age_rating ?? null,
        status: meta.status ?? null,
        runtime: meta.runtime ?? null,
        episode_count: meta.episode_count ?? null,
      });

      const detail = db.getAdminTitleDetail(updated.category, updated.title);
      let announced = false;
      if (reannounce && detail && isBotReady()) {
        await deleteAnnouncementsByTitle(String(oldTitle), cat).catch(() => {});
        if (detail.files[0]) {
          await retryAnnounce({ ...detail.files[0], _forceReannounce: true, _verifyAll: true });
          announced = true;
        }
      }

      res.json({ ok: true, changes: updated.changes, detail, announced });
    } catch (err: any) {
      logger.error({ err }, 'Failed to apply TMDB match');
      res.status(500).json({ error: err?.message || 'Failed to apply TMDB match' });
    }
  });

  app.post('/api/admin/announce', async (req, res) => {
    const { title, category, action } = req.body || {};
    const cat = String(category || '').trim().toLowerCase();
    if (!VALID_CATEGORIES.has(cat) || !String(title || '').trim()) {
      return res.status(400).json({ error: 'Valid title and category are required.' });
    }

    if (!isBotReady()) {
      return res.status(400).json({ error: 'Telegram bot is offline in local preview. Connect to Oracle first.' });
    }

    try {
      if (action === 'delete') {
        await deleteAnnouncementsByTitle(String(title), cat);
        db.db.prepare('DELETE FROM announcements WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(String(title), cat);
        return res.json({ ok: true, action: 'deleted' });
      }

      const detail = db.getAdminTitleDetail(cat, String(title));
      if (!detail || detail.files.length === 0) {
        return res.status(404).json({ error: 'Title has no files to announce.' });
      }

      await deleteAnnouncementsByTitle(detail.title, cat).catch(() => {});
      await retryAnnounce({ ...detail.files[0], _forceReannounce: true, _verifyAll: true });
      return res.json({ ok: true, action: 'queued' });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Announcement action failed' });
    }
  });

  app.get('/api/admin/health-gaps', (_req, res) => {
    try {
      const gaps = db.getAllSeriesGaps();
      const broken = db.getBrokenFilesList(150);
      res.json({
        gaps,
        brokenFiles: broken.files,
        brokenTotal: broken.total,
        emptyFileCount: broken.emptyFileCount,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to inspect health and gaps' });
    }
  });

  app.post('/api/admin/file/:id/heal', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid file ID.' });
    }
    const file = db.getFileById(id);
    if (!file) {
      return res.status(404).json({ error: 'File not found.' });
    }
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Bot & MTProto session are offline in local preview. Connect to Oracle to heal storage links.' });
    }

    try {
      const result = await verifyOrHealChannelFile(file);
      const updated = db.getFileById(id);
      res.json({ ok: result.ok, channelId: result.channelId || null, messageId: result.messageId || null, file: updated });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Heal check failed' });
    }
  });

  app.post('/api/admin/heal-all', async (_req, res) => {
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Bot & MTProto session are offline in local preview. Connect to Oracle to heal storage links.' });
    }

    try {
      const broken = db.getBrokenFilesList(25);
      let healed = 0;
      let failed = 0;
      for (const f of broken.files) {
        const resHeal = await verifyOrHealChannelFile(f);
        if (resHeal.ok) healed++;
        else failed++;
      }
      res.json({ ok: true, healed, failed, processed: broken.files.length, remainingTotal: Math.max(0, broken.total - healed) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Batch heal failed' });
    }
  });

  app.post('/api/admin/purge-empty', (_req, res) => {
    const result = db.purgeEmptyFiles();
    res.json({ ok: true, removed: result.changes });
  });

  app.get('/api/admin/deliveries-requests', (_req, res) => {
    try {
      const pendingFailed = db.getPendingFailedDeliveries(100);
      const recentFailed = db.getRecentFailedDeliveries(50);
      const requests = db.getAdminRequests(100);
      res.json({ pendingFailed, recentFailed, requests });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load deliveries and requests' });
    }
  });

  app.post('/api/admin/failed/:id/retry', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid failure ID.' });
    }
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Telegram bot is offline in local preview. Connect to Oracle first.' });
    }
    const record = db.getFailedDeliveryById(id);
    if (!record) {
      return res.status(404).json({ error: 'Failure record not found.' });
    }
    const result = await retrySingleFailedDelivery(record);
    res.json(result);
  });

  app.post('/api/admin/failed/:id/resolve', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid failure ID.' });
    }
    db.resolveFailedDelivery(id, 'admin_resolved');
    res.json({ ok: true });
  });

  app.post('/api/admin/failed/retry-all', async (_req, res) => {
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Telegram bot is offline in local preview. Connect to Oracle first.' });
    }
    const pending = db.getPendingFailedDeliveries(50);
    let okCount = 0;
    let failCount = 0;
    for (const f of pending) {
      const r = await retrySingleFailedDelivery(f);
      if (r.ok) okCount++;
      else failCount++;
    }
    res.json({ ok: true, okCount, failCount, total: pending.length });
  });

  app.post('/api/admin/failed/resolve-all', (_req, res) => {
    const pending = db.getPendingFailedDeliveries(200);
    for (const f of pending) {
      db.resolveFailedDelivery(f.id, 'admin_resolved');
    }
    res.json({ ok: true, resolved: pending.length });
  });

  app.delete('/api/admin/requests/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid request ID.' });
    }
    db.deleteRequestById(id);
    res.json({ ok: true });
  });

  app.delete('/api/admin/requests', (_req, res) => {
    const result = db.clearAllRequests();
    res.json({ ok: true, cleared: result.changes });
  });

  app.post('/api/admin/maintenance/toggle-forcesub', (_req, res) => {
    const cur = db.getConfig('FORCE_SUB_ENABLED');
    const currentlyOn = cur !== 'false' && cur !== 'off';
    const nextState = !currentlyOn;
    db.setConfig('FORCE_SUB_ENABLED', nextState ? 'on' : 'off');
    res.json({ ok: true, forceSubEnabled: nextState });
  });

  app.post('/api/admin/maintenance/sync-announcements', async (_req, res) => {
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Telegram bot is offline in local preview. Connect to Oracle first.' });
    }
    try {
      let summary = 'Announcement sync queued.';
      syncAnnouncements({
        chat: { id: 0 },
        reply: async (txt: string) => {
          summary = txt;
          return { message_id: 0 };
        },
        telegram: { editMessageText: async (_c: any, _m: any, _i: any, txt: string) => { summary = txt; } },
      }).catch(err => logger.error({ err }, 'UI syncAnnouncements failed'));
      res.json({ ok: true, message: summary });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Sync announcements failed' });
    }
  });

  app.post('/api/admin/maintenance/repair-titles', async (_req, res) => {
    if (!getTmdbApiKey()) {
      return res.status(400).json({ error: 'TMDB API key is not configured on this server.' });
    }
    try {
      db.repairTitles().catch(err => logger.error({ err }, 'UI repairTitles failed'));
      res.json({ ok: true, message: 'Title metadata repair started in background.' });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Title repair failed' });
    }
  });

  app.post('/api/admin/maintenance/backup', async (_req, res) => {
    try {
      await syncSqliteToFirestore(db.db);
      res.json({ ok: true, message: 'Database synced to Firestore.' });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Cloud backup failed' });
    }
  });

  app.post('/api/reannounce', async (_req, res) => {
    if (!isBotReady()) {
      return res.status(400).json({ error: 'Telegram bot is offline in local preview. Connect to Oracle first.' });
    }
    try {
      reannounceAll({
        chat: { id: 0 },
        reply: async (txt: string) => {
          logger.info(`UI Reannounce: ${txt}`);
          return { message_id: 0 };
        },
        telegram: { editMessageText: async () => {} },
      }).catch(err => logger.error({ err }, 'Background re-announcement failed'));
      res.json({ success: true, ok: true, message: 'Re-announcement started in background' });
    } catch (e: any) {
      logger.error({ err: e }, 'Failed to start re-announcement');
      res.status(500).json({ error: 'Mass re-announcement start failed' });
    }
  });
}
