import { toVnDateParts, type BookLevel, priceToTicks } from '../domain/index.js';

export interface PsExchangeSnapshot {
  readonly symbol: string;
  readonly timestampMs: number;
  readonly lastPrice: number;
  readonly refPrice: number | null;
  readonly changePoints: number | null;
  readonly changePct: number | null;
  readonly openInterest: number | null;
  readonly vn30Value: number | null;
  readonly basisPoints: number | null;
  /** SSI Matched Buy-Up (Long) cumulative contracts today */
  readonly matchedLong: number | null;
  /** SSI Matched Sell-Down (Short) cumulative contracts today */
  readonly matchedShort: number | null;
  readonly matchedTotal: number | null;
  readonly matchedLongPct: number | null;
  readonly matchedShortPct: number | null;
  /** VPS / SSI Total Resting Bid (Long) contracts waiting on order book */
  readonly restingLong: number | null;
  /** VPS / SSI Total Resting Ask (Short) contracts waiting on order book */
  readonly restingShort: number | null;
  readonly restingLongPct: number | null;
  readonly restingShortPct: number | null;
  readonly bidLevels: readonly BookLevel[];
  readonly askLevels: readonly BookLevel[];
  readonly foreignBuy: number | null;
  readonly foreignSell: number | null;
  readonly sources: readonly string[];
}

export interface PsFlowDeltaAnalysis {
  readonly current: PsExchangeSnapshot;
  readonly previous: PsExchangeSnapshot | null;
  readonly elapsedMinutes: number | null;
  readonly deltaPrice: number | null;
  readonly deltaMatchedLong: number | null;
  readonly deltaMatchedShort: number | null;
  readonly deltaMatchedNet: number | null;
  readonly deltaMatchedLongPct: number | null;
  readonly deltaMatchedShortPct: number | null;
  readonly deltaRestingLong: number | null;
  readonly deltaRestingShort: number | null;
  readonly deltaRestingNet: number | null;
  readonly ssiInsight: string;
  readonly vpsInsight: string;
  readonly overallHypothesis: string;
}

function parseVpsLevel(raw: unknown): BookLevel | null {
  if (typeof raw !== 'string' || !raw.includes('|')) return null;
  const [pStr, qStr] = raw.split('|');
  const p = Number(pStr);
  const q = Number(qStr);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(q) || q < 0) return null;
  return { priceTicks: priceToTicks(p), qty: Math.round(q) };
}

function parseVpsRestingPair(g7: unknown): { bid: number | null; ask: number | null } {
  if (typeof g7 !== 'string' || !g7.includes('|')) return { bid: null, ask: null };
  const [bStr, aStr] = g7.split('|');
  const b = Number(bStr);
  const a = Number(aStr);
  return {
    bid: Number.isFinite(b) && b >= 0 ? Math.round(b) : null,
    ask: Number.isFinite(a) && a >= 0 ? Math.round(a) : null,
  };
}

/**
 * Fetch live SSI iBoard + VPS PS snapshot for active futures contract (e.g. 41I1GC000).
 * Captures:
 * - SSI cumulative matched Buy-Up (Long) vs Sell-Down (Short) contracts (`stockBUVol` / `stockSDVol`)
 * - VPS & SSI total resting Bid (Long) vs Ask (Short) contracts (`g7` & `totalBidQty`/`totalAskQty`)
 */
