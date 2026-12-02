import type { SizeProposal } from '../domain/index.js';

export interface BinaryKellyInput {
  readonly equityVnd: number;
  readonly winPayoffNetVnd: number;
  readonly lossAmountNetVnd: number;
  readonly calibratedWinProb: number;
  readonly kellyFractionLambda: number; // e.g., 0.25 (locked in policy)
  readonly approvedRiskBudgetVnd: number;
  readonly remainingRiskBudgetVnd: number;
  readonly maxCapContracts?: number;
}

/**
 * Fractional Kelly Sizing (B01):
 * b = W / L; f* = p - (1 - p) / b; f = lambda * max(0, f*);
 * B = min(equity * f, approvedRiskBudget, remainingBudget); q = floor(B / L).
 * Never rounds q=0 up to 1. Rejects invalid inputs.
 */
export function computeFractionalKellySize(input: BinaryKellyInput): SizeProposal {
  const {
    equityVnd,
    winPayoffNetVnd: W,
    lossAmountNetVnd: L,
    calibratedWinProb: p,
    kellyFractionLambda: lambda,
    approvedRiskBudgetVnd,
    remainingRiskBudgetVnd,
    maxCapContracts = 100,
  } = input;

  if (
    !Number.isFinite(equityVnd) ||
    equityVnd <= 0 ||
    !Number.isFinite(W) ||
    W <= 0 ||
    !Number.isFinite(L) ||
    L <= 0 ||
    !Number.isFinite(p) ||
    p < 0 ||
    p > 1 ||
    !Number.isFinite(lambda) ||
    lambda <= 0 ||
    lambda > 1
  ) {
    return {
      valid: false,
      proposedQty: 0,
      fullKellyFraction: 0,
      fractionalKellyFraction: 0,
      riskBudgetVnd: 0,
      reason: 'INVALID_KELLY_INPUT',
    };
  }

  const b = W / L;
  const rawKelly = p - (1 - p) / b;
  const clampedFull = Math.max(0, rawKelly);
  const fractional = lambda * clampedFull;

  if (clampedFull <= 0) {
    return {
      valid: true,
      proposedQty: 0,
      fullKellyFraction: rawKelly,
      fractionalKellyFraction: 0,
      riskBudgetVnd: 0,
      reason: 'NON_POSITIVE_KELLY_EDGE',
    };
  }

  const budget = Math.max(
    0,
    Math.min(equityVnd * fractional, approvedRiskBudgetVnd, remainingRiskBudgetVnd),
  );
  const q = Math.min(maxCapContracts, Math.floor(budget / L));

  return {
    valid: true,
    proposedQty: q,
    fullKellyFraction: rawKelly,
    fractionalKellyFraction: fractional,
    riskBudgetVnd: budget,
    reason: q > 0 ? 'OK' : 'INSUFFICIENT_RISK_BUDGET_FOR_1_CONTRACT',
  };
}

export interface OutcomeScenario {
  readonly label: 'TP' | 'SL' | 'TIMEOUT' | 'NO_FILL';
  readonly probability: number;
  readonly netPnlPerContractVnd: number;
}

/**
 * Multi-Outcome Log-Growth Sizing (B02):
 * Evaluates discrete q in [0..cap] under first-passage + fill uncertainty,
 * selecting q maximizing expected log-growth while surviving equity/tail stress.
 */
export function computeMultiOutcomeSize(params: {
  equityVnd: number;
  outcomes: readonly OutcomeScenario[];
  pFill: number;
  maxCapContracts: number;
  maxLossBudgetVnd: number;
}): { bestQty: number; conditionalEvPerContract: number; unconditionalEvPerContract: number; bestLogGrowth: number } {
  const { equityVnd, outcomes, pFill, maxCapContracts, maxLossBudgetVnd } = params;
  if (equityVnd <= 0 || pFill <= 0 || pFill > 1 || maxCapContracts <= 0) {
    return { bestQty: 0, conditionalEvPerContract: 0, unconditionalEvPerContract: 0, bestLogGrowth: 0 };
  }

  const condEv = outcomes.reduce((s, o) => s + o.probability * o.netPnlPerContractVnd, 0);
  const uncondEv = condEv * pFill;
  if (uncondEv <= 0) {
    return { bestQty: 0, conditionalEvPerContract: condEv, unconditionalEvPerContract: uncondEv, bestLogGrowth: 0 };
  }

  const fullDist: OutcomeScenario[] = [
    ...outcomes.map((o) => ({ ...o, probability: o.probability * pFill })),
    ...(pFill < 1 ? [{ label: 'NO_FILL' as const, probability: 1 - pFill, netPnlPerContractVnd: 0 }] : []),
  ];

  let bestQty = 0;
  let bestLogGrowth = 0;

  for (let q = 1; q <= maxCapContracts; q++) {
    let survives = true;
    let g = 0;
    for (const o of fullDist) {
      const totalPnl = o.netPnlPerContractVnd * q;
      if (equityVnd + totalPnl <= 0 || totalPnl < -maxLossBudgetVnd) {
        survives = false;
        break;
      }
      g += o.probability * Math.log(1 + totalPnl / equityVnd);
    }
    if (survives && g > bestLogGrowth) {
      bestLogGrowth = g;
      bestQty = q;
    }
  }

  return {
    bestQty,
    conditionalEvPerContract: condEv,
    unconditionalEvPerContract: uncondEv,
    bestLogGrowth,
  };
}
