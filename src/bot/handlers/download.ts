import { bot, getAdminId, setMessageReaction } from '../client';
import * as db from '../database';
import { AudioType, formatAudioLabel, formatPartLabel, getQualityScore, isCinemaQuality, parseFilename } from '../file_parser';
import { pino } from 'pino';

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
  music: process.env.CH_MUSIC || '',
};

function _formatSizeShort(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function normalizeQualityLabel(q?: string | null): string {
  const raw = (q || '').trim().toUpperCase();
  if (!raw || /^(UNKNOWN|NONE|NULL|UNDEFINED)$/.test(raw)) return 'STANDARD';
  return raw;
}

function getAudioIcon(audio?: string | null): string {
  switch ((audio || '').toUpperCase()) {
    case 'MULTI':
    case 'DUAL':
      return '🎧';
    case 'DUB':
      return '🎙';
    case 'SUB':
      return '💬';
    default:
      return '🎞';
  }
}

function getDistinctAudioTracks(files: any[]): AudioType[] {
  const order: Record<string, number> = { MULTI: 0, DUAL: 1, SUB: 2, DUB: 3 };
  const set = new Set<AudioType>();
  for (const f of files) {
    const a = db.getEffectiveAudioType(f);
    if (a) set.add(a);
  }
  return Array.from(set).sort((a, b) => (order[a] ?? 9) - (order[b] ?? 9));
}

function filterFilesByAudio(files: any[], audioKey: string): any[] {
  if (!audioKey || audioKey === 'ALL') return files;
  if (audioKey === 'NONE') return files.filter(f => !db.getEffectiveAudioType(f));
  const target = audioKey.toUpperCase();
  return files.filter(f => db.getEffectiveAudioType(f) === target);
}

function getDistinctQualities(files: any[]): string[] {
  const rank = (q: string) => {
    if (q === 'STANDARD') return 999;
    return -getQualityScore(q);
  };
  const set = new Set<string>();
  for (const f of files) {
    set.add(normalizeQualityLabel(f.quality));
  }
  return Array.from(set).sort((a, b) => rank(a) - rank(b));
}

function filterFilesByQuality(files: any[], qualityKey: string): any[] {
  if (!qualityKey || qualityKey === 'ALL') return files;
  const target = qualityKey.toUpperCase();
  return files.filter(f => normalizeQualityLabel(f.quality) === target);
}

function fetchScopedFiles(scope: string, title: string, category: string, season: number, episode: number): { files: any[]; label: string } {
  let files: any[] = [];
  let label = title;
  if (scope === 'mv') {
    files = db.getMoviesByTitle(title);
    if (files.length === 0) files = db.findAlternativeMedia(title, 'movies');
  } else if (scope === 'ep') {
    files = db.db.prepare(`SELECT * FROM files WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND season = ? AND episode = ? AND category = ? AND file_id != '' ORDER BY COALESCE(part_number, 0) ASC`).all(title, season, episode, category) as any[];
    if (files.length === 0) files = db.findAlternativeMedia(title, category).filter((f: any) => f.season === season && f.episode === episode);
    label = `${title} S${season}E${episode}`;
  } else if (scope === 'sn') {
    files = db.getSeasonFiles(title, season, category);
    if (files.length === 0) files = db.findAlternativeMedia(title, category).filter((f: any) => f.season === season);
    label = `${title} Season ${season}`;
  } else if (scope === 'all') {
    files = db.getAllSeriesFiles(title, category);
    if (files.length === 0) files = db.findAlternativeMedia(title, category);
    label = `${title} All Seasons`;
  }
  return { files, label };
}

export function registerDownload() {
  // Deep link handler
  bot.start(async (ctx) => {
    const payload = ctx.payload;
    const userId = ctx.from.id;

    db.upsertUser(userId, ctx.from.username || undefined, ctx.from.first_name);

    if (!payload || payload.trim() === '') {
      const recent = db.getRecentlyAdded(3);
      let recentText = '';
      if (recent.length > 0) {
        recentText = `\n\n🤡 <b>New Arrivals:</b>\n` + recent.map(r => `• ${db.cleanTitle(r.title).toUpperCase()}${r.year ? ` (${r.year})` : ''}`).join('\n');
      }

      const welcomeMsg =
        `🤡 <b>Welcome to Vinehill!</b>\n\n` +
        `Send any title, use <b>/search</b>, or check <b>/trending</b>.${recentText}`;

      const buttons = [
        [{ text: '🎬 Movies', callback_data: 'nav:movies' }, { text: '📺 Series', callback_data: 'nav:series' }, { text: '🍀 Anime', callback_data: 'nav:anime' }],
        [{ text: '🔎 Search Library', callback_data: 'nav:search' }, { text: '🔥 Trending', callback_data: 'nav:trending' }],
        [{ text: '⭐ Favorites', callback_data: 'nav:favorites' }, { text: '👤 Profile', callback_data: 'nav:profile' }],
        [{ text: '❓ Help', callback_data: 'nav:help' }, { text: '📢 Main Channel', url: `https://t.me/${PUBLIC_CHANNELS.main.replace('@', '')}` }]
      ];

      if (ctx.from.id.toString() === getAdminId()) {
        buttons.push([{ text: '⚙️ Admin Dashboard', callback_data: 'nav:admin' }]);
      }

      return ctx.reply(welcomeMsg, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
      });
    }

    if (payload.startsWith('fix_')) {
      const correctionId = payload.slice(4).trim();
      const { openFixTitleInDm } = await import('./admin');
      await openFixTitleInDm(ctx, correctionId);
      return;
    }

    const missing = await checkMembership(ctx, userId);
    if (missing.length > 0) {
      return showJoinRequired(ctx, payload);
    }

    await deliverFiles(ctx, payload);
  });

  // Callback for "I've Joined" / Back to Seasons
  bot.action(/^chk:(.+)$/, async (ctx) => {
    const payload = ctx.match[1];
    const userId = ctx.from.id;

    const missing = await checkMembership(ctx, userId);
    if (missing.length > 0) {
      return ctx.answerCbQuery('⚠️ Join our Main Channel first.', { show_alert: true });
    }

    await ctx.answerCbQuery().catch(() => {});
    await deliverFiles(ctx, payload, true);
  });

  // Callback for "Retry Download"
  bot.action(/^retry_dl:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('🔄 Retrying...').catch(() => {});
    const payload = ctx.match[1];
    const userId = ctx.from.id;

    const missing = await checkMembership(ctx, userId);
    if (missing.length > 0) {
      return showJoinRequired(ctx, payload);
    }

    await ctx.deleteMessage().catch(() => {});
    await deliverFiles(ctx, payload);
  });

  // Callback for selecting a season: sel_s:<season>:<ref>
  bot.action(/^sel_s:(\d+):(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const season = parseInt(ctx.match[1], 10);
    const refToken = ctx.match[2];
    const resolved = db.resolveMediaRef(refToken);
    if (!resolved) {
      return handleInvalidButton(ctx);
    }
    const shortRef = db.encodeMediaRef(resolved.category, resolved.title);
    await showEpisodePicker(ctx, resolved.title, season, resolved.category, shortRef);
  });

  // Legacy callback compatibility for old season buttons: sel_s:<category>:<season>:<base64>
  bot.action(/^sel_s:([^:]+):(\d+):(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const season = parseInt(ctx.match[2], 10);
    const resolved = db.resolveMediaRef(ctx.match[3]);
    if (!resolved) {
      return handleInvalidButton(ctx);
    }
    const shortRef = db.encodeMediaRef(resolved.category, resolved.title);
    await showEpisodePicker(ctx, resolved.title, season, resolved.category, shortRef);
  });

  // Episode / Season / All Seasons selection: ep:<action>:<s,e>:<ref> (or legacy ep:<action>:<cat>:<s,e>:<base64>)
  bot.action(/^ep:([^:]+):([^:]+):(.+)$/, async (ctx) => {
    const action = ctx.match[1]; // one | all | all_seasons
    const rawMiddle = ctx.match[2];
    const rawRest = ctx.match[3];

    let paramsStr = rawMiddle;
    let refToken = rawRest;
    if (rawRest.includes(':')) {
      const idx = rawRest.indexOf(':');
      paramsStr = rawRest.substring(0, idx);
      refToken = rawRest.substring(idx + 1);
    }

    const resolved = db.resolveMediaRef(refToken);
    if (!resolved) {
      await ctx.answerCbQuery('Button expired.').catch(() => {});
      return handleInvalidButton(ctx);
    }

    const { title, category } = resolved;
    const shortRef = db.encodeMediaRef(category, title);
    const params = paramsStr.split(',');
    const season = parseInt(params[0], 10) || 0;
    const episode = parseInt(params[1], 10) || 0;

    await ctx.answerCbQuery('⏳ Checking files...').catch(() => {});

    if (action === 'all_seasons') {
      let files = db.getAllSeriesFiles(title, category);
      if (files.length === 0) {
        files = db.findAlternativeMedia(title, category);
      }
      if (files.length === 0) {
        return handleDownloadFailure(ctx, `${title} All Seasons`, category, shortRef, 'No episodes found');
      }
      return promptOrDeliverByQuality(ctx, {
        scope: 'all',
        title,
        category,
        shortRef,
        season: 0,
        episode: 0,
        files,
        label: `${db.cleanTitle(title).toUpperCase()} • All Seasons`,
      });
    }

    if (action === 'all') {
      let files = db.getSeasonFiles(title, season, category);
      if (files.length === 0) {
        files = db.findAlternativeMedia(title, category).filter((f: any) => f.season === season);
      }
      if (files.length === 0) {
        return handleDownloadFailure(ctx, `${title} Season ${season}`, category, shortRef, `No files found for Season ${season}`, { season });
      }
      return promptOrDeliverByQuality(ctx, {
        scope: 'sn',
        title,
        category,
        shortRef,
        season,
        episode: 0,
        files,
        label: `${db.cleanTitle(title).toUpperCase()} • Season ${season}`,
      });
    }

    // Single episode
    let files = db.db.prepare(`
      SELECT * FROM files
      WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND season = ? AND episode = ? AND category = ? AND file_id IS NOT NULL AND file_id != ''
      ORDER BY CASE
        WHEN UPPER(quality) = '4320P' THEN 0
        WHEN UPPER(quality) = '2160P' THEN 1
        WHEN UPPER(quality) = '4K' THEN 1
        WHEN UPPER(quality) = '1080P' THEN 2
        WHEN UPPER(quality) = '720P' THEN 3
        WHEN UPPER(quality) = '480P' THEN 4
        ELSE 5
      END ASC,
      COALESCE(part_number, 0) ASC
    `).all(title, season, episode, category) as any[];

    if (files.length === 0) {
      files = db.findAlternativeMedia(title, category).filter((f: any) => f.season === season && f.episode === episode);
    }
    if (files.length === 0) {
      return handleDownloadFailure(ctx, `${title} S${season}E${episode}`, category, shortRef, `Episode S${season}E${episode} not found`, { season, episode });
    }

    return promptOrDeliverByQuality(ctx, {
      scope: 'ep',
      title,
      category,
      shortRef,
      season,
      episode,
      files,
      label: `${db.cleanTitle(title).toUpperCase()} • S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
    });
  });

  // Audio track selection callback: dl_a:<scope>:<ref>:<season>:<episode>:<audioKey>
  bot.action(/^dl_a:([^:]+):([^:]+):(\d+):(\d+):(.+)$/, async (ctx) => {
    const scope = ctx.match[1] as 'mv' | 'ep' | 'sn' | 'all';
    const refToken = ctx.match[2];
    const season = parseInt(ctx.match[3], 10);
    const episode = parseInt(ctx.match[4], 10);
    const audioKey = ctx.match[5];

    const resolved = db.resolveMediaRef(refToken);
    if (!resolved) {
      await ctx.answerCbQuery('Button expired.').catch(() => {});
      return handleInvalidButton(ctx);
    }

    const { title, category } = resolved;
    const shortRef = db.encodeMediaRef(category, title);
    const { files: allFiles, label } = fetchScopedFiles(scope, title, category, season, episode);
    const trackFiles = filterFilesByAudio(allFiles, audioKey);

    if (trackFiles.length === 0) {
      await ctx.answerCbQuery('No matching files.').catch(() => {});
      return handleDownloadFailure(ctx, label, category, shortRef, `No files found for ${audioKey}`, {
        season: season || null,
        episode: episode || null,
      });
    }

    await ctx.answerCbQuery().catch(() => {});
    const trackLabelName = audioKey === 'NONE' ? 'Standard Audio' : (formatAudioLabel(audioKey) || audioKey);
    const trackLabel = audioKey === 'ALL' ? label : `${label} • ${trackLabelName}`;
    await promptOrDeliverQualityOnly(ctx, {
      scope,
      title,
      category,
      shortRef,
      season,
      episode,
      files: trackFiles,
      label: trackLabel,
    }, audioKey);
  });

  // Combined Audio+Quality selection callback: dl_aq:<scope>:<ref>:<season>:<episode>:<audioKey>:<qualityKey>
  bot.action(/^dl_aq:([^:]+):([^:]+):(\d+):(\d+):([^:]+):(.+)$/, async (ctx) => {
    const scope = ctx.match[1];
    const refToken = ctx.match[2];
    const season = parseInt(ctx.match[3], 10);
    const episode = parseInt(ctx.match[4], 10);
    const audioKey = ctx.match[5];
    const qualityKey = ctx.match[6];

    const resolved = db.resolveMediaRef(refToken);
    if (!resolved) {
      await ctx.answerCbQuery('Button expired.').catch(() => {});
      return handleInvalidButton(ctx);
    }

    const { title, category } = resolved;
    const shortRef = db.encodeMediaRef(category, title);
    const audioName = formatAudioLabel(audioKey);
    const toast = qualityKey === 'ALL'
      ? `📦 Sending ${audioName || 'all'} files...`
      : `🎞 Sending ${qualityKey}${audioName ? ` (${audioName})` : ''}...`;
    await ctx.answerCbQuery(toast).catch(() => {});

    const { files: allFiles, label } = fetchScopedFiles(scope, title, category, season, episode);
    const byAudio = filterFilesByAudio(allFiles, audioKey);
    const selected = filterFilesByQuality(byAudio, qualityKey);

    if (selected.length === 0) {
      return handleDownloadFailure(ctx, label, category, shortRef, `No files found for ${qualityKey} ${audioName}`, {
        season: season || null,
        episode: episode || null,
        quality: qualityKey,
      });
    }

    await sendMediaBatch(ctx, selected, shortRef, label, category, allFiles);
  });

  // Legacy Quality selection callback: dl_q:<scope>:<ref>:<season>:<episode>:<quality>
  bot.action(/^dl_q:([^:]+):([^:]+):(\d+):(\d+):(.+)$/, async (ctx) => {
    const scope = ctx.match[1]; // mv | ep | sn | all
    const refToken = ctx.match[2];
    const season = parseInt(ctx.match[3], 10);
    const episode = parseInt(ctx.match[4], 10);
    const qualityKey = ctx.match[5];

    const resolved = db.resolveMediaRef(refToken);
    if (!resolved) {
      await ctx.answerCbQuery('Button expired.').catch(() => {});
      return handleInvalidButton(ctx);
    }

    const { title, category } = resolved;
    const shortRef = db.encodeMediaRef(category, title);
    await ctx.answerCbQuery(qualityKey === 'ALL' ? '📦 Sending all qualities...' : `🎞 Sending ${qualityKey}...`).catch(() => {});

    const { files: allFiles, label } = fetchScopedFiles(scope, title, category, season, episode);
    const selected = filterFilesByQuality(allFiles, qualityKey);
    if (selected.length === 0) {
      return handleDownloadFailure(ctx, label, category, shortRef, `No files found for ${qualityKey}`, {
        season: season || null,
        episode: episode || null,
        quality: qualityKey,
      });
    }

    await sendMediaBatch(ctx, selected, shortRef, label, category, allFiles);
  });
}

async function handleInvalidButton(ctx: any) {
  await ctx.reply(
    `⚠️ <b>Link Unavailable</b>\n\nPlease search for the title to get a fresh download menu.`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: '🔎 Search Library', callback_data: 'nav:search' }]]
      }
    }
  ).catch(() => {});
}

async function promptOrDeliverQualityOnly(
  ctx: any,
  opts: {
    scope: 'mv' | 'ep' | 'sn' | 'all';
    title: string;
    category: string;
    shortRef: string;
    season: number;
    episode: number;
    files: any[];
    label: string;
  },
  audioKey = 'ALL'
) {
  const qualities = getDistinctQualities(opts.files);

  if (qualities.length <= 1) {
    return sendMediaBatch(ctx, opts.files, opts.shortRef, opts.label, opts.category, opts.files);
  }

  const singleAudio = audioKey !== 'ALL' && audioKey !== 'NONE' ? formatAudioLabel(audioKey) : '';
  const buttons: any[][] = [];
  for (const q of qualities) {
    const matching = filterFilesByQuality(opts.files, q);
    const displayQ = q === 'STANDARD' ? 'Standard' : q;
    let info = '';
    if (opts.scope === 'mv' || opts.scope === 'ep') {
      const totalSize = matching.reduce((acc, f) => acc + (Number(f.file_size) || 0), 0);
      const sizeStr = _formatSizeShort(totalSize);
      const hasParts = matching.length > 1 && matching.some(f => db.getEffectivePartNumber(f) !== null);
      const partText = hasParts ? `${matching.length} parts` : '';
      const metaParen = [sizeStr, partText].filter(Boolean).join(' • ');
      info = metaParen ? ` (${metaParen})` : '';
    } else {
      const epCount = new Set(matching.map(f => `${f.season}:${f.episode}`)).size;
      info = ` (${epCount} ep${epCount === 1 ? '' : 's'})`;
    }

    const icon = isCinemaQuality(q) ? '🎥' : getAudioIcon(audioKey);
    const audioSuffix = singleAudio ? ` • ${singleAudio}` : '';
    buttons.push([{
      text: `${icon} ${displayQ}${audioSuffix}${info}`,
      callback_data: `dl_aq:${opts.scope}:${opts.shortRef}:${opts.season}:${opts.episode}:${audioKey}:${q}`
    }]);
  }

  buttons.push([{
    text: `📦 All Qualities (${opts.files.length} files)`,
    callback_data: `dl_aq:${opts.scope}:${opts.shortRef}:${opts.season}:${opts.episode}:${audioKey}:ALL`
  }]);

  if (opts.scope === 'ep' || opts.scope === 'sn') {
    buttons.push([{ text: '⬅️ Back to Episodes', callback_data: `sel_s:${opts.season}:${opts.shortRef}` }]);
  } else if (opts.scope === 'all') {
    buttons.push([{ text: '⬅️ Back to Seasons', callback_data: `chk:${opts.shortRef}` }]);
  }

  const msg = `🎞 <b>${opts.label}</b>\n\nSelect quality:`;
  if (ctx.callbackQuery) {
    await ctx.editMessageText(msg, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
  } else {
    await ctx.reply(msg, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    });
  }
}

async function promptOrDeliverByQuality(
  ctx: any,
  opts: {
    scope: 'mv' | 'ep' | 'sn' | 'all';
    title: string;
    category: string;
    shortRef: string;
    season: number;
    episode: number;
    files: any[];
    label: string;
  }
) {
  const tracks = getDistinctAudioTracks(opts.files);
  const hasUntagged = opts.files.some(f => !db.getEffectiveAudioType(f));

  // Only bypass audio selection when NO tagged tracks exist or EVERY file shares the same single audio track
  if (tracks.length === 0 || (tracks.length === 1 && !hasUntagged)) {
    return promptOrDeliverQualityOnly(ctx, opts, tracks[0] || 'ALL');
  }

  // Multiple tracks exist (including mixed tagged + untagged audio, e.g. 1080P Standard + 720P Dual Audio)
  // For single episode or movie with <= 5 combinations, present 1-tap combined buttons
  if (opts.scope === 'mv' || opts.scope === 'ep') {
    const comboMap = new Map<string, { audio: string; quality: string; files: any[] }>();
    for (const f of opts.files) {
      const a = db.getEffectiveAudioType(f) || 'NONE';
      const q = normalizeQualityLabel(f.quality);
      const key = `${a}|${q}`;
      if (!comboMap.has(key)) {
        comboMap.set(key, { audio: a, quality: q, files: [] });
      }
      comboMap.get(key)!.files.push(f);
    }

    if (comboMap.size <= 5) {
      const order: Record<string, number> = { MULTI: 0, DUAL: 1, SUB: 2, DUB: 3, NONE: 4 };
      const combos = Array.from(comboMap.values()).sort((a, b) => {
        const ao = (order[a.audio] ?? 9) - (order[b.audio] ?? 9);
        if (ao !== 0) return ao;
        return getQualityScore(b.quality) - getQualityScore(a.quality);
      });

      const buttons: any[][] = combos.map(c => {
        const displayQ = c.quality === 'STANDARD' ? 'Standard' : c.quality;
        const audioName = formatAudioLabel(c.audio);
        const totalSize = c.files.reduce((acc, f) => acc + (Number(f.file_size) || 0), 0);
        const sizeStr = _formatSizeShort(totalSize);
        const hasParts = c.files.length > 1 && c.files.some(f => db.getEffectivePartNumber(f) !== null);
        const partText = hasParts ? `${c.files.length} parts` : '';
        const metaParen = [sizeStr, partText].filter(Boolean).join(' • ');
        const icon = isCinemaQuality(c.quality) ? '🎥' : getAudioIcon(c.audio);
        const label = `${icon} ${displayQ}${audioName ? ` • ${audioName}` : ''}${metaParen ? ` (${metaParen})` : ''}`;
        return [{
          text: label,
          callback_data: `dl_aq:${opts.scope}:${opts.shortRef}:${opts.season}:${opts.episode}:${c.audio}:${c.quality}`
        }];
      });

      if (combos.length > 1) {
        buttons.push([{
          text: `📦 All Qualities (${opts.files.length} files)`,
          callback_data: `dl_aq:${opts.scope}:${opts.shortRef}:${opts.season}:${opts.episode}:ALL:ALL`
        }]);
      }

      if (opts.scope === 'ep') {
        buttons.push([{ text: '⬅️ Back to Episodes', callback_data: `sel_s:${opts.season}:${opts.shortRef}` }]);
      }

      const msg = `🎧 <b>${opts.label}</b>\n\nSelect audio & quality:`;
      if (ctx.callbackQuery) {
        return ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
          .catch(() => ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
      }
      return ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }
  }

  // Track-first picker for Full Season / All Seasons or many combos
  const allTrackKeys: string[] = hasUntagged ? [...tracks, 'NONE'] : [...tracks];
  const buttons: any[][] = [];
  for (const track of allTrackKeys) {
    const matching = filterFilesByAudio(opts.files, track);
    const labelName = track === 'NONE' ? 'Standard Audio' : (formatAudioLabel(track) || track);
    const icon = getAudioIcon(track);
    let info = '';
    if (opts.scope === 'mv' || opts.scope === 'ep') {
      const qs = getDistinctQualities(matching).map(q => q === 'STANDARD' ? 'Std' : q).join('/');
      info = qs ? ` (${qs})` : '';
    } else {
      const epCount = new Set(matching.map(f => `${f.season}:${f.episode}`)).size;
      info = ` (${epCount} ep${epCount === 1 ? '' : 's'})`;
    }
    buttons.push([{
      text: `${icon} ${labelName}${info}`,
      callback_data: `dl_a:${opts.scope}:${opts.shortRef}:${opts.season}:${opts.episode}:${track}`
    }]);
  }

  if (opts.scope === 'ep' || opts.scope === 'sn') {
    buttons.push([{ text: '⬅️ Back to Episodes', callback_data: `sel_s:${opts.season}:${opts.shortRef}` }]);
  } else if (opts.scope === 'all') {
    buttons.push([{ text: '⬅️ Back to Seasons', callback_data: `chk:${opts.shortRef}` }]);
  }

  const msg = `🎧 <b>${opts.label}</b>\n\nChoose audio track:`;
  if (ctx.callbackQuery) {
    await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } })
      .catch(() => ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
  } else {
    await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
  }
}

async function checkMembership(ctx: any, userId: number): Promise<string[]> {
  const forceSub = db.getConfig('FORCE_SUB_ENABLED');
  if (forceSub === 'false' || forceSub === 'off') {
    return [];
  }

  if (userId.toString() === getAdminId()) {
    return [];
  }

  const mainChannel = PUBLIC_CHANNELS.main || process.env.CH_MAIN || '';
  if (!mainChannel) return [];

  try {
    const member = await ctx.telegram.getChatMember(mainChannel, userId);
    if (['left', 'kicked', 'restricted'].includes(member.status)) {
      return ['main'];
    }
  } catch (e) {
    logger.error({ err: e, channel: mainChannel }, 'Error checking membership for main channel');
  }
  return [];
}

function showJoinRequired(ctx: any, payload: string) {
  const mainChannel = PUBLIC_CHANNELS.main || process.env.CH_MAIN || '@VinehillMain';
  const channelLink = `https://t.me/${mainChannel.replace('@', '')}`;

  const resolved = db.resolveMediaRef(payload);
  const shortRef = resolved ? db.encodeMediaRef(resolved.category, resolved.title) : payload;

  const keyboard: any[][] = [
    [{ text: '📢 Join Main Channel', url: channelLink }],
    [{ text: "✅ I've Joined", callback_data: `chk:${shortRef}` }]
  ];

  return ctx.reply(
    '🔒 <b>Channel Membership Required</b>\n\nJoin our Main Channel, then tap <b>I\'ve Joined</b>.',
    {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard }
    }
  );
}

/**
 * Handles failed download attempts cleanly for both user and admin.
 */
async function handleDownloadFailure(
  ctx: any,
  title: string,
  category: string,
  shortRef: string,
  errorReason: string,
  details?: { season?: number | null; episode?: number | null; quality?: string | null; file_id?: string | null },
  alternateFiles?: any[]
) {
  const userId = ctx.from?.id || ctx.chat?.id;
  const username = ctx.from?.username ? `@${ctx.from.username}` : 'No username';
  const fullName = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || 'User';

  logger.warn({ userId, title, category, errorReason }, 'Download failure detected.');

  const failureId = db.recordFailedDelivery(userId, title, category, errorReason, {
    ...details,
    payload: shortRef,
  });

  // Alert Admin concisely with 1-tap Push Retry + Resolve
  const adminId = getAdminId();
  if (adminId) {
    const seText = (details?.season != null && details?.episode != null)
      ? ` S${String(details.season).padStart(2, '0')}E${String(details.episode).padStart(2, '0')}`
      : details?.season != null ? ` S${String(details.season).padStart(2, '0')}` : '';
    const qText = details?.quality ? ` [${details.quality}]` : '';

    const adminAlertText =
      `🚨 <b>Delivery Failed #${failureId}</b>\n` +
      `👤 ${fullName} (${username}) [<code>${userId}</code>]\n` +
      `📦 <b>${db.cleanTitle(title)}${seText}${qText}</b> (${category})\n` +
      `❌ <code>${errorReason}</code>`;

    await bot.telegram.sendMessage(adminId, adminAlertText, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🔄 Retry Deliver', callback_data: `adm_retry:${failureId}` },
            { text: '✅ Resolve', callback_data: `adm_res:${failureId}` },
          ],
          [{ text: '🗂 Manage Files', callback_data: `adm_lib:${shortRef}` }]
        ]
      }
    }).catch(err => {
      logger.error({ err }, 'Failed to alert admin of download failure');
    });
  }

  // Offer alternate quality button if another quality exists for the exact requested media
  const userButtons: any[][] = [];
  if (alternateFiles && alternateFiles.length > 0) {
    const altQualities = getDistinctQualities(alternateFiles).filter(q => q !== (details?.quality || '').toUpperCase());
    if (altQualities.length > 0) {
      const altQ = altQualities[0];
      const scope = category === 'movies' ? 'mv' : (details?.episode ? 'ep' : (details?.season ? 'sn' : 'all'));
      userButtons.push([{
        text: `⚡ Get ${altQ === 'STANDARD' ? 'Standard' : altQ} Instead`,
        callback_data: `dl_q:${scope}:${shortRef}:${details?.season || 0}:${details?.episode || 0}:${altQ}`
      }]);
    }
  }

  userButtons.push([{ text: '🔄 Retry', callback_data: `retry_dl:${shortRef}` }]);
  userButtons.push([{ text: '🔎 Search Library', callback_data: 'nav:search' }]);

  const userMsg =
    `⚠️ <b>Unable to send ${db.cleanTitle(title)}</b>\n\n` +
    `The admin has been notified. Tap <b>Retry</b> or try another quality if available.`;

  await ctx.reply(userMsg, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: userButtons }
  }).catch(() => {});
}

