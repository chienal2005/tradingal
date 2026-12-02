import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  FakeClock,
  priceToTicks,
  type EventEnvelope,
  type MarketSource,
} from '../packages/domain/index.js';
import { EntradePaperBroker, EntradePaperClient } from '../packages/entrade-adapter/index.js';
import { TelegramNotifier } from '../packages/observability/index.js';
import { AutonomousPsRunner } from '../apps/trading-runner.js';

function makeFakeJwt(): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const p = Buffer.from(
    JSON.stringify({ investorId: 1000072805, status: 'ACTIVE', exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url');
  return `${h}.${p}.sig`;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const txt = Buffer.concat(chunks).toString('utf8');
  return txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
}

describe('AutonomousPsRunner + PureCodePsStrategy + Entrade Demo + Telegram E2E', () => {
  it('opens LONG on pure-code confluence, attaches SL, ratchets ProfitLockGuard, closes via _close_deal, and logs all statuses to Telegram', async () => {
    const jwt = makeFakeJwt();
    const sentTelegramMessages: string[] = [];
    const origFetch = globalThis.fetch;

    const orders: Array<Record<string, unknown>> = [];
    let dealOpen = false;

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/';
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url === '/entrade-api/v2/auth') {
        res.end(JSON.stringify({ token: jwt }));
        return;
      }
      if (req.method === 'GET' && url === '/papertrade-entrade-api/investors/1000072805/investor_account') {
        res.end(
          JSON.stringify({
            id: 1000076317,
            investorId: 1000072805,
            totalCash: 1_000_000_000,
            purchasingPower: 1_000_000_000,
            orderSecure: 0,
            derivativeOrderSecure: 0,
            dealSecure: 0,
            derivativeDealSecure: -500_000,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url === '/papertrade-entrade-api/investors/1000072805/derivative_margin_portfolios') {
        res.end(JSON.stringify({ data: [{ id: 34, status: 'ACTIVE' }] }));
        return;
      }
      if (req.method === 'POST' && url === '/papertrade-entrade-api/derivative/orders') {
        const body = await readBody(req);
        dealOpen = true;
        const o = {
          id: 9001,
          ...body,
          orderStatus: 'Filled',
          fillQuantity: body.quantity,
          averagePrice: 1748.6,
          dealId: 7701,
        };
        orders.push(o);
        res.end(JSON.stringify(o));
        return;
      }
      if (req.method === 'GET' && url === '/papertrade-entrade-api/derivative/orders/9001') {
        res.end(JSON.stringify(orders[0]));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/papertrade-entrade-api/derivative/orders')) {
        res.end(JSON.stringify(orders));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/papertrade-entrade-api/derivative/deals')) {
        res.end(
          JSON.stringify(
            dealOpen
              ? [{ id: 7701, symbol: '41I1GC000', side: 'NB', status: 'OPEN', openQuantity: 1, averageCostPrice: 1752.0 }]
              : [],
          ),
        );
        return;
      }
      if (req.method === 'POST' && url === '/papertrade-dnse-derivative-deal-risk/pnl-configs/7701') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && url === '/papertrade-entrade-api/derivative/deals/7701/_close_deal') {
        dealOpen = false;
        res.end(JSON.stringify({ id: 7701, status: 'CLOSED' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `Unhandled ${req.method} ${url}` }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Intercept Telegram HTTP calls & pslistmap
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('api.telegram.org/bot')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as { text?: string }) : {};
        sentTelegramMessages.push(body.text ?? '');
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentTelegramMessages.length } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('pslistmap')) {
        return new Response(JSON.stringify([{ SYMBOL: '41I1GC000', CHART_CODE: 'VN30F1M', MATURE_DATE: '17/12/2026' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const startMs = Date.parse('2026-12-02T09:15:00+07:00');
      const clock = new FakeClock(startMs);
      const client = new EntradePaperClient({
        username: 'pdchien97@gmail.com',
        password: 'test-password',
        authUrl: `${base}/entrade-api/v2/auth`,
        paperBaseUrl: `${base}/papertrade-entrade-api`,
        dealRiskBaseUrl: `${base}/papertrade-dnse-derivative-deal-risk`,
        timeoutMs: 5000,
      });
      const broker = new EntradePaperBroker({
        config: {
          username: 'pdchien97@gmail.com',
          password: 'test-password',
          authUrl: `${base}/entrade-api/v2/auth`,
          paperBaseUrl: `${base}/papertrade-entrade-api`,
          dealRiskBaseUrl: `${base}/papertrade-dnse-derivative-deal-risk`,
          timeoutMs: 5000,
        },
        client,
        clock,
      });
      const telegram = new TelegramNotifier({ botToken: 'fake-bot-token', demoChatId: '-5509642518' });
      const dummySource: MarketSource = {
        name: 'TEST_FEED',
        async start() {},
        async stop() {},
      };

      const runner = new AutonomousPsRunner({
        broker,
        telegram,
        marketSource: dummySource,
        clock,
        symbol: '41I1GC000',
      });

      await runner.start();
      assert.ok(sentTelegramMessages.some((m) => m.includes('KHỞI ĐỘNG THÀNH CÔNG')));

      // Feed 36 1m bars (with intra-bar movement) so EMA9 > EMA20 > EMA26, RSI14 in [52, 75], MACD > 0, and TREND_UP
      let px = 1740.0;
      let seq = 1;
      for (let i = 0; i < 36; i++) {
        const tsOpen = startMs + i * 60_000 + 5_000;
        const tsClose = startMs + i * 60_000 + 45_000;
        const openPx = px;
        if (i > 0) {
          px = i === 34 ? px + 2.2 : i % 2 === 0 ? px - 0.5 : px + 0.8;
        }
        const closePx = Number(px.toFixed(1));
        for (const [ts, p, q] of [
          [tsOpen, Number(openPx.toFixed(1)), 5],
          [tsClose, closePx, i === 34 ? 30 : 5],
        ] as const) {
          clock.setMs(ts);
          await runner.processEvent({
            schemaVersion: '1.0',
            eventId: `bar-tick-${seq}`,
            correlationId: 'e2e',
            source: 'FIXTURE',
            symbol: '41I1GC000',
            exchangeTs: ts,
            receivedTs: ts,
            processTs: ts,
            sequence: seq++,
            quality: ['VALID'],
            payload: {
              kind: 'TRADE',
              priceTicks: priceToTicks(p),
              qty: q,
              aggressor: 'BUY',
              aggressorInferred: false,
            },
          });
        }
      }

      // Entry should now be OPEN on Entrade Demo!
      const statusAfterOpen = runner.getStatus();
      assert.ok(
        statusAfterOpen.openPosition,
        `Expected openPosition, got status=${JSON.stringify(statusAfterOpen)} msgs=${JSON.stringify(sentTelegramMessages)}`,
      );
      assert.equal(statusAfterOpen.openPosition.side, 'LONG');
      assert.equal(statusAfterOpen.openPosition.apiOpenSuccess, true);
      assert.ok(sentTelegramMessages.some((m) => m.includes('MỞ VỊ THẾ LONG') && m.includes('THÀNH CÔNG')));

      // Move up +1.2pt from 1748.6 -> 1749.8 => ProfitLockGuard ratchets SL to +0.6pt (1749.2)
      const upTs = startMs + 36 * 60_000 + 5_000;
      clock.setMs(upTs);
      await runner.processEvent({
        schemaVersion: '1.0',
        eventId: 'up-tick-1',
        correlationId: 'e2e',
        source: 'FIXTURE',
        symbol: '41I1GC000',
        exchangeTs: upTs,
        receivedTs: upTs,
        processTs: upTs,
        sequence: 100,
        quality: ['VALID'],
        payload: { kind: 'TRADE', priceTicks: priceToTicks(1749.8), qty: 2, aggressor: 'BUY', aggressorInferred: false },
      });
      assert.ok(sentTelegramMessages.some((m) => m.includes('PROFIT LOCK GUARD')));

      // Pull back to 1749.1 -> hits locked SL 1749.2 -> closes via _close_deal & sends Telegram Close message!
      const stopTs = upTs + 5_000;
      clock.setMs(stopTs);
      await runner.processEvent({
        schemaVersion: '1.0',
        eventId: 'stop-tick-1',
        correlationId: 'e2e',
        source: 'FIXTURE',
        symbol: '41I1GC000',
        exchangeTs: stopTs,
        receivedTs: stopTs,
        processTs: stopTs,
        sequence: 101,
        quality: ['VALID'],
        payload: { kind: 'TRADE', priceTicks: priceToTicks(1749.1), qty: 2, aggressor: 'SELL', aggressorInferred: false },
      });

      assert.equal(runner.getStatus().openPosition, null);
      assert.ok(sentTelegramMessages.some((m) => m.includes('ĐÓNG VỊ THẾ') && m.includes('_close_deal')));
    } finally {
      globalThis.fetch = origFetch;
      server.close();
    }
  });
});
