import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { pino } from 'pino';
import { fsAddFile, fsGetFiles, syncSqliteToFirestore } from '../services/firebaseService';
import { AudioType, getQualityScore, normalizeAudioType, parseFilename } from './file_parser';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

function cleanEnvPath(val?: string): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

const rawDbPath = cleanEnvPath(process.env.DB_PATH);
const rawDataDir = cleanEnvPath(process.env.DATA_DIR);

let finalDbPath: string;
if (rawDbPath) {
  finalDbPath = path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(process.cwd(), rawDbPath);
} else if (rawDataDir) {
  finalDbPath = path.isAbsolute(rawDataDir) ? path.join(rawDataDir, 'vinehill.db') : path.resolve(process.cwd(), rawDataDir, 'vinehill.db');
} else {
  finalDbPath = path.resolve(process.cwd(), 'data', 'vinehill.db');
}

const dbDir = path.dirname(finalDbPath);
if (!fs.existsSync(dbDir)) {
  try {
    fs.mkdirSync(dbDir, { recursive: true });
    logger.info(`Created database directory at: ${dbDir}`);
  } catch (err) {
    logger.error({ err, dbDir }, 'Failed to create database directory');
  }
}

if (fs.existsSync(finalDbPath) && fs.statSync(finalDbPath).isDirectory()) {
  logger.warn(`Configured DB_PATH ${finalDbPath} is a directory! Using ${path.join(finalDbPath, 'vinehill.db')} instead.`);
  finalDbPath = path.join(finalDbPath, 'vinehill.db');
}

logger.info(`Connecting SQLite database at: ${finalDbPath}`);

// Ensure DB exists
export const db = new Database(finalDbPath);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

