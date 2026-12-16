import axios from 'axios';
import { pino } from 'pino';
import * as db from './database';
import { normalizeTitleInput } from './file_parser';

const logger = pino({
  transport: {
    target: 'pino-pretty',
  },
});

const BASE_URL = 'https://api.themoviedb.org/3';
const IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
const JIKAN_BASE_URL = 'https://api.jikan.moe/v4';

export function getTmdbApiKey(): string {
  const raw =
    process.env.TMDB_API_KEY ||
    process.env.TMDB_KEY ||
    process.env.TMDB_TOKEN ||
    process.env.TMDB_READ_ACCESS_TOKEN ||
    db.getConfig('TMDB_API_KEY') ||
    db.getConfig('TMDB_KEY') ||
    '';
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

export function getTmdbRequestConfig(params: Record<string, any> = {}) {
  const key = getTmdbApiKey();
  const config: {
    params: Record<string, any>;
    headers: Record<string, string>;
    timeout: number;
  } = {
    params: { ...params },
    headers: { Accept: 'application/json' },
    timeout: 10000,
  };

  if (!key) return config;

  if (key.startsWith('ey') || key.length > 50) {
    config.headers['Authorization'] = `Bearer ${key}`;
  } else {
    config.params.api_key = key;
    config.headers['Authorization'] = `Bearer ${key}`;
  }

  return config;
}

export async function testTmdbConnection(): Promise<{
  success: boolean;
  message: string;
  keySource?: string;
  statusCode?: number;
}> {
  const key = getTmdbApiKey();
  if (!key) {
    return {
      success: false,
      message: 'TMDB API key is not configured in environment or database.',
    };
  }

  const keySource = process.env.TMDB_API_KEY
    ? 'Environment (.env)'
    : db.getConfig('TMDB_API_KEY')
    ? 'Database (config)'
    : 'Config fallback';
  const maskedKey =
    key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : '****';

  try {
    const config = getTmdbRequestConfig();
    const res = await axios.get(`${BASE_URL}/configuration`, config);
    if (res.status === 200) {
      return {
        success: true,
        message: `✅ TMDB API connection verified! (${keySource}: <code>${maskedKey}</code>)`,
        keySource,
        statusCode: 200,
      };
    }
    return {
      success: false,
      message: `Unexpected status ${res.status} from TMDB API.`,
      statusCode: res.status,
    };
  } catch (err: any) {
    const status = err.response?.status;
    const errorMsg =
      err.response?.data?.status_message || err.message || 'Unknown network error';
    return {
      success: false,
      message: `❌ TMDB connection failed (${status || 'Network Error'}): ${errorMsg}`,
      keySource,
      statusCode: status,
    };
  }
}

export function cleanSearchQuery(raw: string): string {
  const normalized = normalizeTitleInput(raw);
  let cleaned = normalized
    .replace(/\.(mkv|mp4|avi|mov|flv|wmv|webm|m4v)$/i, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[._\-+•●▪▸›|»~]/g, ' ')
    .replace(/\b(?:part|pt)[\s._-]*\d{1,2}(?:[\s._-]*(?:of|\/)[\s._-]*\d{1,2})?\b/gi, ' ')
    .replace(/\b(?:cd|disc|disk)[\s._-]*\d{1,2}\b/gi, ' ')
    .replace(
      /\b(2160p|1080p|720p|480p|360p|4k|uhd|fhd|hd|brrip|bluray|web-dl|webdl|webrip|hevc|x265|x264|h265|h264|dvdrip|aac|ac3|ddp5\.1|atmos|repack|dual|multi|sub|dub|dubbed|subbed|uncensored|ova|ona|hdcam|camrip|cam|hdts|telesync|dvdscr|screener)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 2) {
    cleaned = normalized.replace(/\.[a-zA-Z0-9]+$/, '').trim();
  }
  return cleaned;
}

export interface TMDBMeta {
  title?: string;
  year?: number;
  poster_url?: string;
  overview?: string;
  rating?: string;
  genres?: string;
  tmdb_id?: number;
  age_rating?: string;
  status?: string;
  runtime?: string;
  episode_count?: number;
}

const COUNTRY_PRIORITY = ['US', 'GB', 'CA', 'AU', 'JP', 'DE'];

function extractMovieCertification(releaseDatesData: any): string {
  const results: any[] = releaseDatesData?.results || [];
  if (!Array.isArray(results) || results.length === 0) return '';

  const pickCertFromCountry = (entry: any) => {
    const list: any[] = entry?.release_dates || [];
    const nonEmpty = list
      .map(d => ({ type: Number(d?.type) || 99, cert: String(d?.certification || '').trim() }))
      .filter(d => d.cert && !/^(NR|UNRATED|N\/A)$/i.test(d.cert));
    if (nonEmpty.length === 0) return '';
    // Prefer Theatrical (3), Digital (4), Limited Theatrical (2), TV (6)
    nonEmpty.sort((a, b) => a.type - b.type);
    return nonEmpty[0].cert;
  };

  for (const code of COUNTRY_PRIORITY) {
    const match = results.find(r => r?.iso_3166_1 === code);
    if (match) {
      const cert = pickCertFromCountry(match);
      if (cert) return cert;
    }
  }

  for (const entry of results) {
    const cert = pickCertFromCountry(entry);
    if (cert) return cert;
  }

  return '';
}

function extractTvCertification(contentRatingsData: any): string {
  const results: any[] = contentRatingsData?.results || [];
  if (!Array.isArray(results) || results.length === 0) return '';

  for (const code of COUNTRY_PRIORITY) {
    const match = results.find(
      r => r?.iso_3166_1 === code && String(r?.rating || '').trim() && !/^(NR|UNRATED)$/i.test(String(r.rating).trim())
    );
    if (match) return String(match.rating).trim();
  }

  const anyMatch = results.find(r => String(r?.rating || '').trim() && !/^(NR|UNRATED)$/i.test(String(r.rating).trim()));
  return anyMatch ? String(anyMatch.rating).trim() : '';
}

function formatRuntimeMinutes(minutes?: number | null, isEpisode = false): string {
  const m = Number(minutes);
  if (!m || m <= 0 || Number.isNaN(m)) return '';
  if (isEpisode) return `${m}m/ep`;
  if (m >= 60) {
    const hrs = Math.floor(m / 60);
    const rem = m % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${m}m`;
}

export function normalizeStatusLabel(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (lower.includes('returning') || lower.includes('currently airing') || lower.includes('in production')) return 'Ongoing';
  if (lower === 'ended' || lower === 'canceled' || lower.includes('finished airing')) return 'Completed';
  if (lower === 'released') return 'Released';
  if (lower.includes('not yet') || lower.includes('planned') || lower.includes('upcoming')) return 'Upcoming';
  return s;
}

function normalizeMalRating(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (/PG-13/i.test(s)) return 'PG-13';
  if (/R\s*-\s*17\+|R-17\+/i.test(s)) return 'R-17+';
  if (/\bR\+/i.test(s)) return 'R+';
  if (/\bRx\b/i.test(s)) return 'Rx';
  if (/\bPG\b/i.test(s)) return 'PG';
  if (/\bG\b/i.test(s)) return 'G';
  return s.split(' - ')[0].trim();
}

function parseJikanDuration(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s || /unknown/i.test(s)) return '';
  const perEp = /per\s*ep/i.test(s);
  const hrMatch = s.match(/(\d+)\s*hr/i);
  const minMatch = s.match(/(\d+)\s*min/i);
  const totalMins = (hrMatch ? parseInt(hrMatch[1], 10) * 60 : 0) + (minMatch ? parseInt(minMatch[1], 10) : 0);
  if (totalMins > 0) {
    return formatRuntimeMinutes(totalMins, perEp);
  }
  return '';
}

export async function fetchJikanAnimeMeta(title: string): Promise<Partial<TMDBMeta>> {
  const q = cleanSearchQuery(title) || title;
  if (!q.trim()) return {};

  try {
    const res = await axios.get(`${JIKAN_BASE_URL}/anime`, {
      params: { q, limit: 3 },
      timeout: 6000,
      headers: { Accept: 'application/json' },
    });

    const list: any[] = res.data?.data || [];
    if (list.length === 0) return {};

    const normTarget = q.toLowerCase();
    const exact = list.find((item: any) =>
      [item.title, item.title_english, item.title_japanese]
        .filter(Boolean)
        .some((t: string) => t.toLowerCase() === normTarget)
    );
    const entry = exact || list[0];

    const age_rating = normalizeMalRating(entry.rating);
    const status = normalizeStatusLabel(entry.status);
    const runtime = parseJikanDuration(entry.duration);
    const episode_count = (typeof entry.episodes === 'number' && entry.episodes > 0) ? entry.episodes : undefined;
    const genres = Array.isArray(entry.genres)
      ? entry.genres.map((g: any) => g.name).filter(Boolean).join(', ')
      : undefined;

    return {
      title: entry.title_english || entry.title || undefined,
      year: entry.year || undefined,
      poster_url: entry.images?.jpg?.large_image_url || entry.images?.jpg?.image_url || undefined,
      overview: entry.synopsis || undefined,
      rating: typeof entry.score === 'number' ? entry.score.toFixed(1) : undefined,
      genres: genres || undefined,
      age_rating: age_rating || undefined,
      status: status || undefined,
      runtime: runtime || undefined,
      episode_count,
    };
  } catch (err: any) {
    logger.debug({ err: err?.message, title }, 'Jikan anime fallback lookup failed (non-fatal)');
    return {};
  }
}

async function enrichTmdbItem(id: number, mediaType: 'movie' | 'tv', category: string, baseMeta: TMDBMeta): Promise<TMDBMeta> {
  const enriched: TMDBMeta = { ...baseMeta };

  try {
    const appendParam = mediaType === 'movie' ? 'release_dates' : 'content_ratings';
    const res = await axios.get(
      `${BASE_URL}/${mediaType}/${id}`,
      getTmdbRequestConfig({ append_to_response: appendParam })
    );
    const details = res.data;
    if (details) {
      if (!enriched.genres && Array.isArray(details.genres)) {
        enriched.genres = details.genres.map((g: any) => g.name).filter(Boolean).join(', ');
      }
      if (!enriched.overview && details.overview) {
        enriched.overview = details.overview;
      }
      if (!enriched.rating && details.vote_average) {
        enriched.rating = Number(details.vote_average).toFixed(1);
      }

      if (mediaType === 'movie') {
        const cert = extractMovieCertification(details.release_dates);
        if (cert) enriched.age_rating = cert;
        const rt = formatRuntimeMinutes(details.runtime, false);
        if (rt) enriched.runtime = rt;
        const st = normalizeStatusLabel(details.status);
        if (st) enriched.status = st;
      } else {
        const cert = extractTvCertification(details.content_ratings);
        if (cert) enriched.age_rating = cert;
        const epRuntime =
          (Array.isArray(details.episode_run_time) && details.episode_run_time.length > 0 ? details.episode_run_time[0] : null) ||
          details.last_episode_to_air?.runtime ||
          details.next_episode_to_air?.runtime;
        const rt = formatRuntimeMinutes(epRuntime, true);
        if (rt) enriched.runtime = rt;
        const st = normalizeStatusLabel(details.status);
        if (st) enriched.status = st;
        if (typeof details.number_of_episodes === 'number' && details.number_of_episodes > 0) {
          enriched.episode_count = details.number_of_episodes;
        }
      }
    }
  } catch (err: any) {
    logger.debug({ err: err?.message, id, mediaType }, 'TMDB details enrichment failed (non-fatal)');
  }

  // For anime, fill missing age_rating, status, runtime, or episode_count from MyAnimeList/Jikan
  if (category === 'anime' && (!enriched.age_rating || !enriched.runtime || !enriched.episode_count || !enriched.status)) {
    const mal = await fetchJikanAnimeMeta(enriched.title || baseMeta.title || '');
    if (!enriched.age_rating && mal.age_rating) enriched.age_rating = mal.age_rating;
    if (!enriched.status && mal.status) enriched.status = mal.status;
    if (!enriched.runtime && mal.runtime) enriched.runtime = mal.runtime;
    if (!enriched.episode_count && mal.episode_count) enriched.episode_count = mal.episode_count;
  }

  return enriched;
}

export async function searchTMDB(
  title: string,
  year: number | null,
  category: string
): Promise<TMDBMeta> {
  const key = getTmdbApiKey();
  if (!key) {
    logger.warn('TMDB_API_KEY is missing. Skipping TMDB lookup.');
    if (category === 'anime') {
      const mal = await fetchJikanAnimeMeta(title);
      return mal as TMDBMeta;
    }
    return {};
  }

  try {
    const type = category === 'movies' ? 'movie' : 'tv';
    const normalizedTitle = normalizeTitleInput(title) || title;
    const params: any = { query: normalizedTitle };

    if (year) {
      if (type === 'movie') {
        params.primary_release_year = year;
      } else {
        params.first_air_date_year = year;
      }
    }

    let response = await axios.get(
      `${BASE_URL}/search/${type}`,
      getTmdbRequestConfig(params)
    );

    if (response.data.results.length === 0 && year) {
      delete params.primary_release_year;
      delete params.first_air_date_year;
      response = await axios.get(
        `${BASE_URL}/search/${type}`,
        getTmdbRequestConfig(params)
      );
    }

    if (response.data.results.length === 0) {
      const cleaned = cleanSearchQuery(normalizedTitle);
      if (cleaned && cleaned !== normalizedTitle) {
        params.query = cleaned;
        response = await axios.get(
          `${BASE_URL}/search/${type}`,
          getTmdbRequestConfig(params)
        );
      }
    }

    if (response.data.results.length === 0) {
      delete params.primary_release_year;
      delete params.first_air_date_year;
      params.query = cleanSearchQuery(normalizedTitle) || normalizedTitle;
      response = await axios.get(
        `${BASE_URL}/search/multi`,
        getTmdbRequestConfig(params)
      );
    }

    const result = response.data?.results?.[0];
    if (!result) {
      if (category === 'anime') {
        const mal = await fetchJikanAnimeMeta(title);
        return mal as TMDBMeta;
      }
      return {};
    }

    const targetType: 'movie' | 'tv' =
      result.media_type === 'movie' || result.media_type === 'tv'
        ? result.media_type
        : type;

    const baseMeta: TMDBMeta = {
      title: result.title || result.name,
      year: result.release_date
        ? parseInt(result.release_date.split('-')[0], 10)
        : result.first_air_date
        ? parseInt(result.first_air_date.split('-')[0], 10)
        : year || undefined,
      poster_url: result.poster_path
        ? `${IMAGE_BASE}${result.poster_path}`
        : undefined,
      overview: result.overview,
      rating: result.vote_average ? Number(result.vote_average).toFixed(1) : undefined,
      tmdb_id: result.id,
    };

    return await enrichTmdbItem(result.id, targetType, category, baseMeta);
  } catch (error) {
    logger.error(`TMDB search failed: ${error}`);
    return {};
  }
}

export async function getShowStatus(
  title: string,
  category: string
): Promise<string> {
  const key = getTmdbApiKey();
  if (!key) return '';

  try {
    const type = category === 'movies' ? 'movie' : 'tv';
    if (type === 'movie') return 'Ended';

    const searchResponse = await axios.get(
      `${BASE_URL}/search/tv`,
      getTmdbRequestConfig({ query: title })
    );

    const show = searchResponse.data?.results?.[0];
    if (!show) return '';

    const detailsResponse = await axios.get(
      `${BASE_URL}/tv/${show.id}`,
      getTmdbRequestConfig()
    );

    return detailsResponse.data?.status || '';
  } catch {
    return '';
  }
}

export interface TMDBCandidate {
  tmdb_id: number;
  title: string;
  year?: number;
  poster_url?: string;
  hasCover: boolean;
  overview?: string;
  rating?: string;
  category: string;
  media_type?: string;
}

export interface TMDBSearchResult {
  candidates: TMDBCandidate[];
  error?: string;
  statusCode?: number;
}

export async function searchTMDBCandidatesWithDiagnostics(
  query: string,
  category: string,
  limit = 5
): Promise<TMDBSearchResult> {
  const key = getTmdbApiKey();
  if (!key) {
    logger.warn('TMDB_API_KEY is missing. Skipping candidate search.');
    return {
      candidates: [],
      error: 'TMDB_KEY_NOT_CONFIGURED',
    };
  }

  const rawQuery = query.trim();
  if (!rawQuery) {
    return { candidates: [] };
  }

  try {
    const primaryType =
      category === 'movies' ? 'movie' : category === 'series' ? 'tv' : 'multi';

    let response = await axios.get(
      `${BASE_URL}/search/${primaryType}`,
      getTmdbRequestConfig({ query: rawQuery })
    );

    let rawResults: any[] = response.data?.results || [];

    const cleaned = cleanSearchQuery(rawQuery);
    if (rawResults.length === 0 && cleaned && cleaned.toLowerCase() !== rawQuery.toLowerCase()) {
      response = await axios.get(
        `${BASE_URL}/search/${primaryType}`,
        getTmdbRequestConfig({ query: cleaned })
      );
      rawResults = response.data?.results || [];
    }

    if (rawResults.length === 0 && primaryType !== 'multi') {
      const multiQuery = cleaned || rawQuery;
      response = await axios.get(
        `${BASE_URL}/search/multi`,
        getTmdbRequestConfig({ query: multiQuery })
      );
      rawResults = (response.data?.results || []).filter(
        (r: any) => r.media_type === 'movie' || r.media_type === 'tv'
      );
    }

    const candidates: TMDBCandidate[] = rawResults.slice(0, limit).map((r: any) => {
      const releaseDate = r.release_date || r.first_air_date || '';
      const year = releaseDate ? parseInt(releaseDate.split('-')[0], 10) : undefined;
      const posterPath = r.poster_path;
      const determinedCat =
        r.media_type === 'tv' ? 'series' : r.media_type === 'movie' ? 'movies' : category;

      return {
        tmdb_id: r.id,
        title: r.title || r.name || 'Unknown',
        year,
        poster_url: posterPath ? `${IMAGE_BASE}${posterPath}` : undefined,
        hasCover: Boolean(posterPath && posterPath.trim().length > 0),
        overview: r.overview,
        rating: r.vote_average ? Number(r.vote_average).toFixed(1) : undefined,
        category: determinedCat,
        media_type: r.media_type || (category === 'movies' ? 'movie' : 'tv'),
      };
    });

    return { candidates };
  } catch (error: any) {
    const status = error.response?.status;
    const msg =
      error.response?.data?.status_message || error.message || 'API request failed';
    logger.error(`TMDB candidate search failed (${status || 'Network Error'}): ${msg}`);

    return {
      candidates: [],
      error: msg,
      statusCode: status,
    };
  }
}

export async function searchTMDBCandidates(
  query: string,
  category: string,
  limit = 5
): Promise<TMDBCandidate[]> {
  const result = await searchTMDBCandidatesWithDiagnostics(query, category, limit);
  return result.candidates;
}

export async function getTMDBDetails(
  tmdbId: number,
  category: string
): Promise<TMDBMeta | null> {
  const key = getTmdbApiKey();
  if (!key) return null;

  try {
    let type: 'movie' | 'tv' = category === 'movies' ? 'movie' : 'tv';
    let response: any;

    try {
      const appendParam = type === 'movie' ? 'release_dates' : 'content_ratings';
      response = await axios.get(
        `${BASE_URL}/${type}/${tmdbId}`,
        getTmdbRequestConfig({ append_to_response: appendParam })
      );
    } catch (e: any) {
      if (e.response?.status === 404) {
        type = type === 'movie' ? 'tv' : 'movie';
        const appendParam = type === 'movie' ? 'release_dates' : 'content_ratings';
        response = await axios.get(
          `${BASE_URL}/${type}/${tmdbId}`,
          getTmdbRequestConfig({ append_to_response: appendParam })
        );
      } else {
        throw e;
      }
    }

    const result = response?.data;
    if (!result) return null;

    const genreNames = (result.genres || [])
      .map((g: any) => g.name)
      .filter(Boolean)
      .join(', ');
    const releaseDate = result.release_date || result.first_air_date || '';
    const year = releaseDate ? parseInt(releaseDate.split('-')[0], 10) : undefined;

    const age_rating = type === 'movie'
      ? extractMovieCertification(result.release_dates)
      : extractTvCertification(result.content_ratings);

    const runtime = type === 'movie'
      ? formatRuntimeMinutes(result.runtime, false)
      : formatRuntimeMinutes(
          (Array.isArray(result.episode_run_time) && result.episode_run_time.length > 0 ? result.episode_run_time[0] : null) ||
            result.last_episode_to_air?.runtime ||
            result.next_episode_to_air?.runtime,
          true
        );

    const status = normalizeStatusLabel(result.status);
    const episode_count = (type === 'tv' && typeof result.number_of_episodes === 'number' && result.number_of_episodes > 0)
      ? result.number_of_episodes
      : undefined;

    const meta: TMDBMeta = {
      title: result.title || result.name,
      year,
      poster_url: result.poster_path
        ? `${IMAGE_BASE}${result.poster_path}`
        : undefined,
      overview: result.overview,
      rating: result.vote_average ? Number(result.vote_average).toFixed(1) : undefined,
      genres: genreNames,
      tmdb_id: result.id,
      age_rating: age_rating || undefined,
      status: status || undefined,
      runtime: runtime || undefined,
      episode_count,
    };

    if (category === 'anime' && (!meta.age_rating || !meta.runtime || !meta.episode_count || !meta.status)) {
      const mal = await fetchJikanAnimeMeta(meta.title || '');
      if (!meta.age_rating && mal.age_rating) meta.age_rating = mal.age_rating;
      if (!meta.status && mal.status) meta.status = mal.status;
      if (!meta.runtime && mal.runtime) meta.runtime = mal.runtime;
      if (!meta.episode_count && mal.episode_count) meta.episode_count = mal.episode_count;
    }

    return meta;
  } catch (error) {
    logger.error(`TMDB getDetails failed: ${error}`);
    return null;
  }
}