export async function fetchSsiAndVpsSnapshot(
  symbol: string,
  nowMs: number = Date.now(),
): Promise<PsExchangeSnapshot | null> {
  const headers = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
  const ssiUrl = `https://iboard-query.ssi.com.vn/stock/${encodeURIComponent(symbol)}`;
  const vpsUrl = `https://bgapidatafeed.vps.com.vn/getpsalldatalsnapshot/${encodeURIComponent(symbol)}`;

  const [ssiRes, vpsRes] = await Promise.allSettled([
    fetch(ssiUrl, { headers }).then((r) => (r.ok ? r.json() : null)),
    fetch(vpsUrl, { headers }).then((r) => (r.ok ? r.json() : null)),
  ]);

  const ssiJson = ssiRes.status === 'fulfilled' ? (ssiRes.value as { data?: Record<string, unknown> } | null) : null;
  const ssi = ssiJson?.data ?? null;
  const vpsArr = vpsRes.status === 'fulfilled' ? (vpsRes.value as Array<Record<string, unknown>> | null) : null;
  const vps = Array.isArray(vpsArr) && vpsArr.length > 0 ? vpsArr[0] : null;

  if (!ssi && !vps) return null;

  const sources: string[] = [];
  if (ssi) sources.push('SSI_IBOARD');
  if (vps) sources.push('VPS_PS_SNAPSHOT');

  const lastPrice = Number(ssi?.matchedPrice ?? vps?.lastPrice ?? 0);
  if (!Number.isFinite(lastPrice) || lastPrice <= 0) return null;

  const refPriceRaw = Number(ssi?.refPrice ?? vps?.r ?? 0);
  const refPrice = Number.isFinite(refPriceRaw) && refPriceRaw > 0 ? refPriceRaw : null;
  const changePoints = refPrice !== null ? Number((lastPrice - refPrice).toFixed(2)) : null;
  const changePct = refPrice !== null ? Number((((lastPrice - refPrice) / refPrice) * 100).toFixed(2)) : null;

  // SSI cumulative matched Long (BU) / Short (SD)
  const buRaw = ssi?.stockBUVol !== undefined ? Number(ssi.stockBUVol) : null;
  const sdRaw = ssi?.stockSDVol !== undefined ? Number(ssi.stockSDVol) : null;
  const matchedLong = buRaw !== null && Number.isFinite(buRaw) && buRaw >= 0 ? Math.round(buRaw) : null;
  const matchedShort = sdRaw !== null && Number.isFinite(sdRaw) && sdRaw >= 0 ? Math.round(sdRaw) : null;
  const matchedKnown =
    matchedLong !== null && matchedShort !== null ? matchedLong + matchedShort : null;
  const matchedTotalRaw = Number(ssi?.stockVol ?? ssi?.nmTotalTradedQty ?? vps?.lot ?? 0);
  const matchedTotal =
    matchedKnown !== null && matchedKnown > 0
      ? matchedKnown
      : Number.isFinite(matchedTotalRaw) && matchedTotalRaw > 0
        ? Math.round(matchedTotalRaw)
        : null;

  const matchedLongPct =
    matchedLong !== null && matchedKnown && matchedKnown > 0
      ? Number(((matchedLong / matchedKnown) * 100).toFixed(1))
      : null;
  const matchedShortPct =
    matchedShort !== null && matchedKnown && matchedKnown > 0
      ? Number((100 - (matchedLongPct ?? 0)).toFixed(1))
      : null;

  // VPS & SSI resting book totals
  const vpsRest = parseVpsRestingPair(vps?.g7);
  const ssiBidRest = ssi?.totalBidQty !== undefined ? Number(ssi.totalBidQty) : null;
  const ssiAskRest = ssi?.totalAskQty !== undefined ? Number(ssi.totalAskQty) : null;

  const restingLong =
    vpsRest.bid !== null
      ? vpsRest.bid
      : ssiBidRest !== null && Number.isFinite(ssiBidRest)
        ? Math.round(ssiBidRest)
        : null;
  const restingShort =
    vpsRest.ask !== null
      ? vpsRest.ask
      : ssiAskRest !== null && Number.isFinite(ssiAskRest)
        ? Math.round(ssiAskRest)
        : null;

  const restingSum =
    restingLong !== null && restingShort !== null ? restingLong + restingShort : null;
  const restingLongPct =
    restingLong !== null && restingSum && restingSum > 0
      ? Number(((restingLong / restingSum) * 100).toFixed(1))
      : null;
  const restingShortPct =
    restingShort !== null && restingSum && restingSum > 0
      ? Number((100 - (restingLongPct ?? 0)).toFixed(1))
      : null;

  // Order book levels (prefer SSI 10 levels, fallback VPS 3 levels)
  const bidLevels: BookLevel[] = [];
  const askLevels: BookLevel[] = [];
  if (ssi) {
    for (let i = 1; i <= 10; i++) {
      const bp = Number(ssi[`best${i}Bid`]);
      const bq = Number(ssi[`best${i}BidVol`]);
      if (Number.isFinite(bp) && bp > 0 && Number.isFinite(bq) && bq >= 0) {
        bidLevels.push({ priceTicks: priceToTicks(bp), qty: Math.round(bq) });
      }
      const ap = Number(ssi[`best${i}Offer`]);
      const aq = Number(ssi[`best${i}OfferVol`]);
      if (Number.isFinite(ap) && ap > 0 && Number.isFinite(aq) && aq >= 0) {
        askLevels.push({ priceTicks: priceToTicks(ap), qty: Math.round(aq) });
      }
    }
  } else if (vps) {
    for (const k of ['g1', 'g2', 'g3']) {
      const lv = parseVpsLevel(vps[k]);
      if (lv) bidLevels.push(lv);
    }
    for (const k of ['g4', 'g5', 'g6']) {
      const lv = parseVpsLevel(vps[k]);
      if (lv) askLevels.push(lv);
    }
  }

  const vn30Raw = Number(ssi?.vn30Value ?? 0);
  const vn30Value = Number.isFinite(vn30Raw) && vn30Raw > 0 ? vn30Raw : null;
  const basisPoints = vn30Value !== null ? Number((lastPrice - vn30Value).toFixed(2)) : null;

  const oiRaw = Number(ssi?.openInterest ?? vps?.oi ?? 0);
  const openInterest = Number.isFinite(oiRaw) && oiRaw > 0 ? Math.round(oiRaw) : null;

  const fbRaw = Number(ssi?.buyForeignQtty ?? vps?.fBVol ?? 0);
  const fsRaw = Number(ssi?.sellForeignQtty ?? vps?.fSVolume ?? 0);

  return {
    symbol,
    timestampMs: nowMs,
    lastPrice,
    refPrice,
    changePoints,
    changePct,
    openInterest,
    vn30Value,
    basisPoints,
    matchedLong,
    matchedShort,
    matchedTotal,
    matchedLongPct,
    matchedShortPct,
    restingLong,
    restingShort,
    restingLongPct,
    restingShortPct,
    bidLevels,
    askLevels,
    foreignBuy: Number.isFinite(fbRaw) ? Math.round(fbRaw) : null,
    foreignSell: Number.isFinite(fsRaw) ? Math.round(fsRaw) : null,
    sources,
  };
}

