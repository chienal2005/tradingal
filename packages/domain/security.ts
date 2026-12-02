import type { RunMode } from './types.js';

const SENSITIVE_KEY_PATTERN =
  /secret|password|token|otp|privatekey|api_?key|authorization|trading-token|bearer/i;

/**
 * Recursively redact secrets, passwords, JWTs, API keys, and OTPs before logging or storing probes.
 */
export function redactSecrets<T>(input: T): T {
  if (input === null || input === undefined) {
    return input;
  }
  if (typeof input === 'string') {
    if (input.startsWith('Bearer ') || input.startsWith('eyJ')) {
      return '[REDACTED_TOKEN]' as unknown as T;
    }
    return input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactSecrets(item)) as unknown as T;
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out as T;
  }
  return input;
}

export function maskIdentifier(id: string | number | undefined | null): string {
  if (id === undefined || id === null) return '***';
  const s = String(id);
  if (s.length <= 4) return '***';
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

/**
 * Runtime isolation check (Test R04): prevent PAPER/REPLAY/SHADOW configs from touching live SSI credentials or real-money endpoints.
 */
export function assertModeIsolation(options: {
  mode: RunMode;
  targetUrl?: string;
  hasLivePrivateKey?: boolean;
  allowLiveTrading?: boolean;
}): void {
  const { mode, targetUrl, hasLivePrivateKey, allowLiveTrading } = options;

  if ((mode === 'PAPER' || mode === 'REPLAY' || mode === 'SHADOW') && hasLivePrivateKey) {
    throw new Error(`Mode isolation violation (R04): ${mode} config must not load live private keys`);
  }

  if (mode === 'ENTRADE_PAPER' && targetUrl) {
    const lower = targetUrl.toLowerCase();
    if (!lower.includes('papertrade-entrade-api') && !lower.includes('localhost') && !lower.includes('127.0.0.1')) {
      throw new Error(
        `Mode isolation violation: ENTRADE_PAPER must target papertrade-entrade-api (or localhost mock), got ${targetUrl}`,
      );
    }
  }

  if (mode === 'LIVE' && !allowLiveTrading) {
    throw new Error('LIVE mode is locked until explicit operator approval (ALLOW_LIVE_TRADING=true)');
  }
}
