const CINEMA_TAG_REGEX = /(?:^|[^a-z0-9])(HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)(?=[^a-z0-9]|$)/i;
const RESOLUTION_TAG_REGEX = /(?:^|[^a-z0-9])(4320p|2160p|4k|1080p|720p|480p|360p)(?=[^a-z0-9]|$)/i;

export type AudioType = 'SUB' | 'DUB' | 'DUAL' | 'MULTI' | '';

export function isCinemaQuality(q?: string | null): boolean {
  if (!q) return false;
  return CINEMA_TAG_REGEX.test(` ${q.trim()} `);
}

export function getQualityScore(q?: string | null): number {
  const upper = (q || '').trim().toUpperCase();
  let base = 10;
  if (upper.includes('4320P')) base = 70;
  else if (upper.includes('2160P') || upper.includes('4K')) base = 60;
  else if (upper.includes('1080P')) base = 50;
  else if (upper.includes('720P')) base = 40;
  else if (upper.includes('480P')) base = 30;
  else if (upper.includes('360P')) base = 20;

  if (isCinemaQuality(upper)) {
    return base - 100;
  }
  return base;
}

export function normalizeAudioType(audio?: string | null): AudioType {
  const raw = (audio || '').trim().toUpperCase();
  if (!raw) return '';
  if (raw === 'MULTI' || raw.includes('MULTI-AUDIO') || raw.includes('MULTI AUDIO')) return 'MULTI';
  if (raw === 'DUAL' || raw.includes('DUAL-AUDIO') || raw.includes('DUAL AUDIO')) return 'DUAL';
  if (raw === 'DUB' || raw === 'DUBBED' || /\bDUB\b/.test(raw)) return 'DUB';
  if (raw === 'SUB' || raw === 'SUBBED' || /\bSUB\b/.test(raw)) return 'SUB';
  return '';
}

export function formatAudioLabel(audioType?: string | null): string {
  switch (normalizeAudioType(audioType)) {
    case 'MULTI':
      return 'Multi-Audio';
    case 'DUAL':
      return 'Dual Audio';
    case 'DUB':
      return 'Dub';
    case 'SUB':
      return 'Sub';
    default:
      return '';
  }
}

export function isDualOrMoreAudio(audioType?: string | null): boolean {
  const norm = normalizeAudioType(audioType);
  return norm === 'DUAL' || norm === 'MULTI';
}

const KNOWN_SUB_GROUPS = /\[\s*(SubsPlease|HorribleSubs|Erai-raws|ASW|Varyg|Tsundere-Raws|ToonsHub)\s*\]/i;
const LANG_TOKENS = [
  'english', 'eng', 'japanese', 'jap', 'jpn', 'hindi', 'hin',
  'tamil', 'telugu', 'malayalam', 'kannada', 'spanish', 'spa',
  'french', 'fre', 'german', 'ger', 'korean', 'kor', 'chinese',
  'arabic', 'russian', 'italian', 'portuguese', 'indonesian'
];

