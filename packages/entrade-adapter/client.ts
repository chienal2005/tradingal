import { assertModeIsolation, redactSecrets } from '../domain/index.js';
import type { EntradePaperConfig } from './config.js';

export type EntradeSide = 'NB' | 'NS';
export type EntradeOrderType = 'LO' | 'MTL' | 'ATO' | 'ATC' | 'MAK' | 'MOK';

export interface EntradeJwtClaims {
  readonly investorId?: number;
  readonly investorIdStr?: string;
  readonly username?: string;
  readonly fullName?: string;
  readonly roles?: readonly string[];
  readonly status?: string;
  readonly iat?: number;
  readonly exp?: number;
}

export interface EntradeOrderResponse {
  readonly id: number;
  readonly side: EntradeSide | string;
  readonly investorId: number;
  readonly investorAccountId?: number;
  readonly symbol: string;
  readonly price: number;
  readonly quantity: number;
  readonly orderType: EntradeOrderType | string;
  readonly orderStatus: string;
  readonly fillQuantity: number;
  readonly lastQuantity?: number;
  readonly lastPrice?: number;
  readonly averagePrice: number;
  readonly createdDate?: string;
  readonly modifiedDate?: string;
  readonly bankMarginPortfolioId?: number;
  readonly dealId?: number;
  readonly tradingFee?: number;
  readonly tradingTax?: number;
  readonly orderSecure?: number;
  readonly leavesQuantity?: number;
  readonly type?: string;
  readonly fillValue?: number;
}

export interface EntradeDealResponse {
  readonly id: number;
  readonly symbol: string;
  readonly side: EntradeSide | string;
  readonly status: string; // e.g. OPEN, CLOSED
  readonly quantity?: number;
  readonly openQuantity?: number;
  readonly closeQuantity?: number;
  readonly costPrice?: number;
  readonly averageCostPrice?: number;
  readonly marketPrice?: number;
  readonly unrealizedProfit?: number;
  readonly realizedProfit?: number;
  readonly investorId?: number;
  readonly bankMarginPortfolioId?: number;
  readonly createdDate?: string;
  readonly modifiedDate?: string;
}

export interface EntradeAccountBalance {
  readonly id?: number;
  readonly investorId?: number;
  readonly totalCash?: number;
  readonly availableCash?: number;
  readonly withdrawalCash?: number;
  readonly nav?: number;
  readonly orderSecure?: number;
  readonly derivativeDealSecure?: number;
  readonly totalSecure?: number;
  readonly marginCall?: number;
  readonly [key: string]: unknown;
}

export interface EntradeMarginPortfolio {
  readonly id: number;
  readonly name?: string;
  readonly marginRate?: number;
  readonly initialRate?: number;
  readonly maintenanceRate?: number;
  readonly liquidateRate?: number;
  readonly portfolio?: ReadonlyArray<{
    readonly initialRate?: number;
    readonly maintenanceRate?: number;
    readonly liquidateRate?: number;
  }>;
  readonly status?: string;
  readonly [key: string]: unknown;
}

export interface PlaceEntradeDerivativeOrderInput {
  readonly bankMarginPortfolioId?: number;
  readonly investorId?: number;
  readonly symbol: string;
  readonly price?: number;
  readonly orderType: EntradeOrderType;
  readonly side: EntradeSide;
  readonly quantity: number;
}

export interface DealPnlConfigInput {
  readonly takeProfitEnabled: boolean;
  readonly stopLossEnabled: boolean;
  readonly takeProfitStrategy?: 'PNL_RATE' | 'DELTA_PRICE';
  readonly stopLossStrategy?: 'PNL_RATE' | 'DELTA_PRICE';
  readonly takeProfitOrderType?: 'FASTEST' | 'DELTA_PRICE';
  readonly stopLossOrderType?: 'FASTEST' | 'DELTA_PRICE';
  readonly takeProfitDeltaPrice?: number;
  readonly stopLossDeltaPrice?: number;
  readonly takeProfitRate?: number;
  readonly stopLossRate?: number;
}

export class EntradeApiError extends Error {
  readonly statusCode: number;
  readonly responseBody: unknown;

  constructor(message: string, statusCode: number, responseBody?: unknown) {
    super(message);
    this.name = 'EntradeApiError';
    this.statusCode = statusCode;
    this.responseBody = redactSecrets(responseBody);
  }
}

export function decodeEntradeJwt(token: string): EntradeJwtClaims {
  const parts = token.split('.');
  if (parts.length < 2) {
    throw new Error('Invalid Entrade JWT token format');
  }
  const payloadB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = payloadB64.padEnd(payloadB64.length + ((4 - (payloadB64.length % 4)) % 4), '=');
  const json = Buffer.from(padded, 'base64').toString('utf8');
  return JSON.parse(json) as EntradeJwtClaims;
}

export class EntradePaperClient {
  private readonly cfg: EntradePaperConfig;
  private jwtToken: string | null = null;
  private jwtClaims: EntradeJwtClaims | null = null;
  private cachedPortfolioId: number | null = null;