export async function initDb() {
  logger.info('Initializing Database...');
  
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      year INTEGER,
      category TEXT NOT NULL,
      quality TEXT,
      season INTEGER,
      episode INTEGER,
      file_id TEXT NOT NULL UNIQUE,
      file_name TEXT,
      file_size INTEGER,
      tags TEXT,
      tmdb_id INTEGER,
      poster_url TEXT,
      overview TEXT,
      rating TEXT,
      genres TEXT,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_banned INTEGER DEFAULT 0,
      request_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      file_ids TEXT NOT NULL,
      msg_ids TEXT NOT NULL,
      delivered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      delete_at DATETIME,
      deleted INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      query TEXT,
      requested_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS favorites (
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, title, category)
    );

    CREATE TABLE IF NOT EXISTS likes (
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, title, category)
    );

    CREATE TABLE IF NOT EXISTS search_history (
      user_id INTEGER NOT NULL,
      query TEXT NOT NULL,
      searched_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      msg_id INTEGER NOT NULL,
      main_msg_id INTEGER,
      channel TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(title, category)
    );

    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS reports (
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, title, category)
    );

    CREATE TABLE IF NOT EXISTS failed_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      error_reason TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS media_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      UNIQUE(category, title)
    );

    CREATE TABLE IF NOT EXISTS pending_corrections (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fix_sessions (
      session_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_files_title ON files(title);
    CREATE INDEX IF NOT EXISTS idx_files_category ON files(category);
    CREATE INDEX IF NOT EXISTS idx_files_category_title ON files(category, title);
    CREATE INDEX IF NOT EXISTS idx_files_added_at ON files(added_at DESC);
    CREATE INDEX IF NOT EXISTS idx_files_lookup ON files(title, quality, season, episode);
    CREATE INDEX IF NOT EXISTS idx_deliveries_pending_delete ON deliveries(deleted, delete_at);
    CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id);
    CREATE INDEX IF NOT EXISTS idx_likes_user ON likes(user_id);
    CREATE INDEX IF NOT EXISTS idx_search_history_user ON search_history(user_id);
    CREATE INDEX IF NOT EXISTS idx_failed_deliveries_user ON failed_deliveries(user_id);
    CREATE INDEX IF NOT EXISTS idx_failed_deliveries_status ON failed_deliveries(status);
    CREATE INDEX IF NOT EXISTS idx_media_refs_lookup ON media_refs(category, title);
    CREATE INDEX IF NOT EXISTS idx_pending_corrections_type ON pending_corrections(type);
  `);

  // Migration: Add main_msg_id if missing from announcements
  const tableInfo = db.prepare("PRAGMA table_info(announcements)").all() as any[];
  const hasMainMsgId = tableInfo.some(col => col.name === 'main_msg_id');
  if (!hasMainMsgId) {
    logger.info('Migrating announcements table: adding main_msg_id column...');
    db.exec('ALTER TABLE announcements ADD COLUMN main_msg_id INTEGER');
  }

  // Migration: Add channel_id and message_id to files table for robust copyMessage delivery
  const filesCols = db.prepare("PRAGMA table_info(files)").all() as any[];
  if (!filesCols.some(col => col.name === 'channel_id')) {
    logger.info('Migrating files table: adding channel_id column...');
    db.exec('ALTER TABLE files ADD COLUMN channel_id TEXT');
  }
  if (!filesCols.some(col => col.name === 'message_id')) {
    logger.info('Migrating files table: adding message_id column...');
    db.exec('ALTER TABLE files ADD COLUMN message_id INTEGER');
  }

  // Migration: Add granular metadata columns to failed_deliveries for direct push-retry
  const failedCols = db.prepare("PRAGMA table_info(failed_deliveries)").all() as any[];
  for (const [col, def] of [
    ['season', 'INTEGER'],
    ['episode', 'INTEGER'],
    ['quality', 'TEXT'],
    ['file_id', 'TEXT'],
    ['payload', 'TEXT'],
  ]) {
    if (!failedCols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE failed_deliveries ADD COLUMN ${col} ${def}`);
    }
  }

  // Migration: Add age_rating, audio_type, status, runtime, episode_count, part_number, part_total to files table
  const updatedFilesCols = db.prepare("PRAGMA table_info(files)").all() as any[];
  for (const [col, def] of [
    ['audio_type', 'TEXT'],
    ['age_rating', 'TEXT'],
    ['status', 'TEXT'],
    ['runtime', 'TEXT'],
    ['episode_count', 'INTEGER'],
    ['part_number', 'INTEGER'],
    ['part_total', 'INTEGER'],
  ]) {
    if (!updatedFilesCols.some(c => c.name === col)) {
      logger.info(`Migrating files table: adding ${col} column...`);
      db.exec(`ALTER TABLE files ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_files_audio ON files(title, category, season, episode, audio_type)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_files_part ON files(title, category, season, episode, part_number)');

  logger.info('Database Schema Verified.');

  // Check if local DB is empty and bot runtime is active; if so, restore from cloud
  const fileCount = (db.prepare('SELECT COUNT(*) as count FROM files').get() as { count: number }).count;
  if (fileCount === 0 && process.env.BOT_TOKEN) {
    logger.info('Local database empty. Restoring from Cloud (Firestore)...');
    try {
      const cloudFiles = await fsGetFiles();
      if (cloudFiles.length > 0) {
        const stmt = db.prepare(`
          INSERT OR IGNORE INTO files 
          (title, year, category, quality, season, episode, file_id, file_name, file_size, tags, tmdb_id, poster_url, overview, rating, genres, audio_type, age_rating, status, runtime, episode_count, part_number, part_total, added_at)
          VALUES 
          (@title, @year, @category, @quality, @season, @episode, @file_id, @file_name, @file_size, @tags, @tmdb_id, @poster_url, @overview, @rating, @genres, @audio_type, @age_rating, @status, @runtime, @episode_count, @part_number, @part_total, @added_at)
        `);
        
        db.transaction(() => {
          for (const f of cloudFiles) {
            stmt.run({
              audio_type: null,
              age_rating: null,
              status: null,
              runtime: null,
              episode_count: null,
              part_number: null,
              part_total: null,
              ...f,
            });
          }
        })();
        logger.info(`Restored ${cloudFiles.length} files from cloud.`);
      }
    } catch (e) {
      logger.error({ err: e }, 'Failed to restore from cloud');
    }
  }
}

// User Helpers
export const upsertUser = (id: number, username: string | undefined, first_name: string) => {
  const stmt = db.prepare(`
    INSERT INTO users (id, username, first_name)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name
  `);
  return stmt.run(id, username || null, first_name);
};

export const isBanned = (id: number) => {
  const row = db.prepare('SELECT is_banned FROM users WHERE id = ?').get(id) as { is_banned: number } | undefined;
  return !!row?.is_banned;
};

// File Helpers
export function isValidBotFileId(fileId?: string | null): boolean {
  const id = (fileId || '').trim();
  if (!id || id.length < 20) return false;
  if (/^\d+$/.test(id)) return false;
  if (/^(movies|series|anime|games|music)_\d+(?:_[a-z0-9]+)*$/i.test(id)) return false;
  return /^[A-Za-z0-9_-]+$/.test(id);
}

export const addFile = (data: any) => {
  let canonicalTitle = (data.title || '').trim();
  if (canonicalTitle && data.category) {
    try {
      const existingByTmdb = data.tmdb_id
        ? (db.prepare('SELECT title FROM files WHERE tmdb_id = ? AND category = ? LIMIT 1').get(data.tmdb_id, data.category) as { title: string } | undefined)
        : undefined;
      const existingByTitle = !existingByTmdb
        ? (db.prepare('SELECT title FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? LIMIT 1').get(canonicalTitle, data.category) as { title: string } | undefined)
        : undefined;
      if (existingByTmdb?.title) {
        canonicalTitle = existingByTmdb.title;
      } else if (existingByTitle?.title) {
        canonicalTitle = existingByTitle.title;
      }
    } catch {
      // Keep original canonicalTitle if lookup fails
    }
  }

  const payload = {
    ...data,
    title: canonicalTitle,
    channel_id: data.channel_id || null,
    message_id: data.message_id || null,
    audio_type: data.audio_type || null,
    age_rating: data.age_rating || null,
    status: data.status || null,
    runtime: data.runtime || null,
    episode_count: data.episode_count ?? null,
    part_number: data.part_number ?? null,
    part_total: data.part_total ?? null,
  };
  const stmt = db.prepare(`
    INSERT INTO files 
    (title, year, category, quality, season, episode, file_id, file_name, file_size, tags, tmdb_id, poster_url, overview, rating, genres, channel_id, message_id, audio_type, age_rating, status, runtime, episode_count, part_number, part_total)
    VALUES 
    (@title, @year, @category, @quality, @season, @episode, @file_id, @file_name, @file_size, @tags, @tmdb_id, @poster_url, @overview, @rating, @genres, @channel_id, @message_id, @audio_type, @age_rating, @status, @runtime, @episode_count, @part_number, @part_total)
  `);
  const result = stmt.run(payload);
  
  // Sync to Cloud
  fsAddFile(payload).catch(err => {
    logger.warn({ err }, 'Failed to sync file to cloud');
  });
  
  return result;
};

export const updateFileLocation = (fileId: string, channelId: string, messageId: number) => {
  return db.prepare('UPDATE files SET channel_id = ?, message_id = ? WHERE file_id = ?').run(channelId, messageId, fileId);
};

export const getMaxChannelMessageId = (channelId?: string | null, category?: string | null): number | null => {
  if (channelId) {
    const byChan = db.prepare(
      'SELECT MAX(message_id) as max_id FROM files WHERE channel_id = ? AND message_id IS NOT NULL'
    ).get(channelId) as { max_id: number | null } | undefined;
    if (byChan?.max_id) return Number(byChan.max_id);
  }
  if (category) {
    const byCat = db.prepare(
      'SELECT MAX(message_id) as max_id FROM files WHERE category = ? AND message_id IS NOT NULL'
    ).get(category) as { max_id: number | null } | undefined;
    if (byCat?.max_id) return Number(byCat.max_id);
  }
  return null;
};

export const fileExists = (title: string, quality: string, season: number | null, episode: number | null) => {
  const row = db.prepare(`
    SELECT id FROM files 
    WHERE title = ? AND quality = ? AND season IS ? AND episode IS ?
  `).get(title, quality, season, episode);
  return !!row;
};

// Title cleaner helper
export const cleanTitle = (title: string): string => {
  return title
    .replace(/@\w+/g, '') // Remove telegram tags like @RUFFGSERIES
    .replace(/\.[a-zA-Z0-9]{3,4}$/i, '') // Remove extensions like .mp4
    .replace(/\b(mp4|mkv|avi|h264|x265|webrip|bluray|aac|dd5\.1|dual-audio|multi|web-dl|hevc|10bit|hdcam|camrip|hdts|telesync|hdtc|telecine|dvdscr|screener|workprint)\b/gi, '')
    .replace(/[._]/g, ' ') // Replace dots and underscores with spaces
    .replace(/\s+/g, ' ') // Collapse spaces
    .trim();
};

export const getRecentlyAdded = (limit = 12) => {
  return db.prepare(`
    SELECT DISTINCT f.title, f.year, f.category, f.season, f.episode, f.rating, f.poster_url 
    FROM files f
    WHERE f.file_id IS NOT NULL AND f.file_id != ''
    AND (SELECT COUNT(*) FROM reports WHERE title = f.title AND category = f.category) < 3
    ORDER BY f.added_at DESC 
    LIMIT ?
  `).all(limit) as any[];
};

export const getAllMediaUnique = () => {
  return db.prepare(`
    SELECT * FROM (
      SELECT title, year, category, poster_url, overview, rating, genres, tmdb_id, season, episode, tags,
             audio_type, age_rating, status, runtime, episode_count,
             ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(title)), category ORDER BY season DESC, episode DESC) as rn
      FROM files
      WHERE file_id IS NOT NULL AND file_id != ''
    ) WHERE rn = 1
  `).all() as any[];
};

export const getSeriesSeasons = (title: string, category: string) => {
  const rows = db.prepare(`
    SELECT DISTINCT season FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND season IS NOT NULL AND file_id IS NOT NULL AND file_id != ''
    ORDER BY season ASC
  `).all(title, category) as { season: number }[];
  return rows.map(r => r.season);
};

export const getSeasonFiles = (title: string, season: number, category: string) => {
  return db.prepare(`
    SELECT * FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND season = ? AND category = ? AND file_id IS NOT NULL AND file_id != ''
    ORDER BY episode ASC, COALESCE(part_number, 0) ASC
  `).all(title, season, category) as any[];
};

export const getAllSeriesFiles = (title: string, category: string) => {
  return db.prepare(`
    SELECT * FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''
    ORDER BY season ASC, episode ASC, COALESCE(part_number, 0) ASC
  `).all(title, category) as any[];
};

export const checkSeriesGaps = (title: string, category: string) => {
  const seasons = getSeriesSeasons(title, category);
  const gaps: { season: number, missing: number[] }[] = [];

  for (const s of seasons) {
    const episodes = db.prepare(`
      SELECT DISTINCT episode FROM files 
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND season = ? AND episode IS NOT NULL AND file_id IS NOT NULL AND file_id != ''
      ORDER BY episode ASC
    `).all(title, category, s) as { episode: number }[];

    if (episodes.length === 0) continue;

    const maxEp = episodes[episodes.length - 1].episode;
    const presentEps = new Set(episodes.map(e => e.episode));
    const missing: number[] = [];

    for (let i = 1; i < maxEp; i++) {
      if (!presentEps.has(i)) {
        missing.push(i);
      }
    }

    if (missing.length > 0) {
      gaps.push({ season: s, missing });
    }
  }

  return gaps;
};

export const getAvailableQualities = (title: string, category: string): string[] => {
  const rows = db.prepare(`
    SELECT DISTINCT quality FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND quality IS NOT NULL AND quality != '' AND UPPER(quality) != 'UNKNOWN' AND file_id IS NOT NULL AND file_id != ''
    ORDER BY CASE 
      WHEN UPPER(quality) = '4320P' THEN 0
      WHEN UPPER(quality) = '2160P' THEN 1
      WHEN UPPER(quality) = '4K' THEN 1
      WHEN UPPER(quality) = '1080P' THEN 2
      WHEN UPPER(quality) = '720P' THEN 3
      WHEN UPPER(quality) = '480P' THEN 4
      WHEN UPPER(quality) = '360P' THEN 5
      WHEN UPPER(quality) LIKE '%CAM%' OR UPPER(quality) LIKE '%TS%' OR UPPER(quality) LIKE '%TC%' OR UPPER(quality) LIKE '%SCR%' OR UPPER(quality) LIKE '%WORKPRINT%' THEN 8
      ELSE 6 
    END ASC
  `).all(title, category) as { quality: string }[];
  return rows.map(r => r.quality);
};

export const getEffectiveAudioType = (file: { audio_type?: string | null; file_name?: string | null }): AudioType => {
  const direct = normalizeAudioType(file.audio_type);
  if (direct) return direct;
  if (file.file_name) {
    return parseFilename(file.file_name).audioType;
  }
  return '';
};

export const getEffectivePartNumber = (file: { part_number?: number | null; file_name?: string | null }): number | null => {
  if (file.part_number !== undefined && file.part_number !== null) {
    return Number(file.part_number) || null;
  }
  if (file.file_name) {
    return parseFilename(file.file_name).partNumber;
  }
  return null;
};

export const getAvailableAudioTypes = (
  title: string,
  category: string,
  season?: number | null,
  episode?: number | null
): AudioType[] => {
  let rows: any[];
  if (season !== undefined && season !== null && episode !== undefined && episode !== null) {
    rows = db.prepare(`
      SELECT audio_type, file_name FROM files
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND season = ? AND episode = ? AND file_id IS NOT NULL AND file_id != ''
    `).all(title, category, season, episode) as any[];
  } else if (season !== undefined && season !== null) {
    rows = db.prepare(`
      SELECT audio_type, file_name FROM files
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND season = ? AND file_id IS NOT NULL AND file_id != ''
    `).all(title, category, season) as any[];
  } else {
    rows = db.prepare(`
      SELECT audio_type, file_name FROM files
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''
    `).all(title, category) as any[];
  }

  const order: Record<string, number> = { MULTI: 0, DUAL: 1, SUB: 2, DUB: 3 };
  const set = new Set<AudioType>();
  for (const r of rows) {
    const a = getEffectiveAudioType(r);
    if (a) set.add(a);
  }
  return Array.from(set).sort((a, b) => (order[a] ?? 9) - (order[b] ?? 9));
};

/**
 * Checks whether Dual Audio or Multi-Audio already covers this target episode/movie
 * at equal or better resolution (if Sub/Dub has strictly better resolution, we keep both).
 */
export const hasDualOrMoreCoverage = (opts: {
  title: string;
  category: string;
  quality?: string | null;
  season?: number | null;
  episode?: number | null;
}): { covered: boolean; bestFile?: any } => {
  const rows = db.prepare(`
    SELECT * FROM files
    WHERE LOWER(title) = LOWER(?) AND category = ? AND season IS ? AND episode IS ?
      AND file_id IS NOT NULL AND file_id != ''
  `).all(opts.title, opts.category, opts.season ?? null, opts.episode ?? null) as any[];

  const incomingScore = getQualityScore(opts.quality);
  for (const r of rows) {
    const audio = getEffectiveAudioType(r);
    if (audio === 'DUAL' || audio === 'MULTI') {
      if (getQualityScore(r.quality) >= incomingScore) {
        return { covered: true, bestFile: r };
      }
    }
  }
  return { covered: false };
};

/**
 * Discards standalone Sub and/or Dub rows for the same episode/movie
 * when Dual Audio or Multi-Audio exists at equal or higher resolution.
 * Sub/Dub files with a strictly higher resolution are preserved.
 */
export const discardSupersededSubDub = (opts: {
  title: string;
  category: string;
  quality?: string | null;
  season?: number | null;
  episode?: number | null;
}): any[] => {
  const rows = db.prepare(`
    SELECT * FROM files
    WHERE LOWER(title) = LOWER(?) AND category = ? AND season IS ? AND episode IS ?
  `).all(opts.title, opts.category, opts.season ?? null, opts.episode ?? null) as any[];

  const dualScore = getQualityScore(opts.quality);
  const removed: any[] = [];

  for (const r of rows) {
    const audio = getEffectiveAudioType(r);
    if ((audio === 'SUB' || audio === 'DUB') && dualScore >= getQualityScore(r.quality)) {
      db.prepare('DELETE FROM files WHERE id = ?').run(r.id);
      removed.push(r);
    }
  }
  return removed;
};

// Compact Token Registry (prevents 64-byte Telegram callback_data overflow)
const _refIdCache = new Map<string, number>();
const _refDataCache = new Map<number, { category: string; title: string }>();

export const encodeMediaRef = (category: string, title: string): string => {
  const cleanKeyTitle = title.trim();
  const key = `${category}:${cleanKeyTitle.toLowerCase()}`;
  const cached = _refIdCache.get(key);
  if (cached) return `r${cached}`;

  try {
    const existingRow = db.prepare('SELECT id, title FROM media_refs WHERE category = ? AND LOWER(TRIM(title)) = LOWER(TRIM(?)) LIMIT 1').get(category, cleanKeyTitle) as { id: number; title: string } | undefined;
    if (existingRow?.id) {
      _refIdCache.set(key, existingRow.id);
      _refDataCache.set(existingRow.id, { category, title: existingRow.title });
      return `r${existingRow.id}`;
    }
    db.prepare('INSERT OR IGNORE INTO media_refs (category, title) VALUES (?, ?)').run(category, cleanKeyTitle);
    const row = db.prepare('SELECT id, title FROM media_refs WHERE category = ? AND title = ?').get(category, cleanKeyTitle) as { id: number; title: string } | undefined;
    if (row?.id) {
      _refIdCache.set(key, row.id);
      _refDataCache.set(row.id, { category, title: row.title });
      return `r${row.id}`;
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to encode media ref, falling back to base64');
  }
  return Buffer.from(key).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const resolveMediaRef = (tokenOrPayload: string): { category: string; title: string } | null => {
  if (!tokenOrPayload) return null;
  const trimmed = tokenOrPayload.trim();

  // 1. Short token format: r<id>
  const rMatch = trimmed.match(/^r(\d+)$/);
  if (rMatch) {
    const id = parseInt(rMatch[1], 10);
    const cached = _refDataCache.get(id);
    if (cached) return cached;

    const row = db.prepare('SELECT category, title FROM media_refs WHERE id = ?').get(id) as { category: string; title: string } | undefined;
    if (row) {
      _refDataCache.set(id, row);
      _refIdCache.set(`${row.category}:${row.title}`, id);
      return row;
    }
    return null;
  }

  // 2. Legacy base64 payload fallback: <category>:<title>
  try {
    const sanitized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(sanitized, 'base64').toString('utf8');
    const firstColon = decoded.indexOf(':');
    if (firstColon !== -1) {
      return {
        category: decoded.substring(0, firstColon),
        title: decoded.substring(firstColon + 1),
      };
    }
  } catch {
    // Not valid base64
  }

  return null;
};

export const getFilesForTitle = (title: string, category: string) => {
  return db.prepare(`
    SELECT * FROM files
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''
    ORDER BY season ASC, episode ASC, COALESCE(part_number, 0) ASC, quality DESC
  `).all(title, category) as any[];
};

export const getFileById = (id: number) => {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id) as any | undefined;
};

export const upgradeFileWithBotId = (
  match: { file_id?: string; title: string; category: string; quality?: string; season?: number | null; episode?: number | null; audio_type?: string | null; part_number?: number | null },
  botFileId: string,
  channelId: string,
  messageId: number | null
) => {
  try {
    if (match.file_id) {
      const res = db.prepare(`
        UPDATE files SET file_id = ?, channel_id = COALESCE(NULLIF(?, ''), channel_id), message_id = COALESCE(?, message_id)
        WHERE file_id = ?
      `).run(botFileId, channelId, messageId, match.file_id);
      if (res.changes > 0) return res;
    }
    return db.prepare(`
      UPDATE files SET file_id = ?, channel_id = COALESCE(NULLIF(?, ''), channel_id), message_id = COALESCE(?, message_id)
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND COALESCE(quality, '') = COALESCE(?, '') AND COALESCE(audio_type, '') = COALESCE(?, '') AND season IS ? AND episode IS ? AND part_number IS ?
    `).run(botFileId, channelId, messageId, match.title, match.category, match.quality || '', match.audio_type || '', match.season ?? null, match.episode ?? null, match.part_number ?? null);
  } catch (err) {
    logger.warn({ err }, 'Failed to upgrade file with Bot API file_id');
    return null;
  }
};

export const getMoviesByTitle = (title: string) => {
  return db.prepare(`
    SELECT * FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = 'movies' AND file_id IS NOT NULL AND file_id != ''
    ORDER BY CASE 
      WHEN UPPER(quality) = '4320P' THEN 0
      WHEN UPPER(quality) = '2160P' THEN 1
      WHEN UPPER(quality) = '4K' THEN 1
      WHEN UPPER(quality) = '1080P' THEN 2
      WHEN UPPER(quality) = '720P' THEN 3
      WHEN UPPER(quality) = '480P' THEN 4
      WHEN UPPER(quality) = '360P' THEN 5
      WHEN UPPER(quality) LIKE '%CAM%' OR UPPER(quality) LIKE '%TS%' OR UPPER(quality) LIKE '%TC%' OR UPPER(quality) LIKE '%SCR%' OR UPPER(quality) LIKE '%WORKPRINT%' THEN 8
      ELSE 6
    END ASC,
    COALESCE(part_number, 0) ASC
  `).all(title) as any[];
};

export const getGameFiles = (title: string) => {
  return db.prepare(`
    SELECT * FROM files 
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = 'games' AND file_id IS NOT NULL AND file_id != ''
    ORDER BY COALESCE(part_number, 0) ASC, file_name ASC
  `).all(title) as any[];
};

// Announcement Helpers
export const getAnnouncementInfo = (title: string, category: string) => {
  return db.prepare('SELECT msg_id, main_msg_id, channel FROM announcements WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').get(title, category) as { msg_id: number, main_msg_id: number | null, channel: string } | undefined;
};

export const getAllAnnouncements = () => {
  return db.prepare('SELECT * FROM announcements').all() as any[];
};

export const clearAnnouncementsTable = () => {
  return db.prepare('DELETE FROM announcements').run();
};

export const saveAnnouncementInfo = (title: string, category: string, msg_id: number, main_msg_id: number | null, channel: string) => {
  const existing = getAnnouncementInfo(title, category);
  if (existing) {
    return db.prepare(`
      UPDATE announcements SET msg_id = ?, main_msg_id = ?, channel = ?
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?
    `).run(msg_id, main_msg_id, channel, title, category);
  }
  const stmt = db.prepare(`
    INSERT INTO announcements (title, category, msg_id, main_msg_id, channel)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(title, category) DO UPDATE SET 
      msg_id = excluded.msg_id,
      main_msg_id = excluded.main_msg_id,
      channel = excluded.channel
  `);
  return stmt.run(title, category, msg_id, main_msg_id, channel);
};

// Reports
export const reportMedia = (user_id: number, title: string, category: string) => {
  const stmt = db.prepare('INSERT OR IGNORE INTO reports (user_id, title, category) VALUES (?, ?, ?)');
  return stmt.run(user_id, title, category);
};

export const getReportCount = (title: string, category: string) => {
  const row = db.prepare('SELECT COUNT(*) as count FROM reports WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').get(title, category) as { count: number };
  return row.count;
};

// Deletion Trackers & Helpers
export const deleteMediaByTitle = (title: string, category: string) => {
  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
    db.prepare('DELETE FROM favorites WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
    db.prepare('DELETE FROM likes WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
    db.prepare('DELETE FROM reports WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
    db.prepare('DELETE FROM announcements WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
  });
  return transaction();
};

export const deleteFileById = (id: number) => {
  const file = getFileById(id);
  if (!file) return { changes: 0, remaining: 0, file: null };

  const result = db.prepare('DELETE FROM files WHERE id = ?').run(id);
  const remainingRow = db.prepare("SELECT COUNT(*) as count FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''").get(file.title, file.category) as { count: number };
  const remaining = remainingRow?.count || 0;
  if (remaining === 0) {
    deleteMediaByTitle(file.title, file.category);
  }
  return { changes: result.changes, remaining, file };
};

export const deleteSeasonFiles = (title: string, season: number, category: string) => {
  const result = db.prepare('DELETE FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND season = ? AND category = ?').run(title, season, category);
  const remainingRow = db.prepare("SELECT COUNT(*) as count FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''").get(title, category) as { count: number };
  const remaining = remainingRow?.count || 0;
  if (remaining === 0) {
    deleteMediaByTitle(title, category);
  }
  return { changes: result.changes, remaining };
};

export const deleteQualityFiles = (title: string, category: string, quality: string, season?: number | null) => {
  const result = (season !== undefined && season !== null)
    ? db.prepare('DELETE FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND UPPER(COALESCE(quality, ?)) = UPPER(?) AND season = ?').run(title, category, 'Unknown', quality, season)
    : db.prepare('DELETE FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND UPPER(COALESCE(quality, ?)) = UPPER(?)').run(title, category, 'Unknown', quality);
  const remainingRow = db.prepare("SELECT COUNT(*) as count FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''").get(title, category) as { count: number };
  const remaining = remainingRow?.count || 0;
  if (remaining === 0) {
    deleteMediaByTitle(title, category);
  }
  return { changes: result.changes, remaining };
};

export const purgeEmptyFiles = () => {
  return db.prepare("DELETE FROM files WHERE file_id IS NULL OR file_id = ''").run();
};

export const saveDelivery = (user_id: number, file_ids: string[], msg_ids: number[], delete_at: Date) => {
  const stmt = db.prepare(`
    INSERT INTO deliveries (user_id, file_ids, msg_ids, delete_at)
    VALUES (?, ?, ?, ?)
  `);
  return stmt.run(user_id, JSON.stringify(file_ids), JSON.stringify(msg_ids), delete_at.toISOString());
};

export const getPendingDeletions = () => {
  return db.prepare(`
    SELECT * FROM deliveries 
    WHERE deleted = 0 AND delete_at <= DATETIME('now')
  `).all();
};

export const markDeleted = (id: number) => {
  return db.prepare('UPDATE deliveries SET deleted = 1 WHERE id = ?').run(id);
};

// Failed Deliveries Tracking & Recovery
export const recordFailedDelivery = (
  userId: number,
  title: string,
  category: string,
  errorReason: string,
  details?: { season?: number | null; episode?: number | null; quality?: string | null; file_id?: string | null; payload?: string | null }
): number => {
  try {
    const stmt = db.prepare(`
      INSERT INTO failed_deliveries (user_id, title, category, error_reason, status, season, episode, quality, file_id, payload)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      userId,
      title,
      category,
      errorReason,
      details?.season ?? null,
      details?.episode ?? null,
      details?.quality ?? null,
      details?.file_id ?? null,
      details?.payload ?? null
    );
    return Number(info.lastInsertRowid);
  } catch (err) {
    logger.error({ err }, 'Failed to record failed delivery');
    return 0;
  }
};

