import { assertModeIsolation, maskIdentifier } from '../domain/index.js';

export const DEFAULT_ENTRADE_AUTH_URL = 'https://services.entrade.com.vn/entrade-api/v2/auth';
export const DEFAULT_ENTRADE_PAPER_BASE_URL = 'https://services.entrade.com.vn/papertrade-entrade-api';
export const DEFAULT_ENTRADE_PAPER_DEAL_RISK_URL =
  'https://services.entrade.com.vn/papertrade-dnse-derivative-deal-risk';

export interface EntradePaperConfig {
  readonly username: string;
  readonly password: string;
  readonly authUrl: string;
  readonly paperBaseUrl: string;
  readonly dealRiskBaseUrl?: string;
  readonly investorId?: number;
  readonly bankMarginPortfolioId?: number;
  readonly tradingToken?: string;
  readonly timeoutMs: number;
}

function cleanCredential(val: string | undefined): string {
  return (val ?? '').toString().trim().replace(/^['"]|['"]$/g, '');
}

export function loadEntradeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EntradePaperConfig {
  const authUrl = (env.ENTRADE_AUTH_URL ?? DEFAULT_ENTRADE_AUTH_URL).trim();
  const paperBaseUrl = (env.ENTRADE_PAPER_BASE_URL ?? DEFAULT_ENTRADE_PAPER_BASE_URL).trim().replace(/\/+$/, '');
  const dealRiskBaseUrl = (env.ENTRADE_DEAL_RISK_URL ?? DEFAULT_ENTRADE_PAPER_DEAL_RISK_URL)
    .trim()
    .replace(/\/+$/, '');

  assertModeIsolation({ mode: 'ENTRADE_PAPER', targetUrl: paperBaseUrl });

  const investorIdRaw = env.ENTRADE_INVESTOR_ID?.trim();
  const portfolioIdRaw = env.ENTRADE_BANK_MARGIN_PORTFOLIO_ID?.trim();

  return {
    username: cleanCredential(env.ENTRADE_USERNAME),
    password: cleanCredential(env.ENTRADE_PASSWORD),
    authUrl,
    paperBaseUrl,
    dealRiskBaseUrl,
    investorId: investorIdRaw ? Number(investorIdRaw) : undefined,
    bankMarginPortfolioId: portfolioIdRaw ? Number(portfolioIdRaw) : undefined,
    tradingToken: cleanCredential(env.ENTRADE_TRADING_TOKEN) || undefined,
    timeoutMs: Number(env.ENTRADE_TIMEOUT_MS ?? 15_000),
  };
}

export function hasEntradeCredentials(cfg: EntradePaperConfig): boolean {
  return Boolean(cfg.username && cfg.password);
}

export function summarizeEntradeConfigSafe(cfg: EntradePaperConfig): Record<string, unknown> {
  return {
    username: maskIdentifier(cfg.username),
    hasPassword: Boolean(cfg.password),
    authUrl: cfg.authUrl,
    paperBaseUrl: cfg.paperBaseUrl,
    investorId: cfg.investorId ? maskIdentifier(cfg.investorId) : '(auto-from-jwt)',
    bankMarginPortfolioId: cfg.bankMarginPortfolioId ?? '(auto-discover)',
    hasTradingToken: Boolean(cfg.tradingToken),
  };
}
