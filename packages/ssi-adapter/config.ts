import { Auth, Config, type ConfigOptions } from '@ssi.developer/ssi-sdk';
import { maskIdentifier } from '../domain/index.js';

export interface SsiAdapterConfig {
  readonly clientId: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly otp?: string;
  readonly privateKey?: string;
  readonly accountNo?: string;
  readonly apiUrl?: string;
  readonly streamingUrl?: string;
  readonly tradingApiDomain?: string;
  readonly tradingWsDomain?: string;
}

export function loadSsiConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SsiAdapterConfig {
  return {
    clientId: (env.SSI_CLIENT_ID ?? '').trim(),
    apiKey: (env.SSI_API_KEY ?? '').trim(),
    apiSecret: (env.SSI_API_SECRET ?? '').trim(),
    otp: env.SSI_OTP?.trim() || undefined,
    privateKey: env.SSI_PRIVATE_KEY?.trim() || undefined,
    accountNo: env.SSI_ACCOUNT_NO?.trim() || undefined,
    apiUrl: env.SSI_API_URL?.trim() || undefined,
    streamingUrl: env.SSI_STREAMING_URL?.trim() || undefined,
    tradingApiDomain: env.SSI_TRADING_API_DOMAIN?.trim() || undefined,
    tradingWsDomain: env.SSI_TRADING_WS_DOMAIN?.trim() || undefined,
  };
}

export function hasSsiDataCredentials(cfg: SsiAdapterConfig): boolean {
  return Boolean(cfg.apiKey && cfg.apiSecret);
}

export function createSsiAuth(cfg: SsiAdapterConfig): Auth {
  if (!hasSsiDataCredentials(cfg)) {
    throw new Error('SSI credentials missing: set SSI_API_KEY and SSI_API_SECRET in .env');
  }
  const opts: ConfigOptions = {
    clientId: cfg.clientId || undefined,
    apiKey: cfg.apiKey,
    apiSecret: cfg.apiSecret,
    privateKey: cfg.privateKey || undefined,
    apiUrl: cfg.apiUrl || undefined,
    streamingUrl: cfg.streamingUrl || undefined,
    tradingApiDomain: cfg.tradingApiDomain || undefined,
    tradingWsDomain: cfg.tradingWsDomain || undefined,
    autoReconnect: true,
  };
  return new Auth(new Config(opts));
}

export function summarizeSsiConfigSafe(cfg: SsiAdapterConfig): Record<string, unknown> {
  return {
    clientId: maskIdentifier(cfg.clientId),
    hasApiKey: Boolean(cfg.apiKey),
    hasApiSecret: Boolean(cfg.apiSecret),
    hasOtp: Boolean(cfg.otp),
    hasPrivateKey: Boolean(cfg.privateKey),
    accountNo: maskIdentifier(cfg.accountNo),
    apiUrl: cfg.apiUrl ?? '(sdk-default)',
    streamingUrl: cfg.streamingUrl ?? '(sdk-default)',
  };
}