async function deliverFiles(ctx: any, encodedPayload: string, preferEdit = false) {
  try {
    const resolved = db.resolveMediaRef(encodedPayload);
    if (!resolved) {
      return handleInvalidButton(ctx);
    }

    const { category, title } = resolved;
    const shortRef = db.encodeMediaRef(category, title);

    if (['series', 'anime'].includes(category)) {
      let seasons = db.getSeriesSeasons(title, category);
      if (seasons.length === 0) {
        const altFiles = db.findAlternativeMedia(title, category);
        if (altFiles.length > 0) {
          const altTitle = altFiles[0].title;
          seasons = db.getSeriesSeasons(altTitle, category);
          if (seasons.length > 0) {
            const altRef = db.encodeMediaRef(category, altTitle);
            return await showSeasonPicker(ctx, altTitle, seasons, category, altRef, preferEdit);
          }
        }
        return await handleDownloadFailure(ctx, title, category, shortRef, 'No episodes found in database');
      }

      await showSeasonPicker(ctx, title, seasons, category, shortRef, preferEdit);
    } else if (category === 'movies') {
      let files = db.getMoviesByTitle(title);
      if (files.length === 0) {
        files = db.findAlternativeMedia(title, 'movies');
      }

      if (files.length === 0) {
        return await handleDownloadFailure(ctx, title, category, shortRef, 'Movie file not found in library');
      }

      await promptOrDeliverByQuality(ctx, {
        scope: 'mv',
        title: files[0].title || title,
        category: 'movies',
        shortRef: db.encodeMediaRef('movies', files[0].title || title),
        season: 0,
        episode: 0,
        files,
        label: `${db.cleanTitle(files[0].title || title).toUpperCase()}${files[0].year ? ` (${files[0].year})` : ''}`,
      });
    } else if (category === 'games') {
      let files = db.getGameFiles(title);
      if (files.length === 0) {
        files = db.findAlternativeMedia(title, 'games');
      }
      if (files.length === 0) {
        return await handleDownloadFailure(ctx, title, category, shortRef, 'Game file not found in library');
      }
      await sendMediaBatch(ctx, files, shortRef, title, category, files);
    } else {
      await handleDownloadFailure(ctx, title, category, shortRef, `Unknown category: ${category}`);
    }
  } catch (error: any) {
    logger.error(`Delivery failed: ${error}`);
    await handleInvalidButton(ctx);
  }
}

