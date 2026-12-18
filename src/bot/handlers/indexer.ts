import { bot, getAdminId } from '../client';
import { parseFilename, isDualOrMoreAudio, AudioType } from '../file_parser';
import { searchTMDB } from '../tmdb';
import * as db from '../database';
import { pino } from 'pino';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

import { queueRenameJob, RENAMED_CHANNELS, hasRelatedRenameJob, hasQueuedDualOrMoreJob, titlesMatchForQueue } from '../renamer';

const STORAGE_CHANNELS: Record<string, string> = {
  movies: process.env.STORAGE_MOVIES || '',
  series: process.env.STORAGE_SERIES || '',
  anime: process.env.STORAGE_ANIME || '',
  games: process.env.STORAGE_GAMES || '',
  music: process.env.STORAGE_MUSIC || '',
};

const queue: any[] = [];
let processing = false;
let activeIndexingItem: { category: string; title: string; messageId?: number } | null = null;

function extractQueueItemMeta(item: { ctx: any; category: string }) {
  const msg = item?.ctx?.channelPost || item?.ctx?.message;
  const media = msg?.document || msg?.video || msg?.audio;
  const fileName = media?.file_name || msg?.caption || '';
  const parsed = fileName ? parseFilename(fileName) : { title: '' };
  return {
    category: item.category,
    title: parsed.title || '',
    messageId: msg?.message_id as number | undefined,
  };
}

async function processQueue() {
  if (processing || queue.length === 0) return;
  processing = true;

  while (queue.length > 0) {
    const item = queue.shift();
    const { ctx, category } = item;
    const itemMeta = extractQueueItemMeta(item);
    activeIndexingItem = itemMeta;
    let requeued = false;

    try {
      await handleIndexing(ctx, category);
      // Wait at least 1 second between processing files to respect Telegram limits
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error: any) {
      const code = error?.response?.error_code ?? error?.code ?? error?.response?.status;
      if (code === 429) {
        const retryAfter = (error?.response?.parameters?.retry_after || error?.parameters?.retry_after || 5) * 1000;
        logger.warn(`Rate limited. Waiting ${retryAfter}ms...`);
        await new Promise(resolve => setTimeout(resolve, retryAfter));
        // Put it back at the start of the queue
        queue.unshift({ ctx, category });
        requeued = true;
      } else {
        logger.error(`Processing error: ${error}`);
      }
    } finally {
      activeIndexingItem = null;
      if (!requeued) {
        await recheckCategoryBatches(category).catch(() => {});
      }
    }
  }

  processing = false;
}

