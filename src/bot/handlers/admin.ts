import { bot, getAdminId } from '../client';
import { reannounceAll, wipeAllPublicChannels } from './announcer';
import { pino } from 'pino';
import * as db from '../database';
import { formatRenamedFilename, normalizeTitleInput, parseFilename } from '../file_parser';
import {
  createStagingCorrection,
  getStagingCorrection,
  updateStagingCorrection,
  removeStagingCorrection,
  getAllStagingCorrections,
  getMatchingStagingCorrections,
  clearAllStagingCorrections,
  createAnnounceCorrection,
  getAnnounceCorrection,
  updateAnnounceCorrection,
  removeAnnounceCorrection,
  trackCorrectionPromptMessage,
  setFixSession,
  getFixSessionForChat,
  getFixSessionForUser,
  clearFixSession,
} from '../corrections';
import {
  searchTMDBCandidatesWithDiagnostics,
  getTMDBDetails,
  testTmdbConnection,
  cleanSearchQuery,
} from '../tmdb';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getCategoryDisplayName(category: string): string {
  switch (category) {
    case 'movies':
      return 'Movies';
    case 'series':
      return 'Series';
    case 'anime':
      return 'Anime';
    case 'games':
      return 'Games';
    default:
      return category;
  }
}

function buildChannelUrl(channelRef?: string | null, messageId?: number): string | undefined {
  const ref = (channelRef || '').trim();
  if (!ref) return undefined;
  if (ref.startsWith('@')) {
    const uname = ref.slice(1);
    return messageId ? `https://t.me/${uname}/${messageId}` : `https://t.me/${uname}`;
  }
  if (ref.startsWith('-100') && ref.length > 4) {
    const shortId = ref.slice(4);
    return messageId ? `https://t.me/c/${shortId}/${messageId}` : `https://t.me/c/${shortId}/1`;
  }
  return undefined;
}

async function resolveRenamedChannelTarget(category: string): Promise<string> {
  const { RENAMED_CHANNELS } = await import('../renamer');
  return RENAMED_CHANNELS[category] || '';
}

async function isAuthorizedFixer(ctx: any, channelHint?: string): Promise<boolean> {
  const userId = ctx.from?.id?.toString();
  const adminId = getAdminId();
  if (userId && adminId && userId === adminId) return true;

  // Channel post without user from-field inside a known chat
  if (!userId && ctx.channelPost) return true;
  if (!userId) return false;

  const targetChan = channelHint || ctx.chat?.id?.toString();
  if (!targetChan || targetChan === userId) return false;

  try {
    const member = await ctx.telegram.getChatMember(targetChan, Number(userId));
    return ['creator', 'administrator'].includes(member.status);
  } catch {
    return false;
  }
}

let cachedBotUsername = '';

async function getBotUsername(): Promise<string> {
  if (bot.botInfo?.username) return bot.botInfo.username;
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const me = await bot.telegram.getMe();
    cachedBotUsername = me.username || '';
    return cachedBotUsername;
  } catch {
    return '';
  }
}

async function buildInlineSearchButton(
  correctionId: string,
  category: string,
  isChannelContext: boolean,
  prefillQuery = '',
  labelOverride?: string
): Promise<any | null> {
  if (!isChannelContext) {
    const cleanPrefill = prefillQuery.trim();
    const q = cleanPrefill
      ? `tmdb:${correctionId}:${category} ${cleanPrefill}`
      : `tmdb:${correctionId}:${category} `;
    return {
      text: labelOverride || '🔎 Search Inline',
      switch_inline_query_current_chat: q,
    };
  }

  const username = await getBotUsername();
  if (!username) return null;
  return {
    text: labelOverride || '🔎 Search Inline in Bot',
    url: `https://t.me/${username}?start=fix_${correctionId}`,
  };
}

async function sendAdminNotification(
  htmlText: string,
  opts?: {
    channelRef?: string;
    channelMsgId?: number;
    inlineQuery?: string;
  }
) {
  const adminId = getAdminId();
  if (!adminId) return;

  const url = buildChannelUrl(opts?.channelRef, opts?.channelMsgId);
  const keyboard: any[][] = [];

  if (opts?.inlineQuery) {
    keyboard.push([
      {
        text: '🔎 Search Inline',
        switch_inline_query_current_chat: opts.inlineQuery,
      },
    ]);
  }

  const row: any[] = [];
  if (url) {
    row.push({ text: '📢 Open Renamed Channel', url });
  }
  row.push({ text: '✖️ Dismiss', callback_data: 'adm:close' });
  keyboard.push(row);

  await bot.telegram
    .sendMessage(adminId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
    })
    .catch(err => {
      logger.warn({ err }, 'Failed to send admin DM notification');
    });
}

async function cleanupTrackedMessages(chatId?: string | number | null, msgIds?: number[]) {
  if (!chatId || !Array.isArray(msgIds) || msgIds.length === 0) return;
  for (const mid of Array.from(new Set(msgIds))) {
    if (!mid) continue;
    await bot.telegram.deleteMessage(chatId, mid).catch(() => {});
  }
}

export async function promptAdminStagingCorrection(item: {
  sourceChannelId: string;
  sourceMessageId: number;
  sourceFileId?: string;
  originalFileName: string;
  fileSize: number;
  category: string;
  parsedTitle: string;
  parsedYear?: number;
  issue: string;
}) {
  const adminId = getAdminId();
  const renamedChannel = await resolveRenamedChannelTarget(item.category);
  const record = createStagingCorrection({
    ...item,
    targetChannelId: renamedChannel || adminId || undefined,
  });
  const siblings = getMatchingStagingCorrections(record);
  const sizeMB = (item.fileSize / (1024 * 1024)).toFixed(1);
  const batchNote = siblings.length > 1
    ? `\n📦 <b>Matching Staged Files:</b> ${siblings.length} (can batch-fix together)`
    : '';

  const text =
    `🔍 <b>Title Verification Needed</b>\n\n` +
    `📁 <code>${escapeHtml(item.originalFileName)}</code> (${sizeMB} MB)\n` +
    `📂 <b>Category:</b> ${escapeHtml(getCategoryDisplayName(item.category))}\n` +
    `🏷 <b>Detected:</b> ${escapeHtml(item.parsedTitle || 'Unknown')}${item.parsedYear ? ` (${item.parsedYear})` : ''}\n` +
    `⚠️ <b>Issue:</b> ${escapeHtml(item.issue)}${batchNote}`;

  const buttons = [
    [{ text: '✏️ Fix Title', callback_data: `fix_stg:${record.id}` }],
    [{ text: '🗑️ Discard', callback_data: `disc_stg:${record.id}` }],
  ];

  let sentToChannel = false;
  let sentMsgId: number | undefined;

  if (renamedChannel) {
    try {
      const sent = await bot.telegram.sendMessage(renamedChannel, text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      });
      sentToChannel = true;
      sentMsgId = sent.message_id;
      const realChatId = sent.chat?.id?.toString() || renamedChannel;
      updateStagingCorrection(record.id, { targetChannelId: realChatId });
      trackCorrectionPromptMessage('staging', record.id, sentMsgId, false);
    } catch (err) {
      logger.warn({ err, renamedChannel }, 'Failed to post Fix Title prompt in renamed channel; falling back to admin DM');
    }
  }

  if (sentToChannel) {
    if (adminId) {
      const catLabel = getCategoryDisplayName(item.category);
      const notifyText =
        `🔔 <b>Fix Title Needed (${catLabel} Channel)</b>\n\n` +
        `📁 <code>${escapeHtml(item.originalFileName)}</code>\n` +
        `⚠️ ${escapeHtml(item.issue)}\n\n` +
        `<i>Tap 🔎 Search Inline below or open ${escapeHtml(renamedChannel)} to fix it.</i>`;
      await sendAdminNotification(notifyText, {
        channelRef: renamedChannel,
        channelMsgId: sentMsgId,
        inlineQuery: `tmdb:${record.id}:${item.category} `,
      });
    }
    return;
  }

  if (!adminId) {
    logger.warn('Cannot prompt for staging correction: neither renamed channel nor ADMIN_ID available.');
    return;
  }

  updateStagingCorrection(record.id, { targetChannelId: adminId });
  const sentDm = await bot.telegram
    .sendMessage(adminId, text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons },
    })
    .catch(err => {
      logger.error({ err }, 'Failed to send staging correction alert to admin DM');
      return null;
    });
  if (sentDm?.message_id) {
    trackCorrectionPromptMessage('staging', record.id, sentDm.message_id, true);
  }
}

export async function promptAdminAnnounceCorrection(fileData: any) {
  const adminId = getAdminId();
  const renamedChannel = await resolveRenamedChannelTarget(fileData.category);
  const record = createAnnounceCorrection(fileData, 'Cover art (poster) is missing on TMDB', {
    targetChannelId: renamedChannel || adminId || undefined,
  });

  const text =
    `📢 <b>Announcement Held (Missing Poster)</b>\n\n` +
    `🎬 <b>${escapeHtml(fileData.title)}</b>${fileData.year ? ` (${fileData.year})` : ''} (${escapeHtml(getCategoryDisplayName(fileData.category))})\n` +
    `<i>Tap below to match a TMDB title with a poster.</i>`;

  const buttons = [
    [{ text: '✏️ Fix Title', callback_data: `fix_ann:${record.id}` }],
    [{ text: '🗑️ Skip', callback_data: `disc_ann:${record.id}` }],
  ];

  let sentToChannel = false;
  let sentMsgId: number | undefined;

  if (renamedChannel) {
    try {
      const sent = await bot.telegram.sendMessage(renamedChannel, text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      });
      sentToChannel = true;
      sentMsgId = sent.message_id;
      const realChatId = sent.chat?.id?.toString() || renamedChannel;
      updateAnnounceCorrection(record.id, { targetChannelId: realChatId });
      trackCorrectionPromptMessage('announcement', record.id, sentMsgId, false);
    } catch (err) {
      logger.warn({ err, renamedChannel }, 'Failed to post missing poster prompt in renamed channel; falling back to admin DM');
    }
  }

  if (sentToChannel) {
    if (adminId) {
      const catLabel = getCategoryDisplayName(fileData.category);
      const notifyText =
        `🔔 <b>Missing Poster (${catLabel} Channel)</b>\n\n` +
        `🎬 <b>${escapeHtml(fileData.title)}</b>${fileData.year ? ` (${fileData.year})` : ''}\n\n` +
        `<i>Tap 🔎 Search Inline below or open ${escapeHtml(renamedChannel)} to match the right title.</i>`;
      await sendAdminNotification(notifyText, {
        channelRef: renamedChannel,
        channelMsgId: sentMsgId,
        inlineQuery: `tmdb:${record.id}:${fileData.category} `,
      });
    }
    return;
  }

  if (!adminId) {
    logger.warn('Cannot prompt for announcement correction: neither renamed channel nor ADMIN_ID available.');
    return;
  }

  updateAnnounceCorrection(record.id, { targetChannelId: adminId });
  const sentDm = await bot.telegram
    .sendMessage(adminId, text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons },
    })
    .catch(err => {
      logger.error({ err }, 'Failed to send announce correction alert to admin DM');
      return null;
    });
  if (sentDm?.message_id) {
    trackCorrectionPromptMessage('announcement', record.id, sentDm.message_id, true);
  }
}

