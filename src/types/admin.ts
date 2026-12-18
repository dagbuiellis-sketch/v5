export type MediaCategory = 'movies' | 'series' | 'anime' | 'games';

export interface AdminStats {
  totalFiles: number;
  totalUsers: number;
  todayRequests: number;
  totalLikes: number;
  totalReports: number;
  movies: number;
  series: number;
  anime: number;
  games: number;
  totalTitles: number;
  pendingFailedCount: number;
  brokenFileCount: number;
  gapTitleCount: number;
  pendingRequestCount: number;
}

export interface RuntimeStatus {
  botOnline: boolean;
  botConfigured: boolean;
  mtprotoConfigured: boolean;
  tmdbConfigured: boolean;
  forceSubEnabled: boolean;
}

export interface TitleSummary {
  key: string;
  title: string;
  category: MediaCategory;
  year: number | null;
  tmdb_id: number | null;
  poster_url: string | null;
  overview: string | null;
  rating: string | null;
  genres: string | null;
  age_rating: string | null;
  status: string | null;
  runtime: string | null;
  episode_count: number | null;
  fileCount: number;
  totalSize: number;
  qualities: string[];
  audioTracks: string[];
  seasons: number[];
  brokenFileCount: number;
  latestAddedAt: string | null;
  hasAnnouncement: boolean;
  announcementChannel: string | null;
  announcementMsgId: number | null;
  reportCount: number;
}

export interface MediaFileRow {
  id: number;
  title: string;
  year: number | null;
  category: MediaCategory;
  quality: string | null;
  season: number | null;
  episode: number | null;
  file_id: string;
  file_name: string | null;
  file_size: number | null;
  tags: string | null;
  tmdb_id: number | null;
  poster_url: string | null;
  overview: string | null;
  rating: string | null;
  genres: string | null;
  added_at: string | null;
  channel_id: string | null;
  message_id: number | null;
  audio_type: string | null;
  age_rating: string | null;
  status: string | null;
  runtime: string | null;
  episode_count: number | null;
  part_number: number | null;
  part_total: number | null;
}

export interface SeriesGapSeason {
  season: number;
  missingEpisodes: number[];
  haveCount: number;
}

export interface TitleDetail {
  title: string;
  category: MediaCategory;
  year: number | null;
  tmdb_id: number | null;
  poster_url: string | null;
  overview: string | null;
  rating: string | null;
  genres: string | null;
  age_rating: string | null;
  status: string | null;
  runtime: string | null;
  episode_count: number | null;
  announcement: { msg_id: number; main_msg_id: number | null; channel: string } | null;
  reportCount: number;
  gaps: SeriesGapSeason[];
  files: MediaFileRow[];
}

export interface TmdbCandidate {
  tmdb_id: number;
  media_type?: 'movie' | 'tv' | 'anime';
  title: string;
  year?: number;
  poster_url?: string;
  overview?: string;
  rating?: string;
  genres?: string;
  age_rating?: string;
  status?: string;
  runtime?: string;
  episode_count?: number;
}

export interface GapTitle {
  title: string;
  category: 'series' | 'anime';
  year: number | null;
  poster_url: string | null;
  fileCount: number;
  seasonsWithGaps: SeriesGapSeason[];
}

export interface BrokenFileRow extends MediaFileRow {
  hasValidBotId: boolean;
  hasChannelCoords: boolean;
}

export interface FailedDeliveryRow {
  id: number;
  user_id: number;
  username?: string | null;
  first_name?: string | null;
  title: string;
  category: string;
  error_reason: string;
  status: string;
  created_at: string;
  season?: number | null;
  episode?: number | null;
  quality?: string | null;
  file_id?: string | null;
}

export interface UserRequestRow {
  id: number;
  user_id: number;
  username?: string | null;
  first_name?: string | null;
  query: string;
  requested_at: string;
}