async function handleIndexing(ctx: any, category: string, isScan = false) {
  logger.info(`Processing ${category} storage... ${isScan ? '(Deep Scan)' : ''}`);

  const msg = ctx.channelPost || ctx.message;
  if (!msg) return;

  const media = msg.document || msg.video || msg.audio;
  if (!media) return;

  const fileName = media.file_name || msg.caption || `${category}_file`;
  const fileSize = media.file_size || 0;
  const fileId = media.file_id;

  const parsed = parseFilename(fileName);
  const channelId = msg.chat?.id?.toString() || '';
  const messageId = msg.message_id || null;

  // Check if already indexed (by file_id, channel_id+message_id, or title/quality/audio_type/season/episode)
  const existingById = db.db.prepare('SELECT * FROM files WHERE file_id = ?').get(fileId) as any;
  if (existingById) {
    if (!isScan) logger.info(`Duplicate skipped: ${parsed.title} (ID: ${fileId})`);
    return;
  }

  const candidateMatches = db.db.prepare(`
    SELECT * FROM files
    WHERE (channel_id = ? AND message_id = ? AND message_id IS NOT NULL)
       OR (LOWER(title) = LOWER(?) AND UPPER(COALESCE(quality, 'Unknown')) = UPPER(?) AND season IS ? AND episode IS ?)
  `).all(channelId, messageId, parsed.title, parsed.quality, parsed.season, parsed.episode) as any[];

  const existingMatch = candidateMatches.find(row =>
    (channelId && messageId && row.channel_id === channelId && row.message_id === messageId) ||
    (db.getEffectiveAudioType(row) === parsed.audioType && (db.getEffectivePartNumber(row) ?? null) === (parsed.partNumber ?? null))
  );

  if (existingMatch) {
    if (!db.isValidBotFileId(existingMatch.file_id) && db.isValidBotFileId(fileId)) {
      db.upgradeFileWithBotId(existingMatch, fileId, channelId, messageId);
      logger.info(`🔄 Upgraded file_id to Bot API ID for "${existingMatch.title}"`);
    } else if (!isScan) {
      logger.info(`Duplicate skipped: ${parsed.title} [${parsed.audioType || parsed.quality}${parsed.partNumber ? ` Part ${parsed.partNumber}` : ''}] (ID: ${fileId})`);
    }
    return;
  }

  const meta = await searchTMDB(parsed.title, parsed.year, category);
  const resolvedTitle = meta.title || parsed.title;

  // Check again with TMDB-normalized title + audio_type + part_number
  const metaMatches = db.db.prepare(`
    SELECT * FROM files
    WHERE category = ? AND LOWER(title) = LOWER(?) AND UPPER(COALESCE(quality, 'Unknown')) = UPPER(?) AND season IS ? AND episode IS ?
  `).all(category, resolvedTitle, parsed.quality, parsed.season, parsed.episode) as any[];

  const existingMetaMatch = metaMatches.find(row =>
    db.getEffectiveAudioType(row) === parsed.audioType &&
    (db.getEffectivePartNumber(row) ?? null) === (parsed.partNumber ?? null)
  );

  if (existingMetaMatch) {
    if (!db.isValidBotFileId(existingMetaMatch.file_id) && db.isValidBotFileId(fileId)) {
      db.upgradeFileWithBotId(existingMetaMatch, fileId, channelId, messageId);
      logger.info(`🔄 Upgraded TMDB-matched file_id to Bot API ID for "${existingMetaMatch.title}"`);
    } else if (!isScan) {
      logger.info(`Duplicate skipped: ${resolvedTitle} [${parsed.audioType || parsed.quality}${parsed.partNumber ? ` Part ${parsed.partNumber}` : ''}] (ID: ${fileId})`);
    }
    return;
  }

  // If Dual/Multi already exists at >= resolution, discard incoming Sub/Dub (keep if Sub/Dub has better resolution)
  if ((parsed.audioType === 'SUB' || parsed.audioType === 'DUB') && !isScan) {
    const { covered, bestFile } = db.hasDualOrMoreCoverage({
      title: resolvedTitle,
      category,
      quality: parsed.quality,
      season: parsed.season,
      episode: parsed.episode,
    });
    if (covered) {
      logger.info(`⏭️ Discarding ${parsed.audioType} "${fileName}" — Dual/Multi (${bestFile?.quality || 'same/higher res'}) already covers it.`);
      if (channelId && messageId) {
        await bot.telegram.deleteMessage(channelId, messageId).catch(() => {});
      }
      return;
    }
  }

  const fileData = {
    title: resolvedTitle,
    year: meta.year || parsed.year,
    category,
    quality: parsed.quality,
    season: parsed.season,
    episode: parsed.episode,
    file_id: fileId,
    file_name: fileName,
    file_size: fileSize,
    tags: parsed.tags,
    tmdb_id: meta.tmdb_id,
    poster_url: meta.poster_url,
    overview: meta.overview,
    rating: meta.rating,
    genres: meta.genres,
    channel_id: channelId,
    message_id: messageId,
    audio_type: parsed.audioType || null,
    age_rating: meta.age_rating || null,
    status: meta.status || null,
    runtime: meta.runtime || null,
    episode_count: meta.episode_count ?? null,
    part_number: parsed.partNumber ?? null,
    part_total: parsed.partTotal ?? null,
  };

  const insertRes = db.addFile(fileData);
  const rowId = Number(insertRes.lastInsertRowid);
  logger.info(`Indexed: ${fileData.title} S${fileData.season}E${fileData.episode} [${parsed.audioType || 'STD'} | ${parsed.quality}${parsed.partNumber ? ` | Part ${parsed.partNumber}` : ''}]`);

  let supersededFiles: any[] = [];
  if (isDualOrMoreAudio(parsed.audioType)) {
    supersededFiles = db.discardSupersededSubDub({
      title: fileData.title,
      category: fileData.category,
      quality: fileData.quality,
      season: fileData.season,
      episode: fileData.episode,
    });
    for (const oldRow of supersededFiles) {
      if (oldRow.channel_id && oldRow.message_id) {
        await bot.telegram.deleteMessage(oldRow.channel_id, oldRow.message_id).catch(() => {});
      }
    }
    if (supersededFiles.length > 0) {
      logger.info(`🧹 Replaced ${supersededFiles.length} superseded Sub/Dub file(s) with ${parsed.audioType} for "${fileData.title}".`);
    }
  }

  await dispatchAnnouncement({
    ...fileData,
    insertedFileIds: [fileId],
    insertedRowIds: rowId > 0 ? [rowId] : [],
    supersededCount: supersededFiles.length,
  });
}

