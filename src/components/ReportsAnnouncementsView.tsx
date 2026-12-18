import React, { useEffect, useState } from 'react';
import {
  Flag,
  Megaphone,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  Trash2,
  Search,
  Film,
} from 'lucide-react';
import { AdminAnnouncementRow, MediaCategory, ReportSummaryRow } from '../types/admin';
import { apiRequest } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface ReportsAnnouncementsViewProps {
  botOnline: boolean;
  refreshToken: number;
  onInspectTitle: (category: MediaCategory, title: string) => void;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function ReportsAnnouncementsView({
  botOnline,
  refreshToken,
  onInspectTitle,
  onChanged,
  onToast,
}: ReportsAnnouncementsViewProps) {
  const [reports, setReports] = useState<ReportSummaryRow[]>([]);
  const [announcements, setAnnouncements] = useState<AdminAnnouncementRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [annFilter, setAnnFilter] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmClearReports, setConfirmClearReports] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const data = await apiRequest('/api/admin/reports-announcements');
      setReports(Array.isArray(data.reports) ? data.reports : []);
      setAnnouncements(Array.isArray(data.announcements) ? data.announcements : []);
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load reports and announcements');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [refreshToken]);

  const handleDismissReport = async (title: string, category: MediaCategory) => {
    setBusyKey(`rep:${category}:${title}`);
    try {
      await apiRequest('/api/admin/reports', { method: 'DELETE', body: { title, category } });
      onToast('success', `Cleared reports for "${title}".`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to clear reports');
    } finally {
      setBusyKey(null);
    }
  };

  const handleClearAllReports = async () => {
    setBusyKey('clear-all-reports');
    try {
      await apiRequest('/api/admin/reports', { method: 'DELETE', body: { clearAll: true } });
      setConfirmClearReports(false);
      onToast('success', 'All user reports cleared.');
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to clear all reports');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRepostAnnouncement = async (title: string, category: MediaCategory) => {
    setBusyKey(`repost:${category}:${title}`);
    try {
      await apiRequest('/api/admin/announcements/repost', { method: 'POST', body: { title, category } });
      onToast('success', `Re-announcement queued for "${title}".`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Repost failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteAnnouncement = async (title: string, category: MediaCategory) => {
    setBusyKey(`delann:${category}:${title}`);
    try {
      await apiRequest('/api/admin/announcements', {
        method: 'DELETE',
        body: { title, category, deleteTelegramPost: botOnline },
      });
      onToast('success', `Removed announcement for "${title}".`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Delete announcement failed');
    } finally {
      setBusyKey(null);
    }
  };

  const filteredAnnouncements = announcements.filter(a => {
    const q = annFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      a.title.toLowerCase().includes(q) ||
      a.category.toLowerCase().includes(q) ||
      (a.channel || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* User Reports Queue */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">User Reports Queue ({reports.length})</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Titles flagged by users for broken links, wrong video, or missing audio. Items with 3+ reports are hidden from trending.
            </p>
          </div>
          {reports.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClearReports(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear All
            </button>
          )}
        </div>

        {loading ? (
          <div className="p-6">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : reports.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">No Open User Reports</p>
            <p className="text-xs text-slate-400">No library titles are currently flagged by bot users.</p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {reports.map(r => (
              <div
                key={`${r.category}:${r.title}`}
                className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <Flag className="w-4 h-4 text-rose-400 shrink-0" />
                    <span className="text-sm font-medium text-white truncate">{r.title}</span>
                    <span className={`text-xs font-mono ${r.report_count >= 3 ? 'text-rose-400 font-semibold' : 'text-amber-300'}`}>
                      {r.report_count} report{r.report_count === 1 ? '' : 's'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono tabular-nums">
                    {r.category} · {r.file_count} files · Last reported {r.last_reported_at}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onInspectTitle(r.category, r.title)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-indigo-600 hover:text-white border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Inspect Title
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `rep:${r.category}:${r.title}`}
                    onClick={() => handleDismissReport(r.title, r.category)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Clear Reports
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Channel Announcements Manager */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Channel Announcements ({announcements.length})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Track public Telegram channel posts, repost updated posters, or remove stale announcements.
            </p>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={annFilter}
              onChange={e => setAnnFilter(e.target.value)}
              placeholder="Filter announcements..."
              className="glass-input pl-8 pr-3 py-1.5 rounded-lg text-xs w-56"
            />
          </div>
        </div>

        {loading ? (
          <div className="p-6">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : filteredAnnouncements.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Megaphone className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm font-medium text-white">No Tracked Announcements</p>
            <p className="text-xs text-slate-400">
              Channel announcements created by the bot will appear here.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {filteredAnnouncements.map(a => (
              <div
                key={a.id}
                className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-12 rounded-md overflow-hidden bg-slate-900 border border-white/10 shrink-0 flex items-center justify-center">
                    {a.poster_url && /^https?:\/\//i.test(a.poster_url) ? (
                      <img
                        src={a.poster_url}
                        alt={a.title}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Film className="w-4 h-4 text-slate-600" />
                    )}
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-medium text-white truncate">{a.title}</p>
                    <p className="text-xs text-slate-400 font-mono tabular-nums truncate">
                      {a.category} · {a.year || 'N/A'} · {a.file_count} files · {a.channel || 'Channel'} · Msg #{a.msg_id}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {a.channelUrl && (
                    <a
                      href={a.channelUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                    >
                      Post
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => onInspectTitle(a.category, a.title)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Inspect
                  </button>
                  <button
                    type="button"
                    disabled={!botOnline || busyKey === `repost:${a.category}:${a.title}`}
                    onClick={() => handleRepostAnnouncement(a.title, a.category)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Repost
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `delann:${a.category}:${a.title}`}
                    onClick={() => handleDeleteAnnouncement(a.title, a.category)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmModal
        open={confirmClearReports}
        title="Clear all user reports?"
        description="Removes all report counters across all titles."
        confirmLabel="Clear Reports"
        danger
        busy={busyKey === 'clear-all-reports'}
        onCancel={() => setConfirmClearReports(false)}
        onConfirm={handleClearAllReports}
      />
    </div>
  );
}