export const getFailedDeliveryById = (id: number) => {
  try {
    return db.prepare(`
      SELECT fd.*, u.username, u.first_name
      FROM failed_deliveries fd
      LEFT JOIN users u ON fd.user_id = u.id
      WHERE fd.id = ?
    `).get(id) as any | undefined;
  } catch {
    return undefined;
  }
};

export const getPendingFailedDeliveries = (limit = 50) => {
  try {
    return db.prepare(`
      SELECT fd.*, u.username, u.first_name
      FROM failed_deliveries fd
      LEFT JOIN users u ON fd.user_id = u.id
      WHERE fd.status = 'pending'
      ORDER BY fd.created_at DESC
      LIMIT ?
    `).all(limit) as any[];
  } catch {
    return [];
  }
};

export const resolveFailedDelivery = (id: number, status = 'resolved') => {
  try {
    return db.prepare('UPDATE failed_deliveries SET status = ? WHERE id = ?').run(status, id);
  } catch (err) {
    logger.error({ err }, 'Failed to resolve failed delivery');
  }
};

export const getRecentFailedDeliveries = (limit = 10) => {
  try {
    return db.prepare(`
      SELECT fd.*, u.username, u.first_name 
      FROM failed_deliveries fd
      LEFT JOIN users u ON fd.user_id = u.id
      ORDER BY fd.created_at DESC
      LIMIT ?
    `).all(limit) as any[];
  } catch (err) {
    logger.error({ err }, 'Failed to get recent failed deliveries');
    return [];
  }
};