// Logic for smart batching & queue-aware announcements:
// 1. Movies, Series, and Anime hold announcement if a similar file is active/queued in either the rename pipeline or the renamed-channel indexing queue.
// 2. Once no matching files remain in any queue, the announcement fires immediately.
interface MediaBatchEntry {
  category: string;
  title: string;
  tmdb_id?: number | null;
  files: any[];
  highestFile: any;
  safetyTimer?: NodeJS.Timeout;
}

const _mediaBatches = new Map<string, MediaBatchEntry>();

function getBatchKey(category: string, title: string, tmdbId?: number | null): string {
  if (tmdbId) {
    return `tmdb:${tmdbId}:${category.toLowerCase()}`;
  }
  return `${category.toLowerCase()}:${title.trim().toLowerCase()}`;
}

function findMatchingBatchKey(category: string, title: string, tmdbId?: number | null): string | null {
  const exactKey = getBatchKey(category, title, tmdbId);
  if (_mediaBatches.has(exactKey)) return exactKey;

  for (const [k, b] of _mediaBatches.entries()) {
    if (b.category !== category) continue;
    if (tmdbId && b.tmdb_id && b.tmdb_id === tmdbId) return k;
    if (titlesMatchForQueue(b.title, title)) return k;
  }
  return null;
}

export function hasRelatedIndexingJob(
  category: string,
  title: string,
  excludeMessageId?: number | null
): boolean {
  if (!['movies', 'series', 'anime'].includes(category)) return false;

  if (activeIndexingItem && activeIndexingItem.category === category) {
    if (!excludeMessageId || activeIndexingItem.messageId !== excludeMessageId) {
      if (titlesMatchForQueue(activeIndexingItem.title, title)) {
        return true;
      }
    }
  }

  return queue.some(item => {
    if (item.category !== category) return false;
    const meta = extractQueueItemMeta(item);
    if (excludeMessageId && meta.messageId === excludeMessageId) return false;
    return titlesMatchForQueue(meta.title, title);
  });
}

export function hasRelatedWorkInQueue(
  category: string,
  title: string,
  tmdbId?: number | null,
  excludeRenameJobId?: string,
  excludeIndexMsgId?: number | null
): boolean {
  if (!['movies', 'series', 'anime'].includes(category)) return false;
  return (
    hasRelatedRenameJob(category, title, tmdbId, excludeRenameJobId) ||
    hasRelatedIndexingJob(category, title, excludeIndexMsgId)
  );
}

function mergeFileIntoBatch(batch: MediaBatchEntry, fileData: any) {
  const existingIdx = batch.files.findIndex(f => f.file_id === fileData.file_id);
  if (existingIdx === -1) {
    batch.files.push(fileData);
  } else {
    const prev = batch.files[existingIdx];
    const mergedRowIds = Array.from(new Set([
      ...(Array.isArray(prev.insertedRowIds) ? prev.insertedRowIds : []),
      ...(Array.isArray(fileData.insertedRowIds) ? fileData.insertedRowIds : []),
    ]));
    const mergedFileIds = Array.from(new Set([
      ...(Array.isArray(prev.insertedFileIds) ? prev.insertedFileIds : []),
      ...(Array.isArray(fileData.insertedFileIds) ? fileData.insertedFileIds : []),
    ]));
    batch.files[existingIdx] = { ...prev, ...fileData, insertedRowIds: mergedRowIds, insertedFileIds: mergedFileIds };
  }

  const currentMax = batch.highestFile;
  const isNewHigher = (fileData.season > (currentMax.season || 0)) ||
                     (fileData.season === currentMax.season && (fileData.episode || 0) > (currentMax.episode || 0));
  if (isNewHigher) {
    batch.highestFile = fileData;
  }
}

