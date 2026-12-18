import React, { useEffect, useState } from 'react';
import { Users, Send, ShieldBan, ShieldCheck, Search, Megaphone } from 'lucide-react';
import { AdminUserRow } from '../types/admin';
import { apiRequest } from '../services/adminApiClient';
import { ConfirmModal } from './ConfirmModal';

interface UsersBroadcastViewProps {
  botOnline: boolean;
  refreshToken: number;
  onChanged: () => void;
  onToast: (type: 'success' | 'error' | 'info', message: string) => void;
}

export function UsersBroadcastView({
  botOnline,
  refreshToken,
  onChanged,
  onToast,
}: UsersBroadcastViewProps) {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [bannedCount, setBannedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'banned'>('all');
  const [togglingUserId, setTogglingUserId] = useState<number | null>(null);

  const [broadcastMessage, setBroadcastMessage] = useState('');
  const [confirmBroadcast, setConfirmBroadcast] = useState(false);
  const [sendingBroadcast, setSendingBroadcast] = useState(false);

  const loadUsers = async () => {
    setLoading(true);
    try {
      const data = await apiRequest('/api/admin/users');
      setUsers(Array.isArray(data.users) ? data.users : []);
      setBannedCount(Number(data.bannedCount || 0));
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to load user directory');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, [refreshToken]);

  const handleToggleBan = async (user: AdminUserRow) => {
    const nextBan = !Boolean(user.is_banned);
    setTogglingUserId(user.id);
    try {
      await apiRequest(`/api/admin/users/${user.id}/ban`, {
        method: 'POST',
        body: { banned: nextBan },
      });
      setUsers(prev => prev.map(u => (u.id === user.id ? { ...u, is_banned: nextBan ? 1 : 0 } : u)));
      setBannedCount(prev => (nextBan ? prev + 1 : Math.max(0, prev - 1)));
      onToast('success', nextBan ? `Banned user ${user.id}.` : `Unbanned user ${user.id}.`);
      onChanged();
    } catch (err: any) {
      onToast('error', err?.message || 'Failed to update user ban state');
    } finally {
      setTogglingUserId(null);
    }
  };

  const handleSendBroadcast = async () => {
    if (!broadcastMessage.trim()) return;
    setSendingBroadcast(true);
    try {
      const res = await apiRequest('/api/admin/broadcast', {
        method: 'POST',
        body: { message: broadcastMessage.trim() },
      });
      setConfirmBroadcast(false);
      setBroadcastMessage('');
      onToast(
        'success',
        `Broadcast finished: delivered to ${res.sent || 0} of ${res.targeted || 0} active users.`
      );
    } catch (err: any) {
      onToast('error', err?.message || 'Broadcast failed');
    } finally {
      setSendingBroadcast(false);
    }
  };

  const filteredUsers = users.filter(u => {
    const isBanned = Boolean(u.is_banned);
    if (statusFilter === 'active' && isBanned) return false;
    if (statusFilter === 'banned' && !isBanned) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      String(u.id).includes(q) ||
      (u.username || '').toLowerCase().includes(q) ||
      (u.first_name || '').toLowerCase().includes(q)
    );
  });

  const activeRecipientCount = Math.max(0, users.length - bannedCount);

  return (
    <div className="space-y-6">
      {/* Broadcast Composer */}
      <section className="glass-panel rounded-2xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <Megaphone className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">Broadcast to Bot Users</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Send an announcement message straight to all {activeRecipientCount} active (non-banned) bot users.
              </p>
            </div>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            {broadcastMessage.length} / 3800 chars
          </span>
        </div>

        <textarea
          rows={3}
          value={broadcastMessage}
          onChange={e => setBroadcastMessage(e.target.value)}
          maxLength={3800}
          placeholder="Write your announcement message to bot users..."
          className="glass-input w-full px-3.5 py-2.5 rounded-xl text-sm resize-y"
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-slate-400">
            Sent safely with Telegram rate-limit pacing. Banned accounts are automatically excluded.
          </p>
          <button
            type="button"
            disabled={!botOnline || !broadcastMessage.trim() || sendingBroadcast}
            onClick={() => setConfirmBroadcast(true)}
            title={!botOnline ? 'Connect to Oracle to send broadcasts' : ''}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
          >
            <Send className="w-3.5 h-3.5" />
            Send Broadcast ({activeRecipientCount})
          </button>
        </div>
      </section>

      {/* Users Directory */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Users Directory ({users.length} total · {bannedCount} banned)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Inspect user activity and restrict abusive accounts from bot access.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as 'all' | 'active' | 'banned')}
              aria-label="Filter users by status"
              className="glass-input px-3 py-1.5 rounded-lg text-xs"
            >
              <option value="all">All Users</option>
              <option value="active">Active Only</option>
              <option value="banned">Banned Only</option>
            </select>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search ID, @username, name..."
                className="glass-input pl-8 pr-3 py-1.5 rounded-lg text-xs w-56"
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
            <div className="h-12 rounded-xl bg-white/[0.04] animate-pulse" />
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Users className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm font-medium text-white">No Matching Users</p>
            <p className="text-xs text-slate-400">
              {users.length === 0
                ? 'Bot users will appear here once they start interacting with Vinehill.'
                : 'Try adjusting your search or status filter.'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {filteredUsers.map(u => {
              const banned = Boolean(u.is_banned);
              const displayName = u.first_name || 'Telegram User';
              return (
                <div
                  key={u.id}
                  className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium text-white truncate">{displayName}</span>
                      {u.username && <span className="text-xs font-mono text-indigo-300">@{u.username}</span>}
                      <span className={`text-xs font-medium ${banned ? 'text-rose-400' : 'text-emerald-400'}`}>
                        {banned ? 'Banned' : 'Active'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 font-mono tabular-nums">
                      ID {u.id} · {u.delivery_count} deliveries · {u.logged_request_count || u.request_count} requests
                      {u.joined_at ? ` · Joined ${u.joined_at}` : ''}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={togglingUserId === u.id}
                    onClick={() => handleToggleBan(u)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
                      banned
                        ? 'text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border-emerald-500/25'
                        : 'text-rose-300 bg-rose-500/10 hover:bg-rose-600 hover:text-white border-rose-500/25'
                    }`}
                  >
                    {banned ? <ShieldCheck className="w-3.5 h-3.5" /> : <ShieldBan className="w-3.5 h-3.5" />}
                    {togglingUserId === u.id ? 'Updating...' : banned ? 'Unban' : 'Ban User'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <ConfirmModal
        open={confirmBroadcast}
        title={`Send broadcast to ${activeRecipientCount} users?`}
        description="Your announcement will be queued for direct delivery in Telegram."
        confirmLabel="Send Now"
        busy={sendingBroadcast}
        onCancel={() => setConfirmBroadcast(false)}
        onConfirm={handleSendBroadcast}
      />
    </div>
  );
}