function detectAudioFromMetadata(cleanName: string, searchSurface: string): { audioType: AudioType; audioTag: string } {
  // 1. Multi-Audio (3+ tracks or explicit Multi-Audio)
  if (/\b(multi[- ]?audio|multi[- ]?lang(?:uage)?)\b/i.test(cleanName)) {
    return { audioType: 'MULTI', audioTag: 'MULTI AUDIO' };
  }

  // Count distinct language tokens inside brackets or release metadata suffix (not movie title)
  const metaChunks = [
    ...(cleanName.match(/[\[(][^\])]+[\])]/g) || []),
    searchSurface
  ].join(' ');

  const foundLangs = new Set<string>();
  for (const lang of LANG_TOKENS) {
    const rx = new RegExp(`\\b${lang}\\b`, 'i');
    if (rx.test(metaChunks)) {
      // Collapse short/long pairs like eng/english, jap/japanese, hin/hindi
      const canonical =
        lang === 'eng' ? 'english' :
        (lang === 'jap' || lang === 'jpn') ? 'japanese' :
        lang === 'hin' ? 'hindi' :
        lang === 'spa' ? 'spanish' :
        lang === 'fre' ? 'french' :
        lang === 'ger' ? 'german' :
        lang === 'kor' ? 'korean' : lang;
      foundLangs.add(canonical);
    }
  }

  if (foundLangs.size >= 3) {
    return { audioType: 'MULTI', audioTag: 'MULTI AUDIO' };
  }

  // Standalone MULTI in metadata (excluding Multi-Sub / Multi-Subs)
  if (/\bmulti\b(?!\s*[- ]?sub)/i.test(metaChunks)) {
    return { audioType: 'MULTI', audioTag: 'MULTI AUDIO' };
  }

  // 2. Dual-Audio (2 tracks or explicit Dual / Dual-Audio)
  if (/\b(dual[- ]?audio|dual)\b/i.test(cleanName) || foundLangs.size === 2) {
    return { audioType: 'DUAL', audioTag: 'DUAL AUDIO' };
  }

  // 3. Dubbed (explicit dub / dubbed / eng dub / hindi dub)
  if (/\b((?:eng(?:lish)?|hindi|spanish|french|german|tamil|telugu|simuldub)[- ]?dub(?:bed)?|dubbed|dub)\b/i.test(metaChunks) ||
      /\b(dual[- ]?audio|dubbed|eng[- ]?dub|hindi[- ]?dub)\b/i.test(cleanName)) {
    return { audioType: 'DUB', audioTag: 'DUB' };
  }

  // 4. Subbed (explicit sub / subbed / multi-sub / hardsub / softsub / fansub group)
  if (/\b((?:eng(?:lish)?|multi)[- ]?sub(?:s|bed|titled)?|hardsub(?:bed)?|softsub(?:bed)?|subbed|sub)\b/i.test(metaChunks) ||
      /\b(subbed|eng[- ]?sub|multi[- ]?sub|hardsub|softsub)\b/i.test(cleanName) ||
      KNOWN_SUB_GROUPS.test(cleanName)) {
    return { audioType: 'SUB', audioTag: 'SUB' };
  }

  return { audioType: '', audioTag: '' };
}

/**
 * Normalizes stylized Unicode letters (e.g. mathematical bold/italic like "𝑴𝑲") to plain ASCII
 * and strips leading channel watermark prefixes (e.g. "𝑴𝑲 • The Batman", "@Channel | Title").
 */
export function normalizeTitleInput(raw: string): string {
  if (!raw) return '';
  let text = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    // Strip zero-width & invisible formatting characters
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // Strip decorative leading emojis / symbols (clapperboard, stars, sparkles, etc.) before watermarks
    .replace(/^[\s\u{1F300}-\u{1FAFF}\u2600-\u27BF]+/gu, '')
    .trim();

  // Strip leading "@Channel • " or short watermark prefix followed by bullet/pipe/separator
  // Repeated in case of stacked prefixes like "@Main • MK | Movie"
  for (let i = 0; i < 3; i++) {
    const stripped = text
      .replace(/^@[a-z0-9_]{3,}\s*(?:[•●▪▸›|»~—–\-:]+\s*|\s+)/i, '')
      .replace(/^[a-z0-9_.]{1,18}\s*[•●▪▸›|»~]+\s*/i, '')
      .replace(/^[•●▪▸›|»~]+\s*/, '')
      .trim();
    if (stripped === text) break;
    text = stripped;
  }

  return text;
}

export function formatPartLabel(partNumber?: number | null, partTotal?: number | null): string {
  if (partNumber == null || partNumber <= 0) return '';
  if (partTotal && partTotal >= partNumber && partTotal > 1) {
    return `Part ${partNumber}/${partTotal}`;
  }
  return `Part ${partNumber}`;
}

interface SplitPartMatch {
  partNumber: number;
  partTotal: number | null;
  index: number;
  length: number;
  isUnambiguous: boolean;
}