export function formatContractsK(qty: number | null): string {
  if (qty === null || !Number.isFinite(qty)) return 'N/A';
  const sign = qty < 0 ? '-' : '';
  const abs = Math.abs(qty);
  if (abs >= 1000) {
    return `${sign}${(abs / 1000).toFixed(2).replace(/\.?0+$/, '')}k`;
  }
  return `${sign}${abs}`;
}

function formatSignedContracts(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta)) return 'N/A';
  const prefix = delta > 0 ? '+' : '';
  return `${prefix}${delta.toLocaleString('vi-VN')} (${prefix}${formatContractsK(delta)})`;
}

/**
 * Stateful tracker that records SSI matched & VPS resting snapshots across notification intervals
 * and computes interval deltas + behavioral flow hypotheses.
 */
export class PsFlowDeltaTracker {
  private lastSnapshot: PsExchangeSnapshot | null = null;
  private lastDayStr: string | null = null;

  reset(): void {
    this.lastSnapshot = null;
  }

  getLastSnapshot(): PsExchangeSnapshot | null {
    return this.lastSnapshot;
  }

  update(curr: PsExchangeSnapshot): PsFlowDeltaAnalysis {
    const currDay = toVnDateParts(curr.timestampMs).dateStr;
    if (this.lastDayStr !== currDay) {
      this.lastDayStr = currDay;
      this.lastSnapshot = null;
    }

    const prev = this.lastSnapshot;
    const elapsedMinutes =
      prev !== null ? Math.max(0.1, Number(((curr.timestampMs - prev.timestampMs) / 60_000).toFixed(1))) : null;
    const deltaPrice = prev !== null ? Number((curr.lastPrice - prev.lastPrice).toFixed(1)) : null;

    // Reset guard: if cumulative matched volume dropped (new day reset), treat delta as null
    const matchedReset =
      prev !== null &&
      prev.matchedLong !== null &&
      curr.matchedLong !== null &&
      curr.matchedLong < prev.matchedLong;

    const deltaMatchedLong =
      !matchedReset && prev !== null && curr.matchedLong !== null && prev.matchedLong !== null
        ? curr.matchedLong - prev.matchedLong
        : null;
    const deltaMatchedShort =
      !matchedReset && prev !== null && curr.matchedShort !== null && prev.matchedShort !== null
        ? curr.matchedShort - prev.matchedShort
        : null;
    const deltaMatchedNet =
      deltaMatchedLong !== null && deltaMatchedShort !== null ? deltaMatchedLong - deltaMatchedShort : null;

    const deltaSum =
      deltaMatchedLong !== null && deltaMatchedShort !== null ? deltaMatchedLong + deltaMatchedShort : null;
    const deltaMatchedLongPct =
      deltaMatchedLong !== null && deltaSum && deltaSum > 0
        ? Number(((deltaMatchedLong / deltaSum) * 100).toFixed(1))
        : null;
    const deltaMatchedShortPct =
      deltaMatchedLongPct !== null ? Number((100 - deltaMatchedLongPct).toFixed(1)) : null;

    const deltaRestingLong =
      prev !== null && curr.restingLong !== null && prev.restingLong !== null
        ? curr.restingLong - prev.restingLong
        : null;
    const deltaRestingShort =
      prev !== null && curr.restingShort !== null && prev.restingShort !== null
        ? curr.restingShort - prev.restingShort
        : null;
    const deltaRestingNet =
      deltaRestingLong !== null && deltaRestingShort !== null ? deltaRestingLong - deltaRestingShort : null;

    const { ssiInsight, vpsInsight, overallHypothesis } = synthesizeFlowInsights({
      curr,
      deltaPrice,
      deltaMatchedLong,
      deltaMatchedShort,
      deltaMatchedNet,
      deltaRestingLong,
      deltaRestingShort,
    });

    this.lastSnapshot = curr;

    return {
      current: curr,
      previous: prev,
      elapsedMinutes,
      deltaPrice,
      deltaMatchedLong,
      deltaMatchedShort,
      deltaMatchedNet,
      deltaMatchedLongPct,
      deltaMatchedShortPct,
      deltaRestingLong,
      deltaRestingShort,
      deltaRestingNet,
      ssiInsight,
      vpsInsight,
      overallHypothesis,
    };
  }
}