  constructor(cfg: EntradePaperConfig) {
    assertModeIsolation({ mode: 'ENTRADE_PAPER', targetUrl: cfg.paperBaseUrl });
    this.cfg = cfg;
    if (cfg.bankMarginPortfolioId !== undefined) {
      this.cachedPortfolioId = cfg.bankMarginPortfolioId;
    }
  }

  getInvestorId(): number {
    if (this.cfg.investorId !== undefined && Number.isFinite(this.cfg.investorId)) {
      return this.cfg.investorId;
    }
    if (this.jwtClaims?.investorId !== undefined) {
      return Number(this.jwtClaims.investorId);
    }
    if (this.jwtClaims?.investorIdStr) {
      return Number(this.jwtClaims.investorIdStr);
    }
    throw new Error('Entrade investorId unavailable: login first or configure ENTRADE_INVESTOR_ID');
  }

  getJwtClaims(): EntradeJwtClaims | null {
    return this.jwtClaims;
  }

  private isTokenValid(): boolean {
    if (!this.jwtToken) return false;
    const expSec = this.jwtClaims?.exp;
    if (!expSec) return true;
    const nowSec = Math.floor(Date.now() / 1000);
    return nowSec + 60 < expSec;
  }

  async login(): Promise<{ claims: EntradeJwtClaims; investorId: number }> {
    if (!this.cfg.username || !this.cfg.password) {
      throw new Error('Entrade credentials missing: set ENTRADE_USERNAME and ENTRADE_PASSWORD in .env');
    }

    const res = await this.fetchWithTimeout(this.cfg.authUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Project99/1.2',
      },
      body: JSON.stringify({
        username: this.cfg.username,
        password: this.cfg.password,
      }),
    });

    const data = (await this.parseResponse(res)) as { token?: string; accessToken?: string };
    const token = data.token ?? data.accessToken;
    if (!token || typeof token !== 'string') {
      throw new EntradeApiError('Entrade auth response did not contain token', res.status, data);
    }

    this.jwtToken = token;
    this.jwtClaims = decodeEntradeJwt(token);
    const investorId = this.getInvestorId();
    return { claims: this.jwtClaims, investorId };
  }

  private async ensureAuth(): Promise<string> {
    if (!this.isTokenValid()) {
      await this.login();
    }
    if (!this.jwtToken) {
      throw new Error('Entrade JWT token not initialized');
    }
    return this.jwtToken;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    retryOnAuth: boolean = true,
  ): Promise<T> {
    assertModeIsolation({ mode: 'ENTRADE_PAPER', targetUrl: this.cfg.paperBaseUrl });
    const token = await this.ensureAuth();
    const url = `${this.cfg.paperBaseUrl}${path.startsWith('/') ? path : `/${path}`}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Project99/1.2',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.cfg.tradingToken) {
      headers['Trading-Token'] = this.cfg.tradingToken;
    }

    const res = await this.fetchWithTimeout(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 && retryOnAuth) {
      this.jwtToken = null;
      await this.login();
      return this.request<T>(method, path, body, false);
    }

    // Retry GET only on transient 429/5xx; never blindly retry POST/DELETE order mutations.
    if (method === 'GET' && (res.status === 429 || res.status >= 500) && retryOnAuth) {
      await new Promise((r) => setTimeout(r, 350));
      return this.request<T>(method, path, body, false);
    }

    return (await this.parseResponse(res)) as T;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseResponse(res: Response): Promise<unknown> {
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      throw new EntradeApiError(
        `Entrade HTTP ${res.status} ${res.statusText}`,
        res.status,
        parsed,
      );
    }
    return parsed;
  }

  async getAccountBalance(investorId: number = this.getInvestorId()): Promise<EntradeAccountBalance> {
    try {
      const acct = await this.request<EntradeAccountBalance>(
        'GET',
        `/investors/${investorId}/investor_account`,
      );
      if (acct && typeof acct === 'object' && ('totalCash' in acct || 'id' in acct)) {
        const totalCash = Number(acct.totalCash ?? 0);
        const orderSecure = Math.max(0, Number(acct.orderSecure ?? 0)) + Math.max(0, Number(acct.derivativeOrderSecure ?? 0));
        const dealSecure = Math.max(0, Number(acct.dealSecure ?? 0));
        const purchasingPower =
          acct.purchasingPower !== undefined
            ? Number(acct.purchasingPower)
            : acct.availableCash !== undefined
              ? Number(acct.availableCash)
              : Math.max(0, totalCash - orderSecure);
        return {
          ...acct,
          totalCash,
          orderSecure,
          derivativeDealSecure: Number(acct.derivativeDealSecure ?? 0),
          totalSecure: orderSecure + dealSecure,
          availableCash: purchasingPower,
        };
      }
    } catch (err) {
      if (!(err instanceof EntradeApiError) || (err.statusCode !== 404 && err.statusCode !== 400)) {
        throw err;
      }
    }
    return this.request<EntradeAccountBalance>('GET', `/account_balances/${investorId}`);
  }

  async getDerivativeMarginPortfolios(
    investorId: number = this.getInvestorId(),
  ): Promise<EntradeMarginPortfolio[]> {
    const res = await this.request<unknown>(
      'GET',
      `/investors/${investorId}/derivative_margin_portfolios`,
    );
    if (Array.isArray(res)) return res as EntradeMarginPortfolio[];
    if (res && typeof res === 'object' && Array.isArray((res as { data?: unknown }).data)) {
      return (res as { data: EntradeMarginPortfolio[] }).data;
    }
    return [];
  }

  async resolveBankMarginPortfolioId(): Promise<number> {
    if (this.cachedPortfolioId !== null) return this.cachedPortfolioId;
    await this.ensureAuth();
    const portfolios = await this.getDerivativeMarginPortfolios();
    if (portfolios.length === 0) {
      throw new Error('No derivative_margin_portfolios returned for Entrade Papertrade account');
    }
    const active = portfolios.find((p) => String(p.status ?? 'ACTIVE').toUpperCase() === 'ACTIVE') ?? portfolios[0];
    this.cachedPortfolioId = active.id;
    return active.id;
  }

  async placeDerivativeOrder(
    input: PlaceEntradeDerivativeOrderInput,
  ): Promise<EntradeOrderResponse> {
    await this.ensureAuth();
    const investorId = input.investorId ?? this.getInvestorId();
    const bankMarginPortfolioId =
      input.bankMarginPortfolioId ?? (await this.resolveBankMarginPortfolioId());

    if (input.orderType === 'LO' && (input.price === undefined || !Number.isFinite(input.price) || input.price <= 0)) {
      throw new Error('Entrade LO derivative order requires a positive limit price');
    }

    // Always send a numeric `price` field: Entrade Papertrade validates `price` as Double even on MTL/ATO/ATC.
    const priceValue = input.price !== undefined && Number.isFinite(input.price) && input.price >= 0 ? input.price : 0;

    return this.request<EntradeOrderResponse>('POST', '/derivative/orders', {
      bankMarginPortfolioId,
      investorId,
      symbol: input.symbol,
      price: priceValue,
      orderType: input.orderType,
      side: input.side,
      quantity: input.quantity,
    });
  }

  async getDerivativeOrders(start: number = 0, end: number = 50): Promise<EntradeOrderResponse[]> {
    await this.ensureAuth();
    const investorId = this.getInvestorId();
    const res = await this.request<unknown>(
      'GET',
      `/derivative/orders?_start=${start}&_end=${end}&investorId=${investorId}`,
    );
    if (Array.isArray(res)) return res as EntradeOrderResponse[];
    if (res && typeof res === 'object' && Array.isArray((res as { data?: unknown }).data)) {
      return (res as { data: EntradeOrderResponse[] }).data;
    }
    return [];
  }

  async getDerivativeOrderById(orderId: number | string): Promise<EntradeOrderResponse> {
    return this.request<EntradeOrderResponse>('GET', `/derivative/orders/${orderId}`);
  }

  async cancelDerivativeOrder(orderId: number | string): Promise<EntradeOrderResponse> {
    return this.request<EntradeOrderResponse>('DELETE', `/derivative/orders/${orderId}`);
  }

  async getDerivativeDeals(start: number = 0, end: number = 50): Promise<EntradeDealResponse[]> {
    await this.ensureAuth();
    const investorId = this.getInvestorId();
    const res = await this.request<unknown>(
      'GET',
      `/derivative/deals?_start=${start}&_end=${end}&investorId=${investorId}`,
    );
    if (Array.isArray(res)) return res as EntradeDealResponse[];
    if (res && typeof res === 'object' && Array.isArray((res as { data?: unknown }).data)) {
      return (res as { data: EntradeDealResponse[] }).data;
    }
    return [];
  }

  async closeDerivativeDeal(
    dealId: number | string,
    orderType: EntradeOrderType = 'LO',
  ): Promise<unknown> {
    return this.request<unknown>('POST', `/derivative/deals/${dealId}/_close_deal`, {
      orderType,
      triggeredBy: 'close-deal',
    });
  }

  async setDealPnlConfig(
    dealId: number | string,
    pnlConfig: DealPnlConfigInput,
  ): Promise<unknown> {
    const dealRiskBase = this.cfg.dealRiskBaseUrl;
    if (!dealRiskBase) {
      throw new Error('Entrade dealRiskBaseUrl is not configured');
    }
    const lower = dealRiskBase.toLowerCase();
    if (!lower.includes('papertrade') && !lower.includes('127.0.0.1') && !lower.includes('localhost')) {
      throw new Error(`Mode isolation violation: dealRiskBaseUrl must be papertrade, got ${dealRiskBase}`);
    }
    const token = await this.ensureAuth();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Project99/1.2',
    };
    if (this.cfg.tradingToken) {
      headers['Trading-Token'] = this.cfg.tradingToken;
    }
    const res = await this.fetchWithTimeout(`${dealRiskBase}/pnl-configs/${dealId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dealId: Number(dealId), ...pnlConfig }),
    });
    return this.parseResponse(res);
  }
}
