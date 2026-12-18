import { bot, getAdminId, setMessageReaction } from '../client';
import * as db from '../database';
import { formatAudioLabel, isCinemaQuality } from '../file_parser';
import { getShowStatus, normalizeStatusLabel } from '../tmdb';
import { titlesMatchForQueue } from '../renamer';
import { pino } from 'pino';
import { Markup } from 'telegraf';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

const PUBLIC_CHANNELS: Record<string, string> = {
  main: process.env.CH_MAIN || '',
  movies: process.env.CH_MOVIES || '',
  series: process.env.CH_SERIES || '',
  anime: process.env.CH_ANIME || '',
  games: process.env.CH_GAMES || '',
};

// In-Memory State
const _batches: Map<string, { files: any[], timer: NodeJS.Timeout }> = new Map();
const _pending: Map<string, any> = new Map();

// Announcement Queue (for low-level posting)
const announceQueue: any[] = [];
let isAnnouncing = false;

async function processAnnounceQueue() {
  if (isAnnouncing || announceQueue.length === 0) return;
  isAnnouncing = true;

  while (announceQueue.length > 0) {
    const f = announceQueue.shift();
    try {
      await _doAnnounce(f);
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error: any) {
      const code = error?.response?.error_code ?? error?.code ?? error?.response?.status;
      if (code === 429) {
        const retryAfter = (error?.response?.parameters?.retry_after || error?.parameters?.retry_after || 10) * 1000;
        await new Promise(resolve => setTimeout(resolve, retryAfter));
        announceQueue.unshift(f);
      } else {
        logger.error(`Queue error: ${error}`);
      }
    }
  }

  isAnnouncing = false;
}

function enqueueAnnouncement(fileData: any) {
  const existingIdx = announceQueue.findIndex(item => {
    if (item.category !== fileData.category) return false;
    if (item.tmdb_id && fileData.tmdb_id && item.tmdb_id === fileData.tmdb_id) return true;
    return titlesMatchForQueue(item.title || '', fileData.title || '');
  });

  if (existingIdx !== -1) {
    const prev = announceQueue[existingIdx];
    const mergedFileIds = Array.from(new Set([
      ...(Array.isArray(prev.insertedFileIds) ? prev.insertedFileIds : (prev.file_id ? [prev.file_id] : [])),
      ...(Array.isArray(fileData.insertedFileIds) ? fileData.insertedFileIds : (fileData.file_id ? [fileData.file_id] : [])),
    ]));
    const mergedRowIds = Array.from(new Set([
      ...(Array.isArray(prev.insertedRowIds) ? prev.insertedRowIds : []),
      ...(Array.isArray(fileData.insertedRowIds) ? fileData.insertedRowIds : []),
    ]));

    announceQueue[existingIdx] = {
      ...prev,
      ...fileData,
      insertedFileIds: mergedFileIds,
      insertedRowIds: mergedRowIds,
      batchCount: Math.max(prev.batchCount || 0, fileData.batchCount || 0) || undefined,
      _forceReannounce: Boolean(prev._forceReannounce || fileData._forceReannounce),
      _bypassQueueCheck: Boolean(prev._bypassQueueCheck && fileData._bypassQueueCheck),
      _verifyAll: Boolean(prev._verifyAll || fileData._verifyAll),
      _skipDeliverabilityCheck: Boolean(prev._skipDeliverabilityCheck && fileData._skipDeliverabilityCheck),
    };
  } else {
    announceQueue.push(fileData);
  }

  processAnnounceQueue();
}

/**
 * Entry Point: Movies go straight to announce, others go to confirmation flow.
 */
export async function announce(fileData: any) {
  enqueueAnnouncement(fileData);
}

/**
 * Batched entry for Series, Anime, and Games
 */
export async function sendForConfirmation(fileData: any) {
  const category = fileData.category;
  const title = fileData.title;
  const batchKey = `${category}_${title}`.replace(/ /g, '_');

  if (_batches.has(batchKey)) {
    clearTimeout(_batches.get(batchKey)!.timer);
  }

  const batch = _batches.get(batchKey) || { files: [], timer: null as any };
  batch.files.push(fileData);

  batch.timer = setTimeout(async () => {
    await flushBatch(batchKey);
  }, 90000); // 90 seconds sliding window

  _batches.set(batchKey, batch);
}

async function flushBatch(batchKey: string) {
  const batch = _batches.get(batchKey);
  if (!batch) return;
  _batches.delete(batchKey);

  // Pick last file as representative
  const rep = batch.files[batch.files.length - 1];
  
  // Calculate summary
  let summary = '';
  const seasons = Array.from(new Set(batch.files.map(f => f.season).filter(s => s !== null)));
  if (seasons.length === 1) {
    summary = `Season ${seasons[0]} — ${batch.files.length} episode(s)`;
  } else if (seasons.length > 1) {
    summary = `Seasons ${Math.min(...seasons)}–${Math.max(...seasons)} — ${batch.files.length} files`;
  } else {
    summary = `${batch.files.length} file(s)`;
  }

  const pendingData = { ...rep, batchCount: batch.files.length, summary };
  _pending.set(batchKey, pendingData);

  // Auto-announce without waiting for confirmation
  announce(pendingData);
  _pending.delete(batchKey);

  const adminId = getAdminId();
  if (adminId) {
    const logMsg = 
      `🚀 <b>Auto-Announced Batch</b>\n\n` +
      `📺 <b>${pendingData.title}</b> (${pendingData.year})\n` +
      `📦 ${summary}\n` +
      `Category: ${pendingData.category}`;

    await bot.telegram.sendMessage(adminId, logMsg, { parse_mode: 'HTML' }).catch(() => {});
  }
}