function detectSplitPart(cleanName: string, metaStartIdx: number, hasYearAfter?: number | null): SplitPartMatch | null {
  const candidates: SplitPartMatch[] = [];

  const pushMatches = (rx: RegExp, isUnambiguous: boolean, hasTotal = true) => {
    const flags = rx.flags.includes('g') ? rx.flags : `${rx.flags}g`;
    const globalRx = new RegExp(rx.source, flags);
    let m: RegExpExecArray | null;
    while ((m = globalRx.exec(cleanName)) !== null) {
      const partNum = parseInt(m[1], 10);
      const partTot = hasTotal && m[2] ? parseInt(m[2], 10) : null;
      if (!Number.isFinite(partNum) || partNum <= 0 || partNum > 999) continue;
      if (partTot !== null && (partTot < partNum || partTot > 999)) continue;
      // Zero-padded or 3+ digit numbers like "part001" are never movie sequel titles
      const zeroPaddedOrLong = m[1].length >= 3 || /^0\d+$/.test(m[1]);
      candidates.push({
        partNumber: partNum,
        partTotal: partTot,
        index: m.index,
        length: m[0].length,
        isUnambiguous: isUnambiguous || zeroPaddedOrLong,
      });
    }
  };

  // 1. Explicit "Part 1 of 2", "Part001 of 002", "Pt 1/2", "(1/2)", "[1 of 2]"
  pushMatches(/\b(?:part|pt)[\s._-]*(\d{1,4})[\s._-]*(?:of|\/)[\s._-]*(\d{1,4})\b/i, true, true);
  pushMatches(/[\[(]\s*(\d{1,4})\s*(?:of|\/)\s*(\d{1,4})\s*[\])]/i, true, true);
  pushMatches(/\b(\d{1,4})\s*of\s*(\d{1,4})\b/i, true, true);

  // 2. Explicit split shorthand: Pt1, Pt001, CD1, Disc 1, Disk 1
  pushMatches(/\b(?:pt|cd|disc|disk)[\s._-]*(\d{1,4})\b/i, true, false);

  // 3. "Part 1", "Part2", "part001", "part002" (1-2 digit unpadded "Part 1" may be a sequel title before year)
  pushMatches(/\bpart[\s._-]*(\d{1,4})\b/i, false, false);

  if (candidates.length === 0) return null;

  // Prefer the rightmost valid split marker (e.g. "Harry Potter Part 1 (2010) 1080p Part 2")
  candidates.sort((a, b) => a.index - b.index);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i];
    if (c.isUnambiguous || c.index >= metaStartIdx) {
      return c;
    }
    // For "Part N" before year/quality: treat as a split part only if NO release year follows it
    // (Sequel titles typically put the release year after "Part 1", e.g. "Deathly Hallows Part 1 (2010)")
    const tailAfter = cleanName.slice(c.index + c.length);
    const yearInTail = /\b(19|20)\d{2}\b/.test(tailAfter) || Boolean(hasYearAfter);
    if (!yearInTail) {
      return c;
    }
  }

  return null;
}

/**
 * Parses filenames to extract title, year, quality, season, episode, audioType, split part, and anime traits.
 */
