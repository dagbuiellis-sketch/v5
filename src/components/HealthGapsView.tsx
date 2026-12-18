import React, { useEffect, useState } from 'react';
import {
  Tv,
  Wrench,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ExternalLink,
  CopyCheck,
} from 'lucide-react';
import { BrokenFileRow, DuplicateGroup, GapTitle, MediaCategory } from '../types/admin';
import { apiRequest, formatAudioShort, formatBytes } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface HealthGapsViewProps {
  botOnline: boolean;
  refreshToken: number;
  onInspectTitle: (category: MediaCategory, title: string) => void;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function HealthGapsView({
  botOnline,
  refreshToken,
  onInspectTitle,
  onChanged,
  onToast,
}: HealthGapsViewProps) {
  const [gaps, setGaps] = useState<GapTitle[]>([]);
  const [brokenFiles, setBrokenFiles] = useState<BrokenFileRow[]>([]);
  const [brokenTotal, setBrokenTotal] = useState(0);
  const [emptyFileCount, setEmptyFileCount] = useState(0);
  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[]>([]);
  const [redundantFileCount, setRedundantFileCount] = useState(0);
  const [wastedBytes, setWastedBytes] = useState(0);

  const [loading, setLoading] = useState(true);
  const [healingId, setHealingId] = useState<number | null>(null);
  const [batchHealing, setBatchHealing] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [purging, setPurging] = useState(false);
  const [dedupeBusy, setDedupeBusy] = useState(false);
  const [confirmDedupeAll, setConfirmDedupeAll] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [healthData, dupData] = await Promise.all([
        apiRequest('/api/admin/health-gaps'),
        apiRequest('/api/admin/duplicates'),
      ]);
      setGaps(healthData.gaps || []);
      setBrokenFiles(healthData.brokenFiles || []);
      setBrokenTotal(healthData.brokenTotal || 0);
      setEmptyFileCount(healthData.emptyFileCount || 0);
      setDuplicateGroups(dupData.groups || []);
      setRedundantFileCount(dupData.redundantFileCount || 0);
      setWastedBytes(dupData.totalWastedBytes || 0);
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load health, gaps, and duplicate data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [refreshToken]);

  const handleHealSingle = async (id: number) => {
    setHealingId(id);
    try {
      const res = await apiRequest(`/api/admin/file/${id}/heal`, { method: 'POST' });
      if (res.ok) {
        onToast('success', 'Storage link verified and repaired.');
        await loadData();
        onChanged();
      } else {
        onToast('error', 'No matching file found in the storage channel.');
      }
    } catch (err: any) {
      onToast('error', err?.message || 'Heal failed');
    } finally {
      setHealingId(null);
    }
  };

  const handleHealBatch = async () => {
    setBatchHealing(true);
    try {
      const res = await apiRequest('/api/admin/heal-all', { method: 'POST' });
      onToast('success', `Batch heal complete: ${res.healed} healed, ${res.failed} unresolved.`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Batch heal failed');
    } finally {
      setBatchHealing(false);
    }
  };

  const handlePurgeEmpty = async () => {
    setPurging(true);
    try {
      const res = await apiRequest('/api/admin/purge-empty', { method: 'POST' });
      onToast('success', `Removed ${res.removed || 0} empty file row(s).`);
      setConfirmPurge(false);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Purge failed');
    } finally {
      setPurging(false);
    }
  };

  const handleRemoveDuplicateIds = async (ids: number[], deleteStorage = false) => {
    if (ids.length === 0) return;
    setDedupeBusy(true);
    try {
      const res = await apiRequest('/api/admin/duplicates/dedupe', {
        method: 'POST',
        body: { ids, mode: 'selected', deleteStorage },
      });
      onToast('success', `Removed ${res.removed || 0} duplicate file copy(s).`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to remove duplicates');
    } finally {
      setDedupeBusy(false);
    }
  };

  const handleDedupeAllRecommended = async (deleteStorage: boolean) => {
    setDedupeBusy(true);
    try {
      const res = await apiRequest('/api/admin/duplicates/dedupe', {
        method: 'POST',
        body: { mode: 'all_recommended', deleteStorage },
      });
      setConfirmDedupeAll(false);
      onToast('success', `Cleaned ${res.removed || 0} redundant duplicate file(s).`);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Bulk deduplication failed');
    } finally {
      setDedupeBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Duplicate File Finder */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Duplicate File Finder ({duplicateGroups.length} groups · {redundantFileCount} extra copies)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Identical title, episode, quality, audio, and part entries — keeping the healthiest Bot ID &amp; storage link.
              {wastedBytes > 0 && ` Reclaimable: ${formatBytes(wastedBytes)}.`}
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {redundantFileCount > 0 && (
              <button
                type="button"
                disabled={dedupeBusy}
                onClick={() => setConfirmDedupeAll(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
              >
                <CopyCheck className="w-3.5 h-3.5" />
                Clean All Extras ({redundantFileCount})
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : duplicateGroups.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">No Duplicate Files Detected</p>
            <p className="text-xs text-slate-400">
              Every indexed episode, quality, and audio variant is unique.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.07]">
            {duplicateGroups.map(group => {
              const epLabel =
                group.season !== null && group.episode !== null
                  ? `S${String(group.season).padStart(2, '0')}E${String(group.episode).padStart(2, '0')}`
                  : null;
              const extraIds = group.files.filter(f => !f.isRecommendedKeep).map(f => f.id);

              return (
                <div key={group.key} className="px-6 py-4 space-y-3 hover:bg-white/[0.02] transition-colors">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-white truncate">{group.title}</span>
                        <span className="text-xs font-mono text-slate-400">
                          {[
                            group.category,
                            epLabel,
                            group.quality,
                            formatAudioShort(group.audioType),
                            group.partNumber !== null ? `Part ${group.partNumber}` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </div>
                      <p className="text-xs text-slate-400 font-mono">{group.files.length} colliding copies</p>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onInspectTitle(group.category, group.title)}
                        className="px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                      >
                        Inspect Title
                      </button>
                      <button
                        type="button"
                        disabled={dedupeBusy}
                        onClick={() => handleRemoveDuplicateIds(extraIds, false)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-rose-200 bg-rose-500/15 hover:bg-rose-600 hover:text-white border border-rose-500/30 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Keep Best, Drop {extraIds.length}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 pl-2 border-l border-white/[0.08]">
                    {group.files.map(f => (
                      <div
                        key={f.id}
                        className={`px-3 py-2 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-xs ${
                          f.isRecommendedKeep
                            ? 'bg-emerald-500/[0.06] border-emerald-500/25'
                            : 'bg-white/[0.02] border-white/[0.06]'
                        }`}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-slate-200 truncate">
                              {f.file_name || `Row #${f.id}`}
                            </span>
                            <span
                              className={`font-medium whitespace-nowrap ${
                                f.isRecommendedKeep ? 'text-emerald-400' : 'text-amber-300'
                              }`}
                            >
                              {f.isRecommendedKeep ? 'Recommended Keep' : 'Redundant Copy'}
                            </span>
                          </div>
                          <p className="text-slate-400 font-mono tabular-nums">
                            #{f.id} · {formatBytes(f.file_size)} · {f.hasValidBotId ? 'Bot ID OK' : 'No Bot ID'} ·{' '}
                            {f.hasChannelCoords ? `Msg #${f.message_id}` : 'No Storage Msg'}
                          </p>
                        </div>

                        {!f.isRecommendedKeep && (
                          <button
                            type="button"
                            disabled={dedupeBusy}
                            onClick={() => handleRemoveDuplicateIds([f.id], false)}
                            className="px-2.5 py-1 text-xs font-medium text-rose-300 hover:text-white bg-rose-500/10 hover:bg-rose-600 border border-rose-500/20 rounded-md transition-colors whitespace-nowrap"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Missing Episode Gaps */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">Missing Episode Gaps</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Detects skipped episode numbers across all indexed Series and Anime seasons.
            </p>
          </div>
          <button
            type="button"
            onClick={loadData}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Rescan
          </button>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : gaps.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">No Episode Gaps Detected</p>
            <p className="text-xs text-slate-400">
              All indexed series and anime seasons currently have continuous episode numbering.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {gaps.map(g => (
              <div
                key={`${g.category}:${g.title}`}
                className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <Tv className="w-4 h-4 text-indigo-400 shrink-0" />
                    <span className="text-sm font-medium text-white truncate">{g.title}</span>
                    <span className="text-xs text-slate-400 font-mono">
                      {g.category} · {g.year || 'N/A'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-amber-300 font-mono">
                    {(g.seasonsWithGaps || []).map(s => {
                      const missingEps = s.missing || s.missingEpisodes || [];
                      return (
                        <span key={s.season}>
                          Season {s.season}: missing {missingEps.map(e => `E${String(e).padStart(2, '0')}`).join(', ')}
                          {s.haveCount !== undefined ? ` (${s.haveCount} indexed)` : ''}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onInspectTitle(g.category, g.title)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-200 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/30 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Inspect Title
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Broken / Incomplete Storage Links */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">Storage Link Health ({brokenTotal})</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Files missing a verified Bot file ID or storage channel message coordinates.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {emptyFileCount > 0 && (
              <button
                type="button"
                onClick={() => setConfirmPurge(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Purge Empty ({emptyFileCount})
              </button>
            )}
            <button
              type="button"
              disabled={!botOnline || batchHealing || brokenFiles.length === 0}
              onClick={handleHealBatch}
              title={!botOnline ? 'Connect to Oracle to run channel self-heal' : ''}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <Wrench className="w-3.5 h-3.5" />
              {batchHealing ? 'Healing Batch...' : 'Heal Next 25'}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : brokenFiles.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-medium text-white">All Storage Links Healthy</p>
            <p className="text-xs text-slate-400">Every indexed file has valid delivery coordinates.</p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {brokenFiles.map(f => (
              <div
                key={f.id}
                className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span className="text-sm font-medium text-white truncate">{f.file_name || f.title}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono tabular-nums">
                    <span>{f.title}</span>
                    <span aria-hidden="true">·</span>
                    <span>{f.quality || 'Standard'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatBytes(f.file_size)}</span>
                    <span aria-hidden="true">·</span>
                    <span className={f.hasValidBotId ? 'text-emerald-400' : 'text-rose-400'}>
                      {f.hasValidBotId ? 'Bot ID OK' : 'Missing Bot ID'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className={f.hasChannelCoords ? 'text-emerald-400' : 'text-amber-400'}>
                      {f.hasChannelCoords ? `Msg #${f.message_id}` : 'Missing Channel Msg'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onInspectTitle(f.category, f.title)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap"
                  >
                    Open Title
                  </button>
                  <button
                    type="button"
                    disabled={!botOnline || healingId === f.id}
                    onClick={() => handleHealSingle(f.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-40"
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    {healingId === f.id ? 'Healing...' : 'Verify & Heal'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmModal
        open={confirmPurge}
        title="Purge empty file records?"
        description={`Delete ${emptyFileCount} orphaned row(s) that have no Telegram file ID from the database.`}
        confirmLabel="Purge Empty Rows"
        danger
        busy={purging}
        onCancel={() => setConfirmPurge(false)}
        onConfirm={handlePurgeEmpty}
      />

      <ConfirmModal
        open={confirmDedupeAll}
        title={`Remove all ${redundantFileCount} extra duplicate copies?`}
        description="The highest-scoring copy of each file will be preserved and all redundant copies will be removed from the library."
        confirmLabel={`Clean ${redundantFileCount} Extras`}
        checkboxLabel={botOnline ? 'Also delete redundant messages from Telegram storage channels' : undefined}
        defaultChecked={false}
        danger
        busy={dedupeBusy}
        onCancel={() => setConfirmDedupeAll(false)}
        onConfirm={handleDedupeAllRecommended}
      />
    </div>
  );
}