/**
 * Post to specific channels
 */
export async function retryAnnounce(fileData: any) {
  enqueueAnnouncement(fileData);
}

function _escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function verifyTitleDeliverability(f: any): Promise<{ ok: boolean; reason?: string }> {
  const files = db.getFilesForTitle(f.title, f.category);
  if (files.length === 0) {
    return { ok: false, reason: 'No indexed files found in database' };
  }

  // Register compact token so button URL is guaranteed valid
  db.encodeMediaRef(f.category, f.title);

  // Verify newly inserted files (by file_id or row id), or newest unverified files on bulk sync / re-verify
  const targetFileIds = new Set<string>(
    Array.isArray(f.insertedFileIds) ? f.insertedFileIds.filter(Boolean) : []
  );
  const targetRowIds = new Set<number>(
    Array.isArray(f.insertedRowIds)
      ? f.insertedRowIds.map((id: any) => Number(id)).filter((n: number) => n > 0)
      : []
  );

  const unverified = [...files].reverse().filter(row => !db.isValidBotFileId(row.file_id));
  let checkList: any[];
  if (!f._verifyAll && (targetFileIds.size > 0 || targetRowIds.size > 0)) {
    const matched = files.filter(
      row => targetFileIds.has(row.file_id) || targetRowIds.has(Number(row.id))
    );
    const seenKeys = new Set<string>();
    checkList = [];
    for (const row of [...matched, ...unverified]) {
      const key = `${row.id ?? ''}:${row.file_id ?? ''}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        checkList.push(row);
      }
    }
  } else {
    // Check all unverified files (rows lacking a valid Bot API file_id) from newest to oldest
    checkList = unverified;
  }

  const { verifyOrHealChannelFile } = await import('../renamer');

  for (const row of checkList) {
    if (db.isValidBotFileId(row.file_id)) continue;

    const healed = await verifyOrHealChannelFile(row);
    if (!healed.ok) {
      return {
        ok: false,
        reason: `File "${row.file_name || row.title}" is missing a valid Bot file_id or live channel message`,
      };
    }

    if (healed.channelId && healed.messageId) {
      row.channel_id = healed.channelId;
      row.message_id = healed.messageId;
      if (f.file_id === row.file_id) {
        f.channel_id = healed.channelId;
        f.message_id = healed.messageId;
      }
    }
  }

  return { ok: true };
}

function _normalizeConcreteQuality(q?: string | null): string {
  const raw = (q || '').trim().toUpperCase();
  if (!raw || /^(UNKNOWN|NONE|NULL|UNDEFINED)$/.test(raw)) return '';
  return raw;
}

function detectAnnouncementUpgrade(f: any): { shouldAutoReannounce: boolean; nowAvailableNotice: string } {
  const allFiles = db.getFilesForTitle(f.title, f.category);
  if (allFiles.length === 0) return { shouldAutoReannounce: false, nowAvailableNotice: '' };

  const insertedRowIds = new Set<number>(
    Array.isArray(f.insertedRowIds)
      ? f.insertedRowIds.map((id: any) => Number(id)).filter((n: number) => n > 0)
      : []
  );
  const insertedFileIds = new Set<string>(
    Array.isArray(f.insertedFileIds) && f.insertedFileIds.length > 0
      ? f.insertedFileIds.filter(Boolean)
      : (f.file_id ? [f.file_id] : [])
  );

  const isNewRow = (row: any) =>
    (insertedRowIds.size > 0 && insertedRowIds.has(Number(row.id))) ||
    insertedFileIds.has(row.file_id) ||
    Boolean(f.channel_id && f.message_id && row.channel_id === f.channel_id && row.message_id === f.message_id);

  let newFiles = allFiles.filter(isNewRow);
  const priorFiles = allFiles.filter(row => !isNewRow(row));
  const hadSuperseded = Number(f.supersededCount) > 0;

  if (priorFiles.length === 0 && !hadSuperseded) {
    return { shouldAutoReannounce: false, nowAvailableNotice: '' };
  }
  if (newFiles.length === 0) newFiles = [f];

  const addedQualities: string[] = [];
  const addedAudios: string[] = [];
  let upgradedFromCam = false;

  const priorShowQualities = new Set(
    priorFiles.map(p => _normalizeConcreteQuality(p.quality)).filter(Boolean)
  );
  const priorShowAudios = new Set(
    priorFiles.map(p => db.getEffectiveAudioType(p)).filter(Boolean)
  );
  const priorShowAllCinema = priorFiles.length > 0 && priorFiles.every(p => isCinemaQuality(p.quality));

  for (const nf of newFiles) {
    const nq = _normalizeConcreteQuality(nf.quality);
    const na = db.getEffectiveAudioType(nf);
    if (nq && !priorShowQualities.has(nq)) {
      addedQualities.push(nq);
    }
    if (priorShowAllCinema && !isCinemaQuality(nf.quality)) {
      upgradedFromCam = true;
    }
    if (na && !priorShowAudios.has(na)) {
      const label = formatAudioLabel(na);
      if (label && !addedAudios.includes(label)) {
        addedAudios.push(label);
      }
    }
  }

  // Also check episode-level new quality or track additions
  if (['series', 'anime'].includes(f.category)) {
    for (const nf of newFiles) {
      if (nf.season == null || nf.episode == null) continue;
      const priorEpFiles = priorFiles.filter(p => p.season === nf.season && p.episode === nf.episode);
      if (priorEpFiles.length > 0) {
        const priorEpQualities = new Set(priorEpFiles.map(p => _normalizeConcreteQuality(p.quality)).filter(Boolean));
        const priorEpAudios = new Set(priorEpFiles.map(p => db.getEffectiveAudioType(p)).filter(Boolean));
        const nq = _normalizeConcreteQuality(nf.quality);
        const na = db.getEffectiveAudioType(nf);

        if (nq && !priorEpQualities.has(nq) && !addedQualities.includes(nq)) {
          addedQualities.push(nq);
        }
        if (priorEpFiles.every(p => isCinemaQuality(p.quality)) && !isCinemaQuality(nf.quality)) {
          upgradedFromCam = true;
        }
        if (na && !priorEpAudios.has(na)) {
          const label = formatAudioLabel(na);
          if (label && !addedAudios.includes(label)) {
            addedAudios.push(label);
          }
        }
      }
    }
  }

  let addedSplitPartNum: number | null = null;
  for (const nf of newFiles) {
    const np = db.getEffectivePartNumber(nf);
    if (np === null) continue;
    const nq = _normalizeConcreteQuality(nf.quality);
    const na = db.getEffectiveAudioType(nf);
    const priorSameVariant = priorFiles.filter(p =>
      (p.season ?? null) === (nf.season ?? null) &&
      (p.episode ?? null) === (nf.episode ?? null) &&
      _normalizeConcreteQuality(p.quality) === nq &&
      db.getEffectiveAudioType(p) === na
    );
    if (priorSameVariant.length > 0 && !priorSameVariant.some(p => db.getEffectivePartNumber(p) === np)) {
      addedSplitPartNum = np;
    }
  }

  const shouldAutoReannounce =
    hadSuperseded ||
    addedQualities.length > 0 ||
    addedAudios.length > 0 ||
    upgradedFromCam ||
    addedSplitPartNum !== null;

  if (!shouldAutoReannounce) {
    return { shouldAutoReannounce: false, nowAvailableNotice: '' };
  }

  const parts: string[] = [];
  if (addedAudios.length > 0) {
    parts.push(addedAudios.join(' & '));
  } else if (hadSuperseded) {
    const batchAudio = newFiles.map(nf => formatAudioLabel(db.getEffectiveAudioType(nf))).filter(Boolean);
    if (batchAudio.length > 0) parts.push(Array.from(new Set(batchAudio)).join(' & '));
  }
  if (addedQualities.length > 0) {
    parts.push(addedQualities.slice(0, 2).join(' & '));
  } else if (upgradedFromCam) {
    parts.push('HD Clean Release');
  } else if (addedSplitPartNum !== null && parts.length === 0) {
    parts.push(`Part ${addedSplitPartNum}`);
  }

  const noticeCore = parts.length > 0 ? parts.join(' • ') : 'New version';
  return {
    shouldAutoReannounce: true,
    nowAvailableNotice: `${noticeCore} now available!`,
  };
}

async function _doAnnounce(f: any) {
  // 0. Pre-announcement queue check: wait if a similar file is still in rename or indexing queues
  if (!f._forceReannounce && !f._bypassQueueCheck && ['movies', 'series', 'anime'].includes(f.category)) {
    const { hasRelatedWorkInQueue, deferAnnouncementToBatch } = await import('./indexer');
    if (hasRelatedWorkInQueue(f.category, f.title, f.tmdb_id)) {
      logger.info(`⏳ Similar file still in queue for "${f.title}" (${f.category}). Waiting before announcing...`);
      await deferAnnouncementToBatch(f);
      return;
    }
  }

  // 1. Check if cover art is valid for movies, series, anime
  if (['movies', 'series', 'anime'].includes(f.category)) {
    const hasCover = Boolean(f.poster_url && f.poster_url.trim().length > 0);
    if (!hasCover) {
      logger.warn(`⚠️ Announcer cover art check failed for "${f.title}". Holding announcement for admin correction...`);
      const { promptAdminAnnounceCorrection } = await import('./admin');
      await promptAdminAnnounceCorrection(f);
      return;
    }
  }

  // 2. Pre-announcement deliverability verification gate
  if (!f._skipDeliverabilityCheck) {
    const verif = await verifyTitleDeliverability(f);
    if (!verif.ok) {
      logger.warn(`⚠️ Pre-announcement verification failed for "${f.title}": ${verif.reason}`);
      const adminId = getAdminId();
      if (adminId) {
        const refToken = db.encodeMediaRef(f.category, f.title);
        await bot.telegram.sendMessage(
          adminId,
          `⚠️ <b>Announcement Held (Unverified File)</b>\n\n` +
          `🎬 <b>${_escapeHtml(f.title)}</b> (${_escapeHtml(f.category)})\n` +
          `❌ ${_escapeHtml(verif.reason || 'File could not be verified')}\n\n` +
          `<i>Users won't see this until the file is verified.</i>`,
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '🔄 Re-Verify & Announce', callback_data: `ann_reverify:${refToken}` },
                  { text: '🗑️ Skip', callback_data: 'adm:close' },
                ],
                [{ text: '🗂 Manage Files', callback_data: `adm_lib:${refToken}` }]
              ]
            }
          }
        ).catch(() => {});
      }
      return;
    }
  }

  // 3. Check if already announced -> auto-reannounce with "now available" notice if new quality or audio track added;
  // otherwise ask in respective renamed channel whether to discard or re-announce
  if (!f._forceReannounce && ['movies', 'series', 'anime'].includes(f.category)) {
    const existingAnn = db.getAnnouncementInfo(f.title, f.category);
    if (existingAnn) {
      const upgrade = detectAnnouncementUpgrade(f);
      if (upgrade.shouldAutoReannounce) {
        logger.info(`🔄 Auto-reannouncing "${f.title}" (${f.category}): ${upgrade.nowAvailableNotice}`);
        f._nowAvailableNotice = upgrade.nowAvailableNotice;
      } else {
        const { RENAMED_CHANNELS } = await import('../renamer');
        const { createPendingReannounce } = await import('../corrections');
        const targetChan = RENAMED_CHANNELS[f.category] || getAdminId();
        if (targetChan) {
          const insertedIds = Array.isArray(f.insertedFileIds) && f.insertedFileIds.length > 0
            ? f.insertedFileIds
            : (f.file_id ? [f.file_id] : []);
          const rec = createPendingReannounce(f, targetChan, insertedIds);
          const seCode = _formatSE(f.season, f.episode);
          const detail = f.summary
            ? f.summary
            : seCode
              ? `${seCode}${f.quality && f.quality !== 'Unknown' ? ` [${f.quality}]` : ''}`
              : (f.quality && f.quality !== 'Unknown' ? `[${f.quality}]` : f.file_name || 'New file');

          await bot.telegram.sendMessage(
            targetChan,
            `📢 <b>Already Announced:</b> ${_escapeHtml(f.title)}${f.year ? ` (${f.year})` : ''}\n` +
            `📦 ${_escapeHtml(detail)}\n\n` +
            `Re-announce with this file or discard?`,
            {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [
                  [
                    { text: '🔄 Re-Announce', callback_data: `reann_go:${rec.id}` },
                    { text: '⏭️ Keep Only', callback_data: `reann_keep:${rec.id}` },
                    { text: '🗑️ Discard', callback_data: `reann_disc:${rec.id}` },
                  ]
                ]
              }
            }
          ).catch(err => {
            logger.warn({ err, targetChan }, 'Failed to prompt re-announce decision in renamed channel');
          });
          return;
        }
      }
    }
  }

  const category = f.category;
  if (['series', 'anime'].includes(category)) {
    await _announceSeries(f);
  } else if (category === 'games') {
    await _announceGame(f);
  } else {
    await _announceMovie(f);
  }
}