export const getUnresolvedFailedCount = (): number => {
  try {
    const row = db.prepare("SELECT COUNT(*) as count FROM failed_deliveries WHERE status = 'pending'").get() as { count: number } | undefined;
    return row?.count || 0;
  } catch (err) {
    return 0;
  }
};

export const findAlternativeMedia = (rawTitle: string, category?: string) => {
  try {
    const cleaned = cleanTitle(rawTitle);
    const qualityOrder = `
      CASE
        WHEN UPPER(quality) = '4320P' THEN 0
        WHEN UPPER(quality) IN ('2160P', '4K') THEN 1
        WHEN UPPER(quality) = '1080P' THEN 2
        WHEN UPPER(quality) = '720P' THEN 3
        WHEN UPPER(quality) = '480P' THEN 4
        WHEN UPPER(quality) = '360P' THEN 5
        ELSE 6
      END ASC, COALESCE(part_number, 0) ASC
    `;

    // 1. Exact case-insensitive match
    const exactQuery = category
      ? db.prepare(`SELECT * FROM files WHERE category = ? AND (LOWER(TRIM(title)) = LOWER(TRIM(?)) OR LOWER(TRIM(title)) = LOWER(TRIM(?))) AND file_id IS NOT NULL AND file_id != '' ORDER BY ${qualityOrder} LIMIT 25`)
      : db.prepare(`SELECT * FROM files WHERE (LOWER(TRIM(title)) = LOWER(TRIM(?)) OR LOWER(TRIM(title)) = LOWER(TRIM(?))) AND file_id IS NOT NULL AND file_id != '' ORDER BY ${qualityOrder} LIMIT 25`);

    let matches = category ? exactQuery.all(category, rawTitle, cleaned) as any[] : exactQuery.all(rawTitle, cleaned) as any[];
    if (matches.length > 0) return matches;

    // 2. Substring match
    const subQuery = category
      ? db.prepare(`SELECT * FROM files WHERE category = ? AND title LIKE ? AND file_id IS NOT NULL AND file_id != '' ORDER BY ${qualityOrder} LIMIT 25`)
      : db.prepare(`SELECT * FROM files WHERE title LIKE ? AND file_id IS NOT NULL AND file_id != '' ORDER BY ${qualityOrder} LIMIT 25`);

    matches = category ? subQuery.all(category, `%${cleaned}%`) as any[] : subQuery.all(`%${cleaned}%`) as any[];
    if (matches.length > 0) return matches;

    // 3. Keyword matching (words with >= 4 characters)
    const keywords = cleaned.split(/[\s:,\-_]+/).filter(w => w.length >= 4);
    if (keywords.length > 0) {
      const primaryWord = keywords[0];
      matches = category ? subQuery.all(category, `%${primaryWord}%`) as any[] : subQuery.all(`%${primaryWord}%`) as any[];
      if (matches.length > 0) return matches;
    }

    return [];
  } catch (err) {
    logger.error({ err }, 'Error finding alternative media');
    return [];
  }
};