async function dispatchAnnouncement(fileData: any, fromJobId?: string) {
  if (['movies', 'series', 'anime'].includes(fileData.category)) {
    await handleMediaBatchAnnouncement(fileData, fromJobId);
    return;
  }

  // Other categories (e.g. games) announce directly
  const { announce } = await import('./announcer');
  await announce(fileData);
}

async function handleMediaBatchAnnouncement(fileData: any, fromJobId?: string) {
  const existingKey = findMatchingBatchKey(fileData.category, fileData.title, fileData.tmdb_id);
  const key = existingKey || getBatchKey(fileData.category, fileData.title, fileData.tmdb_id);

  let batch = _mediaBatches.get(key);
  if (!batch) {
    batch = {
      category: fileData.category,
      title: fileData.title,
      tmdb_id: fileData.tmdb_id,
      files: [],
      highestFile: fileData,
    };
    _mediaBatches.set(key, batch);
  }

  mergeFileIntoBatch(batch, fileData);

  const excludeIndexMsgId = fromJobId ? undefined : fileData.message_id;
  const hasRelated = hasRelatedWorkInQueue(
    fileData.category,
    fileData.title,
    fileData.tmdb_id,
    fromJobId,
    excludeIndexMsgId
  );

  if (hasRelated) {
    logger.info(`⏳ Similar file(s) in queue or actively processing for "${fileData.title}" (${fileData.category}). Holding announcement...`);
    if (batch.safetyTimer) clearTimeout(batch.safetyTimer);
    batch.safetyTimer = setTimeout(() => {
      logger.warn(`⚠️ Safety timeout reached for batch "${fileData.title}". Flushing announcement.`);
      flushMediaBatch(key, true);
    }, 10 * 60 * 1000);
    return;
  }

  // No related jobs in rename or indexing queues:
  if (batch.safetyTimer) clearTimeout(batch.safetyTimer);

  if (fromJobId || fileData.category === 'movies') {
    logger.info(`✨ No related files queued for "${fileData.title}". Announcing immediately!`);
    await flushMediaBatch(key);
  } else {
    // Direct series/anime channel post: short 3s window to group simultaneous uploads if any
    batch.safetyTimer = setTimeout(() => {
      flushMediaBatch(key);
    }, 3000);
  }
}

export async function deferAnnouncementToBatch(fileData: any) {
  const existingKey = findMatchingBatchKey(fileData.category, fileData.title, fileData.tmdb_id);
  const key = existingKey || getBatchKey(fileData.category, fileData.title, fileData.tmdb_id);

  let batch = _mediaBatches.get(key);
  if (!batch) {
    batch = {
      category: fileData.category,
      title: fileData.title,
      tmdb_id: fileData.tmdb_id,
      files: [],
      highestFile: fileData,
    };
    _mediaBatches.set(key, batch);
  }

  mergeFileIntoBatch(batch, fileData);

  if (hasRelatedWorkInQueue(fileData.category, fileData.title, fileData.tmdb_id)) {
    if (batch.safetyTimer) clearTimeout(batch.safetyTimer);
    batch.safetyTimer = setTimeout(() => {
      logger.warn(`⚠️ Safety timeout reached for deferred batch "${fileData.title}". Flushing announcement.`);
      flushMediaBatch(key, true);
    }, 10 * 60 * 1000);
    return;
  }

  // Queue cleared between check and defer -> flush immediately bypassing loop check
  await flushMediaBatch(key, true);
}