function scheduleClownReaction(telegram: any, chatId: string | number, messageId: number, delayMs = 1000) {
  setTimeout(() => {
    setMessageReaction(telegram, chatId, messageId, '🤡').catch(() => {});
  }, delayMs);
}

async function _announceMovie(f: any) {
  const channel = PUBLIC_CHANNELS.movies;
  if (!channel) return;

  const old = db.getAnnouncementInfo(f.title, f.category);
  if (old) {
    await bot.telegram.deleteMessage(channel, old.msg_id).catch(() => {});
    if (PUBLIC_CHANNELS.main && old.main_msg_id) {
      await bot.telegram.deleteMessage(PUBLIC_CHANNELS.main, old.main_msg_id).catch(() => {});
    }
  }

  const { caption, keyboard } = _buildCaptionKeyboard(f);
  
  const sent = await bot.telegram.sendPhoto(channel, f.poster_url, {
    caption,
    parse_mode: 'HTML',
    ...keyboard
  });
  scheduleClownReaction(bot.telegram, channel, sent.message_id, 1000);

  // Cross-post to Main
  let mainMsgId = null;
  if (PUBLIC_CHANNELS.main) {
    const copied = await bot.telegram.copyMessage(PUBLIC_CHANNELS.main, channel, sent.message_id, {
      reply_markup: keyboard.reply_markup
    });
    mainMsgId = copied.message_id;
    scheduleClownReaction(bot.telegram, PUBLIC_CHANNELS.main, copied.message_id, 1000);
  }
  db.saveAnnouncementInfo(f.title, f.category, sent.message_id, mainMsgId, channel);
}