export function registerAdmin() {
  bot.command('flash', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    
    const confirmation = ctx.payload.trim();
    if (confirmation !== 'NOW') {
      return ctx.reply('⚠️ <b>CRITICAL WARNING</b> ⚠️\n\nThis command will <b>DELETE EVERYTHING</b>:\n1. Every message in all public channels.\n2. All indexed files and data in the database.\n3. All users, likes, and reports.\n\nTo proceed, type: <code>/flash NOW</code>', { parse_mode: 'HTML' });
    }

    const msg = await ctx.reply('🚀 <b>FLASH WIPED INITIATED...</b>\n\n1. Wiping Channels...\n2. Clearing Database...', { parse_mode: 'HTML' });

    try {
      // 1. Wipe Channels
      await wipeAllPublicChannels(ctx);
      
      // 2. Wipe Database
      db.flashWipeDatabase();

      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, undefined, '💥 <b>FLASH COMPLETE</b>\n\nAll channels cleared. Database reset to factory settings.', { parse_mode: 'HTML' });
    } catch (err) {
      logger.error(`Flash wipe failed: ${err}`);
      ctx.reply(`❌ <b>ERROR:</b> Flash wipe failed mid-process. Some data may be partially removed.\n\n<code>${err}</code>`, { parse_mode: 'HTML' });
    }
  });

  bot.command('setadmin', async (ctx) => {
    const currentAdminId = getAdminId();
    if (ctx.from.id.toString() !== currentAdminId) {
      return ctx.reply('Forbidden.');
    }
    
    const newAdminId = ctx.payload.trim();
    if (!newAdminId || !/^\d+$/.test(newAdminId)) {
      return ctx.reply('Usage: /setadmin <user_id>');
    }
    
    db.setConfig('ADMIN_ID', newAdminId);
    ctx.reply(`✅ <b>Admin ID updated!</b>\n\nNew Admin: <code>${newAdminId}</code>\n\n<i>Note: You may lose access if this is not your ID.</i>`, { parse_mode: 'HTML' });
  });

  // Configure or update TMDB API Key / Token
  bot.command(['settmdb', 'tmdbkey'], async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.reply('Forbidden.');
    }

    const newKey = ctx.payload.trim();
    if (!newKey) {
      const current = await testTmdbConnection();
      return ctx.reply(
        `ℹ️ <b>TMDB Key Status</b>\n\n${current.message}\n\n` +
        `To update the key, send: <code>/settmdb &lt;your_tmdb_api_key_or_v4_token&gt;</code>`,
        { parse_mode: 'HTML' }
      );
    }

    // Strip quotes or whitespace
    const cleanedKey = newKey.replace(/^["']|["']$/g, '').trim();
    db.setConfig('TMDB_API_KEY', cleanedKey);

    const testResult = await testTmdbConnection();
    if (testResult.success) {
      return ctx.reply(
        `✅ <b>TMDB API Key Saved & Verified!</b>\n\n${testResult.message}`,
        { parse_mode: 'HTML' }
      );
    } else {
      return ctx.reply(
        `⚠️ <b>TMDB API Key Saved, but connection test failed:</b>\n\n${testResult.message}\n\nPlease verify that the key or Bearer token is valid.`,
        { parse_mode: 'HTML' }
      );
    }
  });

  // Test TMDB API Connection
  bot.command(['testtmdb', 'tmdbstatus'], async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const result = await testTmdbConnection();
    return ctx.reply(
      `🧪 <b>TMDB Connection Test</b>\n\n${result.message}`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('reannounce', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.reply('Forbidden.');
    }
    
    try {
      await reannounceAll(ctx);
    } catch (error) {
      logger.error(`Reannounce command failed: ${error}`);
      ctx.reply('An error occurred during re-announcement.');
    }
  });

  bot.command('sync', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { syncAnnouncements } = await import('./announcer');
    await syncAnnouncements(ctx);
  });

  bot.command('cloudsync', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const msg = await ctx.reply('🚀 <b>Initiating Cloud Sync...</b>\n\nMoving indices to Firestore...', { parse_mode: 'HTML' });
    
    try {
      const { syncSqliteToFirestore } = await import('../../services/firebaseService');
      const { db: localDb } = await import('../database');
      await syncSqliteToFirestore(localDb);
      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, undefined, '✅ <b>Cloud Sync Complete</b>\n\nAll existing indices and announcements are now persistent in Firestore.', { parse_mode: 'HTML' });
    } catch (err) {
      logger.error(`Cloud sync failed: ${err}`);
      ctx.reply(`❌ <b>Cloud Sync Failed:</b> ${err}`);
    }
  });

  bot.command('repair', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const statusMsg = await ctx.reply('⏳ <b>Repairing Metadata...</b>\n\nRe-parsing filenames and syncing with TMDB...', { parse_mode: 'HTML' });
    
    try {
      const repairedCount = await db.repairTitles();
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `✅ <b>Repair Complete</b>\n\nProcessed <b>${repairedCount}</b> items. Titles and metadata unified using TMDB.`, { parse_mode: 'HTML' });
    } catch (err) {
      logger.error(`Repair failed: ${err}`);
      ctx.reply('❌ Repair task failed.');
    }
  });

  bot.command('scan', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const parts = ctx.payload.split(' ');
    const category = parts[0];
    const limit = parseInt(parts[1]) || 100;
    
    if (!['movies', 'series', 'anime', 'games'].includes(category)) {
      return ctx.reply('Usage: /scan <category> [limit]\n\nCategories: movies, series, anime, games');
    }
    
    const { scanChannel } = await import('./indexer');
    await scanChannel(ctx, category, limit);
  });

  bot.command('stats', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    
    const { getStats } = await import('../database');
    const stats = getStats();
    
    if (!stats) {
      return ctx.reply('❌ <b>Error:</b> Failed to fetch database statistics.', { parse_mode: 'HTML' });
    }
    
    ctx.reply(
      `📊 <b>🤡 Vinehill Admin Stats</b>\n\n` +
      `📦 <b>Total Files:</b> ${stats.totalFiles}\n` +
      `👥 <b>Total Users:</b> ${stats.totalUsers}\n` +
      `📈 <b>Today's Requests:</b> ${stats.todayRequests}\n` +
      `❤️ <b>Total Likes:</b> ${stats.totalLikes}\n\n` +
      `🎬 <b>Movies:</b> ${stats.movies}\n` +
      `📺 <b>Series:</b> ${stats.series}\n` +
      `🍜 <b>Anime:</b> ${stats.anime}\n` +
      `🎮 <b>Games:</b> ${stats.games}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  });

  bot.command('broadcast', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const msg = ctx.payload;
    if (!msg) return ctx.reply('Usage: /broadcast <message>');
    
    const { getAllUserIds } = await import('../database');
    const userIds = getAllUserIds();
    ctx.reply(`📢 <b>🤡 Starting Broadcast...</b>\n\nTargeting <b>${userIds.length}</b> users.`, { parse_mode: 'HTML' });
    
    let success = 0;
    let failed = 0;
    
    for (const id of userIds) {
      try {
        await ctx.telegram.sendMessage(id, `📢 <b>🤡 ANNOUNCEMENT</b>\n\n${msg}`, { parse_mode: 'HTML' });
        success++;
      } catch (err) {
        failed++;
      }
      if (success % 20 === 0) await new Promise(r => setTimeout(r, 1000));
    }
    
    ctx.reply(`🏁 <b>🤡 Broadcast Finished</b>\n\n✅ Success: ${success}\n❌ Failed: ${failed}`, { parse_mode: 'HTML' });
  });
  
  bot.command('checkgaps', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    
    const db = await import('../database');
    const series = db.db.prepare("SELECT DISTINCT title, category FROM files WHERE category IN ('series', 'anime')").all() as { title: string, category: string }[];
    
    if (series.length === 0) return ctx.reply('No series or anime found to check.');
    
    let report = '⚠️ <b>Missing Episodes Report</b>\n\n';
    let foundGaps = false;

    for (const item of series) {
      const gaps = db.checkSeriesGaps(item.title, item.category);
      if (gaps.length > 0) {
        foundGaps = true;
        report += `• <b>${item.title}</b> (${item.category})\n`;
        for (const g of gaps) {
          report += `  Season ${g.season}: ${g.missing.join(', ')}\n`;
        }
        report += '\n';
      }
      
      // Split large messages
      if (report.length > 3500) {
        await ctx.reply(report, { parse_mode: 'HTML' });
        report = '';
      }
    }

    if (!foundGaps) {
      ctx.reply('✅ No missing episodes found in any series or anime.');
    } else if (report.length > 0) {
      ctx.reply(report, { parse_mode: 'HTML' });
    }
  });

  function formatSizeCompact(bytes: number): string {
    if (!bytes || bytes <= 0) return '';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
  }

  async function renderLibraryBrowser(ctx: any, isEdit = true) {
    const recent = db.db.prepare(`
      SELECT title, category, year, COUNT(*) as file_count
      FROM files
      WHERE file_id IS NOT NULL AND file_id != ''
      GROUP BY title, category
      ORDER BY MAX(added_at) DESC
      LIMIT 10
    `).all() as any[];

    if (recent.length === 0) {
      const msg = 'ℹ️ Library is empty.';
      return isEdit
        ? ctx.editMessageText(msg, { reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'nav:admin' }]] } }).catch(() => ctx.reply(msg))
        : ctx.reply(msg);
    }

    const buttons = recent.map(r => {
      const ref = db.encodeMediaRef(r.category, r.title);
      return [{
        text: `🗂 ${db.cleanTitle(r.title).slice(0, 26)} (${r.category} • ${r.file_count})`,
        callback_data: `adm_lib:${ref}`
      }];
    });
    buttons.push([{ text: '⬅️ Back', callback_data: 'nav:admin' }]);

    const text =
      `🗂 <b>Library File Manager</b>\n\n` +
      `Recent titles below, or send <code>/delete &lt;title&gt;</code> to search:`;

    if (isEdit) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
        .catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  async function renderLibraryInspector(ctx: any, title: string, category: string, isEdit = true) {
    const files = db.getFilesForTitle(title, category);
    const ref = db.encodeMediaRef(category, title);

    if (files.length === 0) {
      const emptyMsg = `ℹ️ No indexed files left for <b>${db.cleanTitle(title)}</b>.`;
      const kb = [[{ text: '⬅️ Library', callback_data: 'adm:library' }, { text: '⚙️ Dashboard', callback_data: 'nav:admin' }]];
      return isEdit
        ? ctx.editMessageText(emptyMsg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => ctx.reply(emptyMsg, { parse_mode: 'HTML' }))
        : ctx.reply(emptyMsg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
    }

    const buttons: any[][] = [];
    const distinctQualities = Array.from(
      new Set(files.map(f => (f.quality && f.quality !== 'Unknown' ? f.quality.toUpperCase() : 'UNKNOWN')))
    );

    if (category === 'series' || category === 'anime') {
      const seasonCounts = new Map<number, number>();
      for (const f of files) {
        const s = f.season ?? 0;
        seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
      }

      let row: any[] = [];
      for (const [s, count] of Array.from(seasonCounts.entries()).sort((a, b) => a[0] - b[0])) {
        row.push({
          text: `📁 S${String(s).padStart(2, '0')} (${count})`,
          callback_data: `adm_libs:${s}:${ref}`
        });
        if (row.length === 2) {
          buttons.push(row);
          row = [];
        }
      }
      if (row.length > 0) buttons.push(row);

      if (distinctQualities.length > 1) {
        const qRow = distinctQualities.slice(0, 3).map(q => ({
          text: `🗑️ All ${q === 'UNKNOWN' ? 'Standard' : q}`,
          callback_data: `adm_delq:${q}:all:${ref}`
        }));
        buttons.push(qRow);
      }
    } else {
      for (const f of files.slice(0, 12)) {
        const q = f.quality && f.quality !== 'Unknown' ? f.quality : 'Standard';
        const a = db.getEffectiveAudioType(f);
        const aTag = a ? ` [${a}]` : '';
        const sz = formatSizeCompact(f.file_size);
        buttons.push([{
          text: `🗑️ ${q}${aTag}${sz ? ` (${sz})` : ''}`,
          callback_data: `adm_delfile:${f.id}:${ref}`
        }]);
      }
    }

    buttons.push([{ text: '🗑️ Delete Entire Title', callback_data: `adm_del_conf:${ref}` }]);
    buttons.push([
      { text: '⬅️ Library', callback_data: 'adm:library' },
      { text: '⚙️ Dashboard', callback_data: 'nav:admin' }
    ]);

    const text =
      `🗂 <b>${db.cleanTitle(title)}</b> (${category})\n` +
      `📦 ${files.length} file(s) • Qualities: ${distinctQualities.map(q => q === 'UNKNOWN' ? 'Standard' : q).join(', ')}`;

    if (isEdit) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
        .catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  async function renderSeasonInspector(ctx: any, title: string, season: number, category: string, isEdit = true) {
    const files = db.getSeasonFiles(title, season, category);
    const ref = db.encodeMediaRef(category, title);

    if (files.length === 0) {
      return renderLibraryInspector(ctx, title, category, isEdit);
    }

    const buttons: any[][] = [];
    let row: any[] = [];
    const seasonQualities = new Set<string>();

    for (const f of files.slice(0, 20)) {
      const q = f.quality && f.quality !== 'Unknown' ? f.quality : '';
      const a = db.getEffectiveAudioType(f);
      const aTag = a ? ` ${a}` : '';
      seasonQualities.add(q ? q.toUpperCase() : 'UNKNOWN');
      const sz = formatSizeCompact(f.file_size);
      const label = `🗑️ Ep ${f.episode ?? '?'}${q ? ` ${q}` : ''}${aTag}${sz ? ` (${sz})` : ''}`;
      row.push({ text: label, callback_data: `adm_delfile:${f.id}:${ref}` });
      if (row.length === 2) {
        buttons.push(row);
        row = [];
      }
    }
    if (row.length > 0) buttons.push(row);

    if (seasonQualities.size > 1) {
      const qRow = Array.from(seasonQualities).slice(0, 3).map(q => ({
        text: `🗑️ S${season} ${q === 'UNKNOWN' ? 'Standard' : q}`,
        callback_data: `adm_delq:${q}:${season}:${ref}`
      }));
      buttons.push(qRow);
    }

    buttons.push([
      { text: `🗑️ Delete Season ${season}`, callback_data: `adm_delsn:${season}:${ref}` },
      { text: '⬅️ All Seasons', callback_data: `adm_lib:${ref}` }
    ]);

    const text =
      `📁 <b>${db.cleanTitle(title)}</b> • Season ${season}\n` +
      `📦 ${files.length} file(s)${files.length > 20 ? ' (showing first 20)' : ''}\nTap a file to remove it:`;

    if (isEdit) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
        .catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  bot.command(['delete', 'manage', 'library'], async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const query = ctx.payload.trim();
    if (!query) return renderLibraryBrowser(ctx, false);

    const results = db.db.prepare(
      "SELECT title, category, year, COUNT(*) as file_count FROM files WHERE title LIKE ? AND file_id IS NOT NULL AND file_id != '' GROUP BY title, category LIMIT 10"
    ).all(`%${query}%`) as any[];

    if (results.length === 0) return ctx.reply('No matches found.');

    const buttons = results.map(r => {
      const ref = db.encodeMediaRef(r.category, r.title);
      return [
        { text: `🗂 ${db.cleanTitle(r.title).slice(0, 22)} (${r.file_count})`, callback_data: `adm_lib:${ref}` },
        { text: '🗑️ Delete All', callback_data: `adm_del_conf:${ref}` }
      ];
    });

    ctx.reply(`🗂 <b>Matches for "${query}"</b>\nSelect to manage files or delete all:`, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    });
  });

  bot.action('adm:library', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    await renderLibraryBrowser(ctx, true);
  });

  bot.action(/^adm_lib:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const resolved = db.resolveMediaRef(ctx.match[1]);
    if (!resolved) return ctx.answerCbQuery('Invalid item', { show_alert: true });
    await renderLibraryInspector(ctx, resolved.title, resolved.category, true);
  });

  bot.action(/^adm_libs:(\d+):(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const season = parseInt(ctx.match[1], 10);
    const resolved = db.resolveMediaRef(ctx.match[2]);
    if (!resolved) return ctx.answerCbQuery('Invalid item', { show_alert: true });
    await renderSeasonInspector(ctx, resolved.title, season, resolved.category, true);
  });

  bot.action(/^adm_delfile:(\d+):(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const fileRowId = parseInt(ctx.match[1], 10);
    const resolved = db.resolveMediaRef(ctx.match[2]);
    const res = db.deleteFileById(fileRowId);

    if (res.changes === 0 || !res.file) {
      await ctx.answerCbQuery('File already removed');
    } else {
      await ctx.answerCbQuery('🗑️ File removed');
      if (res.remaining === 0) {
        const announcer = await import('./announcer');
        await announcer.deleteAnnouncementsByTitle(res.file.title, res.file.category);
      }
    }

    if (res.file && res.file.season != null && ['series', 'anime'].includes(res.file.category) && res.remaining > 0) {
      await renderSeasonInspector(ctx, res.file.title, res.file.season, res.file.category, true);
    } else if (resolved) {
      await renderLibraryInspector(ctx, resolved.title, resolved.category, true);
    }
  });

  bot.action(/^adm_delsn:(\d+):(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const season = parseInt(ctx.match[1], 10);
    const resolved = db.resolveMediaRef(ctx.match[2]);
    if (!resolved) return ctx.answerCbQuery('Invalid item');

    const res = db.deleteSeasonFiles(resolved.title, season, resolved.category);
    if (res.remaining === 0) {
      const announcer = await import('./announcer');
      await announcer.deleteAnnouncementsByTitle(resolved.title, resolved.category);
    }
    await ctx.answerCbQuery(`🗑️ Deleted Season ${season} (${res.changes} files)`);
    await renderLibraryInspector(ctx, resolved.title, resolved.category, true);
  });

  bot.action(/^adm_delq:([^:]+):([^:]+):(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const qualityKey = ctx.match[1];
    const seasonScope = ctx.match[2];
    const resolved = db.resolveMediaRef(ctx.match[3]);
    if (!resolved) return ctx.answerCbQuery('Invalid item');

    const seasonNum = seasonScope === 'all' ? null : parseInt(seasonScope, 10);
    const dbQuality = qualityKey === 'UNKNOWN' ? 'Unknown' : qualityKey;
    const res = db.deleteQualityFiles(resolved.title, resolved.category, dbQuality, seasonNum);

    if (res.remaining === 0) {
      const announcer = await import('./announcer');
      await announcer.deleteAnnouncementsByTitle(resolved.title, resolved.category);
    }
    await ctx.answerCbQuery(`🗑️ Deleted ${res.changes} file(s)`);

    if (seasonNum !== null && res.remaining > 0) {
      await renderSeasonInspector(ctx, resolved.title, seasonNum, resolved.category, true);
    } else {
      await renderLibraryInspector(ctx, resolved.title, resolved.category, true);
    }
  });

  bot.action(/^adm_del_conf:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;

    const resolved = db.resolveMediaRef(ctx.match[1]);
    if (!resolved) return ctx.answerCbQuery('Invalid Data');

    const { category, title } = resolved;
    const announcer = await import('./announcer');

    await announcer.deleteAnnouncementsByTitle(title, category);
    db.deleteMediaByTitle(title, category);

    await ctx.answerCbQuery('✅ Deleted');
    await ctx.editMessageText(
      `🗑️ <b>Deleted:</b> ${db.cleanTitle(title)} (${category})`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '⬅️ Library', callback_data: 'adm:library' }, { text: '⚙️ Dashboard', callback_data: 'nav:admin' }]] }
      }
    ).catch(() => {});
  });

  bot.command('purge', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const result = db.purgeEmptyFiles();
    ctx.reply(`🧹 <b>Purge Complete:</b> removed ${result.changes} empty entries.`, { parse_mode: 'HTML' });
  });

  bot.command('deletelink', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const input = ctx.payload;
    if (!input) return ctx.reply('Usage: /deletelink <link_or_code>');

    let encodedPayload = input.trim();
    if (input.includes('?start=')) {
      encodedPayload = input.split('?start=')[1].split('&')[0];
    }

    const resolved = db.resolveMediaRef(encodedPayload);
    if (!resolved) {
      return ctx.reply('❌ <b>Invalid link payload.</b>', { parse_mode: 'HTML' });
    }

    const { category, title } = resolved;
    const announcer = await import('./announcer');
    await announcer.deleteAnnouncementsByTitle(title, category);
    db.deleteMediaByTitle(title, category);

    ctx.reply(`✅ <b>Deleted:</b> ${db.cleanTitle(title)} (${category})`, { parse_mode: 'HTML' });
  });

  // Helper for force-sub state
  function isForceSubEnabled(): boolean {
    const val = db.getConfig('FORCE_SUB_ENABLED');
    return val !== 'false' && val !== 'off';
  }

  async function getDashboardView() {
    const isEnabled = isForceSubEnabled();
    const stats = db.getStats();
    const unresolvedFailures = db.getUnresolvedFailedCount();
    const stagingCount = getAllStagingCorrections().length;
    const { getActiveRenameJob, getRenameQueue } = await import('../renamer');
    const activeJob = getActiveRenameJob();
    const queuedJobs = getRenameQueue();
    const totalRenameJobs = (activeJob ? 1 : 0) + queuedJobs.length;

    let text =
      `⚙️ <b>Vinehill Admin</b>\n\n` +
      `📢 <b>Channel Check:</b> ${isEnabled ? '🟢 ON' : '🔴 OFF'}\n` +
      `📦 <b>Library:</b> ${stats?.totalFiles ?? 0} files • ${stats?.totalUsers ?? 0} users\n` +
      `⚡ <b>Rename Queue:</b> ${totalRenameJobs}${activeJob ? ` (${activeJob.originalFileName.slice(0, 22)})` : ''}\n` +
      `📋 <b>Pending Staging:</b> ${stagingCount}\n` +
      `🚨 <b>Failed Downloads:</b> ${unresolvedFailures}`;

    const buttons: any[][] = [
      [
        { text: `⚡ Rename Queue (${totalRenameJobs})`, callback_data: 'adm:rqueue' },
        { text: `📋 Staging (${stagingCount})`, callback_data: 'adm:staging' }
      ],
      [
        { text: `⚠️ Failed (${unresolvedFailures})`, callback_data: 'adm:failed' },
        { text: '🚩 Reports', callback_data: 'adm:reports' }
      ],
      [
        { text: '🗂 Manage Library', callback_data: 'adm:library' },
        { text: `📢 Join Check: ${isEnabled ? '🟢 ON' : '🔴 OFF'}`, callback_data: 'adm_toggle_forcesub' }
      ],
      [
        { text: '📊 Stats', callback_data: 'adm:stats' },
        { text: '🔄 Sync', callback_data: 'adm:sync' },
        { text: '🧹 Purge', callback_data: 'adm:purge' }
      ],
      [{ text: '❌ Close', callback_data: 'adm:close' }]
    ];

    return { text, buttons };
  }

  // /admin command & nav:admin callback
  bot.command('admin', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { text, buttons } = await getDashboardView();
    ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
  });

  bot.action('nav:admin', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { text, buttons } = await getDashboardView();
    ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }).catch(() => {
      ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    });
  });

  // /cancelrename and /abort commands for manual cancellation
  bot.command(['cancelrename', 'abort'], async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { cancelActiveRenameJob, getActiveRenameJob } = await import('../renamer');
    const active = getActiveRenameJob();
    if (!active) {
      return ctx.reply('ℹ️ No active rename running.');
    }
    cancelActiveRenameJob();
    ctx.reply(`🛑 Cancelling <code>${active.originalFileName}</code>...`, { parse_mode: 'HTML' });
  });

  // Toggle Force-Sub Action
  bot.action('adm_toggle_forcesub', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const current = isForceSubEnabled();
    const nextVal = current ? 'false' : 'true';
    db.setConfig('FORCE_SUB_ENABLED', nextVal);

    await ctx.answerCbQuery(`Channel Check: ${nextVal === 'true' ? '🟢 ON' : '🔴 OFF'}`);

    const { text, buttons } = await getDashboardView();
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  });

  // /forcesub & /checkchannel commands
  bot.command(['forcesub', 'checkchannel'], async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const arg = ctx.payload.trim().toLowerCase();
    let isEnabled = isForceSubEnabled();

    if (arg === 'on' || arg === 'enable' || arg === 'true') {
      db.setConfig('FORCE_SUB_ENABLED', 'true');
      isEnabled = true;
    } else if (arg === 'off' || arg === 'disable' || arg === 'false') {
      db.setConfig('FORCE_SUB_ENABLED', 'false');
      isEnabled = false;
    } else if (arg === 'toggle') {
      const next = isEnabled ? 'false' : 'true';
      db.setConfig('FORCE_SUB_ENABLED', next);
      isEnabled = !isEnabled;
    }

    const { text, buttons } = await getDashboardView();
    return ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    });
  });

  // Dashboard quick actions
  bot.action('adm:stats', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const stats = db.getStats();
    if (!stats) return ctx.reply('Error loading stats.');

    ctx.reply(
      `📊 <b>Vinehill Stats</b>\n\n` +
      `📦 Files: ${stats.totalFiles} • 👥 Users: ${stats.totalUsers}\n` +
      `📈 Today: ${stats.todayRequests} • ❤️ Likes: ${stats.totalLikes}\n` +
      `🎬 ${stats.movies} • 📺 ${stats.series} • 🍜 ${stats.anime} • 🎮 ${stats.games}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  });

  bot.action('adm:sync', async (ctx) => {
    await ctx.answerCbQuery('Syncing...').catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { syncAnnouncements } = await import('./announcer');
    await syncAnnouncements(ctx);
  });

  bot.action('adm:purge', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    const result = db.purgeEmptyFiles();
    ctx.reply(`🧹 Removed ${result.changes} orphaned file entries.`);
  });

  // Rename Queue Management View
  async function showRenameQueueView(ctx: any, isEdit = true) {
    const { getActiveRenameJob, getRenameQueue } = await import('../renamer');
    const active = getActiveRenameJob();
    const queue = getRenameQueue();

    if (!active && queue.length === 0) {
      const msg = '⚡ <b>Rename Queue</b>\n\nNo active or queued jobs.';
      const kb = [[{ text: '⬅️ Back', callback_data: 'nav:admin' }]];
      return isEdit
        ? ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => ctx.reply(msg, { parse_mode: 'HTML' }))
        : ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
    }

    let text = `⚡ <b>Rename Queue</b>\n\n`;
    const buttons: any[][] = [];

    if (active) {
      text += `▶️ <b>Active:</b> <code>${active.originalFileName}</code>\n\n`;
      buttons.push([{ text: `🛑 Cancel Active`, callback_data: `cancel_rename:${active.id}` }]);
    }

    if (queue.length > 0) {
      text += `<b>Queued (${queue.length}):</b>\n`;
      queue.slice(0, 8).forEach((j, idx) => {
        const mb = (j.fileSize / (1024 * 1024)).toFixed(0);
        text += `${idx + 1}. <code>${j.originalFileName.slice(0, 32)}</code> (${mb} MB)\n`;
        const row: any[] = [];
        if (idx > 0 && j.id) {
          row.push({ text: `⬆️ Next #${idx + 1}`, callback_data: `rq_up:${j.id}` });
        }
        if (j.id) {
          row.push({ text: `🛑 Remove #${idx + 1}`, callback_data: `rq_del:${j.id}` });
        }
        if (row.length > 0) buttons.push(row);
      });
    }

    buttons.push([{ text: '🛑 Cancel & Clear All', callback_data: 'rq_clear_all' }]);
    buttons.push([
      { text: '🔄 Refresh', callback_data: 'adm:rqueue' },
      { text: '⬅️ Back', callback_data: 'nav:admin' }
    ]);

    if (isEdit) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
        .catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  bot.action('adm:rqueue', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    await showRenameQueueView(ctx, true);
  });

  bot.action(/^rq_up:(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { prioritizeRenameJob } = await import('../renamer');
    const ok = prioritizeRenameJob(ctx.match[1]);
    await ctx.answerCbQuery(ok ? '⬆️ Moved to top of queue' : 'Job not in queue');
    await showRenameQueueView(ctx, true);
  });

  bot.action(/^rq_del:(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { removeQueuedRenameJob } = await import('../renamer');
    const removed = removeQueuedRenameJob(ctx.match[1]);
    await ctx.answerCbQuery(removed ? '🛑 Removed from queue' : 'Job not in queue');
    await showRenameQueueView(ctx, true);
  });

  bot.action('rq_clear_all', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const { cancelAllRenameJobs } = await import('../renamer');
    const res = cancelAllRenameJobs();
    await ctx.answerCbQuery(`🛑 Cleared ${res.clearedQueue} queued${res.cancelledActive ? ' & cancelled active' : ''}`);
    await showRenameQueueView(ctx, true);
  });

  // Pending Staging Queue View
  async function showStagingQueueView(ctx: any, isEdit = true) {
    const items = getAllStagingCorrections();
    if (items.length === 0) {
      const msg = '📋 <b>Pending Staging</b>\n\nNo files waiting for verification.';
      const kb = [[{ text: '⬅️ Back', callback_data: 'nav:admin' }]];
      return isEdit
        ? ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => ctx.reply(msg, { parse_mode: 'HTML' }))
        : ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
    }

    let text = `📋 <b>Pending Staging (${items.length})</b>\n\n`;
    const buttons: any[][] = [];

    items.slice(0, 8).forEach((item, idx) => {
      text += `${idx + 1}. <code>${item.originalFileName.slice(0, 34)}</code> (${item.category})\n`;
      buttons.push([
        { text: `✏️ Fix #${idx + 1}`, callback_data: `fix_stg:${item.id}` },
        { text: `🗑️ Discard #${idx + 1}`, callback_data: `disc_stg:${item.id}` }
      ]);
    });

    if (items.length > 1) {
      buttons.push([{ text: `🗑️ Discard All (${items.length})`, callback_data: 'disc_stg_all' }]);
    }
    buttons.push([{ text: '⬅️ Back', callback_data: 'nav:admin' }]);

    if (isEdit) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
        .catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  bot.action('adm:staging', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    await showStagingQueueView(ctx, true);
  });

  bot.action('disc_stg_all', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    const cleared = clearAllStagingCorrections();
    await ctx.answerCbQuery(`🗑️ Discarded ${cleared} staged file(s)`);
    await showStagingQueueView(ctx, true);
  });

  // Push-Retry helper for Failed User Downloads
  async function retrySingleFailedDelivery(f: any): Promise<{ ok: boolean; errorReason?: string }> {
    let targetFiles: any[] = [];

    if (f.file_id) {
      const exact = db.db.prepare("SELECT * FROM files WHERE file_id = ? LIMIT 1").get(f.file_id) as any;
      if (exact) targetFiles = [exact];
    }

    if (targetFiles.length === 0) {
      let pool = db.getFilesForTitle(f.title, f.category);
      if (pool.length === 0) {
        pool = db.findAlternativeMedia(f.title, f.category);
      }
      if (f.season != null) {
        const bySeason = pool.filter(row => row.season === f.season);
        if (bySeason.length > 0) pool = bySeason;
      }
      if (f.episode != null) {
        const byEp = pool.filter(row => row.episode === f.episode);
        if (byEp.length > 0) pool = byEp;
      }
      if (f.quality && !/^(STANDARD|UNKNOWN)$/i.test(f.quality)) {
        const byQ = pool.filter(row => (row.quality || '').toUpperCase() === f.quality.toUpperCase());
        if (byQ.length > 0) pool = byQ;
      }
      targetFiles = pool.slice(0, 5);
    }

    if (targetFiles.length === 0) {
      return { ok: false, errorReason: 'File not found in library' };
    }

    const { deliverSingleFileToChat } = await import('./download');
    const sentMsgIds: number[] = [];
    let lastError = 'Delivery failed';

    for (const row of targetFiles) {
      const { sent, errorReason } = await deliverSingleFileToChat(bot.telegram, f.user_id, row);
      if (sent?.message_id) {
        sentMsgIds.push(sent.message_id);
        await new Promise(r => setTimeout(r, 500));
      } else {
        lastError = errorReason || lastError;
      }
    }

    if (sentMsgIds.length === 0) {
      return { ok: false, errorReason: lastError };
    }

    db.saveDelivery(f.user_id, targetFiles.map(t => t.file_id), sentMsgIds, new Date(Date.now() + 5 * 60 * 1000));
    setTimeout(async () => {
      for (const mid of sentMsgIds) {
        await bot.telegram.deleteMessage(f.user_id, mid).catch(() => {});
      }
    }, 5 * 60 * 1000);

    db.resolveFailedDelivery(f.id, 'retried_ok');
    return { ok: true };
  }

  // View Failed Deliveries Log
  const showFailedDeliveriesView = async (ctx: any, isEdit = false) => {
    const failures = db.getRecentFailedDeliveries(10);
    if (failures.length === 0) {
      const emptyMsg = '✅ <b>No failed downloads recorded.</b>';
      if (isEdit) {
        return ctx.editMessageText(emptyMsg, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'nav:admin' }]] }
        }).catch(() => ctx.reply(emptyMsg, { parse_mode: 'HTML' }));
      }
      return ctx.reply(emptyMsg, { parse_mode: 'HTML' });
    }

    let text = `🚨 <b>Failed Downloads (${failures.length})</b>\n\n`;
    const buttons: any[][] = [];

    failures.forEach((f: any) => {
      const userStr = f.username ? `@${f.username}` : (f.first_name || `${f.user_id}`);
      const statusIcon = f.status === 'pending' ? '🔴' : '🟢';
      const seStr = (f.season != null && f.episode != null) ? ` S${String(f.season).padStart(2, '0')}E${String(f.episode).padStart(2, '0')}` : '';
      text += `${statusIcon} <b>#${f.id}</b> ${db.cleanTitle(f.title)}${seStr} — ${userStr}\n<code>${f.error_reason}</code>\n\n`;

      if (f.status === 'pending') {
        buttons.push([
          { text: `🔄 Retry #${f.id}`, callback_data: `adm_retry:${f.id}` },
          { text: `✅ Resolve #${f.id}`, callback_data: `adm_res:${f.id}` }
        ]);
      }
    });

    buttons.push([
      { text: '🔄 Retry All Pending', callback_data: 'adm_retry_all' },
      { text: '✅ Resolve All', callback_data: 'adm_res_all' }
    ]);
    buttons.push([{ text: '⬅️ Back', callback_data: 'nav:admin' }]);

    if (isEdit) {
      await ctx.editMessageText(text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
      }).catch(() => ctx.reply(text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
    } else {
      await ctx.reply(text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
      });
    }
  };

  bot.command('failed', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) return;
    await showFailedDeliveriesView(ctx, false);
  });

  bot.action('adm:failed', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from.id.toString() !== getAdminId()) return;
    await showFailedDeliveriesView(ctx, true);
  });

  // Push-Retry single failure to waiting user
  bot.action(/^adm_retry:(\d+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const id = parseInt(ctx.match[1], 10);
    const f = db.getFailedDeliveryById(id);
    if (!f) {
      return ctx.answerCbQuery('Record not found', { show_alert: true });
    }

    await ctx.answerCbQuery('🔄 Sending file to user...').catch(() => {});
    const res = await retrySingleFailedDelivery(f);

    const msgText = (ctx.callbackQuery?.message as any)?.text || '';
    if (msgText.includes('Delivery Failed #')) {
      if (res.ok) {
        await ctx.editMessageText(`✅ <b>Retry #${id} Delivered</b>\nSent <b>${db.cleanTitle(f.title)}</b> to user <code>${f.user_id}</code>.`, { parse_mode: 'HTML' }).catch(() => {});
      } else {
        await ctx.reply(`❌ Retry #${id} failed: <code>${res.errorReason}</code>`, { parse_mode: 'HTML' }).catch(() => {});
      }
      return;
    }

    if (!res.ok) {
      await ctx.reply(`❌ Retry #${id} failed: <code>${res.errorReason}</code>`, { parse_mode: 'HTML' }).catch(() => {});
    }
    await showFailedDeliveriesView(ctx, true);
  });

  // Bulk Push-Retry all pending failures
  bot.action('adm_retry_all', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const pending = db.getPendingFailedDeliveries(50);
    if (pending.length === 0) {
      return ctx.answerCbQuery('✅ No pending failures.');
    }

    await ctx.answerCbQuery(`🔄 Retrying ${pending.length} failure(s)...`).catch(() => {});
    let okCount = 0;
    let failCount = 0;

    for (const f of pending) {
      const res = await retrySingleFailedDelivery(f);
      if (res.ok) okCount++;
      else failCount++;
    }

    await showFailedDeliveriesView(ctx, true);
    await ctx.reply(`🔄 <b>Bulk Retry Complete:</b> ✅ ${okCount} delivered • ❌ ${failCount} failed`, { parse_mode: 'HTML' }).catch(() => {});
  });

  // Resolve single failure
  bot.action(/^adm_res:(\d+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const id = parseInt(ctx.match[1], 10);
    db.resolveFailedDelivery(id, 'admin_resolved');
    await ctx.answerCbQuery('✅ Resolved');

    const msgText = (ctx.callbackQuery?.message as any)?.text || '';
    if (msgText.includes('Delivery Failed #')) {
      await ctx.editMessageText(`✅ <b>Failure #${id} resolved.</b>`, { parse_mode: 'HTML' }).catch(() => {});
      return;
    }

    await showFailedDeliveriesView(ctx, true);
  });

  // Resolve all pending failures
  bot.action('adm_res_all', async (ctx) => {
    if (ctx.from.id.toString() !== getAdminId()) {
      return ctx.answerCbQuery('Forbidden', { show_alert: true });
    }
    const failures = db.getPendingFailedDeliveries(50);
    failures.forEach((f: any) => db.resolveFailedDelivery(f.id, 'admin_resolved'));
    await ctx.answerCbQuery('✅ All resolved');
    await showFailedDeliveriesView(ctx, true);
  });

  // Cancel ongoing download & rename pipeline via inline button
  bot.action(/^cancel_rename:(.+)$/, async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;

    let isAuthorized = userId.toString() === getAdminId();
    const jobId = ctx.match[1];
    const { cancelActiveRenameJob, getActiveRenameJob, RENAMED_CHANNELS } = await import('../renamer');
    const active = getActiveRenameJob();

    if (!isAuthorized && active) {
      const channelTarget = active.targetChannelId || RENAMED_CHANNELS[active.category];
      if (channelTarget) {
        try {
          const member = await ctx.telegram.getChatMember(channelTarget, userId);
          if (['creator', 'administrator'].includes(member.status)) {
            isAuthorized = true;
          }
        } catch {
          // Fall back if permission query unavailable
        }
      }
    }

    if (!isAuthorized) {
      return ctx.answerCbQuery('⚠️ Only channel admins can cancel this.', { show_alert: true });
    }

    if (!active) {
      return ctx.answerCbQuery('ℹ️ No active rename running.', { show_alert: true });
    }

    const cancelled = cancelActiveRenameJob(jobId);
    if (cancelled) {
      await ctx.answerCbQuery('🛑 Cancelling...', { show_alert: true });
    } else {
      await ctx.answerCbQuery('ℹ️ Job already finished.', { show_alert: false });
    }
  });

  bot.action('adm:close', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await ctx.deleteMessage().catch(() => {});
  });

  async function queueVerifiedStagingItems(items: any[], meta: any) {
    const { queueRenameJob } = await import('../renamer');
    for (const item of items) {
      removeStagingCorrection(item.id);
      queueRenameJob({
        sourceChannelId: item.sourceChannelId,
        sourceMessageId: item.sourceMessageId,
        sourceFileId: item.sourceFileId,
        originalFileName: item.originalFileName,
        fileSize: item.fileSize,
        category: item.category,
        customTitle: meta.title,
        customYear: meta.year,
        verifiedMeta: meta,
      });
    }
  }

  async function scheduleUnifiedPromptCleanup(opts: {
    targetChannelId?: string;
    channelMsgIds?: number[];
    dmMsgIds?: number[];
    currentChatId?: string | number;
    currentMsgId?: number;
    delayMs?: number;
  }) {
    const delayMs = opts.delayMs ?? 3500;
    const adminId = getAdminId();
    const targetChan = opts.targetChannelId;
    const curChat = opts.currentChatId?.toString();

    setTimeout(() => {
      // 1. Clean temporary channel prompts (if correction lived in a renamed channel)
      if (targetChan && targetChan !== adminId) {
        const ids = [
          ...(opts.channelMsgIds || []),
          ...(curChat === targetChan && opts.currentMsgId ? [opts.currentMsgId] : []),
        ];
        cleanupTrackedMessages(targetChan, ids).catch(() => {});
      }

      // 2. Clean temporary DM helper prompts (from ?start=fix_<id> or DM preview card)
      const dmChat = curChat && curChat !== targetChan ? curChat : adminId;
      if (dmChat) {
        const dmIds = [
          ...(opts.dmMsgIds || []),
          ...(curChat === dmChat && opts.currentMsgId ? [opts.currentMsgId] : []),
        ];
        cleanupTrackedMessages(dmChat, dmIds).catch(() => {});
      }
    }, delayMs);
  }

  // Shared resolver for title candidates (from inline preview cards, channel candidate buttons, and DM buttons)
  async function resolveTitleCandidate(
    ctx: any,
    type: 'staging' | 'announcement',
    correctionId: string,
    tmdbId: number,
    categoryHint?: string,
    isEdit = true
  ) {
    let category = categoryHint || 'movies';
    let targetChannelId: string | undefined;
    if (type === 'staging') {
      const p = getStagingCorrection(correctionId);
      if (p) {
        category = p.category;
        targetChannelId = p.targetChannelId;
      }
    } else {
      const p = getAnnounceCorrection(correctionId);
      if (p) {
        category = p.fileData.category;
        targetChannelId = p.targetChannelId;
      }
    }

    if (ctx.answerCbQuery) {
      await ctx.answerCbQuery('⏳ Verifying TMDB...').catch(() => {});
    }

    const meta = await getTMDBDetails(tmdbId, category);
    if (!meta || !meta.poster_url || meta.poster_url.trim().length === 0) {
      const warning = '⚠️ This title has no poster on TMDB. Pick one with cover art.';
      if (ctx.answerCbQuery) {
        return ctx.answerCbQuery(warning, { show_alert: true });
      }
      return ctx.reply(warning);
    }

    clearFixSession({
      userId: ctx.from?.id,
      chatId: ctx.chat?.id,
      correctionId,
    });

    const currentChatId = ctx.chat?.id || targetChannelId;
    const currentMsgId = (ctx.callbackQuery?.message as any)?.message_id || (ctx.message as any)?.message_id;

    if (type === 'staging') {
      const pending = getStagingCorrection(correctionId);
      if (!pending) {
        const msg = '⚠️ Staged job expired or already processed.';
        return isEdit ? ctx.editMessageText(msg).catch(() => ctx.reply(msg)) : ctx.reply(msg);
      }

      const matching = getMatchingStagingCorrections(pending);
      if (matching.length > 1) {
        const batchPrompt =
          `✅ <b>Matched:</b> ${escapeHtml(meta.title || '')} (${meta.year || 'N/A'})\n\n` +
          `📦 Found <b>${matching.length}</b> staged files with "${escapeHtml(pending.parsedTitle)}".\n` +
          `Apply this match to this file only or all ${matching.length}?`;
        const kb = [
          [{ text: `📦 Apply to All ${matching.length} Files`, callback_data: `stg_all:${correctionId}:${tmdbId}:${category}` }],
          [{ text: '📄 This File Only', callback_data: `stg_one:${correctionId}:${tmdbId}:${category}` }],
        ];
        if (isEdit) {
          const edited = await ctx.editMessageText(batchPrompt, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } })
            .catch(() => null);
          if (edited) return;
        }
        const sent = await ctx.reply(batchPrompt, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
        const inChannel = Boolean(currentChatId && currentChatId.toString() === pending.targetChannelId && pending.targetChannelId !== getAdminId());
        if (sent?.message_id) trackCorrectionPromptMessage('staging', correctionId, sent.message_id, !inChannel);
        return;
      }

      const channelIds = [...(pending.promptMessageIds || [])];
      const dmIds = [...(pending.dmPromptMessageIds || [])];
      await queueVerifiedStagingItems([pending], meta);
      const confirmText = `✅ <b>Queued:</b> ${escapeHtml(meta.title || '')} (${meta.year || 'N/A'})\n<code>${escapeHtml(pending.originalFileName)}</code>`;
      if (isEdit) {
        await ctx.editMessageText(confirmText, { parse_mode: 'HTML' }).catch(() => ctx.reply(confirmText, { parse_mode: 'HTML' }));
      } else {
        await ctx.reply(confirmText, { parse_mode: 'HTML' });
      }

      await scheduleUnifiedPromptCleanup({
        targetChannelId: pending.targetChannelId,
        channelMsgIds: channelIds,
        dmMsgIds: dmIds,
        currentChatId,
        currentMsgId,
        delayMs: 3500,
      });

      if (pending.targetChannelId && pending.targetChannelId !== getAdminId()) {
        await sendAdminNotification(
          `✅ <b>Fixed & Queued (${escapeHtml(getCategoryDisplayName(pending.category))})</b>\n\n` +
          `🎬 <b>${escapeHtml(meta.title || '')}</b> (${meta.year || 'N/A'})\n` +
          `📁 <code>${escapeHtml(pending.originalFileName)}</code>`
        );
      }
    } else if (type === 'announcement') {
      const pending = getAnnounceCorrection(correctionId);
      if (!pending) {
        const msg = '⚠️ Announcement expired or already broadcast.';
        return isEdit ? ctx.editMessageText(msg).catch(() => ctx.reply(msg)) : ctx.reply(msg);
      }
      const channelIds = [...(pending.promptMessageIds || [])];
      const dmIds = [...(pending.dmPromptMessageIds || [])];
      removeAnnounceCorrection(correctionId);

      const oldTitle = pending.fileData.title;
      const fileCat = pending.fileData.category;
      const existingParsed = pending.fileData.file_name ? parseFilename(pending.fileData.file_name) : null;
      const updatedFileName = pending.fileData.file_name
        ? (existingParsed?.partNumber != null
            ? pending.fileData.file_name
            : formatRenamedFilename(
                {
                  ...existingParsed!,
                  title: meta.title || pending.fileData.title,
                  year: meta.year || pending.fileData.year,
                  quality: pending.fileData.quality,
                  season: pending.fileData.season,
                  episode: pending.fileData.episode,
                  audioType: pending.fileData.audio_type,
                },
                pending.fileData.file_name
              ))
        : undefined;

      db.db.prepare(`
        UPDATE files 
        SET title = ?, year = ?, poster_url = ?, overview = ?, rating = ?, genres = ?, tmdb_id = ?,
            age_rating = ?, status = ?, runtime = ?, episode_count = ?
        WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND category = ?
      `).run(
        meta.title, meta.year, meta.poster_url, meta.overview, meta.rating, meta.genres, meta.tmdb_id,
        meta.age_rating || null, meta.status || null, meta.runtime || null, meta.episode_count ?? null,
        oldTitle, fileCat
      );

      if (updatedFileName) {
        db.db.prepare(`UPDATE files SET file_name = ? WHERE file_id = ?`).run(updatedFileName, pending.fileData.file_id);
        if (pending.fileData.channel_id && pending.fileData.message_id) {
          await bot.telegram
            .editMessageCaption(pending.fileData.channel_id, pending.fileData.message_id, undefined, `📁 <code>${escapeHtml(updatedFileName)}</code>`, {
              parse_mode: 'HTML',
            })
            .catch(() => {});
        }
        pending.fileData.file_name = updatedFileName;
      }

      pending.fileData.title = meta.title;
      pending.fileData.year = meta.year;
      pending.fileData.poster_url = meta.poster_url;
      pending.fileData.overview = meta.overview;
      pending.fileData.genres = meta.genres;
      pending.fileData.rating = meta.rating;
      pending.fileData.tmdb_id = meta.tmdb_id;
      pending.fileData.age_rating = meta.age_rating;
      pending.fileData.status = meta.status;
      pending.fileData.runtime = meta.runtime;
      pending.fileData.episode_count = meta.episode_count;

      const confirmText = `✅ <b>Verified:</b> ${escapeHtml(meta.title || '')} (${meta.year || 'N/A'})\n📢 Re-announcing now...`;
      if (isEdit) {
        await ctx.editMessageText(confirmText, { parse_mode: 'HTML' }).catch(() => ctx.reply(confirmText, { parse_mode: 'HTML' }));
      } else {
        await ctx.reply(confirmText, { parse_mode: 'HTML' });
      }

      await scheduleUnifiedPromptCleanup({
        targetChannelId: pending.targetChannelId,
        channelMsgIds: channelIds,
        dmMsgIds: dmIds,
        currentChatId,
        currentMsgId,
        delayMs: 3500,
      });

      if (pending.targetChannelId && pending.targetChannelId !== getAdminId()) {
        await sendAdminNotification(
          `✅ <b>Fixed & Re-Announced (${escapeHtml(getCategoryDisplayName(fileCat))})</b>\n\n` +
          `🎬 <b>${escapeHtml(meta.title || '')}</b> (${meta.year || 'N/A'})`
        );
      }

      const { retryAnnounce } = await import('./announcer');
      await retryAnnounce(pending.fileData);
    }
  }

  bot.action(/^stg_one:([^:]+):(\d+)(?::([^:]+))?$/, async (ctx) => {
    const correctionId = ctx.match[1];
    const tmdbId = parseInt(ctx.match[2], 10);
    const categoryHint = ctx.match[3];
    const pending = getStagingCorrection(correctionId);
    if (!pending) return ctx.answerCbQuery('⚠️ Already processed.');
    if (!(await isAuthorizedFixer(ctx, pending.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    await ctx.answerCbQuery('⏳ Queuing file...');
    const meta = await getTMDBDetails(tmdbId, categoryHint || pending.category);
    if (!meta || !meta.poster_url) return ctx.answerCbQuery('⚠️ TMDB lookup failed', { show_alert: true });

    const channelIds = [...(pending.promptMessageIds || [])];
    const dmIds = [...(pending.dmPromptMessageIds || [])];
    const currentChatId = ctx.chat?.id || pending.targetChannelId;
    const currentMsgId = (ctx.callbackQuery?.message as any)?.message_id;

    await queueVerifiedStagingItems([pending], meta);
    await ctx.editMessageText(`✅ <b>Queued:</b> ${escapeHtml(meta.title || '')} (${meta.year || 'N/A'})\n<code>${escapeHtml(pending.originalFileName)}</code>`, { parse_mode: 'HTML' }).catch(() => {});

    await scheduleUnifiedPromptCleanup({
      targetChannelId: pending.targetChannelId,
      channelMsgIds: channelIds,
      dmMsgIds: dmIds,
      currentChatId,
      currentMsgId,
      delayMs: 3500,
    });

    if (pending.targetChannelId && pending.targetChannelId !== getAdminId()) {
      await sendAdminNotification(
        `✅ <b>Fixed & Queued (${escapeHtml(getCategoryDisplayName(pending.category))})</b>\n\n` +
        `🎬 <b>${escapeHtml(meta.title || '')}</b> (${meta.year || 'N/A'})\n` +
        `📁 <code>${escapeHtml(pending.originalFileName)}</code>`
      );
    }
  });

  bot.action(/^stg_all:([^:]+):(\d+)(?::([^:]+))?$/, async (ctx) => {
    const correctionId = ctx.match[1];
    const tmdbId = parseInt(ctx.match[2], 10);
    const categoryHint = ctx.match[3];
    const pending = getStagingCorrection(correctionId);
    if (!pending) return ctx.answerCbQuery('⚠️ Already processed.');
    if (!(await isAuthorizedFixer(ctx, pending.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    const matches = getMatchingStagingCorrections(pending);
    await ctx.answerCbQuery(`⏳ Queuing ${matches.length} files...`);
    const meta = await getTMDBDetails(tmdbId, categoryHint || pending.category);
    if (!meta || !meta.poster_url) return ctx.answerCbQuery('⚠️ TMDB lookup failed', { show_alert: true });

    const channelIds = Array.from(new Set(matches.flatMap(m => m.promptMessageIds || [])));
    const dmIds = Array.from(new Set(matches.flatMap(m => m.dmPromptMessageIds || [])));
    const currentChatId = ctx.chat?.id || pending.targetChannelId;
    const currentMsgId = (ctx.callbackQuery?.message as any)?.message_id;

    await queueVerifiedStagingItems(matches, meta);
    await ctx.editMessageText(
      `✅ <b>Batch Queued (${matches.length} files):</b> ${escapeHtml(meta.title || '')} (${meta.year || 'N/A'})`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    await scheduleUnifiedPromptCleanup({
      targetChannelId: pending.targetChannelId,
      channelMsgIds: channelIds,
      dmMsgIds: dmIds,
      currentChatId,
      currentMsgId,
      delayMs: 3500,
    });

    if (pending.targetChannelId && pending.targetChannelId !== getAdminId()) {
      await sendAdminNotification(
        `✅ <b>Batch Fixed & Queued (${matches.length} files)</b>\n\n` +
        `🎬 <b>${escapeHtml(meta.title || '')}</b> (${meta.year || 'N/A'})`
      );
    }
  });

  // Start title correction session for staging
  bot.action(/^fix_stg:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const pending = getStagingCorrection(id);
    if (!pending) {
      return ctx.answerCbQuery('⚠️ Already resolved or expired.', { show_alert: true });
    }
    if (!(await isAuthorizedFixer(ctx, pending.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    const chatId = ctx.chat?.id?.toString() || pending.targetChannelId;
    setFixSession(
      { userId: ctx.from?.id, chatId },
      {
        type: 'staging',
        correctionId: id,
        category: pending.category,
        targetChannelId: pending.targetChannelId,
      }
    );

    const isChannelChat = ctx.chat?.type === 'channel' || Boolean(chatId && chatId !== ctx.from?.id?.toString());
    const cleanedHint = cleanSearchQuery(pending.originalFileName);
    const showTryBtn = cleanedHint && cleanedHint.length >= 2 && cleanedHint.toLowerCase() !== (pending.parsedTitle || '').toLowerCase();

    const kb: any[][] = [];
    const inlineBtn = await buildInlineSearchButton(id, pending.category, isChannelChat);
    if (inlineBtn) kb.push([inlineBtn]);

    if (showTryBtn) {
      kb.push([{ text: `🔄 Try "${cleanedHint.slice(0, 28)}"`, callback_data: `fix_try:staging:${id}` }]);
    }
    kb.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${id}` }]);

    const instruction = isChannelChat
      ? `Tap <b>Search Inline in Bot</b> or post the title here in this channel:`
      : `Tap <b>Search Inline</b> or reply with the title:`;

    const promptText =
      `✏️ <b>Fix Title</b>\n` +
      `📁 <code>${escapeHtml(pending.originalFileName)}</code>\n\n` +
      instruction;

    await ctx.answerCbQuery();
    if (isChannelChat) {
      const edited = await ctx.editMessageText(promptText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
      if (edited) return;
    }

    const sent = await ctx.reply(promptText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
    if (sent?.message_id) {
      trackCorrectionPromptMessage('staging', id, sent.message_id, !isChannelChat);
    }
  });

  // Start title correction session for announcement
  bot.action(/^fix_ann:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const pending = getAnnounceCorrection(id);
    if (!pending) {
      return ctx.answerCbQuery('⚠️ Already resolved or expired.', { show_alert: true });
    }
    if (!(await isAuthorizedFixer(ctx, pending.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    const chatId = ctx.chat?.id?.toString() || pending.targetChannelId;
    setFixSession(
      { userId: ctx.from?.id, chatId },
      {
        type: 'announcement',
        correctionId: id,
        category: pending.fileData.category,
        targetChannelId: pending.targetChannelId,
      }
    );

    const isChannelChat = ctx.chat?.type === 'channel' || Boolean(chatId && chatId !== ctx.from?.id?.toString());
    const cleanedHint = cleanSearchQuery(pending.fileData.title || '');
    const showTryBtn = cleanedHint && cleanedHint.length >= 2 && cleanedHint.toLowerCase() !== (pending.fileData.title || '').toLowerCase();

    const kb: any[][] = [];
    const inlineBtn = await buildInlineSearchButton(id, pending.fileData.category, isChannelChat);
    if (inlineBtn) kb.push([inlineBtn]);

    if (showTryBtn) {
      kb.push([{ text: `🔄 Try "${cleanedHint.slice(0, 28)}"`, callback_data: `fix_try:announcement:${id}` }]);
    }
    kb.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${id}` }]);

    const instruction = isChannelChat
      ? `Tap <b>Search Inline in Bot</b> or post the title here in this channel:`
      : `Tap <b>Search Inline</b> or reply with the title:`;

    const promptText =
      `✏️ <b>Fix Title</b>\n` +
      `🎬 <b>${escapeHtml(pending.fileData.title)}</b>\n\n` +
      instruction;

    await ctx.answerCbQuery();
    if (isChannelChat) {
      const edited = await ctx.editMessageText(promptText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
      if (edited) return;
    }

    const sent = await ctx.reply(promptText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
    if (sent?.message_id) {
      trackCorrectionPromptMessage('announcement', id, sent.message_id, !isChannelChat);
    }
  });

  // One-tap retry using normalized/cleaned title
  bot.action(/^fix_try:([^:]+):(.+)$/, async (ctx) => {
    const type = ctx.match[1] as 'staging' | 'announcement';
    const id = ctx.match[2];

    let rawTitle = '';
    let category = 'movies';
    let targetChannelId: string | undefined;

    if (type === 'staging') {
      const pending = getStagingCorrection(id);
      if (!pending) return ctx.answerCbQuery('⚠️ Already resolved or expired.', { show_alert: true });
      rawTitle = pending.originalFileName;
      category = pending.category;
      targetChannelId = pending.targetChannelId;
    } else {
      const pending = getAnnounceCorrection(id);
      if (!pending) return ctx.answerCbQuery('⚠️ Already resolved or expired.', { show_alert: true });
      rawTitle = pending.fileData.title || '';
      category = pending.fileData.category;
      targetChannelId = pending.targetChannelId;
    }

    if (!(await isAuthorizedFixer(ctx, targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    const isChannelChat = ctx.chat?.type === 'channel' || Boolean(ctx.chat?.id && ctx.chat.id.toString() !== ctx.from?.id?.toString());
    const query = cleanSearchQuery(rawTitle) || normalizeTitleInput(rawTitle);
    await ctx.answerCbQuery(`🔍 Searching "${query}"...`).catch(() => {});

    const { candidates } = await searchTMDBCandidatesWithDiagnostics(query, category, 6);
    if (candidates.length === 0) {
      const kb: any[][] = [];
      const inlineBtn = await buildInlineSearchButton(id, category, isChannelChat);
      if (inlineBtn) kb.push([inlineBtn]);
      kb.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${id}` }]);

      const noMatchText = `❌ No matches for "<code>${escapeHtml(query)}</code>". ${
        isChannelChat ? 'Tap Search Inline in Bot or post another keyword:' : 'Tap Search Inline or reply with another keyword:'
      }`;

      return ctx.editMessageText(noMatchText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(async () => {
        const sent = await ctx.reply(noMatchText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }).catch(() => null);
        if (sent?.message_id) trackCorrectionPromptMessage(type, id, sent.message_id, !isChannelChat);
      });
    }

    const keyboard: any[][] = candidates.map((c, i) => [
      {
        text: `${i + 1}. ${c.title} (${c.year || 'N/A'}) ${c.hasCover ? '✅' : '❌'}`,
        callback_data: `pick_tmdb:${type}:${id}:${c.tmdb_id}:${c.category}`,
      },
    ]);
    const inlineBtn = await buildInlineSearchButton(id, category, isChannelChat, query);
    if (inlineBtn) keyboard.push([inlineBtn]);
    keyboard.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${id}` }]);

    await ctx.editMessageText(`🔍 <b>TMDB Matches for "${escapeHtml(query)}":</b>`, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
    }).catch(async () => {
      const sent = await ctx.reply(`🔍 <b>TMDB Matches for "${escapeHtml(query)}":</b>`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard },
      }).catch(() => null);
      if (sent?.message_id) trackCorrectionPromptMessage(type, id, sent.message_id, !isChannelChat);
    });
  });

  // Discard staging item
  bot.action(/^disc_stg:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const pending = getStagingCorrection(id);
    if (!(await isAuthorizedFixer(ctx, pending?.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }
    const channelIds = [...(pending?.promptMessageIds || [])];
    const dmIds = [...(pending?.dmPromptMessageIds || [])];
    const currentChatId = ctx.chat?.id || pending?.targetChannelId;
    const currentMsgId = (ctx.callbackQuery?.message as any)?.message_id;
    removeStagingCorrection(id);
    clearFixSession({ correctionId: id });
    await ctx.answerCbQuery('🗑️ Discarded');
    const msgText = (ctx.callbackQuery?.message as any)?.text || '';
    if (msgText.includes('Pending Staging')) {
      return showStagingQueueView(ctx, true);
    }
    await ctx.editMessageText('🗑️ <b>Staged file discarded.</b>', { parse_mode: 'HTML' }).catch(() => {});
    await scheduleUnifiedPromptCleanup({
      targetChannelId: pending?.targetChannelId,
      channelMsgIds: channelIds,
      dmMsgIds: dmIds,
      currentChatId,
      currentMsgId,
      delayMs: 3000,
    });
  });

  // Discard announcement
  bot.action(/^disc_ann:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const pending = getAnnounceCorrection(id);
    if (!(await isAuthorizedFixer(ctx, pending?.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }
    const channelIds = [...(pending?.promptMessageIds || [])];
    const dmIds = [...(pending?.dmPromptMessageIds || [])];
    const currentChatId = ctx.chat?.id || pending?.targetChannelId;
    const currentMsgId = (ctx.callbackQuery?.message as any)?.message_id;
    removeAnnounceCorrection(id);
    clearFixSession({ correctionId: id });
    await ctx.answerCbQuery('🗑️ Skipped');
    await ctx.editMessageText('🗑️ <b>Announcement skipped.</b>', { parse_mode: 'HTML' }).catch(() => {});
    await scheduleUnifiedPromptCleanup({
      targetChannelId: pending?.targetChannelId,
      channelMsgIds: channelIds,
      dmMsgIds: dmIds,
      currentChatId,
      currentMsgId,
      delayMs: 3000,
    });
  });

  // Cancel fix session (handles both "cancel_fix_session" and "cancel_fix_session:<id>")
  bot.action(/^cancel_fix_session(?::(.+))?$/, async (ctx) => {
    const correctionId = ctx.match?.[1];
    const existing =
      (correctionId && (getStagingCorrection(correctionId) || getAnnounceCorrection(correctionId))) ||
      undefined;
    if (!(await isAuthorizedFixer(ctx, (existing as any)?.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    clearFixSession({
      userId: ctx.from?.id,
      chatId: ctx.chat?.id,
      correctionId,
    });
    await ctx.answerCbQuery('Cancelled');
    await ctx.deleteMessage().catch(() => {});
  });

  // Pick TMDB candidate button (from inline preview card Confirm button OR candidate menu)
  bot.action(/^pick_tmdb:([^:]+):([^:]+):(\d+)(?::([^:]+))?$/, async (ctx) => {
    const type = ctx.match[1] as 'staging' | 'announcement';
    const correctionId = ctx.match[2];
    const tmdbId = parseInt(ctx.match[3], 10);
    const categoryHint = ctx.match[4];

    const pending =
      type === 'staging'
        ? getStagingCorrection(correctionId)
        : getAnnounceCorrection(correctionId);

    if (!(await isAuthorizedFixer(ctx, pending?.targetChannelId))) {
      return ctx.answerCbQuery('Admins only.', { show_alert: true });
    }

    await resolveTitleCandidate(ctx, type, correctionId, tmdbId, categoryHint, true);
  });

  // Fallback handler for /picktmdb (handles both message and channel_post, regardless of bot_command entity)
  bot.hears(/^\/picktmdb(?:@\w+)?(?:\s+(.*))?$/i, async (ctx) => {
    await handlePickTmdbCommand(ctx, (ctx.message as any)?.text || '', false);
  });
}

export async function openFixTitleInDm(ctx: any, correctionId: string): Promise<void> {
  const isStaging = correctionId.startsWith('stg_');
  const pending = isStaging ? getStagingCorrection(correctionId) : getAnnounceCorrection(correctionId);

  if (!pending) {
    await ctx.reply('⚠️ This Fix Title item has expired or was already resolved.').catch(() => {});
    return;
  }

  if (!(await isAuthorizedFixer(ctx, pending.targetChannelId))) {
    await ctx.reply('⚠️ Only channel admins can use Fix Title.').catch(() => {});
    return;
  }

  const type: 'staging' | 'announcement' = isStaging ? 'staging' : 'announcement';
  const category = isStaging ? (pending as any).category : (pending as any).fileData.category;
  const rawName = isStaging ? (pending as any).originalFileName : (pending as any).fileData.title;
  const parsedTitle = isStaging ? (pending as any).parsedTitle : rawName;

  setFixSession(
    { userId: ctx.from?.id, chatId: ctx.chat?.id },
    {
      type,
      correctionId,
      category,
      targetChannelId: pending.targetChannelId,
    }
  );

  const cleanedHint = cleanSearchQuery(rawName || '');
  const showTryBtn = cleanedHint && cleanedHint.length >= 2 && cleanedHint.toLowerCase() !== (parsedTitle || '').toLowerCase();

  const kb: any[][] = [
    [
      {
        text: '🔎 Search Inline',
        switch_inline_query_current_chat: `tmdb:${correctionId}:${category} `,
      },
    ],
  ];
  if (showTryBtn) {
    kb.push([{ text: `🔄 Try "${cleanedHint.slice(0, 28)}"`, callback_data: `fix_try:${type}:${correctionId}` }]);
  }
  kb.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${correctionId}` }]);

  const subjectLine = isStaging
    ? `📁 <code>${escapeHtml(rawName)}</code>`
    : `🎬 <b>${escapeHtml(rawName)}</b>`;

  const sent = await ctx
    .reply(
      `✏️ <b>Fix Title (${escapeHtml(getCategoryDisplayName(category))})</b>\n` +
      `${subjectLine}\n\n` +
      `Tap <b>Search Inline</b> or reply with the title:`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kb },
      }
    )
    .catch(() => null);

  if (sent?.message_id) {
    trackCorrectionPromptMessage(type, correctionId, sent.message_id, true);
  }
}

export async function handlePickTmdbCommand(ctx: any, rawText: string, isChannelPost = false): Promise<boolean> {
  const match = rawText.trim().match(/^\/picktmdb(?:@\w+)?(?:\s+(.*))?$/i);
  if (!match) return false;

  const adminId = getAdminId();
  const userId = ctx.from?.id?.toString();
  const chatId = ctx.chat?.id?.toString();

  if (!isChannelPost && userId && adminId && userId !== adminId) {
    try {
      const member = chatId ? await ctx.telegram.getChatMember(chatId, Number(userId)) : null;
      if (!member || !['creator', 'administrator'].includes(member.status)) {
        await ctx.reply('⚠️ Only channel admins can pick TMDB matches.').catch(() => {});
        return true;
      }
    } catch {
      await ctx.reply('⚠️ Only channel admins can pick TMDB matches.').catch(() => {});
      return true;
    }
  }

  const argsStr = (match[1] || '').trim();
  const parts = argsStr.split(/\s+/).filter(Boolean);
  if (parts.length < 2) {
    await ctx.reply('⚠️ Invalid Fix Title command. Please use Search Inline again.').catch(() => {});
    return true;
  }

  const correctionId = parts[0];
  const tmdbId = parseInt(parts[1], 10);
  const category = parts[2] || 'movies';
  const type: 'staging' | 'announcement' = correctionId.startsWith('stg_') ? 'staging' : 'announcement';

  // Remove the raw /picktmdb text message to keep chat/channel clean
  const rawMsgId = (ctx.channelPost || ctx.message)?.message_id;
  if (chatId && rawMsgId) {
    await ctx.telegram.deleteMessage(chatId, rawMsgId).catch(() => {});
  }

  const pending = type === 'staging' ? getStagingCorrection(correctionId) : getAnnounceCorrection(correctionId);
  if (!pending) {
    await ctx.reply('⚠️ This Fix Title item has expired or was already resolved.').catch(() => {});
    return true;
  }

  if (Number.isNaN(tmdbId)) {
    await ctx.reply('⚠️ Invalid TMDB ID in selection. Please pick a result from Search Inline again.').catch(() => {});
    return true;
  }

  const meta = await getTMDBDetails(tmdbId, category);
  if (!meta) {
    await ctx.reply('⚠️ Could not load TMDB details for that match. Please try another result.').catch(() => {});
    return true;
  }

  // Send the Preview Card with Confirm button first (matching confirmed UX)
  const yearStr = meta.year ? ` (${meta.year})` : '';
  const typeStr = category === 'movies' ? 'Movie' : 'TV Series';
  const coverLine = meta.poster_url ? '✅ Available' : '❌ Missing (pick a result with cover art)';

  const previewText = [
    `🎬 <b>TMDB Match Preview</b>`,
    ``,
    `📌 <b>${escapeHtml(meta.title || 'Unknown')}</b>${yearStr}`,
    `📂 <b>Type:</b> ${typeStr} • ⭐ <b>Rating:</b> ${meta.rating || 'N/A'}`,
    `🖼 <b>Cover Art:</b> ${coverLine}`,
    `🆔 <code>TMDB:${tmdbId}</code>`,
    ``,
    `<i>Tap Confirm & Apply below to use this match.</i>`,
  ].join('\n');

  const isChan = Boolean(isChannelPost || (chatId && chatId !== userId));
  const actionBtn = meta.poster_url
    ? { text: '✅ Confirm & Apply', callback_data: `pick_tmdb:${type}:${correctionId}:${tmdbId}:${category}` }
    : await buildInlineSearchButton(correctionId, category, isChan, '', '🔎 Pick Result With Cover');
  const searchAgainBtn = await buildInlineSearchButton(correctionId, category, isChan, '', '🔎 Search Again');

  const keyboard: any[][] = [];
  if (actionBtn) keyboard.push([actionBtn]);
  const row2: any[] = [];
  if (searchAgainBtn) row2.push(searchAgainBtn);
  row2.push({ text: '❌ Cancel', callback_data: `cancel_fix_session:${correctionId}` });
  keyboard.push(row2);

  const sent = await ctx.reply(previewText, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  }).catch(() => null);

  if (sent?.message_id) {
    trackCorrectionPromptMessage(type, correctionId, sent.message_id, !isChan);
  }

  return true;
}

export async function handleFixTitleTextInput(ctx: any, rawText: string, isChannelPost = false): Promise<boolean> {
  const text = (rawText || '').trim();
  if (!text) return false;

  // 1. Always intercept /picktmdb commands regardless of whether Telegram added a bot_command entity
  if (/^\/picktmdb(?:@\w+)?(?:\s|$)/i.test(text)) {
    return handlePickTmdbCommand(ctx, text, isChannelPost);
  }

  if (text.startsWith('/')) return false;

  const chatId = ctx.chat?.id?.toString();
  const userId = ctx.from?.id?.toString();

  // Check channel-scoped session first, then user-scoped session (only when in DM or matching target channel)
  let session = getFixSessionForChat(chatId);
  if (!session && userId && userId === getAdminId()) {
    const userSess = getFixSessionForUser(userId);
    if (userSess && (!chatId || chatId === userId || userSess.targetChannelId === chatId)) {
      session = userSess;
    }
  }

  if (!session) return false;

  const isChan = Boolean(isChannelPost || (chatId && chatId !== userId));

  // Delete raw typed title message in channel to keep renamed channel clean
  const rawMsgId = (ctx.channelPost || ctx.message)?.message_id;
  if (isChannelPost && chatId && rawMsgId) {
    await ctx.telegram.deleteMessage(chatId, rawMsgId).catch(() => {});
  }

  const loadingMsg = await ctx
    .reply(`🔍 Searching TMDB for "<b>${escapeHtml(text)}</b>"...`, { parse_mode: 'HTML' })
    .catch(() => null);

  const { candidates, error, statusCode } = await searchTMDBCandidatesWithDiagnostics(text, session.category, 6);

  if (loadingMsg && ctx.chat?.id) {
    await ctx.telegram.deleteMessage(ctx.chat.id, loadingMsg.message_id).catch(() => {});
  }

  if (candidates.length === 0) {
    if (error === 'TMDB_KEY_NOT_CONFIGURED') {
      const sent = await ctx.reply(
        `⚠️ <b>TMDB API Key Not Configured</b>\n\n` +
        `The bot requires a TMDB API Key to search and fetch cover art.\n\n` +
        `Set your key in bot DM by sending:\n<code>/settmdb &lt;your_tmdb_api_key_or_v4_token&gt;</code>`,
        { parse_mode: 'HTML' }
      ).catch(() => null);
      if (sent?.message_id) trackCorrectionPromptMessage(session.type, session.correctionId, sent.message_id, !isChan);
      return true;
    }

    if (statusCode === 401) {
      const sent = await ctx.reply(
        `❌ <b>TMDB Authentication Error (401 Unauthorized)</b>\n\n` +
        `TMDB rejected your API key: <code>${escapeHtml(error || '')}</code>\n\n` +
        `Please update your key in bot DM using:\n<code>/settmdb &lt;valid_key_or_token&gt;</code>`,
        { parse_mode: 'HTML' }
      ).catch(() => null);
      if (sent?.message_id) trackCorrectionPromptMessage(session.type, session.correctionId, sent.message_id, !isChan);
      return true;
    }

    const kb: any[][] = [];
    const inlineBtn = await buildInlineSearchButton(session.correctionId, session.category, isChan, text);
    if (inlineBtn) kb.push([inlineBtn]);
    kb.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${session.correctionId}` }]);

    const sent = await ctx.reply(
      `❌ No TMDB matches for "<code>${escapeHtml(text)}</code>". Try another keyword:`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kb },
      }
    ).catch(() => null);
    if (sent?.message_id) trackCorrectionPromptMessage(session.type, session.correctionId, sent.message_id, !isChan);
    return true;
  }

  const keyboard: any[][] = candidates.map((c, i) => [
    {
      text: `${i + 1}. ${c.title} (${c.year || 'N/A'}) ${c.hasCover ? '✅' : '❌'}`,
      callback_data: `pick_tmdb:${session.type}:${session.correctionId}:${c.tmdb_id}:${c.category}`,
    },
  ]);

  const inlineBtn = await buildInlineSearchButton(session.correctionId, session.category, isChan, text);
  if (inlineBtn) keyboard.push([inlineBtn]);
  keyboard.push([{ text: '❌ Cancel', callback_data: `cancel_fix_session:${session.correctionId}` }]);

  const sent = await ctx.reply(
    `🔍 <b>TMDB Matches for "${escapeHtml(text)}":</b>`,
    {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
    }
  ).catch(() => null);
  if (sent?.message_id) trackCorrectionPromptMessage(session.type, session.correctionId, sent.message_id, !isChan);
  return true;
}