export function parseFilename(filename: string) {
  // Strip trailing file extension first so .ts files aren't misread as Telesync
  const withoutExt = filename.replace(/\.[a-zA-Z0-9]{2,4}$/, '');
  // Strip leading fansub release group tag e.g. "[SubsPlease] " before normalization
  const withoutLeadingGroup = withoutExt.replace(/^\s*\[[^\]]+\]\s*/, '');
  const normalizedName = normalizeTitleInput(withoutLeadingGroup);
  const cleanName = normalizedName.replace(/[\._]/g, ' ').replace(/\s+/g, ' ').trim();

  // Preserve both explicit resolution (e.g. 1080P) and cinema tag (e.g. HDCAM, HDTS, TS)
  const qualityMatch = cleanName.match(RESOLUTION_TAG_REGEX);
  const resolution = qualityMatch ? qualityMatch[1].toUpperCase() : '';

  const camMatch = cleanName.match(CINEMA_TAG_REGEX);
  const camTag = camMatch ? camMatch[1].replace(/[\s-]+/g, '').toUpperCase() : '';

  const quality = (resolution && camTag)
    ? `${resolution} ${camTag}`
    : (resolution || camTag || 'Unknown');

  // Anime traits: OVA, ONA, Uncensored, Multi-Sub
  const isOva = /\b(OVA|OAD)\b/i.test(cleanName);
  const isOna = /\bONA\b/i.test(cleanName);
  const isUncensored = /\bUncensored\b/i.test(cleanName);
  const isMultiSub = /\bMulti[- ]?Sub(?:s)?\b/i.test(cleanName);

  // Season/Episode (S01E01, 1x01, Episode 01, OVA 01, Title - 05)
  const seMatch = cleanName.match(/s(\d+)e(\d+)/i) || cleanName.match(/(\d+)x(\d+)/) || cleanName.match(/s(\d+)\s*ep?\s*(\d+)/i);
  const eOnlyMatch = cleanName.match(/\bE(P|PISODE)?\s*(\d+)\b/i);
  const sOnlyMatch = cleanName.match(/\bS(EASON)?\s*(\d+)\b/i);
  const ovaEpMatch = (isOva || isOna) ? cleanName.match(/\b(?:OVA|OAD|ONA)\s*[-#]?\s*(\d{1,3})\b/i) : null;
  const animeDashEpMatch = cleanName.match(/\s-\s(\d{1,4})(?:\s*(?:v\d|[\[(]|(?:1080p|720p|480p|2160p|4k)|$))/i);

  let season: number | null = null;
  let episode: number | null = null;
  let metaStartIdx = cleanName.length;

  if (seMatch) {
    season = parseInt(seMatch[1], 10);
    episode = parseInt(seMatch[2], 10);
    if (seMatch.index !== undefined) metaStartIdx = Math.min(metaStartIdx, seMatch.index);
  } else if (eOnlyMatch) {
    episode = parseInt(eOnlyMatch[2], 10);
    if (sOnlyMatch) season = parseInt(sOnlyMatch[2], 10);
    if (eOnlyMatch.index !== undefined) metaStartIdx = Math.min(metaStartIdx, eOnlyMatch.index);
  } else if (ovaEpMatch) {
    season = 0;
    episode = parseInt(ovaEpMatch[1], 10);
    if (ovaEpMatch.index !== undefined) metaStartIdx = Math.min(metaStartIdx, ovaEpMatch.index);
  } else if (animeDashEpMatch) {
    const epNum = parseInt(animeDashEpMatch[1], 10);
    if (!(epNum >= 1900 && epNum <= 2099)) {
      season = sOnlyMatch ? parseInt(sOnlyMatch[2], 10) : 1;
      episode = epNum;
      if (animeDashEpMatch.index !== undefined) metaStartIdx = Math.min(metaStartIdx, animeDashEpMatch.index);
    }
  } else if (sOnlyMatch) {
    season = parseInt(sOnlyMatch[2], 10);
    if (sOnlyMatch.index !== undefined) metaStartIdx = Math.min(metaStartIdx, sOnlyMatch.index);
  }

  // Year - avoid matching season/episode numbers by looking for 4 digits
  const yearMatch = cleanName.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? parseInt(yearMatch[0], 10) : null;
  if (yearMatch?.index !== undefined) {
    metaStartIdx = Math.min(metaStartIdx, yearMatch.index);
  }
  if (qualityMatch?.index !== undefined) {
    metaStartIdx = Math.min(metaStartIdx, qualityMatch.index);
  }

  // Split video part detection (e.g. Part 1, part001, Pt 2, CD1, Disc 1, 1 of 2)
  const yearAfterTitle = yearMatch?.index !== undefined ? year : null;
  const splitMatch = detectSplitPart(cleanName, metaStartIdx, yearAfterTitle);
  const partNumber = splitMatch ? splitMatch.partNumber : null;
  const partTotal = splitMatch ? splitMatch.partTotal : null;
  if (splitMatch) {
    metaStartIdx = Math.min(metaStartIdx, splitMatch.index);
  }

  // Metadata suffix (after title boundary) for safer audio/language parsing
  const suffixSurface = `${withoutExt.match(/^\s*\[[^\]]+\]/)?.[0] || ''} ${cleanName.slice(Math.max(0, metaStartIdx))}`;
  const { audioType, audioTag } = detectAudioFromMetadata(withoutExt, suffixSurface);

  // Additional Metadata
  const codecs = cleanName.match(/\b(x264|x265|HEVC|H264|H265|AVC|10bit|10-bit)\b/i);
  const extra: string[] = [];
  if (partNumber !== null) extra.push(formatPartLabel(partNumber, partTotal).toUpperCase());
  if (audioTag) extra.push(audioTag);
  if (isOva) extra.push('OVA');
  if (isOna) extra.push('ONA');
  if (isUncensored) extra.push('UNCENSORED');
  if (isMultiSub && audioType !== 'SUB') extra.push('MULTI-SUB');
  if (codecs) extra.push(codecs[0].toUpperCase());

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
    /\bE\d+\b/i,
    /\s-\s\d{1,4}(?=\s*(?:v\d|[\[(]|(?:1080p|720p|480p|2160p|4k)|$))/i,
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
    'dual-audio', 'dual', 'multi-audio', 'multi-sub', 'multi', 'hindi', '10bit', 'hdtv', 'web',
    'dubbed', 'subbed', 'eng dub', 'eng sub', 'hindi dub', 'hardsub', 'softsub', 'uncensored', 'ova', 'oad', 'ona',
    'hdcam', 'camrip', 'cam', 'hdts', 'telesync', 'ts', 'hdtc', 'telecine', 'tc', 'dvdscr', 'screener', 'scr', 'workprint',
    'mkv', 'mp4', 'avi', 'mov', 'webm', 'm4v'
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

  if (splitMatch && splitMatch.index < title.length) {
    title = title.substring(0, splitMatch.index);
  }

  // Strip stray bracketed tags, audio/quality/cinema tokens, or trailing punctuation
  title = title
    .replace(/[\[(]\s*(?:(?:4320p|2160p|4k|1080p|720p|480p|360p)\s*)?(?:HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)?\s*[\])]/gi, ' ')
    .replace(/[\[(]\s*(?:Dual[- ]?Audio|Multi[- ]?Audio|Multi[- ]?Sub|Dubbed|Subbed|Eng[- ]?Dub|Eng[- ]?Sub|Dub|Sub|OVA|OAD|ONA|Uncensored)\s*[\])]/gi, ' ')
    .replace(/[-(\[]\s*$/, '')
    .trim()
    .replace(/\s+/g, ' ');

  return {
    title,
    year,
    quality,
    season,
    episode,
    audioType,
    partNumber,
    partTotal,
    isOva,
    isOna,
    isUncensored,
    isMultiSub,
    tags: Array.from(new Set([...extra, quality !== 'Unknown' ? quality : ''].filter(Boolean))).join(' | ')
  };
}

export function formatRenamedFilename(
  parsed: {
    title: string;
    year?: number | null;
    quality?: string;
    season?: number | null;
    episode?: number | null;
    audioType?: AudioType | string | null;
    isOva?: boolean;
    isOna?: boolean;
    isUncensored?: boolean;
  },
  originalName: string = ''
): string {
  const extMatch = originalName.match(/\.([a-zA-Z0-9]{2,4})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'mkv';

  // Ensure title never retains embedded resolution, cinema, audio, or anime brackets so it won't duplicate
  const cleanTitle = parsed.title
    .replace(/[\[(]\s*(?:(?:4320p|2160p|4k|1080p|720p|480p|360p)\s*)?(?:HD[- ]?CAM|CAM[- ]?RIP|HDCAM|CAMRIP|CAM|HD[- ]?TS|HDTS|TELESYNC|TS|HD[- ]?TC|HDTC|TELECINE|TC|DVD[- ]?SCR|DVDSCR|SCREENER|SCR|WORKPRINT)?\s*[\])]/gi, '')
    .replace(/[\[(]\s*(?:Dual[- ]?Audio|Multi[- ]?Audio|Dual|Dubbed|Subbed|Eng[- ]?Dub|Eng[- ]?Sub|Dub|Sub|OVA|OAD|ONA|Uncensored)\s*[\])]/gi, '')
    .replace(/\b(4320p|2160p|4k|1080p|720p|480p|360p|HDCAM|CAMRIP|CAM|HDTS|TELESYNC|TS|HDTC|TELECINE|TC|DVDSCR|SCREENER|SCR|WORKPRINT)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Only include quality if explicitly detected; NEVER invent or default to 1080p
  const rawQuality = parsed.quality?.trim();
  const hasQuality = Boolean(rawQuality && !/^(unknown|none|null|undefined)$/i.test(rawQuality));
  const qualityPart = hasQuality ? ` [${rawQuality}]` : '';

  const audioLabel = formatAudioLabel(parsed.audioType);
  const audioPart = audioLabel ? ` [${audioLabel}]` : '';

  const traitParts: string[] = [];
  if (parsed.isOva) traitParts.push('[OVA]');
  if (parsed.isOna) traitParts.push('[ONA]');
  if (parsed.isUncensored) traitParts.push('[Uncensored]');
  const traitsStr = traitParts.length > 0 ? ` ${traitParts.join(' ')}` : '';

  // Series / Anime Format
  if (parsed.season !== null && parsed.season !== undefined && parsed.episode !== null && parsed.episode !== undefined) {
    const sStr = `S${parsed.season.toString().padStart(2, '0')}`;
    const eStr = `E${parsed.episode.toString().padStart(2, '0')}`;
    const yearStr = parsed.year ? ` (${parsed.year})` : '';
    return `${cleanTitle} ${sStr}${eStr}${yearStr}${qualityPart}${audioPart}${traitsStr} @VinehillMain.${ext}`.replace(/\s+/g, ' ').trim();
  }

  // Movie Format: Title (Year) [Quality] [Audio] @VinehillMain.mkv (quality omitted if absent)
  const yearStr = parsed.year ? ` (${parsed.year})` : '';
  return `${cleanTitle}${yearStr}${qualityPart}${audioPart}${traitsStr} @VinehillMain.${ext}`.replace(/\s+/g, ' ').trim();
}