// Admin Stats
export const getStats = () => {
  try {
    const totalFiles = db.prepare("SELECT COUNT(*) as count FROM files WHERE file_id IS NOT NULL AND file_id != ''").get() as { count: number } | undefined;
    const totalUsers = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number } | undefined;
    
    let todayRequests = { count: 0 };
    try {
      todayRequests = db.prepare("SELECT COUNT(*) as count FROM requests WHERE DATE(requested_at) = DATE('now')").get() as { count: number } || { count: 0 };
    } catch (e) {
      logger.warn(`Failed to fetch todayRequests, table might be old: ${e}`);
    }
    
    const totalLikes = db.prepare('SELECT COUNT(*) as count FROM likes').get() as { count: number } | undefined;
    const totalReports = db.prepare('SELECT COUNT(*) as count FROM reports').get() as { count: number } | undefined;
    
    const byCategory = db.prepare("SELECT category, COUNT(DISTINCT title) as count FROM files WHERE file_id IS NOT NULL AND file_id != '' GROUP BY category").all() as { category: string, count: number }[];
    
    const categories: Record<string, number> = {
      movies: 0,
      series: 0,
      anime: 0,
      games: 0
    };
    
    byCategory.forEach(c => {
      if (c && c.category in categories) {
        categories[c.category] = c.count;
      }
    });

    return {
      totalFiles: totalFiles?.count || 0,
      totalUsers: totalUsers?.count || 0,
      todayRequests: todayRequests?.count || 0,
      totalLikes: totalLikes?.count || 0,
      totalReports: totalReports?.count || 0,
      movies: categories.movies,
      series: categories.series,
      anime: categories.anime,
      games: categories.games
    };
  } catch (err) {
    logger.error({ err }, 'getStats global error');
    return {
      totalFiles: 0,
      totalUsers: 0,
      todayRequests: 0,
      totalLikes: 0,
      totalReports: 0,
      movies: 0,
      series: 0,
      anime: 0,
      games: 0
    };
  }
};

export const getRecentReports = (limit = 10) => {
  return db.prepare(`
    SELECT title, category, COUNT(*) as report_count, MAX(reported_at) as last_report
    FROM reports
    GROUP BY title, category
    ORDER BY report_count DESC, last_report DESC
    LIMIT ?
  `).all(limit) as any[];
};

export const getAllUserIds = () => {
  const rows = db.prepare('SELECT id FROM users').all() as { id: number }[];
  return rows.map(r => r.id);
};

// Favorites
export const toggleFavorite = (user_id: number, title: string, category: string) => {
  const existing = db.prepare('SELECT * FROM favorites WHERE user_id = ? AND title = ? AND category = ?').get(user_id, title, category);
  if (existing) {
    db.prepare('DELETE FROM favorites WHERE user_id = ? AND title = ? AND category = ?').run(user_id, title, category);
    return false;
  } else {
    db.prepare('INSERT INTO favorites (user_id, title, category) VALUES (?, ?, ?)').run(user_id, title, category);
    return true;
  }
};

export const getFavorites = (user_id: number) => {
  return db.prepare(`
    SELECT f.title, f.category, m.poster_url, m.rating, m.year 
    FROM favorites f
    LEFT JOIN files m ON f.title = m.title AND f.category = m.category
    WHERE f.user_id = ? AND m.file_id IS NOT NULL
    GROUP BY f.title, f.category
  `).all(user_id) as any[];
};

// Likes
export const toggleLike = (user_id: number, title: string, category: string) => {
  const existing = db.prepare('SELECT * FROM likes WHERE user_id = ? AND title = ? AND category = ?').get(user_id, title, category);
  if (existing) {
    db.prepare('DELETE FROM likes WHERE user_id = ? AND title = ? AND category = ?').run(user_id, title, category);
    return false;
  } else {
    db.prepare('INSERT INTO likes (user_id, title, category) VALUES (?, ?, ?)').run(user_id, title, category);
    return true;
  }
};

export const getLikeCount = (title: string, category: string) => {
  const row = db.prepare('SELECT COUNT(*) as count FROM likes WHERE title = ? AND category = ?').get(title, category) as { count: number };
  return row.count;
};

// Search History
export const addSearchHistory = (user_id: number, query: string) => {
  if (!query.trim()) return;
  db.prepare('INSERT INTO search_history (user_id, query) VALUES (?, ?)').run(user_id, query.trim().toLowerCase());
  // Keep only last 10
  db.prepare(`
    DELETE FROM search_history 
    WHERE user_id = ? AND rowid NOT IN (
      SELECT rowid FROM search_history WHERE user_id = ? ORDER BY searched_at DESC LIMIT 10
    )
  `).run(user_id, user_id);
};

export const getSearchHistory = (user_id: number) => {
  return db.prepare('SELECT DISTINCT query FROM search_history WHERE user_id = ? ORDER BY searched_at DESC LIMIT 5').all(user_id) as { query: string }[];
};

// Recommendations
export const getSimilarMedia = (title: string, category: string, limit = 5) => {
  // Get genres of target
  const target = db.prepare('SELECT genres FROM files WHERE title = ? AND category = ? LIMIT 1').get(title, category) as { genres: string } | undefined;
  
  if (!target || !target.genres) {
    return db.prepare(`
      SELECT DISTINCT title, category, poster_url 
      FROM files 
      WHERE category = ? AND title != ? AND file_id IS NOT NULL
      ORDER BY rating DESC LIMIT ?
    `).all(category, title, limit) as any[];
  } else {
    const firstGenre = target.genres.split(',')[0].trim();
    return db.prepare(`
      SELECT DISTINCT title, category, poster_url, rating 
      FROM files 
      WHERE category = ? AND title != ? AND genres LIKE ? AND file_id IS NOT NULL
      ORDER BY rating DESC LIMIT ?
    `).all(category, title, `%${firstGenre}%`, limit) as any[];
  }
};

// Requests
export const saveRequest = (user_id: number, query: string) => {
  return db.prepare('INSERT INTO requests (user_id, query) VALUES (?, ?)').run(user_id, query);
};

// Config Helpers
export const getConfig = (key: string): string | null => {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value || null;
};

