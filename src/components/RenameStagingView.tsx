import React, { useEffect, useState } from 'react';
import {
  Zap,
  ArrowUp,
  Trash2,
  StopCircle,
  RefreshCw,
  CheckCircle2,
  Search,
  Film,
  Check,
  AlertCircle,
} from 'lucide-react';
import { RenameJobSummary, StagingItem, TmdbCandidate } from '../types/admin';
import { apiRequest, formatBytes } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface RenameStagingViewProps {
  botOnline: boolean;
  refreshToken: number;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function RenameStagingView({
  botOnline,
  refreshToken,
  onChanged,
  onToast,
}: RenameStagingViewProps) {
  const [activeJob, setActiveJob] = useState<RenameJobSummary | null>(null);
  const [queue, setQueue] = useState<RenameJobSummary[]>([]);
  const [staging, setStaging] = useState<StagingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyJobAction, setBusyJobAction] = useState<string | null>(null);

  // Staging TMDB match workflow
  const [fixingId, setFixingId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<TmdbCandidate[]>([]);
  const [searchError, setSearchError] = useState('');
  const [approving, setApproving] = useState<number | null>(null);
  const [applyBatch, setApplyBatch] = useState(true);

  const [confirmAbortAll, setConfirmAbortAll] = useState(false);
  const [confirmClearStaging, setConfirmClearStaging] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const data = await apiRequest('/api/admin/rename-staging');
      setActiveJob(data.activeJob || null);
      setQueue(Array.isArray(data.queue) ? data.queue : []);
      setStaging(Array.isArray(data.staging) ? data.staging : []);
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load rename and staging queues');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [refreshToken]);

  const handleCancelActive = async () => {
    setBusyJobAction('cancel-active');
    try {
      await apiRequest('/api/admin/rename/cancel-active', { method: 'POST' });
      onToast('info', 'Cancellation requested for active rename job.');
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to cancel active job');
    } finally {
      setBusyJobAction(null);
    }
  };

  const handlePrioritize = async (jobId: string) => {
    setBusyJobAction(`prio:${jobId}`);
    try {
      await apiRequest('/api/admin/rename/prioritize', { method: 'POST', body: { jobId } });
      onToast('success', 'Moved job to front of queue.');
      await loadData();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to move job');
    } finally {
      setBusyJobAction(null);
    }
  };

  const handleRemoveJob = async (jobId: string) => {
    setBusyJobAction(`rem:${jobId}`);
    try {
      await apiRequest('/api/admin/rename/remove', { method: 'POST', body: { jobId } });
      onToast('success', 'Removed job from queue.');
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to remove job');
    } finally {
      setBusyJobAction(null);
    }
  };

  const handleAbortAll = async () => {
    setBusyJobAction('abort-all');
    try {
      const res = await apiRequest('/api/admin/rename/abort-all', { method: 'POST' });
      setConfirmAbortAll(false);
      onToast('info', `Cleared ${res.clearedQueue || 0} queued job(s).`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Abort failed');
    } finally {
      setBusyJobAction(null);
    }
  };

  const openStagingFix = (item: StagingItem) => {
    if (fixingId === item.id) {
      setFixingId(null);
      return;
    }
    setFixingId(item.id);
    setSearchQuery(item.parsedTitle || item.originalFileName);
    setCandidates([]);
    setSearchError('');
    setApplyBatch(true);
  };

  const handleSearchTmdb = async (item: StagingItem, e?: React.FormEvent) => {
    e?.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    setSearchError('');
    try {
      const res = await apiRequest(
        `/api/admin/tmdb/search?q=${encodeURIComponent(searchQuery.trim())}&category=${encodeURIComponent(item.category)}`
      );
      const list = Array.isArray(res?.candidates) ? res.candidates : [];
      setCandidates(list);
      if (list.length === 0) {
        setSearchError(res?.errorMessage || 'No matching TMDB/anime titles found.');
      }
    } catch (err: any) {
      setSearchError(err?.message || 'TMDB lookup failed');
    } finally {
      setSearching(false);
    }
  };

  const handleApproveStaging = async (item: StagingItem, candidate: TmdbCandidate) => {
    setApproving(candidate.tmdb_id);
    try {
      const res = await apiRequest(`/api/admin/staging/${encodeURIComponent(item.id)}/approve`, {
        method: 'POST',
        body: { candidate, applyBatch },
      });
      onToast('success', `Queued ${res.queuedCount || 1} file(s) as "${res.title}".`);
      setFixingId(null);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Approval failed');
    } finally {
      setApproving(null);
    }
  };

  const handleDiscardStaging = async (id: string) => {
    try {
      await apiRequest(`/api/admin/staging/${encodeURIComponent(id)}`, { method: 'DELETE' });
      onToast('info', 'Staged item discarded.');
      if (fixingId === id) setFixingId(null);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Discard failed');
    }
  };

  const handleClearAllStaging = async () => {
    setBusyJobAction('clear-staging');
    try {
      const res = await apiRequest('/api/admin/staging', { method: 'DELETE' });
      setConfirmClearStaging(false);
      setFixingId(null);
      onToast('info', `Discarded ${res.cleared || 0} staged file(s).`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to clear staging queue');
    } finally {
      setBusyJobAction(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Live 2GB Rename Pipeline */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Live Rename Pipeline ({(activeJob ? 1 : 0) + queue.length})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Active 2GB MTProto / Bot API transfer and queued jobs waiting for processing.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={loadData}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {(activeJob || queue.length > 0) && (
              <button
                type="button"
                onClick={() => setConfirmAbortAll(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
              >
                <StopCircle className="w-3.5 h-3.5" />
                Abort All
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : !activeJob && queue.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Zap className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm font-medium text-white">Rename Queue Idle</p>
            <p className="text-xs text-slate-400">
              No active file transfers are running right now. Forward media to your staging channels to start.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {activeJob && (
              <div className="px-6 py-4 bg-indigo-500/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-indigo-300 uppercase tracking-wider">
                      Running Now
                    </span>
                    <span className="text-sm font-medium text-white font-mono truncate">
                      {activeJob.originalFileName}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono tabular-nums">
                    {activeJob.category} · {formatBytes(activeJob.fileSize)}
                    {activeJob.customTitle ? ` · ${activeJob.customTitle}` : ''}
                    {activeJob.targetChannelId ? ` · Target ${activeJob.targetChannelId}` : ''}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={busyJobAction === 'cancel-active' || activeJob.isCancelled}
                  onClick={handleCancelActive}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-200 bg-rose-500/15 hover:bg-rose-600 hover:text-white border border-rose-500/30 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-40"
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  {activeJob.isCancelled ? 'Cancelling...' : 'Cancel Active'}
                </button>
              </div>
            )}

            {queue.map((job, idx) => (
              <div
                key={job.id || idx}
                className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-slate-500">#{idx + 1}</span>
                    <span className="text-sm font-medium text-slate-100 font-mono truncate">
                      {job.originalFileName}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono tabular-nums">
                    {job.category} · {formatBytes(job.fileSize)}
                    {job.customTitle ? ` · ${job.customTitle}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {idx > 0 && job.id && (
                    <button
                      type="button"
                      disabled={busyJobAction === `prio:${job.id}`}
                      onClick={() => handlePrioritize(job.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-indigo-600 hover:text-white border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                      Move Next
                    </button>
                  )}
                  {job.id && (
                    <button
                      type="button"
                      disabled={busyJobAction === `rem:${job.id}`}
                      onClick={() => handleRemoveJob(job.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Remove
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Pending Staging Approvals */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Staging Approvals ({staging.length})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Uploaded files held for TMDB title confirmation before entering the rename &amp; announcement pipeline.
            </p>
          </div>
          {staging.length > 1 && (
            <button
              type="button"
              onClick={() => setConfirmClearStaging(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Discard All ({staging.length})
            </button>
          )}
        </div>

        {loading ? (
          <div className="p-6">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : staging.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">No Files Waiting in Staging</p>
            <p className="text-xs text-slate-400">
              All incoming media matched automatically or have already been verified.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {staging.map(item => {
              const isOpen = fixingId === item.id;
              const siblingCount = staging.filter(
                s =>
                  s.category === item.category &&
                  s.parsedTitle.trim().toLowerCase() === item.parsedTitle.trim().toLowerCase()
              ).length;

              return (
                <div key={item.id} className="px-6 py-4 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <p className="text-sm font-medium text-white font-mono truncate">
                        {item.originalFileName}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono tabular-nums">
                        <span className="capitalize">{item.category}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatBytes(item.fileSize)}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          Detected: {item.parsedTitle || 'Unknown'}
                          {item.parsedYear ? ` (${item.parsedYear})` : ''}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="text-amber-300">{item.issue}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => openStagingFix(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap"
                      >
                        <Search className="w-3.5 h-3.5" />
                        {isOpen ? 'Close Fixer' : 'Fix & Approve'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDiscardStaging(item.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-lg transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Discard
                      </button>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="glass-surface rounded-xl p-4 space-y-3">
                      <form onSubmit={e => handleSearchTmdb(item, e)} className="flex flex-wrap items-center gap-2.5">
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={e => setSearchQuery(e.target.value)}
                          placeholder="Search TMDB or Anime title..."
                          className="glass-input flex-1 min-w-[200px] px-3 py-2 rounded-lg text-sm"
                        />
                        <button
                          type="submit"
                          disabled={searching}
                          className="px-4 py-2 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                        >
                          {searching ? 'Searching...' : 'Search TMDB'}
                        </button>
                      </form>

                      {siblingCount > 1 && (
                        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={applyBatch}
                            onChange={e => setApplyBatch(e.target.checked)}
                            className="w-4 h-4 rounded border-white/20 bg-slate-900 accent-indigo-500"
                          />
                          <span>
                            Batch-apply selected match to all {siblingCount} matching "{item.parsedTitle}" files in staging
                          </span>
                        </label>
                      )}

                      {searchError && (
                        <div className="flex items-center gap-2 text-xs text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{searchError}</span>
                        </div>
                      )}

                      {candidates.length > 0 && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {candidates.map(c => (
                            <div
                              key={`${c.media_type || 'x'}-${c.tmdb_id}`}
                              className="p-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex gap-3"
                            >
                              <div className="w-12 h-18 rounded-lg overflow-hidden bg-slate-900 border border-white/10 shrink-0 flex items-center justify-center">
                                {c.poster_url ? (
                                  <img
                                    src={c.poster_url}
                                    alt={c.title}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <Film className="w-4 h-4 text-slate-600" />
                                )}
                              </div>
                              <div className="min-w-0 flex-1 flex flex-col justify-between">
                                <div>
                                  <p className="text-sm font-medium text-white truncate">{c.title}</p>
                                  <p className="text-xs text-slate-400 font-mono">
                                    {[c.year || 'N/A', c.rating ? `${c.rating}/10` : '', c.media_type || '']
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  disabled={!botOnline || approving === c.tmdb_id}
                                  onClick={() => handleApproveStaging(item, c)}
                                  title={!botOnline ? 'Connect to Oracle to queue staged files' : ''}
                                  className="mt-2 self-start inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-md transition-colors whitespace-nowrap disabled:opacity-40"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                  {approving === c.tmdb_id ? 'Queueing...' : 'Approve & Queue'}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <ConfirmModal
        open={confirmAbortAll}
        title="Abort active transfer and clear queue?"
        description="Cancels the running rename transfer and clears all waiting jobs in the pipeline."
        confirmLabel="Abort All Jobs"
        danger
        busy={busyJobAction === 'abort-all'}
        onCancel={() => setConfirmAbortAll(false)}
        onConfirm={handleAbortAll}
      />

      <ConfirmModal
        open={confirmClearStaging}
        title={`Discard all ${staging.length} staged files?`}
        description="Clears all pending staging approval items without queueing them for upload."
        confirmLabel="Discard All"
        danger
        busy={busyJobAction === 'clear-staging'}
        onCancel={() => setConfirmClearStaging(false)}
        onConfirm={handleClearAllStaging}
      />
    </div>
  );
}
