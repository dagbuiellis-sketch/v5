import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Library,
  HeartPulse,
  Inbox,
  SlidersHorizontal,
  Server,
  RefreshCw,
  Search,
  Film,
  Tv,
  Gamepad2,
  Sparkles,
  ChevronRight,
  Menu,
  X,
  AlertCircle,
  LayoutGrid,
  List,
  Zap,
  Users,
  Flag,
  Megaphone,
  Trash2,
} from 'lucide-react';
import { AdminStats, MediaCategory, RuntimeStatus, TitleSummary } from './types/admin';
import {
  apiRequest,
  formatAudioShort,
  formatBytes,
  getSavedOracleUrl,
  setSavedOracleUrl,
} from './services/adminApiClient';
import { ToastBar, ToastItem } from './components/ToastBar';
import { ConfirmModal } from './components/ConfirmModal';
import { OracleConnectModal } from './components/OracleConnectModal';
import { TitleInspectorDrawer } from './components/TitleInspectorDrawer';
import { HealthGapsView } from './components/HealthGapsView';
import { DeliveriesRequestsView } from './components/DeliveriesRequestsView';
import { MaintenanceView } from './components/MaintenanceView';
import { RenameStagingView } from './components/RenameStagingView';
import { ReportsAnnouncementsView } from './components/ReportsAnnouncementsView';
import { UsersBroadcastView } from './components/UsersBroadcastView';

type TabKey = 'library' | 'health' | 'reports' | 'rename' | 'queues' | 'users' | 'maintenance';
type IssueFilter = 'all' | 'missing_meta' | 'unannounced' | 'broken' | 'reported';
type SortMode = 'newest' | 'az' | 'most_files' | 'largest' | 'unannounced' | 'issues';
type ViewMode = 'table' | 'grid';

