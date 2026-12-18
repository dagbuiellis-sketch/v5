import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Film,
  Tv,
  Gamepad2,
  Sparkles,
  Search,
  Save,
  Megaphone,
  Trash2,
  Wrench,
  Edit3,
  Check,
  AlertCircle,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { MediaCategory, MediaFileRow, TitleDetail, TmdbCandidate } from '../types/admin';
import { apiRequest, formatAudioShort, formatBytes } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface TitleInspectorDrawerProps {
  target: { category: MediaCategory; title: string } | null;
  botOnline: boolean;
  onClose: () => void;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

interface SeasonBucket {
  key: string;
  seasonNumber: number | null;
  label: string;
  files: MediaFileRow[];
  totalSize: number;
  qualities: string[];
  missingEpisodes: number[];
}

export function TitleInspectorDrawer({
  target,
  botOnline,
  onClose,
  onChanged,
  onToast,
}: TitleInspectorDrawerProps) {
  const [detail, setDetail] = useState<TitleDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [posterError, setPosterError] = useState(false);

  // Editable Title Metadata
  const [formTitle, setFormTitle] = useState('');
  const [formCategory, setFormCategory] = useState<MediaCategory>('movies');
  const [formYear, setFormYear] = useState('');
  const [formRating, setFormRating] = useState('');
  const [formAgeRating, setFormAgeRating] = useState('');
  const [formStatus, setFormStatus] = useState('');
  const [formRuntime, setFormRuntime] = useState('');
  const [formGenres, setFormGenres] = useState('');
  const [formPosterUrl, setFormPosterUrl] = useState('');
  const [formOverview, setFormOverview] = useState('');

  // TMDB Search Panel
  const [showTmdbSearch, setShowTmdbSearch] = useState(false);
  const [tmdbQuery, setTmdbQuery] = useState('');
  const [tmdbYear, setTmdbYear] = useState('');
  const [tmdbLoading, setTmdbLoading] = useState(false);
  const [tmdbCandidates, setTmdbCandidates] = useState<TmdbCandidate[]>([]);
  const [tmdbError, setTmdbError] = useState('');
  const [applyingTmdbId, setApplyingTmdbId] = useState<number | null>(null);

  // Season accordions, filter & bulk selection
  const [expandedSeasons, setExpandedSeasons] = useState<Set<string>>(new Set());
  const [selectedFileIds, setSelectedFileIds] = useState<Set<number>>(new Set());
  const [fileSearch, setFileSearch] = useState('');
  const [bulkQuality, setBulkQuality] = useState('');
  const [bulkAudio, setBulkAudio] = useState('__keep__');
  const [bulkBusy, setBulkBusy] = useState(false);

  // File row inline editor
  const [editingFileId, setEditingFileId] = useState<number | null>(null);
  const [fileForm, setFileForm] = useState<{
    quality: string;
    audio_type: string;
    season: string;
    episode: string;
    part_number: string;
    part_total: string;
    file_name: string;
  }>({
    quality: '',
    audio_type: '',
    season: '',
    episode: '',
    part_number: '',
    part_total: '',
    file_name: '',
  });
  const [savingFileId, setSavingFileId] = useState<number | null>(null);
  const [healingFileId, setHealingFileId] = useState<number | null>(null);
  const [announceBusy, setAnnounceBusy] = useState(false);

  // Confirmation modal state
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    checkboxLabel?: string;
    defaultChecked?: boolean;
    onConfirm: (checked: boolean) => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const loadDetail = async (cat: MediaCategory, title: string, resetAccordions = false) => {
    setLoading(true);
    setPosterError(false);
    try {
      const data = await apiRequest<TitleDetail>(
        `/api/admin/title?category=${encodeURIComponent(cat)}&title=${encodeURIComponent(title)}`
      );
      setDetail(data);
      setFormTitle(data.title || '');
      setFormCategory(data.category);
      setFormYear(data.year ? String(data.year) : '');
      setFormRating(data.rating || '');
      setFormAgeRating(data.age_rating || '');
      setFormStatus(data.status || '');
      setFormRuntime(data.runtime || '');
      setFormGenres(data.genres || '');
      setFormPosterUrl(data.poster_url || '');
      setFormOverview(data.overview || '');
      setTmdbQuery(data.title || '');
      setTmdbYear(data.year ? String(data.year) : '');

      if (resetAccordions) {
        const keys = Array.from(
          new Set(
            (data.files || []).map(f =>
              f.season !== null && f.season !== undefined ? `s:${f.season}` : 'unassigned'
            )
          )
        );
        // Auto-expand first 2 seasons on open so huge 10-season shows remain tidy
        setExpandedSeasons(new Set(keys.slice(0, 2)));
        setSelectedFileIds(new Set());
      } else {
        const validIds = new Set<number>((data.files || []).map(f => f.id));
        setSelectedFileIds(prev => new Set<number>(Array.from<number>(prev).filter(id => validIds.has(id))));
      }
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load title details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (target) {
      setShowTmdbSearch(false);
      setTmdbCandidates([]);
      setTmdbError('');
      setEditingFileId(null);
      setFileSearch('');
      setBulkQuality('');
      setBulkAudio('__keep__');
      loadDetail(target.category, target.title, true);
    } else {
      setDetail(null);
      setSelectedFileIds(new Set());
    }
  }, [target?.category, target?.title]);

  const filteredFiles = useMemo(() => {
    if (!detail) return [];
    const q = fileSearch.trim().toLowerCase();
    if (!q) return detail.files;
    return detail.files.filter(f => {
      const epCode =
        f.season !== null && f.episode !== null
          ? `s${String(f.season).padStart(2, '0')}e${String(f.episode).padStart(2, '0')}`
          : '';
      return (
        (f.file_name || '').toLowerCase().includes(q) ||
        (f.quality || '').toLowerCase().includes(q) ||
        (f.audio_type || '').toLowerCase().includes(q) ||
        epCode.includes(q) ||
        String(f.id).includes(q)
      );
    });
  }, [detail, fileSearch]);

  const seasonBuckets = useMemo<SeasonBucket[]>(() => {
    if (!detail) return [];
    const gapMap = new Map<number, number[]>();
    for (const g of detail.gaps || []) {
      gapMap.set(g.season, g.missing || g.missingEpisodes || []);
    }

    const bucketMap = new Map<string, MediaFileRow[]>();
    for (const f of filteredFiles) {
      const k = f.season !== null && f.season !== undefined ? `s:${f.season}` : 'unassigned';
      const arr = bucketMap.get(k);
      if (arr) arr.push(f);
      else bucketMap.set(k, [f]);
    }

    const buckets: SeasonBucket[] = [];
    const sortedKeys = Array.from(bucketMap.keys()).sort((a, b) => {
      if (a === 'unassigned') return 1;
      if (b === 'unassigned') return -1;
      return parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10);
    });

    for (const key of sortedKeys) {
      const files = bucketMap.get(key) || [];
      const seasonNumber = key === 'unassigned' ? null : parseInt(key.slice(2), 10);
      const label =
        seasonNumber === null
          ? 'Unassigned / Specials'
          : seasonNumber === 0
          ? 'Specials (Season 0)'
          : `Season ${seasonNumber}`;
      const qualities = Array.from(
        new Set(files.map(f => (f.quality && f.quality !== 'Unknown' ? f.quality.toUpperCase() : 'Standard')))
      );
      const totalSize = files.reduce((acc, f) => acc + Number(f.file_size || 0), 0);
      const missingEpisodes = seasonNumber !== null ? gapMap.get(seasonNumber) || [] : [];

      buckets.push({
        key,
        seasonNumber,
        label,
        files,
        totalSize,
        qualities,
        missingEpisodes,
      });
    }

    return buckets;
  }, [detail, filteredFiles]);

  const qualityBreakdown = useMemo(() => {
    if (!detail) return [];
    const counts = new Map<string, number>();
    for (const f of detail.files) {
      const q = f.quality && f.quality !== 'Unknown' ? f.quality.toUpperCase() : 'Standard';
      counts.set(q, (counts.get(q) || 0) + 1);
    }
    return Array.from(counts.entries());
  }, [detail]);

  if (!target) return null;

  const isEpisodic =
    detail?.category === 'series' ||
    detail?.category === 'anime' ||
    seasonBuckets.some(b => b.seasonNumber !== null);

  const seasonsList = detail
    ? Array.from(
        new Set<number>(detail.files.map(f => f.season).filter((s): s is number => s !== null && s !== undefined))
      ).sort((a, b) => a - b)
    : [];

  const handleSaveMeta = async (reannounce = false) => {
    if (!detail) return;
    setSavingMeta(true);
    try {
      const res = await apiRequest('/api/admin/title', {
        method: 'PATCH',
        body: {
          oldTitle: detail.title,
          oldCategory: detail.category,
          reannounce,
          updates: {
            title: formTitle.trim() || detail.title,
            category: formCategory,
            year: formYear.trim() ? parseInt(formYear.trim(), 10) : null,
            rating: formRating.trim() || null,
            age_rating: formAgeRating.trim() || null,
            status: formStatus.trim() || null,
            runtime: formRuntime.trim() || null,
            genres: formGenres.trim() || null,
            poster_url: formPosterUrl.trim() || null,
            overview: formOverview.trim() || null,
          },
        },
      });
      if (res.detail) {
        setDetail(res.detail);
      }
      onToast(
        'success',
        reannounce && res.announced ? 'Metadata saved and announcement queued.' : 'Title metadata saved.'
      );
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to save metadata');
    } finally {
      setSavingMeta(false);
    }
  };

  const handleTmdbSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!tmdbQuery.trim() || !detail) return;
    setTmdbLoading(true);
    setTmdbError('');
    try {
      const yearParam = tmdbYear.trim() ? `&year=${encodeURIComponent(tmdbYear.trim())}` : '';
      const res = await apiRequest(
        `/api/admin/tmdb/search?q=${encodeURIComponent(tmdbQuery.trim())}&category=${encodeURIComponent(formCategory)}${yearParam}`
      );
      const list = Array.isArray(res?.candidates) ? res.candidates : [];
      setTmdbCandidates(list);
      if (list.length === 0) {
        setTmdbError(res?.errorMessage || 'No matching TMDB or anime entries found.');
      }
    } catch (err: any) {
      setTmdbError(err?.message || 'TMDB lookup failed');
    } finally {
      setTmdbLoading(false);
    }
  };

  const handleApplyTmdb = async (candidate: TmdbCandidate, reannounce: boolean) => {
    if (!detail) return;
    setApplyingTmdbId(candidate.tmdb_id);
    try {
      const res = await apiRequest('/api/admin/tmdb/apply', {
        method: 'POST',
        body: {
          oldTitle: detail.title,
          category: detail.category,
          candidate,
          reannounce,
        },
      });
      if (res.detail) {
        setDetail(res.detail);
        setFormTitle(res.detail.title || '');
        setFormYear(res.detail.year ? String(res.detail.year) : '');
        setFormRating(res.detail.rating || '');
        setFormAgeRating(res.detail.age_rating || '');
        setFormStatus(res.detail.status || '');
        setFormRuntime(res.detail.runtime || '');
        setFormGenres(res.detail.genres || '');
        setFormPosterUrl(res.detail.poster_url || '');
        setFormOverview(res.detail.overview || '');
        setPosterError(false);
      }
      setShowTmdbSearch(false);
      onToast(
        'success',
        reannounce && res.announced
          ? `Matched "${candidate.title}" and queued announcement.`
          : `Applied metadata for "${candidate.title}".`
      );
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to apply TMDB match');
    } finally {
      setApplyingTmdbId(null);
    }
  };

  const handleAnnounceAction = async (action: 'announce' | 'delete') => {
    if (!detail) return;
    setAnnounceBusy(true);
    try {
      await apiRequest('/api/admin/announce', {
        method: 'POST',
        body: { title: detail.title, category: detail.category, action },
      });
      onToast('success', action === 'announce' ? 'Announcement queued for channels.' : 'Channel announcement deleted.');
      await loadDetail(detail.category, detail.title);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Announcement action failed');
    } finally {
      setAnnounceBusy(false);
    }
  };

  const startEditFile = (f: MediaFileRow) => {
    setEditingFileId(f.id);
    setFileForm({
      quality: f.quality || '',
      audio_type: f.audio_type || '',
      season: f.season !== null && f.season !== undefined ? String(f.season) : '',
      episode: f.episode !== null && f.episode !== undefined ? String(f.episode) : '',
      part_number: f.part_number !== null && f.part_number !== undefined ? String(f.part_number) : '',
      part_total: f.part_total !== null && f.part_total !== undefined ? String(f.part_total) : '',
      file_name: f.file_name || '',
    });
  };

  const handleSaveFile = async (fileId: number) => {
    if (!detail) return;
    setSavingFileId(fileId);
    try {
      await apiRequest(`/api/admin/file/${fileId}`, {
        method: 'PATCH',
        body: {
          quality: fileForm.quality.trim() || 'Unknown',
          audio_type: fileForm.audio_type.trim().toUpperCase() || null,
          season: fileForm.season.trim() === '' ? null : parseInt(fileForm.season.trim(), 10),
          episode: fileForm.episode.trim() === '' ? null : parseInt(fileForm.episode.trim(), 10),
          part_number: fileForm.part_number.trim() === '' ? null : parseInt(fileForm.part_number.trim(), 10),
          part_total: fileForm.part_total.trim() === '' ? null : parseInt(fileForm.part_total.trim(), 10),
          file_name: fileForm.file_name.trim() || null,
        },
      });
      setEditingFileId(null);
      onToast('success', 'File attributes updated.');
      await loadDetail(detail.category, detail.title);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to update file row');
    } finally {
      setSavingFileId(null);
    }
  };

  const handleHealFile = async (fileId: number) => {
    if (!detail) return;
    setHealingFileId(fileId);
    try {
      const res = await apiRequest(`/api/admin/file/${fileId}/heal`, { method: 'POST' });
      if (res.ok) {
        onToast('success', 'Storage link verified and healed.');
      } else {
        onToast('error', 'Could not locate a matching file in the storage channel.');
      }
      await loadDetail(detail.category, detail.title);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Heal request failed');
    } finally {
      setHealingFileId(null);
    }
  };

  const requestDeleteFile = (f: MediaFileRow) => {
    if (!detail) return;
    setConfirmState({
      open: true,
      title: 'Delete file from library?',
      description: `Remove ${f.file_name || `${detail.title} (${f.quality || 'Standard'})`} from the index.`,
      confirmLabel: 'Delete File',
      checkboxLabel: botOnline && f.channel_id && f.message_id ? 'Also delete message from Telegram storage channel' : undefined,
      defaultChecked: false,
      onConfirm: async checked => {
        const res = await apiRequest(`/api/admin/file/${f.id}`, {
          method: 'DELETE',
          body: { deleteStorage: checked },
        });
        onToast('success', 'File removed.');
        onChanged();
        if (res.remaining === 0) {
          onClose();
        } else {
          await loadDetail(detail.category, detail.title);
        }
      },
    });
  };

  const requestDeleteEntireTitle = () => {
    if (!detail) return;
    setConfirmState({
      open: true,
      title: `Delete "${detail.title}" completely?`,
      description: `This removes all ${detail.files.length} indexed file(s), favorites, and announcement tracking for this title.`,
      confirmLabel: 'Delete Entire Title',
      checkboxLabel: botOnline && detail.announcement ? 'Also delete announcement posts from Telegram channels' : undefined,
      defaultChecked: Boolean(botOnline && detail.announcement),
      onConfirm: async checked => {
        await apiRequest('/api/admin/title', {
          method: 'DELETE',
          body: { title: detail.title, category: detail.category, deleteAnnouncement: checked },
        });
        onToast('success', `Deleted "${detail.title}".`);
        onChanged();
        onClose();
      },
    });
  };

  const requestDeleteSeason = (season: number) => {
    if (!detail) return;
    setConfirmState({
      open: true,
      title: `Delete Season ${season}?`,
      description: `Remove all files for Season ${season} of "${detail.title}" from the library.`,
      confirmLabel: `Delete Season ${season}`,
      onConfirm: async () => {
        const res = await apiRequest('/api/admin/title/season', {
          method: 'DELETE',
          body: { title: detail.title, category: detail.category, season },
        });
        onToast('success', `Season ${season} removed.`);
        onChanged();
        if (res.remaining === 0) onClose();
        else await loadDetail(detail.category, detail.title);
      },
    });
  };

  // Season & Multi-file Selection Helpers
  const toggleSeasonExpand = (key: string) => {
    setExpandedSeasons(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleFileSelect = (id: number) => {
    setSelectedFileIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSeasonSelect = (files: MediaFileRow[]) => {
    const ids = files.map(f => f.id);
    const allSelected = ids.length > 0 && ids.every(id => selectedFileIds.has(id));
    setSelectedFileIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        ids.forEach(id => next.delete(id));
      } else {
        ids.forEach(id => next.add(id));
      }
      return next;
    });
  };

  const handleBulkTagUpdate = async () => {
    if (!detail || selectedFileIds.size === 0) return;
    const patch: any = {};
    if (bulkQuality.trim()) patch.quality = bulkQuality.trim();
    if (bulkAudio !== '__keep__') patch.audio_type = bulkAudio;
    if (Object.keys(patch).length === 0) {
      onToast('info', 'Choose a Quality or Audio value to apply.');
      return;
    }

    setBulkBusy(true);
    try {
      const res = await apiRequest('/api/admin/files/bulk', {
        method: 'POST',
        body: { ids: Array.from(selectedFileIds), action: 'update', patch },
      });
      onToast('success', `Updated ${res.changes || 0} file row(s).`);
      setBulkQuality('');
      setBulkAudio('__keep__');
      await loadDetail(detail.category, detail.title);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Bulk update failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkHeal = async () => {
    if (!detail || selectedFileIds.size === 0) return;
    setBulkBusy(true);
    try {
      const res = await apiRequest('/api/admin/files/bulk', {
        method: 'POST',
        body: { ids: Array.from(selectedFileIds), action: 'heal' },
      });
      onToast('success', `Batch check complete: ${res.healed || 0} healthy, ${res.failed || 0} unresolved.`);
      await loadDetail(detail.category, detail.title);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Batch heal failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const requestBulkDeleteFiles = () => {
    if (!detail || selectedFileIds.size === 0) return;
    const count = selectedFileIds.size;
    setConfirmState({
      open: true,
      title: `Delete ${count} selected file(s)?`,
      description: `Remove ${count} selected indexed file(s) from "${detail.title}".`,
      confirmLabel: `Delete ${count} File(s)`,
      checkboxLabel: botOnline ? 'Also delete matching messages from Telegram storage channel' : undefined,
      defaultChecked: false,
      onConfirm: async checked => {
        const res = await apiRequest('/api/admin/files/bulk', {
          method: 'POST',
          body: { ids: Array.from(selectedFileIds), action: 'delete', deleteStorage: checked },
        });
        onToast('success', `Removed ${res.changes || 0} file(s).`);
        setSelectedFileIds(new Set());
        onChanged();
        if (res.emptyTitlesRemoved > 0) {
          onClose();
        } else {
          await loadDetail(detail.category, detail.title);
        }
      },
    });
  };

  const renderFileRow = (f: MediaFileRow) => {
    const isEditing = editingFileId === f.id;
    const isSelected = selectedFileIds.has(f.id);
    const audioLabel = formatAudioShort(f.audio_type);
    const hasStorage = Boolean(f.channel_id && f.message_id);

    return (
      <div
        key={f.id}
        className={`px-5 py-3 transition-colors ${isSelected ? 'bg-indigo-500/[0.07]' : 'hover:bg-white/[0.02]'}`}
      >
        {isEditing ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Quality</label>
                <input
                  type="text"
                  value={fileForm.quality}
                  onChange={e => setFileForm(prev => ({ ...prev, quality: e.target.value }))}
                  placeholder="1080P"
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Audio</label>
                <select
                  value={fileForm.audio_type}
                  onChange={e => setFileForm(prev => ({ ...prev, audio_type: e.target.value }))}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <option value="">Standard</option>
                  <option value="DUAL">Dual Audio</option>
                  <option value="MULTI">Multi Audio</option>
                  <option value="DUB">Dubbed</option>
                  <option value="SUB">Subbed</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Season</label>
                <input
                  type="number"
                  value={fileForm.season}
                  onChange={e => setFileForm(prev => ({ ...prev, season: e.target.value }))}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Episode</label>
                <input
                  type="number"
                  value={fileForm.episode}
                  onChange={e => setFileForm(prev => ({ ...prev, episode: e.target.value }))}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Part #</label>
                <input
                  type="number"
                  value={fileForm.part_number}
                  onChange={e => setFileForm(prev => ({ ...prev, part_number: e.target.value }))}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Total Parts</label>
                <input
                  type="number"
                  value={fileForm.part_total}
                  onChange={e => setFileForm(prev => ({ ...prev, part_total: e.target.value }))}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Filename</label>
              <input
                type="text"
                value={fileForm.file_name}
                onChange={e => setFileForm(prev => ({ ...prev, file_name: e.target.value }))}
                className="glass-input w-full px-2.5 py-1.5 rounded-lg text-xs font-mono"
              />
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingFileId(null)}
                className="px-3 py-1.5 text-xs text-slate-300 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingFileId === f.id}
                onClick={() => handleSaveFile(f.id)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors"
              >
                <Check className="w-3.5 h-3.5" />
                {savingFileId === f.id ? 'Saving...' : 'Save Row'}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => toggleFileSelect(f.id)}
                aria-label={`Select ${f.file_name || `file ${f.id}`}`}
                className="mt-1 w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500 cursor-pointer shrink-0"
              />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-slate-100 truncate font-mono">
                  {f.file_name || `${detail?.title} (#${f.id})`}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono tabular-nums">
                  {f.season !== null && f.episode !== null && (
                    <>
                      <span className="text-slate-200 font-medium">
                        S{String(f.season).padStart(2, '0')}E{String(f.episode).padStart(2, '0')}
                      </span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <span>{f.quality || 'Standard'}</span>
                  {audioLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-indigo-300">{audioLabel}</span>
                    </>
                  )}
                  {f.part_number !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Part {f.part_number}
                        {f.part_total ? `/${f.part_total}` : ''}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{formatBytes(f.file_size)}</span>
                  <span aria-hidden="true">·</span>
                  <span className={hasStorage ? 'text-emerald-400' : 'text-amber-400'}>
                    {hasStorage ? `Msg #${f.message_id}` : 'Missing storage msg'}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 pl-7 sm:pl-0">
              <button
                type="button"
                onClick={() => startEditFile(f)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
              >
                <Edit3 className="w-3.5 h-3.5" />
                Edit
              </button>
              <button
                type="button"
                disabled={!botOnline || healingFileId === f.id}
                onClick={() => handleHealFile(f.id)}
                title={!botOnline ? 'Connect to Oracle to verify storage links' : 'Verify or heal storage link'}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
              >
                <Wrench className="w-3.5 h-3.5" />
                {healingFileId === f.id ? 'Checking...' : 'Heal'}
              </button>
              <button
                type="button"
                onClick={() => requestDeleteFile(f)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const CategoryIcon =
    formCategory === 'series' ? Tv : formCategory === 'games' ? Gamepad2 : formCategory === 'anime' ? Sparkles : Film;

  return (
    <>
      <div className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-xs">
        <div className="glass-panel w-full max-w-4xl h-full flex flex-col border-l border-white/10 shadow-2xl overflow-hidden">
          {/* Header */}
          <div className="px-6 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4 shrink-0">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span className="capitalize">{detail?.category || target.category}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{detail ? `${detail.files.length} files` : 'Loading'}</span>
                {detail?.announcement && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-emerald-400">Announced ({detail.announcement.channel})</span>
                  </>
                )}
              </div>
              <h2 className="text-lg font-semibold text-white truncate mt-0.5">{detail?.title || target.title}</h2>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {detail && (
                <button
                  type="button"
                  onClick={requestDeleteEntireTitle}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Title
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-white/[0.06] transition-colors"
                aria-label="Close inspector"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto glass-scrollbar p-6 space-y-6">
            {loading && !detail ? (
              <div className="space-y-4">
                <div className="h-36 rounded-xl bg-white/[0.04] animate-pulse" />
                <div className="h-48 rounded-xl bg-white/[0.04] animate-pulse" />
              </div>
            ) : detail ? (
              <>
                {/* Top Summary + Poster + Metadata Editor */}
                <div className="glass-surface rounded-2xl p-5 flex flex-col md:flex-row gap-6">
                  {/* Poster Column */}
                  <div className="w-36 shrink-0 space-y-3">
                    <div className="aspect-[2/3] w-36 rounded-xl overflow-hidden bg-slate-900/90 border border-white/10 flex items-center justify-center">
                      {/^https?:\/\//i.test(formPosterUrl.trim()) && !posterError ? (
                        <img
                          src={formPosterUrl.trim()}
                          alt={`${formTitle} poster`}
                          referrerPolicy="no-referrer"
                          onError={() => setPosterError(true)}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-2 text-slate-500 p-3 text-center">
                          <CategoryIcon className="w-8 h-8" />
                          <span className="text-[11px]">No poster</span>
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => setShowTmdbSearch(v => !v)}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-indigo-200 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/30 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Search className="w-3.5 h-3.5" />
                      {showTmdbSearch ? 'Hide TMDB' : 'Fix TMDB Match'}
                    </button>

                    <div className="space-y-1.5 pt-1">
                      <button
                        type="button"
                        disabled={!botOnline || announceBusy}
                        onClick={() => handleAnnounceAction('announce')}
                        title={!botOnline ? 'Connect to Oracle to announce' : ''}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Megaphone className="w-3.5 h-3.5" />
                        {detail.announcement ? 'Re-announce' : 'Announce Now'}
                      </button>
                      {detail.announcement && (
                        <button
                          type="button"
                          disabled={!botOnline || announceBusy}
                          onClick={() => handleAnnounceAction('delete')}
                          className="w-full px-3 py-1.5 text-xs font-medium text-rose-300 hover:text-rose-200 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                        >
                          Remove Post
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Metadata Form */}
                  <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-400 mb-1">Display Title</label>
                      <input
                        type="text"
                        value={formTitle}
                        onChange={e => setFormTitle(e.target.value)}
                        className="glass-input w-full px-3 py-2 rounded-lg text-sm"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-400 mb-1">Category</label>
                      <select
                        value={formCategory}
                        onChange={e => setFormCategory(e.target.value as MediaCategory)}
                        className="glass-input w-full px-3 py-2 rounded-lg text-sm"
                      >
                        <option value="movies">Movies</option>
                        <option value="series">Series</option>
                        <option value="anime">Anime</option>
                        <option value="games">Games</option>
                      </select>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-xs font-medium text-slate-400 mb-1">Year</label>
                        <input
                          type="number"
                          value={formYear}
                          onChange={e => setFormYear(e.target.value)}
                          placeholder="2026"
                          className="glass-input w-full px-3 py-2 rounded-lg text-sm font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-400 mb-1">Rating</label>
                        <input
                          type="text"
                          value={formRating}
                          onChange={e => setFormRating(e.target.value)}
                          placeholder="7.8"
                          className="glass-input w-full px-3 py-2 rounded-lg text-sm font-mono"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-xs font-medium text-slate-400 mb-1">Age Rating</label>
                        <input
                          type="text"
                          value={formAgeRating}
                          onChange={e => setFormAgeRating(e.target.value)}
                          placeholder="PG-13 / TV-MA"
                          className="glass-input w-full px-3 py-2 rounded-lg text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-400 mb-1">Status</label>
                        <input
                          type="text"
                          value={formStatus}
                          onChange={e => setFormStatus(e.target.value)}
                          placeholder="Ongoing / Completed"
                          className="glass-input w-full px-3 py-2 rounded-lg text-sm"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-400 mb-1">Genres</label>
                      <input
                        type="text"
                        value={formGenres}
                        onChange={e => setFormGenres(e.target.value)}
                        placeholder="Action, Thriller"
                        className="glass-input w-full px-3 py-2 rounded-lg text-sm"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-400 mb-1">Poster URL</label>
                      <input
                        type="url"
                        value={formPosterUrl}
                        onChange={e => {
                          setFormPosterUrl(e.target.value);
                          setPosterError(false);
                        }}
                        placeholder="https://image.tmdb.org/..."
                        className="glass-input w-full px-3 py-2 rounded-lg text-xs font-mono"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-400 mb-1">Overview</label>
                      <textarea
                        rows={2}
                        value={formOverview}
                        onChange={e => setFormOverview(e.target.value)}
                        className="glass-input w-full px-3 py-2 rounded-lg text-sm resize-none"
                      />
                    </div>

                    <div className="sm:col-span-2 flex flex-wrap items-center justify-end gap-2.5 pt-1">
                      <button
                        type="button"
                        disabled={savingMeta}
                        onClick={() => handleSaveMeta(false)}
                        className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        <Save className="w-3.5 h-3.5" />
                        {savingMeta ? 'Saving...' : 'Save Metadata'}
                      </button>
                      {botOnline && (
                        <button
                          type="button"
                          disabled={savingMeta}
                          onClick={() => handleSaveMeta(true)}
                          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-indigo-100 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                        >
                          <Megaphone className="w-3.5 h-3.5" />
                          Save & Re-announce
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* TMDB Candidate Search Panel */}
                {showTmdbSearch && (
                  <div className="glass-surface rounded-2xl p-5 space-y-4">
                    <div>
                      <h3 className="text-sm font-semibold text-white">Search TMDB & Anime Metadata</h3>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Select the correct match to update title, poster, rating, and overview across all files.
                      </p>
                    </div>

                    <form onSubmit={handleTmdbSearch} className="flex flex-wrap gap-2.5">
                      <input
                        type="text"
                        value={tmdbQuery}
                        onChange={e => setTmdbQuery(e.target.value)}
                        placeholder="Movie, series, or anime title..."
                        className="glass-input flex-1 min-w-[200px] px-3 py-2 rounded-lg text-sm"
                      />
                      <input
                        type="number"
                        value={tmdbYear}
                        onChange={e => setTmdbYear(e.target.value)}
                        placeholder="Year"
                        className="glass-input w-24 px-3 py-2 rounded-lg text-sm font-mono"
                      />
                      <button
                        type="submit"
                        disabled={tmdbLoading}
                        className="px-4 py-2 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        {tmdbLoading ? 'Searching...' : 'Search TMDB'}
                      </button>
                    </form>

                    {tmdbError && (
                      <div className="flex items-center gap-2 text-xs text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                        <AlertCircle className="w-4 h-4 shrink-0" />
                        <span>{tmdbError}</span>
                      </div>
                    )}

                    {tmdbCandidates.length > 0 && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {tmdbCandidates.map(c => (
                          <div
                            key={`${c.media_type || 'item'}-${c.tmdb_id}`}
                            className="p-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex gap-3"
                          >
                            <div className="w-14 h-20 rounded-lg overflow-hidden bg-slate-900 border border-white/10 shrink-0 flex items-center justify-center">
                              {c.poster_url ? (
                                <img
                                  src={c.poster_url}
                                  alt={c.title}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <Film className="w-5 h-5 text-slate-600" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-between">
                              <div>
                                <p className="text-sm font-medium text-white truncate">{c.title}</p>
                                <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
                                  {[c.year || 'N/A', c.rating ? `${c.rating}/10` : '', c.media_type || '']
                                    .filter(Boolean)
                                    .join(' · ')}
                                </p>
                                {c.overview && (
                                  <p className="text-xs text-slate-400 line-clamp-2 mt-1">{c.overview}</p>
                                )}
                              </div>
                              <div className="flex items-center gap-2 mt-2">
                                <button
                                  type="button"
                                  disabled={applyingTmdbId === c.tmdb_id}
                                  onClick={() => handleApplyTmdb(c, false)}
                                  className="px-2.5 py-1 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-md transition-colors whitespace-nowrap"
                                >
                                  {applyingTmdbId === c.tmdb_id ? 'Applying...' : 'Apply'}
                                </button>
                                {botOnline && (
                                  <button
                                    type="button"
                                    disabled={applyingTmdbId === c.tmdb_id}
                                    onClick={() => handleApplyTmdb(c, true)}
                                    className="px-2.5 py-1 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-md transition-colors whitespace-nowrap"
                                  >
                                    Apply & Re-announce
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Season & Quality Summary Bar */}
                {(detail.gaps.length > 0 || seasonsList.length > 0 || qualityBreakdown.length > 0) && (
                  <div className="glass-surface rounded-2xl p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="flex flex-wrap items-center gap-3 text-slate-300 font-mono tabular-nums">
                        {seasonsList.length > 0 && (
                          <span>
                            Seasons: <strong className="text-white">{seasonsList.map(s => `S${s}`).join(', ')}</strong>
                          </span>
                        )}
                        {qualityBreakdown.length > 0 && (
                          <span>
                            Qualities:{' '}
                            <strong className="text-white">
                              {qualityBreakdown.map(([q, c]) => `${q} (${c})`).join(' · ')}
                            </strong>
                          </span>
                        )}
                      </div>
                      {seasonsList.length > 0 && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setExpandedSeasons(new Set(seasonBuckets.map(b => b.key)))}
                            className="px-2.5 py-1 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Expand All
                          </button>
                          <button
                            type="button"
                            onClick={() => setExpandedSeasons(new Set())}
                            className="px-2.5 py-1 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Collapse All
                          </button>
                        </div>
                      )}
                    </div>

                    {detail.gaps.length > 0 && (
                      <p className="text-xs text-amber-300 font-mono">
                        Missing Episodes:{' '}
                        {detail.gaps
                          .map(g => {
                            const eps = g.missing || g.missingEpisodes || [];
                            return `Season ${g.season} (${eps.map(e => `E${e}`).join(', ')})`;
                          })
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                )}

                {/* Bulk File Action Bar (when files checked) */}
                {selectedFileIds.size > 0 && (
                  <div className="sticky top-0 z-20 glass-panel rounded-2xl p-3.5 border-indigo-400/35 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 text-xs">
                      <span className="font-mono font-semibold text-indigo-300 tabular-nums">
                        {selectedFileIds.size} selected
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedFileIds(new Set())}
                        className="text-slate-400 hover:text-white underline-offset-2 hover:underline"
                      >
                        Clear
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={bulkQuality}
                        onChange={e => setBulkQuality(e.target.value)}
                        aria-label="Bulk quality"
                        className="glass-input px-2.5 py-1.5 rounded-lg text-xs"
                      >
                        <option value="">Keep Quality</option>
                        <option value="2160P">2160P</option>
                        <option value="1080P">1080P</option>
                        <option value="720P">720P</option>
                        <option value="480P">480P</option>
                        <option value="360P">360P</option>
                      </select>

                      <select
                        value={bulkAudio}
                        onChange={e => setBulkAudio(e.target.value)}
                        aria-label="Bulk audio"
                        className="glass-input px-2.5 py-1.5 rounded-lg text-xs"
                      >
                        <option value="__keep__">Keep Audio</option>
                        <option value="">Standard</option>
                        <option value="MULTI">Multi Audio</option>
                        <option value="DUAL">Dual Audio</option>
                        <option value="DUB">Dubbed</option>
                        <option value="SUB">Subbed</option>
                      </select>

                      <button
                        type="button"
                        disabled={bulkBusy}
                        onClick={handleBulkTagUpdate}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        Apply Tags
                      </button>

                      <button
                        type="button"
                        disabled={!botOnline || bulkBusy}
                        onClick={handleBulkHeal}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Wrench className="w-3.5 h-3.5" />
                        Heal Selected
                      </button>

                      <button
                        type="button"
                        disabled={bulkBusy}
                        onClick={requestBulkDeleteFiles}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-rose-200 bg-rose-500/15 hover:bg-rose-600 hover:text-white border border-rose-500/30 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Delete Selected
                      </button>
                    </div>
                  </div>
                )}

                {/* Indexed Files: Expandable Season Accordions (Series/Anime) or Flat List */}
                <div className="glass-surface rounded-2xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <input
                        type="checkbox"
                        checked={
                          filteredFiles.length > 0 && filteredFiles.every(f => selectedFileIds.has(f.id))
                        }
                        onChange={() => toggleSeasonSelect(filteredFiles)}
                        aria-label="Select all visible files"
                        className="w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500 cursor-pointer"
                      />
                      <h3 className="text-sm font-semibold text-white">
                        Indexed Files ({detail.files.length})
                      </h3>
                    </div>

                    {detail.files.length > 4 && (
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={fileSearch}
                          onChange={e => setFileSearch(e.target.value)}
                          placeholder="Filter S01E02, quality, name..."
                          className="glass-input pl-8 pr-3 py-1.5 rounded-lg text-xs w-56"
                        />
                      </div>
                    )}
                  </div>

                  {filteredFiles.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-400">
                      No indexed files match "{fileSearch}".
                    </div>
                  ) : isEpisodic ? (
                    <div className="divide-y divide-white/[0.07]">
                      {seasonBuckets.map(bucket => {
                        const isExpanded = expandedSeasons.has(bucket.key) || Boolean(fileSearch.trim());
                        const allInSeasonSelected =
                          bucket.files.length > 0 && bucket.files.every(f => selectedFileIds.has(f.id));
                        const someInSeasonSelected =
                          bucket.files.some(f => selectedFileIds.has(f.id)) && !allInSeasonSelected;

                        return (
                          <div key={bucket.key}>
                            {/* Season Accordion Header */}
                            <div className="px-5 py-3 bg-white/[0.025] hover:bg-white/[0.045] transition-colors flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-center gap-3 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={allInSeasonSelected}
                                  ref={el => {
                                    if (el) el.indeterminate = someInSeasonSelected;
                                  }}
                                  onChange={() => toggleSeasonSelect(bucket.files)}
                                  aria-label={`Select all files in ${bucket.label}`}
                                  className="w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500 cursor-pointer shrink-0"
                                />
                                <button
                                  type="button"
                                  onClick={() => toggleSeasonExpand(bucket.key)}
                                  className="flex items-center gap-2 text-left min-w-0"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                                  )}
                                  <span className="text-sm font-semibold text-white whitespace-nowrap">
                                    {bucket.label}
                                  </span>
                                  <span className="text-xs text-slate-400 font-mono tabular-nums truncate">
                                    {bucket.files.length} file{bucket.files.length === 1 ? '' : 's'} ·{' '}
                                    {bucket.qualities.join(' / ')} · {formatBytes(bucket.totalSize)}
                                  </span>
                                  {bucket.missingEpisodes.length > 0 && (
                                    <span className="text-xs text-amber-300 font-mono whitespace-nowrap">
                                      · Missing {bucket.missingEpisodes.length} ep
                                    </span>
                                  )}
                                </button>
                              </div>

                              {bucket.seasonNumber !== null && (
                                <button
                                  type="button"
                                  onClick={() => requestDeleteSeason(bucket.seasonNumber!)}
                                  className="px-2.5 py-1 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap"
                                >
                                  Delete S{bucket.seasonNumber}
                                </button>
                              )}
                            </div>

                            {/* Expanded Season Episodes */}
                            {isExpanded && (
                              <div className="divide-y divide-white/[0.05] border-t border-white/[0.06]">
                                {bucket.files.map(renderFileRow)}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.06]">
                      {filteredFiles.map(renderFileRow)}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {confirmState && (
        <ConfirmModal
          open={confirmState.open}
          title={confirmState.title}
          description={confirmState.description}
          confirmLabel={confirmState.confirmLabel}
          danger
          checkboxLabel={confirmState.checkboxLabel}
          defaultChecked={confirmState.defaultChecked}
          busy={confirmBusy}
          onCancel={() => setConfirmState(null)}
          onConfirm={async checked => {
            setConfirmBusy(true);
            try {
              await confirmState.onConfirm(checked);
              setConfirmState(null);
            } catch (err: any) {
              onToast('error', err?.message || 'Action failed');
            } finally {
              setConfirmBusy(false);
            }
          }}
        />
      )}
    </>
  );
}