async function _announceGame(f: any) {
  const channel = PUBLIC_CHANNELS.games;
  if (!channel) return;

  const { caption, keyboard } = _buildCaptionKeyboard(f);
  
  const sent = await bot.telegram.sendPhoto(channel, f.poster_url, {
    caption,
    parse_mode: 'HTML',
    ...keyboard
  });
  scheduleClownReaction(bot.telegram, channel, sent.message_id, 1000);

  db.saveAnnouncementInfo(f.title, f.category, sent.message_id, null, channel);
}

async function _announceSeries(f: any) {
  const channel = PUBLIC_CHANNELS[f.category];
  if (!channel) return;

  const status = await getShowStatus(f.title, f.category);
  const isFinished = ['Ended', 'Canceled'].includes(status);

  // Always clean up old announcement if present so there are never duplicates
  const old = db.getAnnouncementInfo(f.title, f.category);
  if (old) {
    await bot.telegram.deleteMessage(channel, old.msg_id).catch(() => {});
    if (PUBLIC_CHANNELS.main && old.main_msg_id) {
      await bot.telegram.deleteMessage(PUBLIC_CHANNELS.main, old.main_msg_id).catch(() => {});
    }
  }

  const { caption, keyboard } = _buildSeriesCaption(f, !isFinished);
  const sent = await bot.telegram.sendPhoto(channel, f.poster_url, { caption, parse_mode: 'HTML', ...keyboard });
  scheduleClownReaction(bot.telegram, channel, sent.message_id, 1000);

  let mainMsgId = null;
  if (PUBLIC_CHANNELS.main) {
    const copied = await bot.telegram.copyMessage(PUBLIC_CHANNELS.main, channel, sent.message_id, { reply_markup: keyboard.reply_markup });
    mainMsgId = copied.message_id;
    scheduleClownReaction(bot.telegram, PUBLIC_CHANNELS.main, copied.message_id, 1000);
  }
  db.saveAnnouncementInfo(f.title, f.category, sent.message_id, mainMsgId, channel);
}

