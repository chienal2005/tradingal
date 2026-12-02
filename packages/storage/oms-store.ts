import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FillEvent, InternalOrderState, OrderSide, BrokerOrderType } from '../domain/index.js';

export interface OutboxOrderRecord {
  readonly clientRequestId: string;
  readonly decisionId: string;
  readonly snapshotId: string;
  readonly orderId: string | null;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly orderType: BrokerOrderType;
  readonly quantity: number;
  readonly priceTicks: number | null;
  readonly filledQuantity: number;
  readonly avgFillPriceTicks: number | null;
  readonly status: InternalOrderState;
  readonly payloadHash: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastMessage?: string;
}

export interface PersistedOmsState {
  readonly schemaVersion: '1.0';
  readonly orders: Record<string, OutboxOrderRecord>;
  readonly seenFillIds: string[];
  readonly fills: FillEvent[];
}

/**
 * Atomic JSON store for OMS outbox and fill ledger so restart/crash preserves pending/UNKNOWN orders.
 */
export class DurableOmsStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  load(): PersistedOmsState {
    if (!existsSync(this.filePath)) {
      return {
        schemaVersion: '1.0',
        orders: {},
        seenFillIds: [],
        fills: [],
      };
    }
    const raw = readFileSync(this.filePath, 'utf8');
    return JSON.parse(raw) as PersistedOmsState;
  }

  save(state: PersistedOmsState): void {
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmpPath, this.filePath);
  }
}
