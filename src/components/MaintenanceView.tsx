import React, { useState } from 'react';
import { ShieldCheck, Megaphone, Sparkles, Database, RefreshCw, FlaskConical } from 'lucide-react';
import { RuntimeStatus } from '../types/admin';
import { apiRequest } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface MaintenanceViewProps {
  runtime: RuntimeStatus | null;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function MaintenanceView({ runtime, onChanged, onToast }: MaintenanceViewProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmWipe, setConfirmWipe] = useState(false);

  const botOnline = Boolean(runtime?.botOnline);

  const runAction = async (key: string, path: string, successFallback: string) => {
    setBusyKey(key);
    try {
      const res = await apiRequest(path, { method: 'POST' });
      onToast('success', res?.message || successFallback);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Action failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestTmdb = async () => {
    setBusyKey('tmdb');
    try {
      const res = await apiRequest('/api/admin/tmdb/test');
      onToast(res.success ? 'success' : 'error', res.message?.replace(/<[^>]+>/g, '') || 'TMDB check complete.');
    } catch (err: any) {
      onToast('error', err?.message || 'TMDB check failed');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Channel Membership Gate */}
        <div className="glass-panel rounded-2xl p-6 flex flex-col justify-between gap-5">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">Channel Membership Check</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Require users to join your Main Channel before delivering download files.
              </p>
              <p className="text-xs font-medium mt-2">
                Current state:{' '}
                <span className={runtime?.forceSubEnabled ? 'text-emerald-400' : 'text-amber-400'}>
                  {runtime?.forceSubEnabled ? 'Enabled' : 'Disabled'}
                </span>
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={busyKey === 'forcesub'}
            onClick={() =>
              runAction(
                'forcesub',
                '/api/admin/maintenance/toggle-forcesub',
                'Updated channel membership requirement.'
              )
            }
            className="w-full px-4 py-2.5 text-xs font-medium text-white bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
          >
            {busyKey === 'forcesub'
              ? 'Updating...'
              : runtime?.forceSubEnabled
              ? 'Turn Off Join Check'
              : 'Turn On Join Check'}
          </button>
        </div>

        {/* TMDB Verification */}
        <div className="glass-panel rounded-2xl p-6 flex flex-col justify-between gap-5">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <FlaskConical className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">Metadata & TMDB Status</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Verify live TMDB connectivity or re-parse all indexed titles to refresh posters and ratings.
              </p>
              <p className="text-xs font-medium mt-2">
                API key:{' '}
                <span className={runtime?.tmdbConfigured ? 'text-emerald-400' : 'text-amber-400'}>
                  {runtime?.tmdbConfigured ? 'Configured on server' : 'Not configured'}
                </span>
              </p>
            </div>
          </div>

          <div className="flex gap-2.5">
            <button
              type="button"
              disabled={busyKey === 'tmdb'}
              onClick={handleTestTmdb}
              className="flex-1 px-3 py-2.5 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-xl transition-colors whitespace-nowrap"
            >
              {busyKey === 'tmdb' ? 'Testing...' : 'Test TMDB'}
            </button>
            <button
              type="button"
              disabled={!runtime?.tmdbConfigured || busyKey === 'repair'}
              onClick={() =>
                runAction(
                  'repair',
                  '/api/admin/maintenance/repair-titles',
                  'Background title metadata repair started.'
                )
              }
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {busyKey === 'repair' ? 'Starting...' : 'Repair All Titles'}
            </button>
          </div>
        </div>

        {/* Announcement Sync & Mass Re-announce */}
        <div className="glass-panel rounded-2xl p-6 flex flex-col justify-between gap-5">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <Megaphone className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">Channel Announcements</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Post any unannounced library titles to their public channels, or perform a full channel reset and repost.
              </p>
            </div>
          </div>

          <div className="flex gap-2.5">
            <button
              type="button"
              disabled={!botOnline || busyKey === 'sync'}
              onClick={() =>
                runAction(
                  'sync',
                  '/api/admin/maintenance/sync-announcements',
                  'Syncing missing announcements.'
                )
              }
              className="flex-1 px-3 py-2.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
            >
              {busyKey === 'sync' ? 'Syncing...' : 'Sync Missing Posts'}
            </button>
            <button
              type="button"
              disabled={!botOnline || busyKey === 'reannounce'}
              onClick={() => setConfirmWipe(true)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Wipe & Repost All
            </button>
          </div>
        </div>

        {/* Cloud Backup */}
        <div className="glass-panel rounded-2xl p-6 flex flex-col justify-between gap-5">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <Database className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">Firestore Cloud Sync</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Push a snapshot of your Oracle SQLite library and announcements to Firestore backup storage.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={busyKey === 'backup'}
            onClick={() =>
              runAction(
                'backup',
                '/api/admin/maintenance/backup',
                'Database synced to Firestore.'
              )
            }
            className="w-full px-4 py-2.5 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
          >
            {busyKey === 'backup' ? 'Syncing...' : 'Sync Database to Firestore'}
          </button>
        </div>
      </div>

      <ConfirmModal
        open={confirmWipe}
        title="Wipe and repost all channel announcements?"
        description="This clears messages in your public channels and queues a fresh announcement for every indexed title."
        confirmLabel="Wipe & Repost All"
        danger
        busy={busyKey === 'reannounce'}
        onCancel={() => setConfirmWipe(false)}
        onConfirm={async () => {
          setConfirmWipe(false);
          await runAction('reannounce', '/api/reannounce', 'Mass re-announcement started in background.');
        }}
      />
    </div>
  );
}
