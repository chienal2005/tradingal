import { z } from 'zod';

export const DataQualityFlagSchema = z.enum([
  'VALID',
  'STALE',
  'GAP',
  'OUT_OF_ORDER',
  'INFERRED',
  'UNKNOWN',
  'APPROXIMATE',
]);

export const RunModeSchema = z.enum([
  'REPLAY',
  'PAPER',
  'SHADOW',
  'ENTRADE_PAPER',
  'UAT',
  'LIVE',
]);

export const ActionTypeSchema = z.enum([
  'LONG',
  'SHORT',
  'HOLD',
  'EXIT',
  'REDUCE',
  'CANCEL',
  'WAIT',
]);

export const DecisionIntentSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    decisionId: z.string().min(1),
    snapshotId: z.string().min(1),
    symbol: z.string().min(1),
    mode: RunModeSchema,
    asOf: z.number().int().nonnegative(),
    validUntil: z.number().int().nonnegative(),
    action: ActionTypeSchema,
    strategyId: z.string().min(1),
    strategyVersion: z.string().min(1),
    regime: z
      .object({
        label: z.string().min(1),
        calibrated: z.boolean(),
      })
      .strict(),
    evidenceIds: z.array(z.string().min(1)),
    counterEvidenceIds: z.array(z.string().min(1)),
    horizonSec: z.number().positive(),
    probability: z.number().min(0).max(1).nullable(),
    conditions: z.array(z.string()),
    invalidation: z.array(z.string()),
    maxPriceDriftTicks: z.number().nonnegative(),
    riskRequest: z
      .object({
        desiredSide: z.enum(['BUY', 'SELL']).optional(),
        desiredQty: z.number().int().positive().optional(),
        orderType: z.enum(['LO', 'MTL', 'ATO', 'ATC', 'MAK', 'MOK']),
        limitPriceTicks: z.number().int().nonnegative().optional(),
        targetTicks: z.number().int().nonnegative().optional(),
        stopTicks: z.number().int().nonnegative().optional(),
      })
      .strict()
      .nullable(),
    reasonCodes: z.array(z.string().min(1)),
  })
  .strict();

export const IsoOffsetDateSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/,
    'Expected ISO-8601 timestamp with timezone offset',
  );

export const MacroEventSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    eventId: z.string().min(1),
    revision: z.number().int().positive(),
    type: z.enum(['MACRO_RELEASE', 'EXPIRY', 'ETF_REBALANCE', 'POLICY', 'CORPORATE', 'NEWS']),
    scheduledAt: IsoOffsetDateSchema,
    publishedAt: IsoOffsetDateSchema.nullable(),
    receivedAt: IsoOffsetDateSchema,
    effectiveAt: IsoOffsetDateSchema.nullable(),
    status: z.enum(['SCHEDULED', 'PUBLISHED', 'REVISED', 'CANCELED']),
    sourceUrl: z.string().url().nullable(),
    sourceTrust: z.enum(['OFFICIAL', 'VERIFIED_WIRE', 'FIXTURE', 'UNVERIFIED']),
    impactLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    affectedSectors: z.array(z.string()),
    expectedVolatilityMultiplier: z.number().positive().nullable(),
    consensus: z.number().nullable(),
    actual: z.number().nullable(),
    unit: z.string().nullable(),
    confidence: z.number().min(0).max(1).nullable(),
    supersedes: z.string().nullable(),
    evidenceIds: z.array(z.string()),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === 'SCHEDULED' && val.actual !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Scheduled macro event before publication must have actual=null',
      });
    }
  });

export const BookLevelSchema = z
  .object({
    priceTicks: z.number().int().nonnegative(),
    qty: z.number().int().nonnegative(),
  })
  .strict();

export const EventEnvelopeSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    eventId: z.string().min(1),
    correlationId: z.string().min(1),
    source: z.enum(['SSI_WS', 'SSI_REST', 'ENTRADE', 'REPLAY', 'FIXTURE']),
    symbol: z.string().min(1),
    exchangeTs: z.number().int().nonnegative().nullable(),
    receivedTs: z.number().int().nonnegative(),
    processTs: z.number().int().nonnegative(),
    monoNs: z.string().optional(),
    sequence: z.number().int().nonnegative().nullable(),
    quality: z.array(DataQualityFlagSchema),
    payload: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('TRADE'),
          priceTicks: z.number().int().positive(),
          qty: z.number().int().nonnegative(),
          aggressor: z.enum(['BUY', 'SELL', 'UNKNOWN']),
          aggressorInferred: z.boolean(),
          totalVolume: z.number().int().nonnegative().optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('QUOTE'),
          bidLevels: z.array(BookLevelSchema),
          askLevels: z.array(BookLevelSchema),
          isSnapshot: z.boolean(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('INDEX'),
          value: z.number().positive(),
          change: z.number().optional(),
          advances: z.number().int().nonnegative().optional(),
          declines: z.number().int().nonnegative().optional(),
          noChange: z.number().int().nonnegative().optional(),
          totalVolume: z.number().nonnegative().optional(),
          totalValue: z.number().nonnegative().optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('STATUS'),
          board: z.string().min(1),
          flag: z.string().min(1),
          sessionPhase: z.string().optional(),
        })
        .strict(),
    ]),
    rawRef: z.string().optional(),
  })
  .strict();
