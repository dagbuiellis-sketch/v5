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
import { OracleConnectModal } from './components/OracleConnectModal';
import { TitleInspectorDrawer } from './components/TitleInspectorDrawer';
import { HealthGapsView } from './components/HealthGapsView';
import { DeliveriesRequestsView } from './components/DeliveriesRequestsView';
import { MaintenanceView } from './components/MaintenanceView';

type TabKey = 'library' | 'health' | 'queues' | 'maintenance';
type IssueFilter = 'all' | 'missing_meta' | 'unannounced' | 'broken';

function PosterThumb({ src, title, category }: { src?: string | null; title: string; category: MediaCategory }) {
  const [failed, setFailed] = useState(false);
  const Icon = category === 'series' ? Tv : category === 'games' ? Gamepad2 : category === 'anime' ? Sparkles : Film;
  const safeSrc = src && /^https?:\/\//i.test(src.trim()) ? src.trim() : null;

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

  // Library Explorer filters
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MediaCategory>('all');
  const [issueFilter, setIssueFilter] = useState<IssueFilter>('all');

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
      setTitles(Array.isArray(data.titles) ? data.titles : []);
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
    setRefreshToken(n => n + 1);
    pushToast('info', saved ? 'Connected to Oracle server.' : 'Switched to local standby preview.');
  };

  const filteredTitles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return titles.filter(item => {
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (issueFilter === 'missing_meta' && item.tmdb_id && item.poster_url) return false;
      if (issueFilter === 'unannounced' && item.hasAnnouncement) return false;
      if (issueFilter === 'broken' && item.brokenFileCount === 0) return false;

      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.tmdb_id ? String(item.tmdb_id).includes(q) : false) ||
        (item.genres || '').toLowerCase().includes(q)
      );
    });
  }, [titles, searchQuery, categoryFilter, issueFilter]);

  const attentionCount = (stats?.brokenFileCount || 0) + (stats?.pendingFailedCount || 0) + (stats?.gapTitleCount || 0);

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
    health: 'Episode Gaps & Link Health',
    queues: 'Failed Deliveries & Requests',
    maintenance: 'Maintenance & Broadcast',
  };

  const navItems: Array<{ key: TabKey; label: string; icon: React.ReactNode; count?: number }> = [
    { key: 'library', label: 'Library', icon: <Library className="w-4 h-4" />, count: stats?.totalTitles || 0 },
    {
      key: 'health',
      label: 'Health & Gaps',
      icon: <HeartPulse className="w-4 h-4" />,
      count: (stats?.gapTitleCount || 0) + (stats?.brokenFileCount || 0),
    },
    {
      key: 'queues',
      label: 'Deliveries & Requests',
      icon: <Inbox className="w-4 h-4" />,
      count: (stats?.pendingFailedCount || 0) + (stats?.pendingRequestCount || 0),
    },
    { key: 'maintenance', label: 'Maintenance', icon: <SlidersHorizontal className="w-4 h-4" /> },
  ];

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
          <div className="space-y-8">
            <div className="px-2">
              <span className="font-display text-xl font-bold tracking-tight text-white whitespace-nowrap">
                Vinehill
              </span>
            </div>

            <nav className="space-y-1">
              {navItems.map(item => {
                const active = activeTab === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setActiveTab(item.key)}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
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
            </nav>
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
            <aside className="relative w-64 max-w-[80vw] h-full glass-panel p-5 flex flex-col justify-between">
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
                <nav className="space-y-1">
                  {navItems.map(item => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        setActiveTab(item.key);
                        setMobileNavOpen(false);
                      }}
                      className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                        activeTab === item.key
                          ? 'bg-indigo-500/20 text-white border border-indigo-400/30'
                          : 'text-slate-400 hover:text-white hover:bg-white/[0.04]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        {item.icon}
                        <span>{item.label}</span>
                      </span>
                      {item.count !== undefined && <span className="font-mono text-xs tabular-nums">{item.count}</span>}
                    </button>
                  ))}
                </nav>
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
                  <span className="text-slate-600 hidden md:inline" aria-hidden="true">·</span>
                  <span className="text-xs text-slate-400 hidden md:inline truncate font-mono">{connectionLabel}</span>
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
                <p className="text-xs text-slate-400">Active channel records</p>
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
                  {stats?.brokenFileCount ?? 0} links · {stats?.gapTitleCount ?? 0} gaps · {stats?.pendingFailedCount ?? 0} failed
                </p>
              </div>
            </section>

            {/* Active Workspace Tab */}
            {activeTab === 'library' && (
              <section className="glass-panel rounded-2xl overflow-hidden">
                {/* Filter Bar */}
                <div className="px-5 py-4 border-b border-white/[0.08] flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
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
                    </select>
                  </div>

                  <div className="relative w-full md:w-72">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      placeholder="Search title, genre, or TMDB ID..."
                      className="glass-input w-full pl-9 pr-3 py-2 rounded-xl text-xs"
                    />
                  </div>
                </div>

                {/* Table / Empty / Loading */}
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
                ) : (
                  <div className="divide-y divide-white/[0.06]">
                    {filteredTitles.map(item => {
                      const audioSummary = item.audioTracks.map(a => formatAudioShort(a)).filter(Boolean).join(' / ');
                      const metaLine = [
                        item.year || 'No Year',
                        item.category.charAt(0).toUpperCase() + item.category.slice(1),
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
                          className="px-5 py-3.5 flex items-center justify-between gap-4 hover:bg-white/[0.03] cursor-pointer transition-colors"
                        >
                          <div className="flex items-center gap-3.5 min-w-0">
                            <PosterThumb src={item.poster_url} title={item.title} category={item.category} />
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-2.5">
                                <span className="text-sm font-medium text-white truncate">{item.title}</span>
                                {!item.tmdb_id && (
                                  <span className="text-xs text-amber-300 shrink-0">Missing TMDB</span>
                                )}
                                {item.brokenFileCount > 0 && (
                                  <span className="text-xs text-rose-400 shrink-0">
                                    {item.brokenFileCount} broken
                                  </span>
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

            {activeTab === 'queues' && (
              <DeliveriesRequestsView
                botOnline={Boolean(runtime?.botOnline)}
                refreshToken={refreshToken}
                onInspectTitle={(category, title) => setInspectedTarget({ category, title })}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
            )}

            {activeTab === 'maintenance' && (
              <MaintenanceView
                runtime={runtime}
                onChanged={handleRefreshAll}
                onToast={pushToast}
              />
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

      <ToastBar
        toasts={toasts}
        onDismiss={id => setToasts(prev => prev.filter(t => t.id !== id))}
      />
    </div>
  );
}