function synthesizeFlowInsights(params: {
  curr: PsExchangeSnapshot;
  deltaPrice: number | null;
  deltaMatchedLong: number | null;
  deltaMatchedShort: number | null;
  deltaMatchedNet: number | null;
  deltaRestingLong: number | null;
  deltaRestingShort: number | null;
}): { ssiInsight: string; vpsInsight: string; overallHypothesis: string } {
  const { curr, deltaPrice, deltaMatchedLong, deltaMatchedShort, deltaMatchedNet, deltaRestingLong, deltaRestingShort } =
    params;

  let ssiInsight = 'Đang thu thập mốc so sánh đầu tiên trong phiên.';
  if (deltaMatchedLong !== null && deltaMatchedShort !== null && deltaMatchedNet !== null) {
    const cumShortDom = (curr.matchedShortPct ?? 50) > 51.5;
    const cumLongDom = (curr.matchedLongPct ?? 50) > 51.5;
    const deltaVol = deltaMatchedLong + deltaMatchedShort;
    const absPrice = Math.abs(deltaPrice ?? 0);

    if (deltaVol >= 800 && absPrice <= 0.6) {
      ssiInsight = `Khớp mới dồn dập (${formatContractsK(deltaVol)}) nhưng giá đi ngang (${deltaPrice !== null && deltaPrice >= 0 ? '+' : ''}${deltaPrice ?? 0}đ) -> Hấp thụ / giằng co quanh vùng, cảnh giác kéo quét SL 2 đầu.`;
    } else if (cumShortDom && deltaMatchedNet > 100) {
      ssiInsight = `Lũy kế ngày Short vẫn áp đảo (${curr.matchedShortPct}%), NHƯNG kỳ vừa qua Long khớp thêm +${formatContractsK(deltaMatchedLong)} > Short +${formatContractsK(deltaMatchedShort)} -> Dấu hiệu chững đà giảm / sideway hồi kỹ thuật, CHƯA nên Short đuổi.`;
    } else if (cumLongDom && deltaMatchedNet < -100) {
      ssiInsight = `Lũy kế ngày Long vẫn áp đảo (${curr.matchedLongPct}%), NHƯNG kỳ vừa qua Short khớp thêm +${formatContractsK(deltaMatchedShort)} > Long +${formatContractsK(deltaMatchedLong)} -> Dấu hiệu chững đà tăng / sideway chỉnh kỹ thuật, CHƯA nên Long đuổi.`;
    } else if (deltaMatchedNet > 150) {
      ssiInsight = `Biến thiên kỳ mới nghiêng về phe Long (+${formatContractsK(deltaMatchedLong)} vs +${formatContractsK(deltaMatchedShort)}).`;
    } else if (deltaMatchedNet < -150) {
      ssiInsight = `Biến thiên kỳ mới nghiêng về phe Short (+${formatContractsK(deltaMatchedShort)} vs +${formatContractsK(deltaMatchedLong)}).`;
    } else {
      ssiInsight = `Biến thiên khớp mới cân bằng (+${formatContractsK(deltaMatchedLong)} Long / +${formatContractsK(deltaMatchedShort)} Short) -> Đang sideway chờ bứt phá.`;
    }
  } else if (curr.matchedLongPct !== null && curr.matchedShortPct !== null) {
    ssiInsight =
      curr.matchedLongPct > 52
        ? `Tổng ngày phe Long chủ động chiếm ưu thế (${curr.matchedLongPct}%).`
        : curr.matchedShortPct > 52
          ? `Tổng ngày phe Short chủ động chiếm ưu thế (${curr.matchedShortPct}%).`
          : `Tổng ngày hai phe khớp chủ động khá cân bằng (${curr.matchedLongPct}% / ${curr.matchedShortPct}%).`;
  }

  let vpsInsight = 'Chưa có mốc sổ lệnh trước để đo biến thiên kê.';
  if (deltaRestingLong !== null && deltaRestingShort !== null) {
    if (deltaRestingLong > 100 && deltaRestingShort < -100) {
      vpsInsight = `Phe Long kê bồi thêm ${formatSignedContracts(deltaRestingLong)}, phe Short rút kê ${formatSignedContracts(deltaRestingShort)} -> Sổ lệnh nghiêng đỡ giá Long.`;
    } else if (deltaRestingShort > 100 && deltaRestingLong < -100) {
      vpsInsight = `Phe Short kê đè thêm ${formatSignedContracts(deltaRestingShort)}, phe Long rút kê ${formatSignedContracts(deltaRestingLong)} -> Áp lực kê đè phía trên (lưu ý có thể rút kê nhanh).`;
    } else {
      const restDiff = (curr.restingLong ?? 0) - (curr.restingShort ?? 0);
      const restBias =
        restDiff > 300 ? 'Lượng kê Long đang dày hơn' : restDiff < -300 ? 'Lượng kê Short đang dày hơn' : 'Hai bên kê cân bằng';
      vpsInsight = `${restBias} (${formatContractsK(curr.restingLong)} Long vs ${formatContractsK(curr.restingShort)} Short) | Δ kê: Long ${formatSignedContracts(deltaRestingLong)}, Short ${formatSignedContracts(deltaRestingShort)}.`;
    }
  } else if (curr.restingLong !== null && curr.restingShort !== null) {
    vpsInsight = `Đang kê chờ khớp: ${curr.restingLong.toLocaleString('vi-VN')} Long (${curr.restingLongPct}%) vs ${curr.restingShort.toLocaleString('vi-VN')} Short (${curr.restingShortPct}%).`;
  }

  let overallHypothesis = 'Quan sát thêm cấu trúc giá và dòng tiền trước khi kết luận.';
  if (deltaMatchedNet !== null && deltaRestingLong !== null && deltaRestingShort !== null) {
    if ((curr.matchedShortPct ?? 50) > 51 && deltaMatchedNet > 100 && deltaRestingLong > 0) {
      overallHypothesis =
        'Giả thuyết: Lực Short cả ngày còn lớn nhưng dòng tiền mới & lệnh kê đang nghiêng hồi Long -> Sideway / hồi kỹ thuật hoặc rũ Short muộn.';
    } else if ((curr.matchedLongPct ?? 50) > 51 && deltaMatchedNet < -100 && deltaRestingShort > 0) {
      overallHypothesis =
        'Giả thuyết: Lực Long cả ngày còn lớn nhưng dòng tiền mới & kê bán đang tăng -> Áp lực chốt lời / rũ Long muộn, tránh FOMO.';
    } else if (deltaMatchedNet > 200 && (deltaPrice ?? 0) > 0.4) {
      overallHypothesis = 'Giả thuyết: Phe Long vừa khớp chủ động mạnh vừa đẩy được giá tiến lên -> Động lượng tăng đang chiếm ưu thế.';
    } else if (deltaMatchedNet < -200 && (deltaPrice ?? 0) < -0.4) {
      overallHypothesis = 'Giả thuyết: Phe Short vừa bán chủ động mạnh vừa ép giá xuống -> Động lượng giảm đang chiếm ưu thế.';
    } else {
      overallHypothesis = 'Giả thuyết: Hai bên giằng co trong biên hẹp (sideway), ưu tiên chờ phá biên hoặc sweep rõ ràng.';
    }
  }

  return { ssiInsight, vpsInsight, overallHypothesis };
}