async function showEpisodePicker(ctx: any, title: string, season: number, category: string, shortRef: string) {
  const rawFiles = db.getSeasonFiles(title, season, category);

  // Deduplicate episodes so Ep 4 appears ONLY once even if 1080p & 720p both exist
  const uniqueEpisodes: number[] = [];
  const seenEps = new Set<number>();
  for (const f of rawFiles) {
    if (f.episode !== null && f.episode !== undefined && !seenEps.has(f.episode)) {
      seenEps.add(f.episode);
      uniqueEpisodes.push(f.episode);
    }
  }

  const buttons: any[][] = [];
  let row: any[] = [];

  for (const epNum of uniqueEpisodes) {
    row.push({
      text: `Ep ${epNum}`,
      callback_data: `ep:one:${season},${epNum}:${shortRef}`
    });
    if (row.length === 4) {
      buttons.push(row);
      row = [];
    }
  }
  if (row.length > 0) buttons.push(row);

  buttons.push([{ text: '🚀 Download Full Season', callback_data: `ep:all:${season},0:${shortRef}` }]);
  buttons.push([{ text: '📦 Download All Seasons', callback_data: `ep:all_seasons:0,0:${shortRef}` }]);
  buttons.push([{ text: '⬅️ Back to Seasons', callback_data: `chk:${shortRef}` }]);

  const cleanedTitle = db.cleanTitle(title);
  const seasonTitle = season === 0 ? 'Specials / OVA' : `Season ${season}`;
  const msg = `📺 <b>${cleanedTitle.toUpperCase()}</b> • ${seasonTitle}\n\nChoose an episode:`;

  await ctx.editMessageText(msg, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: buttons }
  }).catch(() => ctx.reply(msg, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
}

async function showSeasonPicker(ctx: any, title: string, seasons: number[], category: string, shortRef: string, preferEdit = false) {
  const buttons: any[][] = [];
  let row: any[] = [];
  const cleanedTitle = db.cleanTitle(title);

  for (const s of seasons) {
    row.push({
      text: s === 0 ? '✨ Specials / OVA' : `Season ${s}`,
      callback_data: `sel_s:${s}:${shortRef}`
    });
    if (row.length === 2) {
      buttons.push(row);
      row = [];
    }
  }
  if (row.length > 0) buttons.push(row);

  buttons.push([{ text: '📦 Download All Seasons', callback_data: `ep:all_seasons:0,0:${shortRef}` }]);
  buttons.push([{ text: '🔎 Search', callback_data: 'nav:search' }]);

  const messageText = `📺 <b>${cleanedTitle.toUpperCase()}</b>\n\nSelect a season:`;

  if (ctx.callbackQuery || preferEdit) {
    await ctx.editMessageText(messageText, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => ctx.reply(messageText, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }));
  } else {
    await ctx.reply(messageText, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    });
  }
}

