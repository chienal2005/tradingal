import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  priceToTicks,
  sealApprovedOrder,
  type ApprovedOrder,
} from '../packages/domain/index.js';
import {
  decodeEntradeJwt,
  EntradePaperBroker,
  EntradePaperClient,
  mapEntradeOrderStatus,
} from '../packages/entrade-adapter/index.js';

function makeFakeJwt(payloadObj: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${header}.${payload}.fake-sig`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const txt = Buffer.concat(chunks).toString('utf8');
  return txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
}

describe('Entrade Papertrade (Demo on Entrade Product) Contract Tests', () => {
  it('decodes JWT investorId, auto-resolves margin portfolio, places, queries, reconciles, and cancels orders', async () => {
    const fakeJwt = makeFakeJwt({
      investorId: 1000000036,
      investorIdStr: '1000000036',
      username: 'demo_user',
      status: 'ACTIVE',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const ordersDb: Array<Record<string, unknown>> = [];
    let nextOrderId = 1110910;

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/';
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url === '/entrade-api/v2/auth') {
        const body = await readJsonBody(req);
        if (body.username !== 'demo_user' || body.password !== 'demo_pass') {
          res.statusCode = 401;
          res.end(JSON.stringify({ message: 'Invalid credentials' }));
          return;
        }
        res.end(JSON.stringify({ token: fakeJwt }));
        return;
      }

      if (req.headers.authorization !== `Bearer ${fakeJwt}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url === '/papertrade-entrade-api/investors/1000000036/investor_account') {
        res.end(
          JSON.stringify({
            id: 1000076317,
            investorId: 1000000036,
            totalCash: 1_000_000_000,
            orderSecure: 35_000_000,
            derivativeDealSecure: 35_000_000,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url === '/papertrade-entrade-api/investors/1000000036/derivative_margin_portfolios') {
        res.end(
          JSON.stringify({
            data: [
              {
                id: 34,
                name: 'Default Paper Margin',
                status: 'ACTIVE',
                portfolio: [{ initialRate: 0.1848, maintenanceRate: 0.1771, liquidateRate: 0.1735 }],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/papertrade-entrade-api/derivative/orders') {
        const body = await readJsonBody(req);
        const order = {
          id: nextOrderId++,
          side: body.side,
          investorId: body.investorId,
          symbol: body.symbol,
          price: body.price,
          quantity: body.quantity,
          orderType: body.orderType,
          orderStatus: body.orderType === 'MTL' ? 'Filled' : 'PendingNew',
          fillQuantity: body.orderType === 'MTL' ? body.quantity : 0,
          averagePrice: body.orderType === 'MTL' ? 1751.0 : 0,
          dealId: body.orderType === 'MTL' ? 8801 : 0,
          bankMarginPortfolioId: body.bankMarginPortfolioId,
          createdDate: new Date().toISOString(),
        };
        ordersDb.push(order);
        res.end(JSON.stringify(order));
        return;
      }

      if (req.method === 'GET' && /^\/papertrade-entrade-api\/derivative\/orders\/\d+$/.test(url)) {
        const id = Number(url.split('/').pop());
        const target = ordersDb.find((o) => o.id === id);
        if (!target) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'Not found' }));
          return;
        }
        res.end(JSON.stringify(target));
        return;
      }

      if (req.method === 'GET' && url.startsWith('/papertrade-entrade-api/derivative/orders')) {
        res.end(JSON.stringify(ordersDb));
        return;
      }

      if (req.method === 'DELETE' && url.startsWith('/papertrade-entrade-api/derivative/orders/')) {
        const id = Number(url.split('/').pop());
        const target = ordersDb.find((o) => o.id === id);
        if (!target) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'Not found' }));
          return;
        }
        target.orderStatus = 'Cancelled';
        res.end(JSON.stringify(target));
        return;
      }

      if (req.method === 'POST' && url === '/papertrade-dnse-derivative-deal-risk/pnl-configs/8801') {
        const body = await readJsonBody(req);
        res.end(JSON.stringify({ ok: true, ...body }));
        return;
      }

      if (req.method === 'POST' && url === '/papertrade-entrade-api/derivative/deals/8801/_close_deal') {
        const body = await readJsonBody(req);
        res.end(JSON.stringify({ id: 8801, status: 'CLOSED', ...body }));
        return;
      }

      if (req.method === 'GET' && url.startsWith('/papertrade-entrade-api/derivative/deals')) {
        res.end(
          JSON.stringify([
            {
              id: 8801,
              symbol: 'VN30F2612',
              side: 'NB',
              status: 'OPEN',
              openQuantity: 2,
              averageCostPrice: 1750.5,
              unrealizedProfit: 2_000_000,
              realizedProfit: 0,
            },
          ]),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ message: `Unhandled ${req.method} ${url}` }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const claims = decodeEntradeJwt(fakeJwt);
      assert.equal(claims.investorId, 1000000036);

      const client = new EntradePaperClient({
        username: 'demo_user',
        password: 'demo_pass',
        authUrl: `${base}/entrade-api/v2/auth`,
        paperBaseUrl: `${base}/papertrade-entrade-api`,
        dealRiskBaseUrl: `${base}/papertrade-dnse-derivative-deal-risk`,
        timeoutMs: 5000,
      });

      const broker = new EntradePaperBroker({
        config: {
          username: 'demo_user',
          password: 'demo_pass',
          authUrl: `${base}/entrade-api/v2/auth`,
          paperBaseUrl: `${base}/papertrade-entrade-api`,
          dealRiskBaseUrl: `${base}/papertrade-dnse-derivative-deal-risk`,
          timeoutMs: 5000,
        },
        client,
      });

      const snapBefore = await broker.reconcile();
      assert.equal(snapBefore.broker, 'ENTRADE_PAPER');
      assert.equal(snapBefore.accountId, '1000000036');
      assert.equal(snapBefore.totalEquityVnd, 1_000_000_000);
      assert.equal(snapBefore.availableCashVnd, 965_000_000);
      assert.equal(snapBefore.positions.length, 1);
      assert.equal(snapBefore.positions[0].side, 'LONG');
      assert.equal(snapBefore.positions[0].netQty, 2);

      // Submit RiskGate-sealed LO order
      const approved = sealApprovedOrder({
        clientRequestId: 'ent-req-1',
        decisionId: 'd-ent-1',
        snapshotId: 's-ent-1',
        mode: 'ENTRADE_PAPER',
        symbol: 'VN30F2612',
        side: 'BUY',
        orderType: 'LO',
        quantity: 1,
        priceTicks: priceToTicks(1748.2),
        timeInForce: 'DAY',
        createdAt: Date.now(),
        validUntil: Date.now() + 60_000,
        policyVersion: 'v1',
        correlationId: 'c1',
      });
      const ack = await broker.submit(approved);
      assert.equal(ack.accepted, true);
      assert.equal(ack.orderId, '1110910');
      assert.equal(ack.status, 'PENDING_ACK');
      assert.equal(ordersDb[0].bankMarginPortfolioId, 34);
      assert.equal(ordersDb[0].side, 'NB');
      assert.equal(ordersDb[0].price, 1748.2);

      // Submit MTL order with Stop Loss + ProfitLockGuard attached
      const mtlOrder = sealApprovedOrder({
        clientRequestId: 'ent-req-2',
        decisionId: 'd-ent-2',
        snapshotId: 's-ent-2',
        mode: 'ENTRADE_PAPER',
        symbol: 'VN30F2612',
        side: 'BUY',
        orderType: 'MTL',
        quantity: 1,
        priceTicks: null,
        timeInForce: 'DAY',
        createdAt: Date.now(),
        validUntil: Date.now() + 60_000,
        policyVersion: 'v1',
        correlationId: 'c2',
      });
      const opened = await broker.openPositionWithStopLoss({
        order: mtlOrder,
        stopLossPoints: 1.5,
        takeProfitPoints: 3.0,
      });
      assert.equal(opened.ack.accepted, true);
      assert.equal(ordersDb[1].price, 0); // Always sends numeric price on MTL
      assert.equal(ordersDb[1].side, 'NB');
      assert.equal(opened.dealId, 8801);
      assert.equal(opened.serverPnlConfigAttached, true);
      assert.ok(opened.profitLockGuard);
      assert.equal(opened.profitLockGuard.getPosition().currentSlTicks, priceToTicks(1749.5));

      const closeRes = await broker.closePosition({ symbol: 'VN30F2612', orderType: 'MTL' });
      assert.equal(closeRes.closedVia, 'CLOSE_DEAL');
      assert.deepEqual(closeRes.dealIdsClosed, [8801]);

      const cancelAck = await broker.cancel('1110910', 'ent-req-1');
      assert.equal(cancelAck.status, 'CANCELED');

      // Runtime rejection of unsealed order
      const forged = { ...approved, clientRequestId: 'forged' } as unknown as ApprovedOrder;
      await assert.rejects(() => broker.submit(forged));
      assert.equal(mapEntradeOrderStatus('PartiallyFilled'), 'PARTIAL');
    } finally {
      server.close();
    }
  });
});