/**
 * Format rich Telegram HTML report for Group Noti PS (-1004377440384).
 */
export function formatPsFlowTelegramReport(analysis: PsFlowDeltaAnalysis, label: string = 'CẬP NHẬT DÒNG TIỀN PHÁI SINH'): string {
  const c = analysis.current;
  const p = analysis.previous;
  const vn = toVnDateParts(c.timestampMs);
  const hhmm = `${String(vn.hour).padStart(2, '0')}:${String(vn.minute).padStart(2, '0')}`;
  const prevTime = p
    ? (() => {
        const pv = toVnDateParts(p.timestampMs);
        return `${String(pv.hour).padStart(2, '0')}:${String(pv.minute).padStart(2, '0')}`;
      })()
    : null;

  const lines: string[] = [
    `📊 <b>[${label}]</b> <code>${c.symbol}</code> • <b>${hhmm}</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `💹 <b>Giá F1:</b> <code>${c.lastPrice.toFixed(1)}</code>${c.changePoints !== null ? ` (${c.changePoints >= 0 ? '+' : ''}${c.changePoints.toFixed(1)}đ | ${c.changePct}%)` : ''}${analysis.deltaPrice !== null ? ` | Δ${prevTime ? ` từ ${prevTime}` : ''}: <b>${analysis.deltaPrice >= 0 ? '+' : ''}${analysis.deltaPrice.toFixed(1)}đ</b>` : ''}`,
    c.vn30Value !== null ? `📈 <b>VN30:</b> <code>${c.vn30Value.toFixed(2)}</code> | <b>Basis:</b> <code>${c.basisPoints !== null ? `${c.basisPoints >= 0 ? '+' : ''}${c.basisPoints.toFixed(2)}đ` : 'N/A'}</code>${c.openInterest ? ` | <b>OI:</b> <code>${c.openInterest.toLocaleString('vi-VN')}</code>` : ''}` : '',
    ``,
    `🔵 <b>1. KHỚP LỆNH CHỦ ĐỘNG TRONG NGÀY (SSI):</b>`,
    `• Long (Mua CĐ): <code>${c.matchedLong?.toLocaleString('vi-VN') ?? 'N/A'}</code> HĐ (${formatContractsK(c.matchedLong)} • <b>${c.matchedLongPct ?? 'N/A'}%</b>)`,
    `• Short (Bán CĐ): <code>${c.matchedShort?.toLocaleString('vi-VN') ?? 'N/A'}</code> HĐ (${formatContractsK(c.matchedShort)} • <b>${c.matchedShortPct ?? 'N/A'}%</b>)`,
    analysis.deltaMatchedLong !== null
      ? `• <b>Biến thiên ${prevTime} ➔ ${hhmm}:</b> Long thêm <code>${formatSignedContracts(analysis.deltaMatchedLong)}</code> (${analysis.deltaMatchedLongPct}%) | Short thêm <code>${formatSignedContracts(analysis.deltaMatchedShort)}</code> (${analysis.deltaMatchedShortPct}%)`
      : `• <i>Mốc khởi tạo so sánh kỳ kế tiếp...</i>`,
    `💡 <i>Nhận định SSI:</i> ${analysis.ssiInsight}`,
    ``,
    `🟠 <b>2. KHỐI LƯỢNG ĐANG KÊ CHỜ KHỚP (VPS):</b>`,
    `• Kê Mua (Long): <code>${c.restingLong?.toLocaleString('vi-VN') ?? 'N/A'}</code> HĐ (${formatContractsK(c.restingLong)} • <b>${c.restingLongPct ?? 'N/A'}%</b>)`,
    `• Kê Bán (Short): <code>${c.restingShort?.toLocaleString('vi-VN') ?? 'N/A'}</code> HĐ (${formatContractsK(c.restingShort)} • <b>${c.restingShortPct ?? 'N/A'}%</b>)`,
    analysis.deltaRestingLong !== null
      ? `• <b>Biến thiên kê ${prevTime} ➔ ${hhmm}:</b> Long <code>${formatSignedContracts(analysis.deltaRestingLong)}</code> | Short <code>${formatSignedContracts(analysis.deltaRestingShort)}</code>`
      : `• <i>Mốc khởi tạo so sánh lượng kê kỳ kế tiếp...</i>`,
    `💡 <i>Nhận định VPS:</i> ${analysis.vpsInsight}`,
    ``,
    `🧭 <b>PHÂN TÍCH TỔNG HỢP:</b> ${analysis.overallHypothesis}`,
  ];

  return lines.filter((l) => l !== '').join('\n');
}