/**
 * Formats a clean, simple caption for delivered files (age rating stays on announcements only).
 */
export function formatSimpleCaption(f: any, partTotalHint?: number | null): string {
  let titleStr = f.title || 'Media File';
  if (f.year) {
    titleStr += ` (${f.year})`;
  }

  let epStr = '';
  if (f.season !== null && f.season !== undefined && f.episode !== null && f.episode !== undefined) {
    const sPadded = String(f.season).padStart(2, '0');
    const ePadded = String(f.episode).padStart(2, '0');
    epStr = ` • S${sPadded}E${ePadded}`;
  } else if (f.episode !== null && f.episode !== undefined) {
    epStr = ` • Ep ${f.episode}`;
  }

  let qualityPart = '';
  const rawQuality = (typeof f.quality === 'string' ? f.quality : '')?.trim();
  if (rawQuality && !/^(unknown|none|null|undefined)$/i.test(rawQuality)) {
    qualityPart = rawQuality.toUpperCase();
  } else if (f.file_name) {
    const parsedFallback = parseFilename(f.file_name);
    if (parsedFallback.quality && parsedFallback.quality !== 'Unknown') {
      qualityPart = parsedFallback.quality.toUpperCase();
    }
  }

  const audioLabel = formatAudioLabel(db.getEffectiveAudioType(f)).toUpperCase();
  const partNum = db.getEffectivePartNumber(f);
  const partTot = f.part_total || partTotalHint || null;
  const partLabel = partNum !== null ? formatPartLabel(partNum, partTot).toUpperCase() : '';
  const bracketParts = [qualityPart, audioLabel, partLabel].filter(Boolean);
  const tagBadge = bracketParts.length > 0 ? ` [${bracketParts.join(' • ')}]` : '';

  const mainChan = process.env.CH_MAIN || '@VinehillMain';
  return `🎬 <b>${titleStr}${epStr}</b>${tagBadge}\n<i>${mainChan}</i>`;
}

