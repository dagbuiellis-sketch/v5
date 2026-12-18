const STORAGE_KEY = 'vinehill_oracle_url';

export function getSavedOracleUrl(): string {
  try {
    return (localStorage.getItem(STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function setSavedOracleUrl(url: string): string {
  const normalized = url.trim().replace(/\/+$/, '');
  try {
    if (normalized) {
      localStorage.setItem(STORAGE_KEY, normalized);
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
  return normalized;
}

export function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatAudioShort(audio?: string | null): string {
  switch ((audio || '').toUpperCase()) {
    case 'MULTI': return 'Multi Audio';
    case 'DUAL': return 'Dual Audio';
    case 'DUB': return 'Dubbed';
    case 'SUB': return 'Subbed';
    default: return '';
  }
}

async function relayToOracle<T>(targetUrl: string, method: string, path: string, body?: any): Promise<T> {
  const res = await fetch('/api/oracle-relay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetUrl, method, path, body }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export async function apiRequest<T = any>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: any; overrideTargetUrl?: string | null } = {}
): Promise<T> {
  const method = options.method || 'GET';
  const targetUrl = options.overrideTargetUrl !== undefined ? (options.overrideTargetUrl || '').trim().replace(/\/+$/, '') : getSavedOracleUrl();

  // 1. Local / Same-origin mode (when on Oracle itself or in AI Studio local standby)
  if (!targetUrl) {
    const res = await fetch(path, {
      method,
      headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (${res.status})`);
    }
    return data as T;
  }

  // 2. Remote Oracle mode:
  // If AI Studio is served over HTTPS and Oracle URL is HTTP, use backend relay automatically
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  if (isHttpsPage && targetUrl.startsWith('http://')) {
    return relayToOracle<T>(targetUrl, method, path, options.body);
  }

  // If Oracle URL is HTTPS, try direct browser connection first, falling back to relay if CORS blocks
  try {
    const res = await fetch(`${targetUrl}${path}`, {
      method,
      headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Oracle error (${res.status})`);
    }
    return data as T;
  } catch (err: any) {
    if (err instanceof TypeError) {
      return relayToOracle<T>(targetUrl, method, path, options.body);
    }
    throw err;
  }
}

export async function testOracleConnection(rawUrl: string) {
  const cleaned = rawUrl.trim().replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('Please enter your Oracle server address.');
  }
  return apiRequest('/api/health', { overrideTargetUrl: cleaned });
}