function _formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function _buildExpandableOverview(rawOverview: string | undefined, baseLength: number): string {
  const clean = (rawOverview || '').trim();
  if (!clean) return '<i>No description available.</i>';

  // Telegram photo captions allow up to 1024 chars total; leave safe headroom for tags
  const budget = Math.max(120, 960 - baseLength);
  const finalOverview = clean.length > budget ? `${clean.slice(0, budget - 3).trim()}...` : clean;
  return `<blockquote expandable>${_escapeHtml(finalOverview)}</blockquote>`;
}

function _pickTitleMetaFromDb(f: any) {
  const rows = db.getFilesForTitle(f.title, f.category);
  const firstWith = (key: string) => f[key] ?? rows.find(r => r[key] != null && r[key] !== '')?.[key] ?? null;
  return {
    age_rating: firstWith('age_rating') as string | null,
    status: firstWith('status') as string | null,
    runtime: firstWith('runtime') as string | null,
    episode_count: firstWith('episode_count') as number | null,
    rows,
  };
}

function _formatAgeBadge(ageRating?: string | null): string {
  const r = (ageRating || '').trim();
  if (!r) return '';
  const isMature = /^(R|R-17\+|R\+|RX|NC-17|TV-MA|18\+|MA15\+)$/i.test(r);
  return isMature ? ` | 🔞 <b>${_escapeHtml(r)}</b>` : ` | 🏷 <b>${_escapeHtml(r)}</b>`;
}

function _formatAudioSummaryLine(title: string, category: string): string {
  const audios = db.getAvailableAudioTypes(title, category);
  if (audios.length === 0) return '';
  const decorated = audios.map(a => {
    const label = formatAudioLabel(a);
    if (a === 'MULTI' || a === 'DUAL') return `🎧 ${label}`;
    if (a === 'DUB') return `🎙 ${label}`;
    return `💬 ${label}`;
  });
  return `🔊 <b>Audio: ${_escapeHtml(decorated.join(' | '))}</b>\n`;
}

function _formatStatusEmoji(status?: string | null): string {
  const norm = normalizeStatusLabel(status);
  if (!norm) return '';
  if (norm === 'Ongoing') return '🟢 Ongoing';
  if (norm === 'Completed') return '✅ Completed';
  if (norm === 'Released') return '🎬 Released';
  if (norm === 'Upcoming') return '🕒 Upcoming';
  return `ℹ️ ${_escapeHtml(norm)}`;
}