function getTelegramErrorCode(err: any): number | undefined {
  return err?.response?.error_code ?? err?.code ?? err?.response?.status;
}

async function sendByBotFileId(
  telegram: any,
  chatId: string | number,
  fileId: string,
  fileName: string | undefined,
  extra: any
): Promise<any> {
  const isAudioExt = /\.(mp3|flac|aac|ogg|m4a|wav)$/i.test(fileName || '');
  const isVideoHint = fileId.startsWith('BAAC');
  const isAudioHint = fileId.startsWith('CQAC') || isAudioExt;

  const methods: Array<'sendDocument' | 'sendVideo' | 'sendAudio'> = isAudioHint
    ? ['sendAudio', 'sendDocument', 'sendVideo']
    : isVideoHint
      ? ['sendVideo', 'sendDocument', 'sendAudio']
      : ['sendDocument', 'sendVideo', 'sendAudio'];

  let lastErr: any = null;
  for (const method of methods) {
    try {
      const payloadExtra = method === 'sendVideo' ? { ...extra, supports_streaming: true } : extra;
      const res = await telegram[method](chatId, fileId, payloadExtra);
      if (res) return res;
    } catch (err: any) {
      if (getTelegramErrorCode(err) === 429) throw err;
      lastErr = err;
      const msg = String(err?.response?.description || err?.message || '').toLowerCase();
      const isTypeMismatch =
        getTelegramErrorCode(err) === 400 &&
        (msg.includes('type') || msg.includes('wrong file') || msg.includes('document') || msg.includes('video') || msg.includes('audio'));
      if (!isTypeMismatch) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('Bot file_id delivery failed');
}

/**
 * Multi-tier self-healing single-file delivery used by both user downloads and admin push-retries.
 */
export async function deliverSingleFileToChat(
  telegram: any,
  chatId: string | number,
  f: any,
  partTotalHint?: number | null
): Promise<{ sent: any | null; errorReason: string }> {
  const caption = formatSimpleCaption(f, partTotalHint);
  const extra: any = { caption, parse_mode: 'HTML' };
  let lastErrorReason = '';

  const attempt = async () => {
    // 1. Primary: copyMessage from channel_id + message_id
    if (f.channel_id && f.message_id) {
      try {
        const res = await telegram.copyMessage(chatId, f.channel_id, f.message_id, extra);
        if (res) return res;
      } catch (copyErr: any) {
        if (getTelegramErrorCode(copyErr) === 429) throw copyErr;
        logger.warn({ copyErr: copyErr?.message, file: f.title }, 'copyMessage failed, trying Bot file_id...');
        lastErrorReason = copyErr?.message || 'copyMessage failed';
      }
    }

    // 2. Secondary: Direct Bot API file_id (supports document, video, and audio file_ids)
    if (db.isValidBotFileId(f.file_id)) {
      try {
        const res = await sendByBotFileId(telegram, chatId, f.file_id, f.file_name, extra);
        if (res) return res;
      } catch (docErr: any) {
        if (getTelegramErrorCode(docErr) === 429) throw docErr;
        logger.warn({ docErr: docErr?.message, file: f.title }, 'Direct file_id delivery failed, trying self-heal...');
        lastErrorReason = docErr?.message || 'Direct file_id delivery failed';
      }
    }

    // 3. Tertiary: Self-heal via exact MTProto channel lookup & persist fix
    try {
      const { verifyOrHealChannelFile } = await import('../renamer');
      const healed = await verifyOrHealChannelFile(f);
      if (healed.ok && healed.channelId && healed.messageId) {
        const res = await telegram.copyMessage(chatId, healed.channelId, healed.messageId, extra);
        if (res) return res;
      }
    } catch (healErr: any) {
      if (getTelegramErrorCode(healErr) === 429) throw healErr;
      logger.error({ healErr: healErr?.message }, 'Self-heal channel lookup failed');
      lastErrorReason = healErr?.message || 'Self-heal lookup failed';
    }

    return null;
  };

  try {
    const sent = await attempt();
    return { sent, errorReason: sent ? '' : (lastErrorReason || 'File unavailable in storage') };
  } catch (err: any) {
    if (getTelegramErrorCode(err) === 429) {
      const waitMs = ((err?.response?.parameters?.retry_after || err?.parameters?.retry_after || 5) + 1) * 1000;
      await new Promise(r => setTimeout(r, waitMs));
      try {
        const retried = await attempt();
        return { sent: retried, errorReason: retried ? '' : (lastErrorReason || 'Retry failed') };
      } catch (retryErr: any) {
        return { sent: null, errorReason: retryErr?.message || 'Rate-limit retry failed' };
      }
    }
    return { sent: null, errorReason: err?.message || lastErrorReason || 'Delivery failed' };
  }
}

async function sendMediaBatch(
  ctx: any,
  files: any[],
  shortRef: string,
  fallbackTitle?: string,
  fallbackCategory?: string,
  allCandidateFiles?: any[]
) {
  if (files.length === 0) {
    return await handleDownloadFailure(ctx, fallbackTitle || 'Media', fallbackCategory || 'media', shortRef, 'No files found in storage');
  }

  // Always sort strictly by season, episode, and split part_number so parts arrive in exact order
  const orderedFiles = [...files].sort((a, b) => {
    const sa = Number(a.season ?? -1);
    const sb = Number(b.season ?? -1);
    if (sa !== sb) return sa - sb;
    const ea = Number(a.episode ?? -1);
    const eb = Number(b.episode ?? -1);
    if (ea !== eb) return ea - eb;
    const pa = Number(db.getEffectivePartNumber(a) ?? 0);
    const pb = Number(db.getEffectivePartNumber(b) ?? 0);
    return pa - pb;
  });

  // Compute total part counts per (season, episode, quality, audio) group
  const groupCounts = new Map<string, number>();
  const getGroupKey = (f: any) =>
    `${f.season ?? ''}|${f.episode ?? ''}|${normalizeQualityLabel(f.quality)}|${db.getEffectiveAudioType(f)}`;
  for (const f of orderedFiles) {
    if (db.getEffectivePartNumber(f) !== null) {
      const gk = getGroupKey(f);
      groupCounts.set(gk, (groupCounts.get(gk) || 0) + 1);
    }
  }

  const splitPartCount = orderedFiles.filter(f => db.getEffectivePartNumber(f) !== null).length;
  const hasSplitParts = splitPartCount > 0;

  const sentMsgIds: number[] = [];
  const nonMovieDeliveredIds: number[] = [];
  const failedItems: Array<{ file: any; reason: string }> = [];
  let deliveredCount = 0;
  let lastErrorReason = '';

  const introNotice = hasSplitParts
    ? `⏳ <b>Sending ${splitPartCount > 1 ? `${splitPartCount} split video parts` : 'split video file'} in order...</b>\n` +
      `📦 <i>Files over 2 GB are split due to Telegram's upload limit. Play the parts in order (Part 1 → Part ${Math.max(2, splitPartCount)}), or join them with VLC, FFmpeg, or MKVToolNix.</i>\n` +
      `<i>Auto-deletes in 5 mins. Forward to Saved Messages to keep.</i>`
    : '⏳ <b>Sending files...</b>\n<i>Auto-deletes in 5 mins. Forward to Saved Messages to keep.</i>';

  const warnMsg = await ctx.reply(introNotice, { parse_mode: 'HTML' });
  sentMsgIds.push(warnMsg.message_id);

  for (const f of orderedFiles) {
    const groupTotal = db.getEffectivePartNumber(f) !== null ? (groupCounts.get(getGroupKey(f)) || null) : null;
    const { sent, errorReason } = await deliverSingleFileToChat(ctx.telegram, ctx.from.id, f, groupTotal);
    if (sent) {
      deliveredCount++;
      sentMsgIds.push(sent.message_id);
      if (f.category !== 'movies') {
        nonMovieDeliveredIds.push(sent.message_id);
      }
      await new Promise(r => setTimeout(r, 700));
    } else {
      lastErrorReason = errorReason;
      failedItems.push({ file: f, reason: errorReason || 'File unavailable in storage' });
    }
  }

  // Keep clown reactions for non-movie files (last file received); NEVER react on movie files
  if (nonMovieDeliveredIds.length > 0) {
    const lastNonMovieId = nonMovieDeliveredIds[nonMovieDeliveredIds.length - 1];
    setTimeout(() => {
      setMessageReaction(ctx.telegram, ctx.from.id, lastNonMovieId, '🤡').catch(() => {});
    }, 1000);
  }

  if (deliveredCount === 0) {
    // Delete the "Sending files..." notice since nothing was sent
    await ctx.telegram.deleteMessage(ctx.chat.id, warnMsg.message_id).catch(() => {});
    const first = files[0];
    return await handleDownloadFailure(
      ctx,
      first?.title || fallbackTitle || 'Media',
      first?.category || fallbackCategory || 'media',
      shortRef,
      lastErrorReason || 'File delivery failed',
      {
        season: first?.season ?? null,
        episode: first?.episode ?? null,
        quality: first?.quality ?? null,
        file_id: first?.file_id ?? null,
      },
      allCandidateFiles
    );
  }

  if (failedItems.length > 0) {
    const firstFail = failedItems[0].file;
    await handleDownloadFailure(
      ctx,
      firstFail?.title || fallbackTitle || 'Media',
      firstFail?.category || fallbackCategory || 'media',
      shortRef,
      `${failedItems.length} of ${orderedFiles.length} file(s) failed: ${failedItems[0].reason}`,
      {
        season: firstFail?.season ?? null,
        episode: firstFail?.episode ?? null,
        quality: firstFail?.quality ?? null,
        file_id: firstFail?.file_id ?? null,
      },
      allCandidateFiles
    );
  }

  // Compact Report button ONLY after the last file is sent (small width message)
  const reportTarget = orderedFiles[orderedFiles.length - 1];
  const reportRef = db.encodeMediaRef(reportTarget.category, reportTarget.title);
  const reportMsg = await ctx.reply('Issue with a file?', {
    reply_markup: {
      inline_keyboard: [[{ text: '🚩 Report', callback_data: `rpt:${reportRef}` }]]
    }
  }).catch(() => null);
  if (reportMsg?.message_id) {
    sentMsgIds.push(reportMsg.message_id);
  }

  db.saveDelivery(ctx.from.id, orderedFiles.map(f => f.file_id), sentMsgIds, new Date(Date.now() + 5 * 60 * 1000));

  // Silent 5-minute auto-deletion (do NOT send any message afterward)
  setTimeout(async () => {
    for (const mid of sentMsgIds) {
      await ctx.telegram.deleteMessage(ctx.chat.id, mid).catch(() => {});
    }
  }, 5 * 60 * 1000);
}