export async function flushMediaBatch(key: string, bypassQueueCheck = false) {
  const batch = _mediaBatches.get(key);
  if (!batch) return;
  if (batch.safetyTimer) clearTimeout(batch.safetyTimer);
  _mediaBatches.delete(key);

  const { files, highestFile } = batch;
  if (!files || files.length === 0) return;

  const insertedFileIds = Array.from(new Set(
    files.flatMap(f => Array.isArray(f.insertedFileIds) && f.insertedFileIds.length > 0 ? f.insertedFileIds : (f.file_id ? [f.file_id] : []))
  ));
  const insertedRowIds = Array.from(new Set(
    files.flatMap(f => Array.isArray(f.insertedRowIds) ? f.insertedRowIds : [])
  ));
  const batchAudioTypes = Array.from(new Set(
    files.map(f => f.audio_type).filter(Boolean)
  )) as AudioType[];
  const batchQualities = Array.from(new Set(
    files.map(f => f.quality).filter(q => q && q !== 'Unknown')
  )) as string[];
  const supersededCount = files.reduce((sum, f) => sum + (Number(f.supersededCount) || 0), 0);

  let payload: any;

  if (highestFile.category === 'movies') {
    logger.info(`🎬 Flushing movie announcement for "${highestFile.title}" (${files.length} file(s))`);
    const splitParts = files.filter(f => f.part_number != null);
    const totalSplitSize = splitParts.length > 1
      ? splitParts.reduce((sum, f) => sum + (Number(f.file_size) || 0), 0)
      : undefined;
    payload = {
      ...highestFile,
      file_size: totalSplitSize || highestFile.file_size,
      splitPartCount: splitParts.length > 1 ? splitParts.length : undefined,
      insertedFileIds,
      insertedRowIds,
      batchAudioTypes,
      batchQualities,
      supersededCount,
      _bypassQueueCheck: bypassQueueCheck,
    };
  } else {
    // Deduplicate by (season, episode) so multiple qualities/tracks of the same episode count as 1 episode
    const uniqueEpisodeKeys = new Set(
      files.map(f =>
        (f.season !== null && f.season !== undefined && f.episode !== null && f.episode !== undefined)
          ? `S${f.season}E${f.episode}`
          : `id:${f.file_id}`
      )
    );
    const count = uniqueEpisodeKeys.size;
    logger.info(`📢 Flushing announcement for "${highestFile.title}" (${count} unique episode(s), ${files.length} file(s))`);

    let summary = '';
    const seasons = Array.from(new Set(files.map(f => f.season).filter(s => s !== null && s !== undefined)));
    if (seasons.length === 1) {
      summary = count === 1 && highestFile.episode !== null && highestFile.episode !== undefined
        ? `Season ${seasons[0]} • Ep ${highestFile.episode}`
        : `Season ${seasons[0]} — ${count} episode(s)`;
    } else if (seasons.length > 1) {
      summary = `Seasons ${Math.min(...seasons)}–${Math.max(...seasons)} — ${count} episode(s)`;
    } else {
      summary = `${count} file(s)`;
    }

    payload = {
      ...highestFile,
      batchCount: count,
      summary,
      insertedFileIds,
      insertedRowIds,
      batchAudioTypes,
      batchQualities,
      supersededCount,
      _bypassQueueCheck: bypassQueueCheck,
    };
  }

  const { announce } = await import('./announcer');
  await announce(payload);
}

async function recheckCategoryBatches(category: string) {
  if (!['movies', 'series', 'anime'].includes(category)) return;
  for (const [key, batch] of Array.from(_mediaBatches.entries())) {
    if (batch.category !== category) continue;
    const hasRelated = hasRelatedWorkInQueue(category, batch.title, batch.tmdb_id);
    if (!hasRelated) {
      logger.info(`🎯 Indexing queue cleared for "${batch.title}". Announcing immediately!`);
      await flushMediaBatch(key);
    }
  }
}

async function recheckPendingBatch(category: string, title: string, tmdbId?: number | null) {
  if (!['movies', 'series', 'anime'].includes(category)) return;
  const targetKey = findMatchingBatchKey(category, title, tmdbId);
  if (!targetKey) return;

  const batch = _mediaBatches.get(targetKey)!;
  const hasRelated = hasRelatedWorkInQueue(category, batch.title, batch.tmdb_id);
  if (!hasRelated) {
    logger.info(`🎯 All queued tasks completed for "${batch.title}". Announcing immediately!`);
    await flushMediaBatch(targetKey);
  }
}

export async function notifyRenameJobFinished(category: string, title: string, tmdbId?: number | null) {
  await recheckPendingBatch(category, title, tmdbId);
}