function _buildCaptionKeyboard(f: any) {
  const ratingStars = f.rating ? '⭐'.repeat(Math.round(parseFloat(f.rating) / 2)) || '⭐' : '⭐';
  const refToken = db.encodeMediaRef(f.category, f.title);
  const dlLink = `https://t.me/${bot.botInfo?.username}?start=${refToken}`;
  const meta = _pickTitleMetaFromDb(f);

  const ageBadge = _formatAgeBadge(meta.age_rating);
  const infoParts = [_formatStatusEmoji(meta.status), meta.runtime ? `⏱ ${_escapeHtml(meta.runtime)}` : ''].filter(Boolean);
  const infoLine = infoParts.length > 0 ? `${infoParts.join(' • ')}\n` : '';

  const tagsStr = f.tags ? `🏷 <b>${_escapeHtml(f.tags)}</b>\n` : '';
  const targetQualNorm = _normalizeConcreteQuality(f.quality);
  const targetAudioNorm = db.getEffectiveAudioType(f);
  const matchingVariantRows = meta.rows.filter(r =>
    _normalizeConcreteQuality(r.quality) === targetQualNorm &&
    db.getEffectiveAudioType(r) === targetAudioNorm
  );
  const splitVariantRows = matchingVariantRows.filter(r => db.getEffectivePartNumber(r) !== null);
  const splitCount = splitVariantRows.length > 1
    ? splitVariantRows.length
    : (f.splitPartCount && f.splitPartCount > 1 ? Number(f.splitPartCount) : 0);
  const displaySize = splitVariantRows.length > 1
    ? splitVariantRows.reduce((sum, r) => sum + (Number(r.file_size) || 0), 0)
    : Number(f.file_size || 0);
  const sizeStr = displaySize && !f.batchCount
    ? `💾 <b>Size: ${_formatSize(displaySize)}${splitCount > 1 ? ` (${splitCount} parts)` : ''}</b>\n`
    : '';
  const audioLine = _formatAudioSummaryLine(f.title, f.category);

  const formatQualityDisplay = (q: string) => (isCinemaQuality(q) ? `🎥 ${q}` : q);
  const qualities = db.getAvailableQualities(f.title, f.category).map(formatQualityDisplay);
  const fallbackQuality = (f.quality && f.quality !== 'Unknown') ? formatQualityDisplay(f.quality) : '';
  const qualityStr = qualities.length > 0 ? qualities.join(' | ') : fallbackQuality;
  const formatLine = qualityStr ? `📦 <b>Format: ${_escapeHtml(qualityStr)}</b>\n` : '';
  const noticeLine = f._nowAvailableNotice ? `🆕 <b>${_escapeHtml(f._nowAvailableNotice)}</b>` : '';

  const header =
    `🎬 <b>NOW AVAILABLE</b>\n\n` +
    `<b>${_escapeHtml(f.title)}</b>${f.year ? ` (${f.year})` : ''}\n` +
    `${ratingStars} <b>${f.rating || 'N/A'}/10</b>${ageBadge} | 🎭 <b>${_escapeHtml(f.genres || 'N/A')}</b>\n` +
    infoLine;
  const footer = `\n${tagsStr}${sizeStr}${audioLine}${formatLine}${noticeLine}`.trimEnd();

  const overviewBlock = _buildExpandableOverview(f.overview, header.length + footer.length + 40);
  const caption = `${header}${overviewBlock}\n${footer}`.trim();

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.url('📥 DOWNLOAD NOW', dlLink)],
    ..._getCrossPromoButtons(f.category)
  ]);

  return { caption, keyboard };
}

function _formatSE(season: any, episode: any): string {
  if (season === undefined || season === null) return '';
  const s = season.toString().padStart(2, '0');
  if (episode === undefined || episode === null) return `S${s}`;
  const e = episode.toString().padStart(2, '0');
  return `S${s}E${e}`;
}

function _buildSeriesCaption(f: any, ongoing: boolean) {
  const ratingStars = f.rating ? '⭐'.repeat(Math.round(parseFloat(f.rating) / 2)) || '⭐' : '⭐';
  const refToken = db.encodeMediaRef(f.category, f.title);
  const dlLink = `https://t.me/${bot.botInfo?.username}?start=${refToken}`;
  const meta = _pickTitleMetaFromDb(f);

  const seasons = db.getSeriesSeasons(f.title, f.category);
  const seasonCount = seasons.length;
  const uniqueEpKeys = new Set(
    meta.rows
      .filter((r: any) => r.season != null && r.episode != null)
      .map((r: any) => `S${r.season}E${r.episode}`)
  );
  const availableEps = uniqueEpKeys.size;
  const totalEps = meta.episode_count && meta.episode_count > 0 ? meta.episode_count : null;

  const statusLabel = meta.status || (ongoing ? 'Ongoing' : 'Completed');
  const statusChip = _formatStatusEmoji(statusLabel);
  const epChip = totalEps
    ? (availableEps > 0 && availableEps < totalEps ? `📺 ${availableEps}/${totalEps} eps` : `📺 ${totalEps} eps`)
    : (availableEps > 0 ? `📺 ${availableEps} eps` : '');
  const runtimeChip = meta.runtime ? `⏱ ${_escapeHtml(meta.runtime)}` : '';
  const infoParts = [statusChip, epChip, runtimeChip].filter(Boolean);
  const infoLine = infoParts.length > 0 ? `${infoParts.join(' • ')}\n` : '';

  let releaseInfo = '';
  const seCode = _formatSE(f.season, f.episode);

  if (f._nowAvailableNotice) {
    const scopePrefix = seCode ? `${seCode} • ` : '';
    releaseInfo = `🆕 <b>${_escapeHtml(scopePrefix + f._nowAvailableNotice)}</b>`;
  } else if (f.batchCount && f.batchCount > 1) {
    releaseInfo = `🆕 <b>${f.batchCount} New Episodes Added!</b>\n` +
                  (seCode ? `🚀 Latest: ${seCode}` : '');
  } else if (ongoing && seCode) {
    releaseInfo = `🆕 <b>${seCode} just added!</b>`;
  } else if (seCode && f.batchCount === 1) {
    releaseInfo = `🆕 <b>${seCode} just added!</b>`;
  } else {
    releaseInfo = `📦 <b>${seasonCount} season${seasonCount > 1 ? 's' : ''} available</b>`;
  }

  const ageBadge = _formatAgeBadge(meta.age_rating);
  const tagsStr = f.tags ? `🏷 <b>${_escapeHtml(f.tags)}</b>\n` : '';
  const audioLine = _formatAudioSummaryLine(f.title, f.category);
  const qualities = db.getAvailableQualities(f.title, f.category).map(q => (isCinemaQuality(q) ? `🎥 ${q}` : q));
  const qualityStr = qualities.length > 0 ? `🎞 <b>Quality: ${_escapeHtml(qualities.join(' | '))}</b>\n` : '';

  const header =
    `🎬 <b>NOW AVAILABLE</b>\n\n` +
    `<b>${_escapeHtml(f.title)}</b>${f.year ? ` (${f.year})` : ''}\n` +
    `${ratingStars} <b>${f.rating || 'N/A'}/10</b>${ageBadge} | 🎭 <b>${_escapeHtml(f.genres || 'N/A')}</b>\n` +
    infoLine;
  const footer = `\n${tagsStr}${audioLine}${qualityStr}${releaseInfo}`.trimEnd();

  const overviewBlock = _buildExpandableOverview(f.overview, header.length + footer.length + 40);
  const caption = `${header}${overviewBlock}\n${footer}`.trim();

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.url('📥 DOWNLOAD NOW', dlLink)],
    ..._getCrossPromoButtons(f.category)
  ]);

  return { caption, keyboard };
}

