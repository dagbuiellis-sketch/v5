const CINEMA_TAG_REGEX = /(?:^|[^a-z0-9])(HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)(?=[^a-z0-9]|$)/i;
const RESOLUTION_TAG_REGEX = /(?:^|[^a-z0-9])(4320p|2160p|4k|1080p|720p|480p|360p)(?=[^a-z0-9]|$)/i;

export function isCinemaQuality(q?: string | null): boolean {
  if (!q) return false;
  return CINEMA_TAG_REGEX.test(` ${q.trim()} `);
}

/**
 * Parses filenames to extract title, year, quality, season, and episode.
 */
export function parseFilename(filename: string) {
  // Strip trailing file extension first so .ts files aren't misread as Telesync
  const withoutExt = filename.replace(/\.[a-zA-Z0-9]{2,4}$/, '');
  const cleanName = withoutExt.replace(/[\._]/g, ' ');

  // Preserve both explicit resolution (e.g. 1080P) and cinema tag (e.g. HDCAM, HDTS, TS)
  const qualityMatch = cleanName.match(RESOLUTION_TAG_REGEX);
  const resolution = qualityMatch ? qualityMatch[1].toUpperCase() : '';

  const camMatch = cleanName.match(CINEMA_TAG_REGEX);
  const camTag = camMatch ? camMatch[1].replace(/[\s-]+/g, '').toUpperCase() : '';

  const quality = (resolution && camTag)
    ? `${resolution} ${camTag}`
    : (resolution || camTag || 'Unknown');

  // Season/Episode (S01E01, 1x01, Episode 01)
  const seMatch = cleanName.match(/s(\d+)e(\d+)/i) || cleanName.match(/(\d+)x(\d+)/) || cleanName.match(/s(\d+)\s*ep?\s*(\d+)/i);
  const eOnlyMatch = cleanName.match(/\bE(P|PISODE)?\s*(\d+)\b/i);
  const sOnlyMatch = cleanName.match(/\bS(EASON)?\s*(\d+)\b/i);
  let season: number | null = null;
  let episode: number | null = null;

  if (seMatch) {
    season = parseInt(seMatch[1]);
    episode = parseInt(seMatch[2]);
  } else if (eOnlyMatch) {
    episode = parseInt(eOnlyMatch[2]);
    if (sOnlyMatch) season = parseInt(sOnlyMatch[2]);
  } else if (sOnlyMatch) {
    season = parseInt(sOnlyMatch[2]);
  }

  // Year - avoid matching season/episode numbers by looking for 4 digits
  const yearMatch = cleanName.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? parseInt(yearMatch[0]) : null;

  // Additional Metadata
  const codecs = cleanName.match(/\b(x264|x265|HEVC|H264|H265|AVC|10bit|10-bit)\b/i);
  const audio = cleanName.match(/\b(Dual[- ]Audio|Hindi|English|Japanese|TAMIL|TELUGU|MALAYALAM|KANNADA|MULTI|Dubbed)\b/i);
  const extra: string[] = [];
  if (codecs) extra.push(codecs[0].toUpperCase());
  if (audio) extra.push(audio[0].toUpperCase());

  // Extract Title (everything before the first tag or year or season/episode)
  let title = cleanName;

  const patternsToRemove = [
    /s(\d+)e(\d+)/i,
    /(\d+)x(\d+)/,
    /s(\d+)\s*ep?\s*(\d+)/i,
    /\bE(P|PISODE)?\s*(\d+)\b/i,
    /\bS(EASON)?\s*(\d+)\b/i,
    /\bSeason\s*\d+\b/i,
    /\bS\d+\b/i,
    /\bE\d+\b/i
  ];

  for (const pattern of patternsToRemove) {
    const match = title.match(pattern);
    if (match && match.index !== undefined) {
      title = title.substring(0, match.index);
    }
  }

  const tags = [
    '4320p', '2160p', '4k', '1080p', '720p', '480p', '360p', 'HDR',
    'BluRay', 'WEB-DL', 'WEBRip', 'DVDRip', 'x264', 'x265', 'H264', 'H265', 'HEVC',
    'dual', 'hindi', 'multi', '10bit', 'hdtv', 'web',
    'hdcam', 'camrip', 'cam', 'hdts', 'telesync', 'ts', 'hdtc', 'telecine', 'tc', 'dvdscr', 'screener', 'scr', 'workprint'
  ];

  if (year) {
    const yearIdx = title.indexOf(year.toString());
    if (yearIdx !== -1) {
      title = title.substring(0, yearIdx);
    }
  }

  for (const tag of tags) {
    const regex = new RegExp(`\\b${tag}\\b`, 'i');
    if (title.match(regex)) {
      title = title.split(regex)[0];
    }
  }

  // Strip stray quality/cinema tokens or empty brackets anywhere left in title
  title = title
    .replace(/[\[(]\s*(?:(?:4320p|2160p|4k|1080p|720p|480p|360p)\s*)?(?:HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)?\s*[\])]/gi, ' ')
    .replace(/[-(\[]\s*$/, '')
    .trim()
    .replace(/\s+/g, ' ');

  return {
    title,
    year,
    quality,
    season,
    episode,
    tags: [...extra, quality !== 'Unknown' ? quality : ''].filter(Boolean).join(' | ')
  };
}

export function formatRenamedFilename(
  parsed: {
    title: string;
    year?: number | null;
    quality?: string;
    season?: number | null;
    episode?: number | null;
  },
  originalName: string = ''
): string {
  const extMatch = originalName.match(/\.([a-zA-Z0-9]{2,4})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'mkv';

  // Ensure title never retains embedded resolution or cinema brackets so it won't duplicate
  const cleanTitle = parsed.title
    .replace(/[\[(]\s*(?:(?:4320p|2160p|4k|1080p|720p|480p|360p)\s*)?(?:HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)?\s*[\])]/gi, '')
    .replace(/\b(4320p|2160p|4k|1080p|720p|480p|360p|HDCAM|CAMRIP|CAM|HDTS|TELESYNC|TS|HDTC|TELECINE|TC|DVDSCR|SCREENER|SCR|WORKPRINT)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Only include quality if explicitly detected; NEVER invent or default to 1080p
  const rawQuality = parsed.quality?.trim();
  const hasQuality = Boolean(rawQuality && !/^(unknown|none|null|undefined)$/i.test(rawQuality));
  const qualityPart = hasQuality ? ` [${rawQuality}]` : '';

  // Series / Anime Format
  if (parsed.season !== null && parsed.season !== undefined && parsed.episode !== null && parsed.episode !== undefined) {
    const sStr = `S${parsed.season.toString().padStart(2, '0')}`;
    const eStr = `E${parsed.episode.toString().padStart(2, '0')}`;
    const yearStr = parsed.year ? ` (${parsed.year})` : '';
    return `${cleanTitle} ${sStr}${eStr}${yearStr}${qualityPart} @VinehillMain.${ext}`.replace(/\s+/g, ' ').trim();
  }

  // Movie Format: Title (Year) [Quality] @VinehillMain.mkv (quality omitted if absent)
  const yearStr = parsed.year ? ` (${parsed.year})` : '';
  return `${cleanTitle}${yearStr}${qualityPart} @VinehillMain.${ext}`.replace(/\s+/g, ' ').trim();
}
