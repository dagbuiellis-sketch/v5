import React, { useEffect, useState } from 'react';
import { RotateCw, Check, CheckCircle2, Trash2, MessageSquare, Search } from 'lucide-react';
import { FailedDeliveryRow, MediaCategory, UserRequestRow } from '../types/admin';
import { apiRequest } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface DeliveriesRequestsViewProps {
  botOnline: boolean;
  refreshToken: number;
  onInspectTitle: (category: MediaCategory, title: string) => void;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function DeliveriesRequestsView({
  botOnline,
  refreshToken,
  onInspectTitle,
  onChanged,
  onToast,
}: DeliveriesRequestsViewProps) {
  const [pendingFailed, setPendingFailed] = useState<FailedDeliveryRow[]>([]);
  const [recentFailed, setRecentFailed] = useState<FailedDeliveryRow[]>([]);
  const [requests, setRequests] = useState<UserRequestRow[]>([]);
  const [reqFilter, setReqFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmClearReqs, setConfirmClearReqs] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const data = await apiRequest('/api/admin/deliveries-requests');
      setPendingFailed(data.pendingFailed || []);
      setRecentFailed(data.recentFailed || []);
      setRequests(data.requests || []);
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load deliveries and requests');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [refreshToken]);

  const handleRetryOne = async (id: number) => {
    setRetryingId(id);
    try {
      const res = await apiRequest(`/api/admin/failed/${id}/retry`, { method: 'POST' });
      if (res.ok) {
        onToast('success', `Retry #${id} delivered to user.`);
      } else {
        onToast('error', `Retry #${id} failed: ${res.errorReason || 'Unavailable'}`);
      }
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Retry failed');
    } finally {
      setRetryingId(null);
    }
  };

  const handleResolveOne = async (id: number) => {
    try {
      await apiRequest(`/api/admin/failed/${id}/resolve`, { method: 'POST' });
      onToast('success', `Failure #${id} marked resolved.`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Resolve failed');
    }
  };

  const handleRetryAll = async () => {
    setBulkBusy(true);
    try {
      const res = await apiRequest('/api/admin/failed/retry-all', { method: 'POST' });
      onToast('success', `Bulk retry complete: ${res.okCount} sent, ${res.failCount} failed.`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Bulk retry failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleResolveAll = async () => {
    setBulkBusy(true);
    try {
      const res = await apiRequest('/api/admin/failed/resolve-all', { method: 'POST' });
      onToast('success', `Resolved ${res.resolved || 0} pending failure(s).`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Bulk resolve failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleDeleteRequest = async (id: number) => {
    try {
      await apiRequest(`/api/admin/requests/${id}`, { method: 'DELETE' });
      setRequests(prev => prev.filter(r => r.id !== id));
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to remove request');
    }
  };

  const handleClearRequests = async () => {
    setBulkBusy(true);
    try {
      await apiRequest('/api/admin/requests', { method: 'DELETE' });
      setRequests([]);
      setConfirmClearReqs(false);
      onToast('success', 'All user requests cleared.');
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Clear failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const filteredRequests = requests.filter(r => {
    const q = reqFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      (r.query || '').toLowerCase().includes(q) ||
      (r.username || '').toLowerCase().includes(q) ||
      (r.first_name || '').toLowerCase().includes(q)
    );
  });

  const validCat = (c: string): MediaCategory | null =>
    ['movies', 'series', 'anime', 'games'].includes(c) ? (c as MediaCategory) : null;

  return (
    <div className="space-y-6">
      {/* Failed Deliveries Queue */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Failed Deliveries ({pendingFailed.length} pending)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Push-retry failed file deliveries straight to the requesting user once fixed.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={bulkBusy || pendingFailed.length === 0}
              onClick={handleResolveAll}
              className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
            >
              Resolve All
            </button>
            <button
              type="button"
              disabled={!botOnline || bulkBusy || pendingFailed.length === 0}
              onClick={handleRetryAll}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <RotateCw className={`w-3.5 h-3.5 ${bulkBusy ? 'animate-spin' : ''}`} />
              Retry All Pending
            </button>
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : recentFailed.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">No Failed Deliveries</p>
            <p className="text-xs text-slate-400">
              All recent user download deliveries completed cleanly.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {recentFailed.map(f => {
              const userDisplay = f.username ? `@${f.username}` : f.first_name || `User ${f.user_id}`;
              const isPending = f.status === 'pending';
              const cat = validCat(f.category);

              return (
                <div
                  key={f.id}
                  className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-mono text-xs text-slate-500">#{f.id}</span>
                      <span className="font-medium text-white truncate">{f.title}</span>
                      <span className={`text-xs font-medium ${isPending ? 'text-rose-400' : 'text-emerald-400'}`}>
                        {isPending ? 'Pending' : 'Resolved'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                      <span>{userDisplay}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-rose-300/90">{f.error_reason}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {cat && (
                      <button
                        type="button"
                        onClick={() => onInspectTitle(cat, f.title)}
                        className="px-2.5 py-1.5 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                      >
                        Inspect
                      </button>
                    )}
                    {isPending && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleResolveOne(f.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                        >
                          <Check className="w-3.5 h-3.5" />
                          Resolve
                        </button>
                        <button
                          type="button"
                          disabled={!botOnline || retryingId === f.id}
                          onClick={() => handleRetryOne(f.id)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                        >
                          <RotateCw className={`w-3.5 h-3.5 ${retryingId === f.id ? 'animate-spin' : ''}`} />
                          Retry
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* User Media Requests */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              User Requests ({requests.length})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Missing titles requested by users via /request.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={reqFilter}
                onChange={e => setReqFilter(e.target.value)}
                placeholder="Filter requests..."
                className="glass-input pl-8 pr-3 py-1.5 rounded-lg text-xs w-48"
              />
            </div>
            {requests.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearReqs(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear All
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-6">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : filteredRequests.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <MessageSquare className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm font-medium text-white">No User Requests</p>
            <p className="text-xs text-slate-400">
              Requests submitted through the bot will appear here for review.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {filteredRequests.map(r => (
              <div
                key={r.id}
                className="px-6 py-3.5 flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
              >
                <div className="min-w-0 space-y-0.5">
                  <p className="text-sm font-medium text-white truncate">{r.query}</p>
                  <p className="text-xs text-slate-400">
                    {r.username ? `@${r.username}` : r.first_name || `User ${r.user_id}`}
                    <span aria-hidden="true"> · </span>
                    <span className="font-mono">{r.requested_at}</span>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleDeleteRequest(r.id)}
                  className="px-2.5 py-1.5 text-xs text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Dismiss
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmModal
        open={confirmClearReqs}
        title="Clear all user requests?"
        description="This removes every entry from the user request log."
        confirmLabel="Clear Requests"
        danger
        busy={bulkBusy}
        onCancel={() => setConfirmClearReqs(false)}
        onConfirm={handleClearRequests}
      />
    </div>
  );
}