function _getCrossPromoButtons(exclude: string) {
  const btns = [];
  const channels = [
    { text: '📺 Vinehill Series', url: `https://t.me/${PUBLIC_CHANNELS.series?.replace('@', '')}`, key: 'series' },
    { text: '🎬 Vinehill Movies', url: `https://t.me/${PUBLIC_CHANNELS.movies?.replace('@', '')}`, key: 'movies' },
    { text: '🍜 Vinehill Anime', url: `https://t.me/${PUBLIC_CHANNELS.anime?.replace('@', '')}`, key: 'anime' },
    { text: '🎮 Vinehill Games', url: `https://t.me/${PUBLIC_CHANNELS.games?.replace('@', '')}`, key: 'games' }
  ].filter(c => c.key !== exclude);

  // Group into pairs
  for (let i = 0; i < channels.length; i += 2) {
    const row = [Markup.button.url(channels[i].text, channels[i].url)];
    if (channels[i+1]) {
      row.push(Markup.button.url(channels[i+1].text, channels[i+1].url));
    }
    btns.push(row);
  }
  return btns;
}

async function isChannelAdminOrOwner(ctx: any, channelId: string): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;
  if (userId.toString() === getAdminId()) return true;
  if (!channelId) return false;
  try {
    const member = await ctx.telegram.getChatMember(channelId, userId);
    return ['creator', 'administrator'].includes(member.status);
  } catch {
    return false;
  }
}

/**
 * Register Callback Handlers
 */