export const setConfig = (key: string, value: string) => {
  const stmt = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  return stmt.run(key, value);
};

// Persistent Fix Title Corrections & Sessions
export const upsertPendingCorrection = (id: string, type: string, payload: string, createdAt: number) => {
  return db
    .prepare(
      'INSERT INTO pending_corrections (id, type, payload, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, type = excluded.type'
    )
    .run(id, type, payload, createdAt);
};

export const deletePendingCorrection = (id: string) => {
  return db.prepare('DELETE FROM pending_corrections WHERE id = ?').run(id);
};

export const deletePendingCorrectionsByType = (type: string) => {
  return db.prepare('DELETE FROM pending_corrections WHERE type = ?').run(type);
};

export const getAllPendingCorrections = (): { id: string; type: string; payload: string; created_at: number }[] => {
  try {
    return db.prepare('SELECT id, type, payload, created_at FROM pending_corrections ORDER BY created_at ASC').all() as any[];
  } catch {
    return [];
  }
};

export const upsertFixSession = (sessionKey: string, payload: string, updatedAt = Date.now()) => {
  return db
    .prepare(
      'INSERT INTO fix_sessions (session_key, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at'
    )
    .run(sessionKey, payload, updatedAt);
};

export const deleteFixSession = (sessionKey: string) => {
  return db.prepare('DELETE FROM fix_sessions WHERE session_key = ?').run(sessionKey);
};

export const getAllFixSessions = (): { session_key: string; payload: string; updated_at: number }[] => {
  try {
    return db.prepare('SELECT session_key, payload, updated_at FROM fix_sessions').all() as any[];
  } catch {
    return [];
  }
};

export const flashWipeDatabase = () => {
  const tables = ['files', 'announcements', 'reports', 'requests', 'users', 'likes', 'pending_corrections', 'fix_sessions'];
  db.transaction(() => {
    for (const table of tables) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
  })();
  return true;
};

export const repairTitles = async () => {
  const { searchTMDB } = await import('./tmdb');
  const files = db.prepare("SELECT * FROM files").all() as any[];
  
  const updateStmt = db.prepare(`
    UPDATE files SET 
      title = ?, year = ?, quality = ?, season = ?, episode = ?, tags = ?, audio_type = ?,
      part_number = ?, part_total = ?,
      tmdb_id = ?, poster_url = ?, overview = ?, rating = ?, genres = ?,
      age_rating = ?, status = ?, runtime = ?, episode_count = ?
    WHERE id = ?
  `);

  logger.info(`Starting repair for ${files.length} files...`);

  // First pass: Normal parsing
  const parsedFiles = files.map(f => ({
    id: f.id,
    parsed: parseFilename(f.file_name || f.title || ''),
    tmdb_id: f.tmdb_id,
    category: f.category
  }));

  // Group by title to minimize TMDB/Jikan searches
  const uniqueTitles = Array.from(new Set(parsedFiles.map(p => `${p.parsed.title}:${p.category}:${p.parsed.year}`)));
  const titleMeta: Record<string, any> = {};

  for (const tKey of uniqueTitles) {
    const [title, category, yearStr] = tKey.split(':');
    const year = yearStr === 'null' ? null : parseInt(yearStr, 10);
    titleMeta[tKey] = await searchTMDB(title, year, category);
  }

  db.transaction(() => {
    for (const item of parsedFiles) {
      const tKey = `${item.parsed.title}:${item.category}:${item.parsed.year}`;
      const meta = titleMeta[tKey] || {};
      
      const title = meta.title || item.parsed.title;
      const year = meta.year || item.parsed.year;

      updateStmt.run(
        title, year, item.parsed.quality, item.parsed.season, item.parsed.episode, item.parsed.tags,
        item.parsed.audioType || null,
        item.parsed.partNumber ?? null, item.parsed.partTotal ?? null,
        meta.tmdb_id || item.tmdb_id,
        meta.poster_url, meta.overview, meta.rating, meta.genres,
        meta.age_rating || null, meta.status || null, meta.runtime || null, meta.episode_count ?? null,
        item.id
      );
    }
  })();

  // Second pass: Unify Titles by TMDB ID
  // If multiple titles have the same tmdb_id, pick one (most frequent or first)
  const allFiles = db.prepare("SELECT id, title, tmdb_id FROM files WHERE tmdb_id IS NOT NULL").all() as any[];
  const tmdbUnification: Record<number, string> = {};
  for (const f of allFiles) {
    if (!tmdbUnification[f.tmdb_id]) {
      tmdbUnification[f.tmdb_id] = f.title;
    }
  }

  db.transaction(() => {
    const unifyStmt = db.prepare("UPDATE files SET title = ? WHERE tmdb_id = ?");
    for (const [id, title] of Object.entries(tmdbUnification)) {
      unifyStmt.run(title, id);
    }
  })();

  return files.length;
};