function PosterThumb({
  src,
  title,
  category,
  variant = 'small',
}: {
  src?: string | null;
  title: string;
  category: MediaCategory;
  variant?: 'small' | 'card';
}) {
  const [failed, setFailed] = useState(false);
  const Icon = category === 'series' ? Tv : category === 'games' ? Gamepad2 : category === 'anime' ? Sparkles : Film;
  const safeSrc = src && /^https?:\/\//i.test(src.trim()) ? src.trim() : null;

  if (variant === 'card') {
    if (!safeSrc || failed) {
      return (
        <div className="w-full aspect-[2/3] rounded-xl bg-slate-900/90 border border-white/10 flex flex-col items-center justify-center gap-2 text-slate-500 p-3">
          <Icon className="w-8 h-8" />
          <span className="text-[11px]">No cover</span>
        </div>
      );
    }
    return (
      <img
        src={safeSrc}
        alt={title}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-full aspect-[2/3] rounded-xl object-cover border border-white/10 bg-slate-900"
      />
    );
  }

  if (!safeSrc || failed) {
    return (
      <div className="w-10 h-14 rounded-lg bg-slate-900/90 border border-white/10 flex items-center justify-center shrink-0 text-slate-500">
        <Icon className="w-4 h-4" />
      </div>
    );
  }

  return (
    <img
      src={safeSrc}
      alt={title}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-10 h-14 rounded-lg object-cover border border-white/10 shrink-0 bg-slate-900"
    />
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('library');
  const [oracleUrl, setOracleUrl] = useState<string>(() => getSavedOracleUrl());
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [titles, setTitles] = useState<TitleSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refreshToken, setRefreshToken] = useState(0);

  // Library Explorer state
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MediaCategory>('all');
  const [issueFilter, setIssueFilter] = useState<IssueFilter>('all');
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [selectedTitleKeys, setSelectedTitleKeys] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  // Slide-over inspector
  const [inspectedTarget, setInspectedTarget] = useState<{ category: MediaCategory; title: string } | null>(null);

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const pushToast = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts(prev => [...prev.slice(-3), { id, type, message }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4500);
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiRequest('/api/admin/overview');
      setStats(data.stats || null);
      setRuntime(data.runtime || null);
      const nextTitles: TitleSummary[] = Array.isArray(data.titles) ? data.titles : [];
      setTitles(nextTitles);
      const validKeys = new Set<string>(nextTitles.map(t => t.key));
      setSelectedTitleKeys(prev => new Set<string>(Array.from<string>(prev).filter(k => validKeys.has(k))));
    } catch (err: any) {
      setLoadError(err?.message || 'Could not load admin overview.');
    } finally {
      setLoading(false);
    }
  }, [oracleUrl]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview, refreshToken]);

  const handleRefreshAll = () => {
    setRefreshToken(n => n + 1);
  };

  const handleOracleChanged = (nextUrl: string) => {
    const saved = setSavedOracleUrl(nextUrl);
    setOracleUrl(saved);
    setInspectedTarget(null);
    setSelectedTitleKeys(new Set());
    setRefreshToken(n => n + 1);
    pushToast('info', saved ? 'Connected to Oracle server.' : 'Switched to local standby preview.');
  };

  const filteredTitles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = titles.filter(item => {
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (issueFilter === 'missing_meta' && item.tmdb_id && item.poster_url) return false;
      if (issueFilter === 'unannounced' && item.hasAnnouncement) return false;
      if (issueFilter === 'broken' && item.brokenFileCount === 0) return false;
      if (issueFilter === 'reported' && item.reportCount === 0) return false;

      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.tmdb_id ? String(item.tmdb_id).includes(q) : false) ||
        (item.genres || '').toLowerCase().includes(q)
      );
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (sortMode) {
        case 'az':
          return a.title.localeCompare(b.title);
        case 'most_files':
          return b.fileCount - a.fileCount || a.title.localeCompare(b.title);
        case 'largest':
          return b.totalSize - a.totalSize || a.title.localeCompare(b.title);
        case 'unannounced':
          return Number(a.hasAnnouncement) - Number(b.hasAnnouncement) || a.title.localeCompare(b.title);
        case 'issues': {
          const scoreA = a.brokenFileCount * 10 + a.reportCount * 5 + (!a.tmdb_id || !a.poster_url ? 2 : 0);
          const scoreB = b.brokenFileCount * 10 + b.reportCount * 5 + (!b.tmdb_id || !b.poster_url ? 2 : 0);
          return scoreB - scoreA || a.title.localeCompare(b.title);
        }
        case 'newest':
        default:
          return String(b.latestAddedAt || '').localeCompare(String(a.latestAddedAt || ''));
      }
    });
    return sorted;
  }, [titles, searchQuery, categoryFilter, issueFilter, sortMode]);

  const toggleTitleKey = (key: string) => {
    setSelectedTitleKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    const visibleKeys = filteredTitles.map(t => t.key);
    const allSelected = visibleKeys.length > 0 && visibleKeys.every(k => selectedTitleKeys.has(k));
    setSelectedTitleKeys(prev => {
      const next = new Set(prev);
      if (allSelected) {
        visibleKeys.forEach(k => next.delete(k));
      } else {
        visibleKeys.forEach(k => next.add(k));
      }
      return next;
    });
  };

  const selectedTitleObjects = useMemo(
    () => titles.filter(t => selectedTitleKeys.has(t.key)),
    [titles, selectedTitleKeys]
  );

  const runBulkTitleAction = async (
    action: 'reannounce' | 'refresh_tmdb' | 'delete',
    deleteAnnouncements = false
  ) => {
    if (selectedTitleObjects.length === 0) return;
    setBulkBusy(true);
    try {
      const res = await apiRequest('/api/admin/titles/bulk', {
        method: 'POST',
        body: {
          items: selectedTitleObjects.map(t => ({ title: t.title, category: t.category })),
          action,
          deleteAnnouncements,
        },
      });
      if (action === 'delete') {
        setConfirmBulkDelete(false);
        setSelectedTitleKeys(new Set());
        pushToast('success', `Deleted ${res.updated || 0} title(s).`);
      } else if (action === 'reannounce') {
        pushToast('success', `Queued re-announcement for ${res.updated || 0} title(s).`);
      } else {
        pushToast('success', `Refreshed TMDB metadata for ${res.updated || 0} of ${res.processed || 0} title(s).`);
      }
      handleRefreshAll();
    } catch (err: any) {
      pushToast('error', err?.message || 'Bulk title operation failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const attentionCount =
    (stats?.brokenFileCount || 0) +
    (stats?.pendingFailedCount || 0) +
    (stats?.gapTitleCount || 0) +
    (stats?.duplicateGroupCount || 0);

  const connectionLabel = useMemo(() => {
    if (!oracleUrl) {
      return runtime?.botOnline ? 'Local Server (Live Bot)' : 'Local Standby (No Keys)';
    }
    try {
      return `Oracle · ${new URL(oracleUrl).host}`;
    } catch {
      return 'Oracle Connected';
    }
  }, [oracleUrl, runtime?.botOnline]);

  const tabTitles: Record<TabKey, string> = {
    library: 'Media Library',
    health: 'Health, Gaps & Duplicates',
    reports: 'Reports & Channel Posts',
    rename: 'Live Rename & Staging',
    queues: 'Failed Deliveries & Requests',
    users: 'Users & Broadcast',
    maintenance: 'Maintenance & Settings',
  };

  const navGroups: Array<{
    group: string;
    items: Array<{ key: TabKey; label: string; icon: React.ReactNode; count?: number }>;
  }> = [
    {
      group: 'Catalog',
      items: [
        { key: 'library', label: 'Library', icon: <Library className="w-4 h-4" />, count: stats?.totalTitles || 0 },
        {
          key: 'health',
          label: 'Health & Duplicates',
          icon: <HeartPulse className="w-4 h-4" />,
          count: (stats?.gapTitleCount || 0) + (stats?.brokenFileCount || 0) + (stats?.duplicateGroupCount || 0),
        },
        {
          key: 'reports',
          label: 'Reports & Posts',
          icon: <Flag className="w-4 h-4" />,
          count: (stats?.reportTitleCount || 0) + (stats?.announcementCount || 0),
        },
      ],
    },
    {
      group: 'Live Bot',
      items: [
        {
          key: 'rename',
          label: 'Rename & Staging',
          icon: <Zap className="w-4 h-4" />,
          count: (stats?.renameQueueCount || 0) + (stats?.stagingCount || 0),
        },
        {
          key: 'queues',
          label: 'Deliveries & Requests',
          icon: <Inbox className="w-4 h-4" />,
          count: (stats?.pendingFailedCount || 0) + (stats?.pendingRequestCount || 0),
        },
        {
          key: 'users',
          label: 'Users & Broadcast',
          icon: <Users className="w-4 h-4" />,
          count: stats?.totalUsers || 0,
        },
        { key: 'maintenance', label: 'Maintenance', icon: <SlidersHorizontal className="w-4 h-4" /> },
      ],
    },
  ];

  const renderNavContent = (onSelectExtra?: () => void) => (
    <div className="space-y-6">
      {navGroups.map(section => (
        <div key={section.group} className="space-y-1.5">
          <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            {section.group}
          </p>
          <div className="space-y-1">
            {section.items.map(item => {
              const active = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.key);
                    onSelectExtra?.();
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-indigo-500/18 text-white border border-indigo-400/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                      : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] border border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    {item.icon}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.count !== undefined && (
                    <span className="font-mono text-xs tabular-nums text-slate-400 ml-2">{item.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="min-h-screen bg-[#07090F] text-[#F1F5F9] relative overflow-x-hidden">
      {/* Ambient Obsidian Glass Backdrop */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0"
        style={{
          background:
            'radial-gradient(60% 45% at 12% 8%, rgba(99, 102, 241, 0.14) 0%, transparent 70%), radial-gradient(45% 40% at 88% 85%, rgba(56, 189, 248, 0.07) 0%, transparent 70%)',
        }}
      />

      <div className="relative z-10 flex min-h-screen">
        {/* Desktop Sidebar */}
        <aside className="hidden lg:flex flex-col w-[248px] shrink-0 border-r border-white/[0.08] bg-[#090D18]/80 backdrop-blur-2xl px-4 py-6 justify-between">
          <div className="space-y-7">
            <div className="px-2">
              <span className="font-display text-xl font-bold tracking-tight text-white whitespace-nowrap">
                Vinehill
              </span>
            </div>

            <nav>{renderNavContent()}</nav>
          </div>

          <div className="glass-surface rounded-xl p-3.5 space-y-2 text-xs">
            <div className="flex items-center justify-between text-slate-400">
              <span>Bot Runtime</span>
              <span className={runtime?.botOnline ? 'text-emerald-400 font-medium' : 'text-slate-300 font-medium'}>
                {runtime?.botOnline ? 'Online' : 'Standby'}
              </span>
            </div>
            <div className="flex items-center justify-between text-slate-400">
              <span>TMDB Key</span>
              <span className={runtime?.tmdbConfigured ? 'text-emerald-400 font-medium' : 'text-slate-400'}>
                {runtime?.tmdbConfigured ? 'Ready' : 'Unset'}
              </span>
            </div>
            <div className="flex items-center justify-between text-slate-400">
              <span>MTProto Heal</span>
              <span className={runtime?.mtprotoConfigured ? 'text-emerald-400 font-medium' : 'text-slate-400'}>
                {runtime?.mtprotoConfigured ? 'Ready' : 'Unset'}
              </span>
            </div>
          </div>
        </aside>

        {/* Mobile Drawer Nav */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div className="fixed inset-0 bg-black/70 backdrop-blur-xs" onClick={() => setMobileNavOpen(false)} />
            <aside className="relative w-64 max-w-[80vw] h-full glass-panel p-5 flex flex-col justify-between overflow-y-auto">
              <div className="space-y-6">
                <div className="flex items-center justify-between">
                  <span className="font-display text-lg font-bold text-white">Vinehill</span>
                  <button
                    type="button"
                    onClick={() => setMobileNavOpen(false)}
                    className="p-1.5 text-slate-400 hover:text-white"
                    aria-label="Close navigation"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
                <nav>{renderNavContent(() => setMobileNavOpen(false))}</nav>
              </div>
            </aside>
          </div>
        )}

        {/* Main Workspace Column */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Top Bar */}
          <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#080B14]/75 backdrop-blur-xl px-6 py-3.5">
            <div className="max-w-7xl mx-auto flex items-center justify-between gap-6">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileNavOpen(true)}
                  className="lg:hidden p-2 text-slate-300 hover:text-white rounded-lg bg-white/[0.04] border border-white/10"
                  aria-label="Open menu"
                >
                  <Menu className="w-4 h-4" />
                </button>
                <div className="flex items-center gap-2 text-sm min-w-0">
                  <span className="text-slate-400 hidden sm:inline whitespace-nowrap">Vinehill</span>
                  <ChevronRight className="w-4 h-4 text-slate-600 hidden sm:inline shrink-0" />
                  <h1 className="font-display font-semibold text-white truncate">{tabTitles[activeTab]}</h1>
                  <span className="text-slate-600 hidden md:inline" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-xs text-slate-400 hidden md:inline truncate font-mono">
                    {connectionLabel}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setConnectModalOpen(true)}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Server className="w-3.5 h-3.5" />
                  {oracleUrl ? 'Oracle Settings' : 'Connect Oracle'}
                </button>
                <button
                  type="button"
                  onClick={handleRefreshAll}
                  className="p-2 text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors shrink-0"
                  aria-label="Refresh workspace"
                >
                  <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>
          </header>

          {/* Main Content */}
          <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-6 space-y-6">
            {/* Error Banner if Oracle unreachable */}
            {loadError && (
              <div className="glass-panel rounded-2xl p-4 border-rose-500/30 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3 text-sm text-rose-200">
                  <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
                  <span>{loadError}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setConnectModalOpen(true)}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-white/10 hover:bg-white/15 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Edit Connection
                  </button>
                  <button
                    type="button"
                    onClick={handleRefreshAll}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Retry
                  </button>
                </div>
              </div>
            )}

            {/* 4-Column Metric Strip */}
            <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="glass-panel rounded-2xl p-4 space-y-1">
                <p className="text-xs text-slate-400">Grouped Titles</p>
                <p className="font-display text-2xl font-semibold text-white tabular-nums">
                  {stats?.totalTitles ?? 0}
                </p>
                <p className="text-xs text-slate-400 font-mono tabular-nums">
                  {stats?.movies ?? 0}M · {stats?.series ?? 0}S · {stats?.anime ?? 0}A · {stats?.games ?? 0}G
                </p>
              </div>

              <div className="glass-panel rounded-2xl p-4 space-y-1">
                <p className="text-xs text-slate-400">Indexed Files</p>
                <p className="font-display text-2xl font-semibold text-white tabular-nums">
                  {stats?.totalFiles ?? 0}
                </p>
                <p className="text-xs text-slate-400 font-mono tabular-nums">
                  {stats?.announcementCount ?? 0} channel posts
                </p>
              </div>

              <div className="glass-panel rounded-2xl p-4 space-y-1">
                <p className="text-xs text-slate-400">Bot Users</p>
                <p className="font-display text-2xl font-semibold text-white tabular-nums">
                  {stats?.totalUsers ?? 0}
                </p>
                <p className="text-xs text-slate-400 font-mono tabular-nums">
                  {stats?.todayRequests ?? 0} requests today
                </p>
              </div>

              <div className="glass-panel rounded-2xl p-4 space-y-1">
                <p className="text-xs text-slate-400">Needs Attention</p>
                <p className={`font-display text-2xl font-semibold tabular-nums ${attentionCount > 0 ? 'text-amber-300' : 'text-emerald-400'}`}>
                  {attentionCount}
                </p>
                <p className="text-xs text-slate-400 font-mono tabular-nums">
                  {stats?.brokenFileCount ?? 0} links · {stats?.gapTitleCount ?? 0} gaps · {stats?.duplicateGroupCount ?? 0} dupes
                </p>
              </div>
            </section>

            {/* Active Workspace Tab */}
            {activeTab === 'library' && (
              <section className="space-y-4">
                {/* Floating Bulk Title Selection Bar */}
                {selectedTitleKeys.size > 0 && (
                  <div className="sticky top-[68px] z-20 glass-panel rounded-2xl px-5 py-3.5 border-indigo-400/35 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 text-xs">
                      <span className="font-mono font-semibold text-indigo-300 tabular-nums">
                        {selectedTitleKeys.size} title{selectedTitleKeys.size === 1 ? '' : 's'} selected
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedTitleKeys(new Set())}
                        className="text-slate-400 hover:text-white hover:underline"
                      >
                        Clear
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={!runtime?.tmdbConfigured || bulkBusy}
                        onClick={() => runBulkTitleAction('refresh_tmdb')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${bulkBusy ? 'animate-spin' : ''}`} />
                        Refresh TMDB
                      </button>
                      <button
                        type="button"
                        disabled={!runtime?.botOnline || bulkBusy}
                        onClick={() => runBulkTitleAction('reannounce')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Megaphone className="w-3.5 h-3.5" />
                        Re-announce Selected
                      </button>
                      <button
                        type="button"
                        disabled={bulkBusy}
                        onClick={() => setConfirmBulkDelete(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-200 bg-rose-500/15 hover:bg-rose-600 hover:text-white border border-rose-500/30 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Delete Selected
                      </button>
                    </div>
                  </div>
                )}

                <div className="glass-panel rounded-2xl overflow-hidden">
                  {/* Filter, Sort & View Mode Toolbar */}
                  <div className="px-5 py-4 border-b border-white/[0.08] flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {filteredTitles.length > 0 && (
                        <input
                          type="checkbox"
                          checked={
                            filteredTitles.length > 0 &&
                            filteredTitles.every(t => selectedTitleKeys.has(t.key))
                          }
                          onChange={toggleSelectAllVisible}
                          aria-label="Select all visible titles"
                          title="Select all visible titles"
                          className="w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500 cursor-pointer mr-1"
                        />
                      )}

                      <div className="flex items-center gap-1 p-1 rounded-xl bg-black/35 border border-white/[0.06]">
                        {(['all', 'movies', 'series', 'anime', 'games'] as const).map(cat => (
                          <button
                            key={cat}
                            type="button"
                            onClick={() => setCategoryFilter(cat)}
                            className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap capitalize ${
                              categoryFilter === cat
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-400 hover:text-white'
                            }`}
                          >
                            {cat === 'all' ? 'All' : cat}
                          </button>
                        ))}
                      </div>

                      <select
                        value={issueFilter}
                        onChange={e => setIssueFilter(e.target.value as IssueFilter)}
                        aria-label="Filter by status"
                        className="glass-input px-3 py-2 rounded-xl text-xs"
                      >
                        <option value="all">All Statuses</option>
                        <option value="missing_meta">Missing TMDB / Poster</option>
                        <option value="unannounced">Unannounced</option>
                        <option value="broken">Broken Storage Links</option>
                        <option value="reported">Has User Reports</option>
                      </select>

                      <select
                        value={sortMode}
                        onChange={e => setSortMode(e.target.value as SortMode)}
                        aria-label="Sort titles"
                        className="glass-input px-3 py-2 rounded-xl text-xs"
                      >
                        <option value="newest">Sort: Newest Added</option>
                        <option value="az">Sort: Title A–Z</option>
                        <option value="most_files">Sort: Most Files</option>
                        <option value="largest">Sort: Largest Size</option>
                        <option value="unannounced">Sort: Unannounced First</option>
                        <option value="issues">Sort: Issues First</option>
                      </select>
                    </div>

                    <div className="flex items-center gap-2.5">
                      <div className="relative flex-1 sm:w-64">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={e => setSearchQuery(e.target.value)}
                          placeholder="Search title, genre, TMDB ID..."
                          className="glass-input w-full pl-9 pr-3 py-2 rounded-xl text-xs"
                        />
                      </div>

                      <div className="flex items-center gap-1 p-1 rounded-xl bg-black/35 border border-white/[0.06] shrink-0">
                        <button
                          type="button"
                          onClick={() => setViewMode('table')}
                          aria-label="Compact table view"
                          className={`p-1.5 rounded-lg transition-colors ${
                            viewMode === 'table' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          <List className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setViewMode('grid')}
                          aria-label="Poster grid view"
                          className={`p-1.5 rounded-lg transition-colors ${
                            viewMode === 'grid' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          <LayoutGrid className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Table / Poster Grid / Empty / Loading */}
                  {loading && titles.length === 0 ? (
                    <div className="p-6 space-y-3">
                      <div className="h-14 rounded-xl bg-white/[0.04] animate-pulse" />
                      <div className="h-14 rounded-xl bg-white/[0.04] animate-pulse" />
                      <div className="h-14 rounded-xl bg-white/[0.04] animate-pulse" />
                    </div>
                  ) : titles.length === 0 ? (
                    <div className="px-6 py-16 text-center max-w-md mx-auto space-y-4">
                      <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300 flex items-center justify-center mx-auto">
                        <Server className="w-6 h-6" />
                      </div>
                      <div className="space-y-1.5">
                        <h2 className="font-display text-lg font-semibold text-white">
                          {oracleUrl ? 'Connected Library Is Empty' : 'Local Preview Is in Safe Standby'}
                        </h2>
                        <p className="text-sm text-slate-400 leading-relaxed">
                          {oracleUrl
                            ? 'No files are indexed in this server database yet. Forward media to your storage channel to populate the library.'
                            : 'Bot keys are not stored here, so your live Telegram bot stays untouched. Connect your Oracle server address to manage your live library.'}
                        </p>
                      </div>
                      {!oracleUrl && (
                        <button
                          type="button"
                          onClick={() => setConnectModalOpen(true)}
                          className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-xl transition-colors whitespace-nowrap"
                        >
                          <Server className="w-4 h-4" />
                          Connect Oracle Server
                        </button>
                      )}
                    </div>
                  ) : filteredTitles.length === 0 ? (
                    <div className="px-6 py-12 text-center space-y-2">
                      <p className="text-sm font-medium text-white">No titles match your filters</p>
                      <p className="text-xs text-slate-400">Clear your search or switch category tabs.</p>
                    </div>
                  ) : viewMode === 'grid' ? (
                    <div className="p-5 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                      {filteredTitles.map(item => {
                        const selected = selectedTitleKeys.has(item.key);
                        return (
                          <div
                            key={item.key}
                            onClick={() => setInspectedTarget({ category: item.category, title: item.title })}
                            className={`group rounded-2xl p-3 border transition-colors cursor-pointer flex flex-col justify-between gap-3 ${
                              selected
                                ? 'bg-indigo-500/12 border-indigo-400/45'
                                : 'bg-white/[0.025] border-white/[0.07] hover:bg-white/[0.05] hover:border-white/15'
                            }`}
                          >
                            <div className="space-y-2.5">
                              <div className="relative">
                                <PosterThumb src={item.poster_url} title={item.title} category={item.category} variant="card" />
                                <input
                                  type="checkbox"
                                  checked={selected}
                                  onClick={e => e.stopPropagation()}
                                  onChange={() => toggleTitleKey(item.key)}
                                  aria-label={`Select ${item.title}`}
                                  className="absolute top-2.5 left-2.5 w-4 h-4 rounded border-white/30 bg-slate-950/90 accent-indigo-500 cursor-pointer"
                                />
                              </div>

                              <div className="space-y-1 min-w-0">
                                <p className="text-sm font-semibold text-white truncate">{item.title}</p>
                                <p className="text-xs text-slate-400 font-mono tabular-nums truncate">
                                  {[
                                    item.year || 'N/A',
                                    item.category.charAt(0).toUpperCase() + item.category.slice(1),
                                    `${item.fileCount}f`,
                                    formatBytes(item.totalSize),
                                  ].join(' · ')}
                                </p>
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className={item.hasAnnouncement ? 'text-emerald-400 font-medium' : 'text-slate-500'}>
                                {item.hasAnnouncement ? 'Announced' : 'Unannounced'}
                              </span>
                              {item.brokenFileCount > 0 ? (
                                <span className="text-rose-400 font-mono">{item.brokenFileCount} broken</span>
                              ) : !item.tmdb_id ? (
                                <span className="text-amber-300">No TMDB</span>
                              ) : (
                                <span className="text-slate-400 font-mono truncate">
                                  {item.qualities[0] || 'Standard'}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.06]">
                      {filteredTitles.map(item => {
                        const selected = selectedTitleKeys.has(item.key);
                        const audioSummary = item.audioTracks.map(a => formatAudioShort(a)).filter(Boolean).join(' / ');
                        const metaLine = [
                          item.year || 'No Year',
                          item.category.charAt(0).toUpperCase() + item.category.slice(1),
                          item.seasons.length > 0 ? `${item.seasons.length} Season${item.seasons.length === 1 ? '' : 's'}` : null,
                          item.qualities.length > 0 ? item.qualities.join(' / ') : 'Standard',
                          audioSummary || null,
                          `${item.fileCount} file${item.fileCount === 1 ? '' : 's'}`,
                          formatBytes(item.totalSize),
                        ]
                          .filter(Boolean)
                          .join(' · ');

                        return (
                          <div
                            key={item.key}
                            onClick={() => setInspectedTarget({ category: item.category, title: item.title })}
                            className={`px-5 py-3.5 flex items-center justify-between gap-4 cursor-pointer transition-colors ${
                              selected ? 'bg-indigo-500/[0.08]' : 'hover:bg-white/[0.03]'
                            }`}
                          >
                            <div className="flex items-center gap-3.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={selected}
                                onClick={e => e.stopPropagation()}
                                onChange={() => toggleTitleKey(item.key)}
                                aria-label={`Select ${item.title}`}
                                className="w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500 cursor-pointer shrink-0"
                              />
                              <PosterThumb src={item.poster_url} title={item.title} category={item.category} />
                              <div className="min-w-0 space-y-1">
                                <div className="flex items-center gap-2.5">
                                  <span className="text-sm font-medium text-white truncate">{item.title}</span>
                                  {!item.tmdb_id && <span className="text-xs text-amber-300 shrink-0">Missing TMDB</span>}
                                  {item.brokenFileCount > 0 && (
                                    <span className="text-xs text-rose-400 shrink-0">{item.brokenFileCount} broken</span>
                                  )}
                                  {item.reportCount > 0 && (
                                    <span className="text-xs text-rose-300 shrink-0">{item.reportCount} reports</span>
                                  )}
                                </div>
                                <p className="text-xs text-slate-400 truncate font-mono tabular-nums">{metaLine}</p>
                              </div>
                            </div>

                            <div className="flex items-center gap-4 shrink-0">
                              <span
                                className={`hidden sm:inline text-xs font-medium ${
                                  item.hasAnnouncement ? 'text-emerald-400' : 'text-slate-500'
                                }`}
                              >
                                {item.hasAnnouncement ? 'Announced' : 'Unannounced'}
                              </span>
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  setInspectedTarget({ category: item.category, title: item.title });
                                }}
                                className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-indigo-600 hover:text-white border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                              >
                                Manage
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>
            )}

            {activeTab === 'health' && (
              <HealthGapsView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onInspectTitle={(category, title) => setInspectedTarget({ category, title })}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'reports' && (
              <ReportsAnnouncementsView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onInspectTitle={(category, title) => setInspectedTarget({ category, title })}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'rename' && (
              <RenameStagingView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'queues' && (
              <DeliveriesRequestsView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onInspectTitle={(category, title) => setInspectedTarget({ category, title })}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'users' && (
              <UsersBroadcastView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'maintenance' && (
              <MaintenanceView runtime={runtime} onChanged={handleRefreshAll} onToast={pushToast} />
            )}
          </main>
        </div>
      </div>

      {/* Modals & Slide-Over Inspector */}
      <OracleConnectModal
        open={connectModalOpen}
        currentUrl={oracleUrl}
        onClose={() => setConnectModalOpen(false)}
        onConnected={handleOracleChanged}
      />

      <TitleInspectorDrawer
        target={inspectedTarget}
        botOnline={Boolean(runtime?.botOnline)}
        onClose={() => setInspectedTarget(null)}
        onChanged={handleRefreshAll}
        onToast={pushToast}
      />

      <ConfirmModal
        open={confirmBulkDelete}
        title={`Delete ${selectedTitleKeys.size} selected title(s)?`}
        description="Removes all indexed files, favorites, and announcement tracking for these titles."
        confirmLabel={`Delete ${selectedTitleKeys.size} Title(s)`}
        checkboxLabel={runtime?.botOnline ? 'Also delete announcement posts from Telegram channels' : undefined}
        defaultChecked={Boolean(runtime?.botOnline)}
        danger
        busy={bulkBusy}
        onCancel={() => setConfirmBulkDelete(false)}
        onConfirm={checked => runBulkTitleAction('delete', checked)}
      />

      <ToastBar toasts={toasts} onDismiss={id => setToasts(prev => prev.filter(t => t.id !== id))} />
    </div>
  );
}