export async function scanChannel(ctx: any, category: string, limitCount = 100) {
  const channelId = STORAGE_CHANNELS[category];
  if (!channelId) {
    return ctx.reply(`❌ Storage channel for <b>${category}</b> not found in config.`, { parse_mode: 'HTML' });
  }

  const statusMsg = await ctx.reply(`🔍 <b>Scanning ${category}...</b>\n\nStarting historical deep scan of the storage channel. This might take a while...`, { parse_mode: 'HTML' });

  try {
    // 1. Find Max ID
    const sample = await ctx.telegram.sendMessage(channelId, "Index Sync Running...");
    const maxId = sample.message_id;
    await ctx.telegram.deleteMessage(channelId, maxId);

    const startId = Math.max(1, maxId - limitCount);
    let found = 0;
    let errors = 0;

    const me = await ctx.telegram.getMe();

    for (let id = maxId; id >= startId; id--) {
      try {
        // We use forwardMessage because bots can't read channel history directly.
        // Forwarding to themselves reveals the message object.
        const fwd = await ctx.telegram.forwardMessage(me.id, channelId, id);
        
        if (fwd.document || fwd.video || fwd.audio) {
          await handleIndexing({ ...ctx, message: fwd, channelPost: null }, category, true);
          found++;
        }
        
        await ctx.telegram.deleteMessage(me.id, fwd.message_id).catch(() => {});
        
        if (found % 10 === 0 && found > 0) {
          await ctx.telegram.editMessageText(
            ctx.chat.id, 
            statusMsg.message_id, 
            undefined, 
            `🔍 <b>Scanning ${category}...</b>\n\nFound <b>${found}</b> new items so far.\nScanning ID: <code>${id}</code>`, 
            { parse_mode: 'HTML' }
          ).catch(() => {});
        }

        // Delay to avoid flood
        await new Promise(r => setTimeout(r, 300));
      } catch (err: any) {
        // Message might not exist or be deleted
        errors++;
      }
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id, 
      statusMsg.message_id, 
      undefined, 
      `✅ <b>Scan Complete: ${category}</b>\n\nRecovered <b>${found}</b> forgotten files.\nAny new items have been queued for announcement.`, 
      { parse_mode: 'HTML' }
    );
  } catch (err) {
    logger.error(`Scan error: ${err}`);
    ctx.reply(`❌ Scan failed: ${err}`);
  }
}