// Web Admin Dashboard Helpers
export const getAdminLibraryOverview = () => {
  const rows = db.prepare(`
    SELECT * FROM files
    ORDER BY added_at DESC, id DESC
  `).all() as any[];

  const annRows = db.prepare('SELECT title, category, msg_id, main_msg_id, channel FROM announcements').all() as any[];
  const annMap = new Map<string, any>();
  for (const a of annRows) {
    annMap.set(`${a.category}:${String(a.title || '').trim().toLowerCase()}`, a);
  }

  const rptRows = db.prepare('SELECT title, category, COUNT(*) as cnt FROM reports GROUP BY LOWER(TRIM(title)), category').all() as any[];
  const rptMap = new Map<string, number>();
  for (const r of rptRows) {
    rptMap.set(`${r.category}:${String(r.title || '').trim().toLowerCase()}`, Number(r.cnt || 0));
  }

  const groups = new Map<string, any>();
  for (const f of rows) {
    const normTitle = String(f.title || '').trim();
    const key = `${f.category}:${normTitle.toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      const ann = annMap.get(key);
      g = {
        key,
        title: normTitle,
        category: f.category,
        year: f.year || null,
        tmdb_id: f.tmdb_id || null,
        poster_url: f.poster_url || null,
        overview: f.overview || null,
        rating: f.rating || null,
        genres: f.genres || null,
        age_rating: f.age_rating || null,
        status: f.status || null,
        runtime: f.runtime || null,
        episode_count: f.episode_count ?? null,
        fileCount: 0,
        totalSize: 0,
        qualities: new Set<string>(),
        audioTracks: new Set<string>(),
        seasons: new Set<number>(),
        brokenFileCount: 0,
        latestAddedAt: f.added_at || null,
        hasAnnouncement: Boolean(ann),
        announcementChannel: ann?.channel || null,
        announcementMsgId: ann?.msg_id || null,
        reportCount: rptMap.get(key) || 0,
      };
      groups.set(key, g);
    } else {
      if (!g.tmdb_id && f.tmdb_id) g.tmdb_id = f.tmdb_id;
      if (!g.poster_url && f.poster_url) g.poster_url = f.poster_url;
      if (!g.overview && f.overview) g.overview = f.overview;
      if (!g.rating && f.rating) g.rating = f.rating;
      if (!g.year && f.year) g.year = f.year;
      if (!g.genres && f.genres) g.genres = f.genres;
      if (!g.age_rating && f.age_rating) g.age_rating = f.age_rating;
      if (!g.status && f.status) g.status = f.status;
      if (!g.runtime && f.runtime) g.runtime = f.runtime;
    }

    g.fileCount += 1;
    g.totalSize += Number(f.file_size || 0);
    if (f.quality && f.quality !== 'Unknown') {
      g.qualities.add(String(f.quality).toUpperCase());
    }
    const audio = getEffectiveAudioType(f);
    if (audio) g.audioTracks.add(audio);
    if (f.season !== null && f.season !== undefined) {
      g.seasons.add(Number(f.season));
    }
    const hasValidBotId = isValidBotFileId(f.file_id);
    const hasStorageCoords = Boolean(f.channel_id && f.message_id);
    if (!hasValidBotId && !hasStorageCoords) {
      g.brokenFileCount += 1;
    }
  }

  return Array.from(groups.values()).map(g => ({
    ...g,
    qualities: Array.from(g.qualities).sort((a: any, b: any) => getQualityScore(b) - getQualityScore(a)),
    audioTracks: Array.from(g.audioTracks),
    seasons: Array.from(g.seasons).sort((a: any, b: any) => a - b),
  }));
};

export const getAdminTitleDetail = (category: string, title: string) => {
  const files = db.prepare(`
    SELECT * FROM files
    WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?
    ORDER BY COALESCE(season, 0) ASC, COALESCE(episode, 0) ASC, COALESCE(part_number, 0) ASC, id ASC
  `).all(title, category) as any[];

  if (files.length === 0) return null;

  const rep = files.find(f => f.poster_url || f.tmdb_id) || files[0];
  const canonicalTitle = rep.title;
  const announcement = getAnnouncementInfo(canonicalTitle, category) || null;
  const reportCount = getReportCount(canonicalTitle, category);
  const gaps = ['series', 'anime'].includes(category) ? checkSeriesGaps(canonicalTitle, category) : [];

  return {
    title: canonicalTitle,
    category,
    year: rep.year || null,
    tmdb_id: rep.tmdb_id || null,
    poster_url: rep.poster_url || null,
    overview: rep.overview || null,
    rating: rep.rating || null,
    genres: rep.genres || null,
    age_rating: rep.age_rating || null,
    status: rep.status || null,
    runtime: rep.runtime || null,
    episode_count: rep.episode_count ?? null,
    announcement,
    reportCount,
    gaps,
    files,
  };
};

export const updateTitleMetadata = (
  oldTitle: string,
  oldCategory: string,
  updates: {
    title?: string;
    category?: string;
    year?: number | null;
    tmdb_id?: number | null;
    poster_url?: string | null;
    overview?: string | null;
    rating?: string | null;
    genres?: string | null;
    age_rating?: string | null;
    status?: string | null;
    runtime?: string | null;
    episode_count?: number | null;
  }
) => {
  const nextTitle = (updates.title !== undefined ? updates.title : oldTitle).trim() || oldTitle;
  const nextCategory = (updates.category !== undefined ? updates.category : oldCategory).trim() || oldCategory;

  const tx = db.transaction(() => {
    const sets: string[] = [];
    const params: any[] = [];

    if (updates.title !== undefined) { sets.push('title = ?'); params.push(nextTitle); }
    if (updates.category !== undefined) { sets.push('category = ?'); params.push(nextCategory); }
    if (updates.year !== undefined) { sets.push('year = ?'); params.push(updates.year); }
    if (updates.tmdb_id !== undefined) { sets.push('tmdb_id = ?'); params.push(updates.tmdb_id); }
    if (updates.poster_url !== undefined) { sets.push('poster_url = ?'); params.push(updates.poster_url); }
    if (updates.overview !== undefined) { sets.push('overview = ?'); params.push(updates.overview); }
    if (updates.rating !== undefined) { sets.push('rating = ?'); params.push(updates.rating); }
    if (updates.genres !== undefined) { sets.push('genres = ?'); params.push(updates.genres); }
    if (updates.age_rating !== undefined) { sets.push('age_rating = ?'); params.push(updates.age_rating); }
    if (updates.status !== undefined) { sets.push('status = ?'); params.push(updates.status); }
    if (updates.runtime !== undefined) { sets.push('runtime = ?'); params.push(updates.runtime); }
    if (updates.episode_count !== undefined) { sets.push('episode_count = ?'); params.push(updates.episode_count); }

    let changes = 0;
    if (sets.length > 0) {
      const res = db.prepare(`
        UPDATE files SET ${sets.join(', ')}
        WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?
      `).run(...params, oldTitle, oldCategory);
      changes = res.changes;
    }

    if (nextTitle.toLowerCase() !== oldTitle.trim().toLowerCase() || nextCategory !== oldCategory) {
      db.prepare('UPDATE OR IGNORE announcements SET title = ?, category = ? WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?')
        .run(nextTitle, nextCategory, oldTitle, oldCategory);
      db.prepare('UPDATE OR IGNORE favorites SET title = ?, category = ? WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?')
        .run(nextTitle, nextCategory, oldTitle, oldCategory);
      db.prepare('UPDATE OR IGNORE likes SET title = ?, category = ? WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?')
        .run(nextTitle, nextCategory, oldTitle, oldCategory);
      db.prepare('UPDATE OR IGNORE reports SET title = ?, category = ? WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?')
        .run(nextTitle, nextCategory, oldTitle, oldCategory);
      db.prepare('UPDATE OR IGNORE media_refs SET title = ?, category = ? WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?')
        .run(nextTitle, nextCategory, oldTitle, oldCategory);
    }

    return changes;
  });

  return { changes: tx(), title: nextTitle, category: nextCategory };
};

export const updateFileRow = (
  id: number,
  updates: {
    title?: string;
    category?: string;
    year?: number | null;
    quality?: string | null;
    audio_type?: string | null;
    season?: number | null;
    episode?: number | null;
    part_number?: number | null;
    part_total?: number | null;
    file_name?: string | null;
  }
) => {
  const existing = getFileById(id);
  if (!existing) return null;

  const sets: string[] = [];
  const params: any[] = [];

  if (updates.title !== undefined) { sets.push('title = ?'); params.push(updates.title.trim() || existing.title); }
  if (updates.category !== undefined) { sets.push('category = ?'); params.push(updates.category); }
  if (updates.year !== undefined) { sets.push('year = ?'); params.push(updates.year); }
  if (updates.quality !== undefined) { sets.push('quality = ?'); params.push(updates.quality); }
  if (updates.audio_type !== undefined) { sets.push('audio_type = ?'); params.push(updates.audio_type || null); }
  if (updates.season !== undefined) { sets.push('season = ?'); params.push(updates.season); }
  if (updates.episode !== undefined) { sets.push('episode = ?'); params.push(updates.episode); }
  if (updates.part_number !== undefined) { sets.push('part_number = ?'); params.push(updates.part_number); }
  if (updates.part_total !== undefined) { sets.push('part_total = ?'); params.push(updates.part_total); }
  if (updates.file_name !== undefined) { sets.push('file_name = ?'); params.push(updates.file_name); }

  if (sets.length === 0) return existing;

  db.prepare(`UPDATE files SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  return getFileById(id);
};

export const getBrokenFilesList = (limit = 100) => {
  const rows = db.prepare('SELECT * FROM files ORDER BY added_at DESC, id DESC').all() as any[];
  const broken = rows.filter(f => {
    const hasBotId = isValidBotFileId(f.file_id);
    const hasChannelCoords = Boolean(f.channel_id && f.message_id);
    return !hasBotId || !hasChannelCoords;
  });
  return {
    total: broken.length,
    emptyFileCount: broken.filter(f => !f.file_id || f.file_id === '').length,
    files: broken.slice(0, limit).map(f => ({
      ...f,
      hasValidBotId: isValidBotFileId(f.file_id),
      hasChannelCoords: Boolean(f.channel_id && f.message_id),
    })),
  };
};

export const getAllSeriesGaps = () => {
  const shows = db.prepare(`
    SELECT title, category, MAX(year) as year, MAX(poster_url) as poster_url, COUNT(*) as file_count
    FROM files
    WHERE category IN ('series', 'anime') AND file_id IS NOT NULL AND file_id != ''
    GROUP BY LOWER(TRIM(title)), category
    ORDER BY MAX(added_at) DESC
  `).all() as any[];

  const results: any[] = [];
  for (const show of shows) {
    const gaps = checkSeriesGaps(show.title, show.category);
    if (gaps.length > 0) {
      results.push({
        title: show.title,
        category: show.category,
        year: show.year || null,
        poster_url: show.poster_url || null,
        fileCount: show.file_count,
        seasonsWithGaps: gaps,
      });
    }
  }
  return results;
};

export const getAdminRequests = (limit = 100) => {
  try {
    return db.prepare(`
      SELECT r.id, r.user_id, r.query, r.requested_at, u.username, u.first_name
      FROM requests r
      LEFT JOIN users u ON r.user_id = u.id
      ORDER BY r.requested_at DESC, r.id DESC
      LIMIT ?
    `).all(limit) as any[];
  } catch {
    return [];
  }
};

export const deleteRequestById = (id: number) => {
  return db.prepare('DELETE FROM requests WHERE id = ?').run(id);
};

export const clearAllRequests = () => {
  return db.prepare('DELETE FROM requests').run();
};

export const deleteFilesByIds = (ids: number[]) => {
  const cleanIds = Array.from(new Set(ids.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)));
  if (cleanIds.length === 0) return { changes: 0, affectedFiles: [], emptyTitles: [] as { title: string; category: string }[] };

  const tx = db.transaction(() => {
    const placeholders = cleanIds.map(() => '?').join(',');
    const affectedFiles = db.prepare(`SELECT * FROM files WHERE id IN (${placeholders})`).all(...cleanIds) as any[];
    if (affectedFiles.length === 0) {
      return { changes: 0, affectedFiles: [], emptyTitles: [] as { title: string; category: string }[] };
    }

    const res = db.prepare(`DELETE FROM files WHERE id IN (${placeholders})`).run(...cleanIds);

    const seenTitles = new Map<string, { title: string; category: string }>();
    for (const f of affectedFiles) {
      const k = `${f.category}:${String(f.title || '').trim().toLowerCase()}`;
      if (!seenTitles.has(k)) {
        seenTitles.set(k, { title: f.title, category: f.category });
      }
    }

    const emptyTitles: { title: string; category: string }[] = [];
    for (const entry of seenTitles.values()) {
      const rem = db
        .prepare("SELECT COUNT(*) as count FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ? AND file_id IS NOT NULL AND file_id != ''")
        .get(entry.title, entry.category) as { count: number } | undefined;
      if (!rem || rem.count === 0) {
        deleteMediaByTitle(entry.title, entry.category);
        emptyTitles.push(entry);
      }
    }

    return { changes: res.changes, affectedFiles, emptyTitles };
  });

  return tx();
};

