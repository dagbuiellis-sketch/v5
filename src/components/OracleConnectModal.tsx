import React, { useState, useEffect } from 'react';
import { Server, X, CheckCircle2, AlertCircle, Unplug } from 'lucide-react';
import { testOracleConnection } from '../services/adminApiClient';

interface OracleConnectModalProps {
  open: boolean;
  currentUrl: string;
  onClose: () => void;
  onConnected: (url: string) => void;
}

export function OracleConnectModal({ open, currentUrl, onClose, onConnected }: OracleConnectModalProps) {
  const [urlInput, setUrlInput] = useState(currentUrl);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [verifiedInfo, setVerifiedInfo] = useState<string>('');

  useEffect(() => {
    if (open) {
      setUrlInput(currentUrl);
      setError('');
      setVerifiedInfo('');
    }
  }, [open, currentUrl]);

  if (!open) return null;

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = urlInput.trim().replace(/\/+$/, '');
    if (!cleaned) {
      setError('Enter your Oracle server address, or click Use Local Standby.');
      return;
    }

    setTesting(true);
    setError('');
    setVerifiedInfo('');
    try {
      const health = await testOracleConnection(cleaned);
      setVerifiedInfo(health?.bot ? 'Connected to Oracle — Telegram Bot is online.' : 'Connected to Oracle server.');
      onConnected(cleaned);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Could not connect to that server address.');
    } finally {
      setTesting(false);
    }
  };

  const handleDisconnect = () => {
    onConnected('');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm">
      <div className="glass-panel rounded-2xl max-w-lg w-full p-6 space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-400/25 text-indigo-300">
              <Server className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-lg font-semibold text-white">Connect to Oracle Server</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Manage your live Oracle library directly from this workspace.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 transition-colors"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConnect} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-2">
              Oracle Server Address
            </label>
            <input
              type="url"
              value={urlInput}
              onChange={e => setUrlInput(e.target.value)}
              placeholder="http://your-oracle-ip:3000"
              className="glass-input w-full px-3.5 py-2.5 rounded-xl text-sm font-mono placeholder:text-slate-500"
            />
            <p className="text-xs text-slate-400 mt-2 leading-relaxed">
              Push your code to GitHub first so Oracle receives the update. Your browser remembers this address locally and never stores bot keys in AI Studio.
            </p>
          </div>

          {error && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-500/10 border border-rose-500/25 text-xs text-rose-200">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {verifiedInfo && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>{verifiedInfo}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-2">
            {currentUrl ? (
              <button
                type="button"
                onClick={handleDisconnect}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Unplug className="w-3.5 h-3.5" />
                Use Local Standby
              </button>
            ) : (
              <span className="text-xs text-slate-500">Currently in Local Standby</span>
            )}

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={testing}
                className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {testing ? 'Connecting...' : 'Connect'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