export async function handleUploadedRenamedMedia(
  uploadedMessage: any, 
  category: string, 
  renamedFileName: string, 
  destinationChannel?: string,
  explicitFileSize?: number,
  explicitMeta?: any,
  fromRenameJobId?: string,
  explicitBotFileId?: string
) {
  try {
    const parsed = parseFilename(renamedFileName);
    const meta = explicitMeta || await searchTMDB(parsed.title, parsed.year, category);
    const resolvedTitle = meta.title || parsed.title;

    // Protect Dual/Multi coverage unless incoming Sub/Dub has strictly higher resolution
    if (parsed.audioType === 'SUB' || parsed.audioType === 'DUB') {
      const { covered, bestFile } = db.hasDualOrMoreCoverage({
        title: resolvedTitle,
        category,
        quality: parsed.quality,
        season: parsed.season,
        episode: parsed.episode,
      });
      if (covered) {
        logger.info(`⏭️ Skipping uploaded ${parsed.audioType} "${renamedFileName}" — Dual/Multi (${bestFile?.quality || 'same/higher'}) already exists.`);
        const msgId = uploadedMessage.id || uploadedMessage.message_id || null;
        if (destinationChannel && msgId) {
          await bot.telegram.deleteMessage(destinationChannel, msgId).catch(() => {});
        }
        return;
      }
    }

    const channelId = destinationChannel ? destinationChannel.toString() : '';
    const messageId = uploadedMessage.id ||
                      uploadedMessage.message_id ||
                      uploadedMessage.message?.id ||
                      uploadedMessage.updates?.find((u: any) => u?.message?.id)?.message?.id ||
                      null;
    const docId = uploadedMessage.media?.document?.id?.toString() || 
                  uploadedMessage.document?.file_id || 
                  uploadedMessage.video?.file_id || 
                  uploadedMessage.audio?.file_id || 
                  (db.isValidBotFileId(explicitBotFileId) ? explicitBotFileId! : '') ||
                  `${category}_${Date.now()}${messageId ? `_${messageId}` : ''}`;

    // Prevent duplicate insert if the same renamed upload is re-processed
    const dupCandidates = db.db.prepare(`
      SELECT * FROM files
      WHERE file_id = ?
         OR (channel_id = ? AND message_id = ? AND message_id IS NOT NULL)
         OR (category = ? AND LOWER(title) = LOWER(?) AND UPPER(COALESCE(quality, 'Unknown')) = UPPER(?) AND season IS ? AND episode IS ?)
    `).all(docId, channelId, messageId, category, resolvedTitle, parsed.quality, parsed.season, parsed.episode) as any[];
    const exactDup = dupCandidates.find(row =>
      row.file_id === docId ||
      (channelId && messageId && row.channel_id === channelId && row.message_id === messageId) ||
      (db.getEffectiveAudioType(row) === parsed.audioType && (db.getEffectivePartNumber(row) ?? null) === (parsed.partNumber ?? null))
    );
    if (exactDup) {
      logger.info(`Duplicate renamed upload skipped: "${renamedFileName}" [${parsed.audioType || parsed.quality}${parsed.partNumber ? ` Part ${parsed.partNumber}` : ''}]`);
      return;
    }

    const fileData = {
      title: resolvedTitle,
      year: meta.year || parsed.year,
      category,
      quality: parsed.quality,
      season: parsed.season,
      episode: parsed.episode,
      file_id: docId,
      file_name: renamedFileName,
      file_size: explicitFileSize || Number(
        uploadedMessage.media?.document?.size || 
        uploadedMessage.document?.file_size || 
        uploadedMessage.video?.file_size || 
        0
      ),
      tags: parsed.tags,
      tmdb_id: meta.tmdb_id,
      poster_url: meta.poster_url,
      overview: meta.overview,
      rating: meta.rating,
      genres: meta.genres,
      channel_id: channelId,
      message_id: messageId,
      audio_type: parsed.audioType || null,
      age_rating: meta.age_rating || null,
      status: meta.status || null,
      runtime: meta.runtime || null,
      episode_count: meta.episode_count ?? null,
      part_number: parsed.partNumber ?? null,
      part_total: parsed.partTotal ?? null,
    };

    const insertRes = db.addFile(fileData);
    const rowId = Number(insertRes.lastInsertRowid);
    logger.info(`Indexed renamed upload: ${fileData.title} (msg_id: ${messageId} in ${channelId}) [${parsed.audioType || 'STD'} | ${parsed.quality}${parsed.partNumber ? ` | Part ${parsed.partNumber}` : ''}]`);

    let supersededFiles: any[] = [];
    if (isDualOrMoreAudio(parsed.audioType)) {
      supersededFiles = db.discardSupersededSubDub({
        title: fileData.title,
        category: fileData.category,
        quality: fileData.quality,
        season: fileData.season,
        episode: fileData.episode,
      });
      for (const oldRow of supersededFiles) {
        if (oldRow.channel_id && oldRow.message_id) {
          await bot.telegram.deleteMessage(oldRow.channel_id, oldRow.message_id).catch(() => {});
        }
      }
      if (supersededFiles.length > 0) {
        logger.info(`🧹 Replaced ${supersededFiles.length} superseded Sub/Dub file(s) with ${parsed.audioType} for "${fileData.title}".`);
      }
    }

    await dispatchAnnouncement(
      {
        ...fileData,
        insertedFileIds: [docId],
        insertedRowIds: rowId > 0 ? [rowId] : [],
        supersededCount: supersededFiles.length,
      },
      fromRenameJobId
    );
  } catch (err) {
    logger.error({ err }, 'Error handling uploaded renamed media');
  }
}