export const updateFilesBulk = (
  ids: number[],
  patch: {
    quality?: string | null;
    audio_type?: string | null;
    season?: number | null;
  }
) => {
  const cleanIds = Array.from(new Set(ids.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)));
  if (cleanIds.length === 0) return { changes: 0 };

  const sets: string[] = [];
  const params: any[] = [];
  if (patch.quality !== undefined) {
    sets.push('quality = ?');
    params.push(patch.quality || 'Unknown');
  }
  if (patch.audio_type !== undefined) {
    sets.push('audio_type = ?');
    params.push(patch.audio_type || null);
  }
  if (patch.season !== undefined) {
    sets.push('season = ?');
    params.push(patch.season);
  }
  if (sets.length === 0) return { changes: 0 };

  const placeholders = cleanIds.map(() => '?').join(',');
  const res = db.prepare(`UPDATE files SET ${sets.join(', ')} WHERE id IN (${placeholders})`).run(...params, ...cleanIds);
  return { changes: res.changes };
};

export const getDuplicateGroups = () => {
  const rows = db
    .prepare("SELECT * FROM files WHERE file_id IS NOT NULL AND file_id != '' ORDER BY id DESC")
    .all() as any[];

  const map = new Map<string, any[]>();
  for (const f of rows) {
    const normTitle = String(f.title || '').trim().toLowerCase();
    const seasonKey = f.season ?? -1;
    const episodeKey = f.episode ?? -1;
    const qualKey = String(f.quality || 'Unknown').trim().toUpperCase();
    const audioKey = getEffectiveAudioType(f) || 'STANDARD';
    const partKey = getEffectivePartNumber(f) ?? -1;
    const key = `${f.category}::${normTitle}::${seasonKey}::${episodeKey}::${qualKey}::${audioKey}::${partKey}`;
    const bucket = map.get(key);
    if (bucket) bucket.push(f);
    else map.set(key, [f]);
  }

  const scoreFile = (f: any) => {
    let score = 0;
    if (isValidBotFileId(f.file_id)) score += 10000;
    if (f.channel_id && f.message_id) score += 2000;
    if (Number(f.file_size || 0) > 0) score += Math.min(500, Number(f.file_size || 0) / (10 * 1024 * 1024));
    return score;
  };

  const groups: any[] = [];
  let redundantFileCount = 0;
  let totalWastedBytes = 0;

  for (const [key, list] of map.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      const diff = scoreFile(b) - scoreFile(a);
      if (Math.abs(diff) > 0.01) return diff;
      return b.id - a.id;
    });
    const keeper = sorted[0];
    const extras = sorted.slice(1);
    redundantFileCount += extras.length;
    totalWastedBytes += extras.reduce((acc, x) => acc + Number(x.file_size || 0), 0);

    groups.push({
      key,
      title: keeper.title,
      category: keeper.category,
      year: keeper.year || null,
      poster_url: keeper.poster_url || null,
      season: keeper.season ?? null,
      episode: keeper.episode ?? null,
      quality: keeper.quality || 'Standard',
      audioType: getEffectiveAudioType(keeper) || null,
      partNumber: getEffectivePartNumber(keeper),
      recommendedKeepId: keeper.id,
      files: sorted.map(item => ({
        ...item,
        hasValidBotId: isValidBotFileId(item.file_id),
        hasChannelCoords: Boolean(item.channel_id && item.message_id),
        isRecommendedKeep: item.id === keeper.id,
      })),
    });
  }

  groups.sort((a, b) => b.files.length - a.files.length || a.title.localeCompare(b.title));

  return {
    groupCount: groups.length,
    redundantFileCount,
    totalWastedBytes,
    groups,
  };
};

export const getAdminUsers = (limit = 1000) => {
  try {
    return db
      .prepare(`
        SELECT
          u.id,
          u.username,
          u.first_name,
          u.joined_at,
          COALESCE(u.is_banned, 0) as is_banned,
          COALESCE(u.request_count, 0) as request_count,
          (SELECT COUNT(*) FROM deliveries d WHERE d.user_id = u.id) as delivery_count,
          (SELECT COUNT(*) FROM requests r WHERE r.user_id = u.id) as logged_request_count
        FROM users u
        ORDER BY u.joined_at DESC, u.id DESC
        LIMIT ?
      `)
      .all(limit) as any[];
  } catch {
    return [];
  }
};

export const setUserBanned = (userId: number, banned: boolean) => {
  return db.prepare('UPDATE users SET is_banned = ? WHERE id = ?').run(banned ? 1 : 0, userId);
};

export const getActiveBroadcastUserIds = () => {
  const rows = db.prepare('SELECT id FROM users WHERE COALESCE(is_banned, 0) = 0').all() as { id: number }[];
  return rows.map(r => r.id);
};

export const getAllReportsDetailed = () => {
  try {
    const rows = db
      .prepare(`
        SELECT
          r.title,
          r.category,
          COUNT(*) as report_count,
          MAX(r.reported_at) as last_reported_at,
          (SELECT f.poster_url FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(r.title)) AND f.category = r.category LIMIT 1) as poster_url,
          (SELECT f.year FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(r.title)) AND f.category = r.category LIMIT 1) as year,
          (SELECT COUNT(*) FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(r.title)) AND f.category = r.category AND f.file_id IS NOT NULL AND f.file_id != '') as file_count,
          (SELECT a.msg_id FROM announcements a WHERE LOWER(TRIM(a.title)) = LOWER(TRIM(r.title)) AND a.category = r.category LIMIT 1) as announcement_msg_id
        FROM reports r
        GROUP BY LOWER(TRIM(r.title)), r.category
        ORDER BY report_count DESC, last_reported_at DESC
      `)
      .all() as any[];
    return rows;
  } catch {
    return [];
  }
};

export const clearReportsForTitle = (title: string, category: string) => {
  return db.prepare('DELETE FROM reports WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
};

export const clearAllReports = () => {
  return db.prepare('DELETE FROM reports').run();
};

export const getAdminAnnouncementsDetailed = () => {
  try {
    const rows = db
      .prepare(`
        SELECT
          a.id,
          a.title,
          a.category,
          a.msg_id,
          a.main_msg_id,
          a.channel,
          a.created_at,
          (SELECT f.poster_url FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(a.title)) AND f.category = a.category LIMIT 1) as poster_url,
          (SELECT f.year FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(a.title)) AND f.category = a.category LIMIT 1) as year,
          (SELECT f.tmdb_id FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(a.title)) AND f.category = a.category LIMIT 1) as tmdb_id,
          (SELECT COUNT(*) FROM files f WHERE LOWER(TRIM(f.title)) = LOWER(TRIM(a.title)) AND f.category = a.category AND f.file_id IS NOT NULL AND f.file_id != '') as file_count
        FROM announcements a
        ORDER BY a.created_at DESC, a.id DESC
      `)
      .all() as any[];
    return rows;
  } catch {
    return [];
  }
};

export const deleteAnnouncementRecord = (title: string, category: string) => {
  return db.prepare('DELETE FROM announcements WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?').run(title, category);
};

export default db;