export function registerAnnouncer() {
  // Re-verify held announcement
  bot.action(/^ann_reverify:(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const resolved = db.resolveMediaRef(ctx.match[1]);
    if (!resolved) {
      return ctx.answerCbQuery('Reference expired.', { show_alert: true });
    }
    const files = db.getFilesForTitle(resolved.title, resolved.category);
    if (files.length === 0) {
      return ctx.answerCbQuery('No files found in database.', { show_alert: true });
    }
    const rep = files[files.length - 1];
    const verif = await verifyTitleDeliverability({ ...rep, _verifyAll: true });
    if (!verif.ok) {
      const shortReason = (verif.reason || 'File missing in channel').slice(0, 175);
      return ctx.answerCbQuery(`Still unverified: ${shortReason}`, { show_alert: true });
    }
    await ctx.answerCbQuery('✅ Verified! Queuing announcement...');
    await ctx.deleteMessage().catch(() => {});
    await announce({ ...rep, _forceReannounce: true, _skipDeliverabilityCheck: true });
  });

  // Already-announced decision: Re-announce with new file
  bot.action(/^reann_go:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const { getPendingReannounce, removePendingReannounce } = await import('../corrections');
    const rec = getPendingReannounce(id);
    if (!rec) {
      return ctx.answerCbQuery('Already handled or expired.', { show_alert: true });
    }
    if (!(await isChannelAdminOrOwner(ctx, rec.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }
    removePendingReannounce(id);
    await ctx.answerCbQuery('🔄 Re-announcing...');
    await ctx.editMessageText(`✅ Re-announcing: <b>${_escapeHtml(rec.fileData.title)}</b>`, { parse_mode: 'HTML' }).catch(() => {});
    setTimeout(() => { ctx.deleteMessage().catch(() => {}); }, 6000);
    await announce({ ...rec.fileData, _forceReannounce: true });
  });

  // Already-announced decision: Keep file in library without re-announcing
  bot.action(/^reann_keep:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const { getPendingReannounce, removePendingReannounce } = await import('../corrections');
    const rec = getPendingReannounce(id);
    if (!rec) {
      return ctx.answerCbQuery('Already handled or expired.', { show_alert: true });
    }
    if (!(await isChannelAdminOrOwner(ctx, rec.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }
    removePendingReannounce(id);
    await ctx.answerCbQuery('⏭️ Kept in library.');
    await ctx.editMessageText(`⏭️ Kept in library (not re-announced): <b>${_escapeHtml(rec.fileData.title)}</b>`, { parse_mode: 'HTML' }).catch(() => {});
    setTimeout(() => { ctx.deleteMessage().catch(() => {}); }, 6000);
  });

  // Already-announced decision: Discard newly uploaded file(s)
  bot.action(/^reann_disc:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const { getPendingReannounce, removePendingReannounce } = await import('../corrections');
    const rec = getPendingReannounce(id);
    if (!rec) {
      return ctx.answerCbQuery('Already handled or expired.', { show_alert: true });
    }
    if (!(await isChannelAdminOrOwner(ctx, rec.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }
    removePendingReannounce(id);
    await ctx.answerCbQuery('🗑️ Discarding upload...');

    for (const fid of rec.insertedFileIds) {
      const row = db.db.prepare('SELECT id, channel_id, message_id FROM files WHERE file_id = ?').get(fid) as any;
      if (row) {
        if (row.channel_id && row.message_id) {
          await bot.telegram.deleteMessage(row.channel_id, row.message_id).catch(() => {});
        }
        db.deleteFileById(row.id);
      }
    }

    await ctx.editMessageText(`🗑️ Discarded new upload: <b>${_escapeHtml(rec.fileData.title)}</b>`, { parse_mode: 'HTML' }).catch(() => {});
    setTimeout(() => { ctx.deleteMessage().catch(() => {}); }, 6000);
  });
}

// Cleanup functions
export async function deleteAnnouncementsByTitle(title: string, category: string) {
  const ann = db.getAnnouncementInfo(title, category);
  if (!ann) return;
  try {
    await bot.telegram.deleteMessage(ann.channel, ann.msg_id).catch(() => {});
    if (PUBLIC_CHANNELS.main && ann.main_msg_id) {
      await bot.telegram.deleteMessage(PUBLIC_CHANNELS.main, ann.main_msg_id).catch(() => {});
    }
  } catch (e) {}
}

export async function wipeAllPublicChannels(ctx: any) {
  const channels = Object.values(PUBLIC_CHANNELS).filter(ch => ch);
  for (const channelId of channels) {
    try {
      logger.info(`Cleaning channel: ${channelId}`);
      // Send dummy to find top ID
      const dummy = await bot.telegram.sendMessage(channelId, "🧹 <b>System Maintenance: Clearing Channel...</b>", { parse_mode: 'HTML' });
      const topId = dummy.message_id;
      
      const range = 2000; // Deep enough for most channels
      const batchSize = 100;

      for (let i = 0; i < range; i += batchSize) {
        const batch = [];
        for (let j = 0; j < batchSize; j++) {
          const id = topId - (i + j);
          if (id > 0) batch.push(id);
        }

        if (batch.length > 0) {
          // Attempt bulk delete if supported, fallback to individual
          await (bot.telegram as any).deleteMessages?.(channelId, batch).catch(async () => {
             for (const mid of batch) {
               await bot.telegram.deleteMessage(channelId, mid).catch(() => {});
               // Minor delay to respect global 30 msg/sec limit if deleteMessages is missing
               await new Promise(r => setTimeout(r, 40)); 
             }
          });
        }
        // Small delay to respect rate limits
        await new Promise(r => setTimeout(r, 300));
      }
    } catch (e) {
      logger.error(`Brute force error for ${channelId}: ${e}`);
    }
  }
}

export async function syncAnnouncements(ctx: any) {
  const statusMsg = await ctx.reply('⏳ <b>Syncing Announcements...</b>\n\nChecking for missing posts...', { parse_mode: 'HTML' });
  
  const uniqueMedia = db.getAllMediaUnique();
  const announcements = db.getAllAnnouncements();
  const annMap = new Map(announcements.map(a => [`${a.category}:${a.title}`, a]));
  
  let added = 0;
  for (const media of uniqueMedia) {
    const key = `${media.category}:${media.title}`;
    if (!annMap.has(key)) {
      if (media.poster_url) {
        announceQueue.push({ ...media, _forceReannounce: true });
        added++;
      }
    }
  }
  
  processAnnounceQueue();
  
  await ctx.telegram.editMessageText(
    ctx.chat.id, 
    statusMsg.message_id, 
    undefined, 
    `✅ <b>Sync Complete</b>\n\nIdentified and queued <b>${added}</b> missing items for announcement.`, 
    { parse_mode: 'HTML' }
  ).catch(() => {});
}

export async function reannounceAll(ctx: any) {
  const statusMsg = await ctx.reply('⏳ <b>Mass Re-announcement Started</b>\n\n1. Wiping channels...\n2. Reposting...', { parse_mode: 'HTML' });

  // 1. Brute-force cleanup of all public channels
  await wipeAllPublicChannels(ctx);

  // 2. Clear known announcements from DB
  db.clearAnnouncementsTable();

  // 3. Repost everything
  const uniqueMedia = db.getAllMediaUnique();
  let count = 0;
  for (const media of uniqueMedia) {
    if (media.poster_url) {
      announceQueue.push({ ...media, _forceReannounce: true });
      count++;
    }
  }
  processAnnounceQueue();

  await ctx.telegram.editMessageText(
    ctx.chat.id, 
    statusMsg.message_id, 
    undefined, 
    `✅ <b>Re-announcement Initialized</b>\n\nChannels cleared, and ${count} items queued for reposting.`, 
    { parse_mode: 'HTML' }
  ).catch(() => {});
}