export function registerIndexer() {
  const handler = async (ctx: any) => {
    const post = ctx.channelPost || ctx.message;
    if (!post) return;

    const channelId = post.chat.id.toString();
    const chatUsername = post.chat.username ? `@${post.chat.username}` : '';
    
    // 1. Check if post is in RAW STAGING storage channels
    let rawCategory: string | null = null;
    for (const [cat, id] of Object.entries(STORAGE_CHANNELS)) {
      if (id && (id === channelId || id === chatUsername)) {
        rawCategory = cat;
        break;
      }
    }

    if (rawCategory) {
      const media = post.document || post.video || post.audio;
      if (media && ['movies', 'series', 'anime'].includes(rawCategory)) {
        const detectedName = media.file_name || post.caption || `${rawCategory}_file`;
        logger.info(`📥 Raw file detected in staging channel (${rawCategory}): ${detectedName}`);

        const parsed = parseFilename(detectedName);
        const meta = await searchTMDB(parsed.title, parsed.year, rawCategory);
        const hasValidTitle = Boolean(meta.title && meta.title.trim().length > 0);
        const hasValidCover = Boolean(meta.poster_url && meta.poster_url.trim().length > 0);

        if (!hasValidTitle || !hasValidCover) {
          logger.warn(`⚠️ Pre-verification failed for "${detectedName}": ${!hasValidTitle ? 'Title not found on TMDB' : 'Cover art missing on TMDB'}. Holding for admin correction...`);
          const { promptAdminStagingCorrection } = await import('./admin');
          await promptAdminStagingCorrection({
            sourceChannelId: channelId,
            sourceMessageId: post.message_id,
            sourceFileId: media.file_id,
            originalFileName: detectedName,
            fileSize: media.file_size || 0,
            category: rawCategory,
            parsedTitle: parsed.title,
            parsedYear: parsed.year,
            issue: !hasValidTitle ? 'Title not found on TMDB' : 'Poster cover art missing on TMDB',
          });
          return;
        }

        const resolvedTitle = meta.title || parsed.title;

        // Early staging gate: if Dual/Multi already exists (or is queued) at >= resolution, skip redundant Sub/Dub transfer
        if (parsed.audioType === 'SUB' || parsed.audioType === 'DUB') {
          const { covered } = db.hasDualOrMoreCoverage({
            title: resolvedTitle,
            category: rawCategory,
            quality: parsed.quality,
            season: parsed.season,
            episode: parsed.episode,
          });
          const queuedDual = hasQueuedDualOrMoreJob(
            rawCategory,
            resolvedTitle,
            meta.tmdb_id,
            parsed.quality,
            parsed.season,
            parsed.episode
          );
          if (covered || queuedDual) {
            logger.info(`⏭️ Staging skip (${parsed.audioType}): "${detectedName}" is already covered by Dual/Multi-Audio at >= ${parsed.quality}.`);
            return;
          }
        }

        queueRenameJob({
          sourceChannelId: channelId,
          sourceMessageId: post.message_id,
          sourceFileId: media.file_id,
          originalFileName: detectedName,
          fileSize: media.file_size || 0,
          category: rawCategory,
          customTitle: meta.title,
          customYear: meta.year,
          verifiedMeta: meta,
        });
        return;
      } else if (media) {
        // Categories not requiring rename (e.g. games, music) get indexed directly
        queue.push({ ctx, category: rawCategory });
        processQueue();
        return;
      }
    }

    // 2. Check if post is in RENAMED DESTINATION channels (@renamed_movies, etc.)
    let renamedCategory: string | null = null;
    for (const [cat, target] of Object.entries(RENAMED_CHANNELS)) {
      if (target && (target.toLowerCase() === chatUsername.toLowerCase() || target === channelId)) {
        renamedCategory = cat;
        break;
      }
    }

    if (renamedCategory) {
      const media = post.document || post.video || post.audio;
      if (!media) {
        const textBody = post.text || post.caption || '';
        if (textBody.trim()) {
          const { handleFixTitleTextInput } = await import('./admin');
          await handleFixTitleTextInput(ctx, textBody, Boolean(ctx.channelPost));
        }
        return;
      }

      logger.info(`✨ Renamed file posted to destination channel (${renamedCategory}): indexing & announcing...`);
      queue.push({ ctx, category: renamedCategory });
      processQueue();
      return;
    }
  };

  bot.on('channel_post', handler);
  bot.on('message', async (ctx, next) => {
    const channelId = ctx.chat.id.toString();
    const chatUsername = (ctx.chat as any)?.username ? `@${(ctx.chat as any).username}` : '';
    let match = false;

    for (const id of [...Object.values(STORAGE_CHANNELS), ...Object.values(RENAMED_CHANNELS)]) {
      if (id && (id === channelId || id.toLowerCase() === chatUsername.toLowerCase())) {
        match = true;
        break;
      }
    }

    if (match) {
      return handler(ctx);
    }

    return next();
  });
}

function postChatUsername(ctx: any): string {
  return (ctx.chat as any)?.username || '';
}

