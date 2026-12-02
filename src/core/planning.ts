// 接续方案生成：全程到达窗口、转机时限（含跨航站楼）、适用机场、
// 婴儿/陪同绑定不拆分、同行成人分组、报价时效与整组舱位担保。
import type {
  Coupon,
  Dataset,
  PlanCandidate,
  PlanReason,
  PlanSegment,
  Quote,
  TravelUnit,
  TravelerProfile,
  PaxKey,
} from '../domain/types.ts';
import { ts, unique, quoteToSettlement } from '../domain/primitives.ts';

export interface QuoteUsage {
  adults: number;
  infants: number;
}

export interface PlanContext {
  nowMs: number;
  casePaxKeys: PaxKey[];
  splitAdultGroup: boolean;
  cancelledFlightKey?: string;
  /** 批次级目的地授权（与旅客个人允许目的地取交集） */
  caseDestinations?: string[];
  /** 票联当前台账状态（缺省用来源文件） */
  couponById?: Map<string, Coupon>;
  extraQuotes?: Quote[];
  usage?: Map<string, QuoteUsage>;
}

export interface UnitPlan {
  unit: TravelUnit;
  candidates: PlanCandidate[];
  /** 因硬约束被排除的报价/票联及原因（柜台需要看见为什么不能选） */
  rejected: Array<{ ref: string; kind: string; reasons: PlanReason[] }>;
}

export function couponMap(dataset: Dataset, override?: Map<string, Coupon>): Map<string, Coupon> {
  const m = new Map<string, Coupon>();
  for (const c of dataset.coupons) m.set(c.id, c);
  if (override) for (const [id, c] of override) m.set(id, c);
  return m;
}

/** 解析旅客有效画像：婴儿/被陪同者继承绑定监护人的目的地与到达窗口 */
export function resolveProfile(dataset: Dataset, pax: PaxKey): TravelerProfile {
  const byPax = new Map(dataset.travelers.map((t) => [t.pax, t]));
  const profile = byPax.get(pax) ?? { pax };
  const chain: TravelerProfile[] = [profile];
  let cur = profile;
  const seen = new Set<PaxKey>([pax]);
  while (cur.parent || cur.accompaniedBy) {
    const guardianKey = cur.parent ?? cur.accompaniedBy!;
    if (seen.has(guardianKey)) break;
    seen.add(guardianKey);
    const guardian = byPax.get(guardianKey);
    if (!guardian) break;
    chain.push(guardian);
    cur = guardian;
  }
  return {
    pax,
    allowedDestinations: unique(chain.flatMap((p) => p.allowedDestinations ?? [])),
    latestArrival: chain.map((p) => p.latestArrival).filter(Boolean).sort().at(-1) as string | undefined,
    baggage: chain.some((p) => p.baggage === 'together') ? 'together' : chain[0]?.baggage ?? 'separate',
    infant: profile.infant,
    parent: profile.parent,
    accompaniedBy: profile.accompaniedBy,
    requiresAccompaniment: profile.requiresAccompaniment,
  };
}

/**
 * 划分承运单元：硬绑定边（婴儿-成人、需要陪同-陪同人）永远同单元；
 * splitAdultGroup=false 时整批一个单元（整组担保）。
 */
export function buildUnits(dataset: Dataset, paxKeys: PaxKey[], splitAdultGroup: boolean): TravelUnit[] {
  const profiles = new Map(paxKeys.map((p) => [p, resolveProfile(dataset, p)]));
  const parentOf = new Map<PaxKey, PaxKey>();
  const reasonOf = new Map<PaxKey, string>();
  for (const p of paxKeys) {
    const prof = profiles.get(p)!;
    if (prof.parent && paxKeys.includes(prof.parent)) {
      parentOf.set(p, prof.parent);
      reasonOf.set(p, 'infant');
    }
    if (prof.accompaniedBy && paxKeys.includes(prof.accompaniedBy)) {
      parentOf.set(p, prof.accompaniedBy);
      reasonOf.set(p, 'assistance');
    }
    // 成人画像上登记的 infant 边
    const raw = dataset.travelers.find((t) => t.pax === p);
    if (raw?.infant && paxKeys.includes(raw.infant)) {
      parentOf.set(raw.infant, p);
      reasonOf.set(raw.infant, raw.requiresAccompaniment ? 'assistance' : 'infant');
    }
  }

  // 并查集
  const uf = new Map<PaxKey, PaxKey>(paxKeys.map((p) => [p, p]));
  const find = (x: PaxKey): PaxKey => {
    let r = x;
    while (uf.get(r) !== r) r = uf.get(r)!;
    let y = x;
    while (uf.get(y) !== y) {
      const nxt = uf.get(y)!;
      uf.set(y, r);
      y = nxt;
    }
    return r;
  };
  const union = (a: PaxKey, b: PaxKey) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) uf.set(ra, rb);
  };
  if (!splitAdultGroup) {
    for (const p of paxKeys) union(p, paxKeys[0]);
  } else {
    for (const [child, parent] of parentOf) union(child, parent);
  }

  const groups = new Map<PaxKey, PaxKey[]>();
  for (const p of paxKeys) {
    const root = find(p);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(p);
  }

  return [...groups.values()].map((keys, idx) => {
    const resolved = keys.map((k) => profiles.get(k)!);
    const allDest = resolved.map((r) => r.allowedDestinations ?? []);
    const destinations = allDest.length ? allDest.reduce((a, b) => a.filter((d) => b.includes(d))) : [];
    const latest = resolved.map((r) => r.latestArrival).filter(Boolean).sort().at(-1);
    const infants = keys.filter((k) => {
      const raw = dataset.travelers.find((t) => t.pax === k);
      return raw?.parent || raw?.requiresAccompaniment;
    });
    const bindingReasons: Record<string, string> = {};
    for (const k of keys) if (reasonOf.has(k)) bindingReasons[k] = reasonOf.get(k)!;
    return {
      unitId: `U${idx + 1}-${keys.join('+')}`,
      paxKeys: keys,
      adults: keys.filter((k) => !infants.includes(k)),
      infants,
      bindingReasons,
      destinations,
      latestArrival: latest ?? '9999-12-31T23:59:59+00:00',
      baggage: resolved.some((r) => r.baggage === 'together') ? 'together' : 'delayed',
    };
  });
}

/** 转机所需分钟数：同航站楼用 local，跨楼用 interTerminal */
export function requiredMctMinutes(
  dataset: Dataset,
  station: string,
  inboundTerminal?: string,
  outboundTerminal?: string,
): number | null {
  const mct = dataset.stations[station];
  if (!mct) return null;
  if (inboundTerminal && outboundTerminal && inboundTerminal !== outboundTerminal) {
    return mct.interTerminal;
  }
  return mct.local;
}

interface RouteCheck {
  segments: PlanSegment[];
  reasons: PlanReason[];
  /** 每段连接的实际可用分钟与要求值 */
  connections: Array<{ station: string; available: number; required: number; crossTerminal: boolean }>;
}

function flightByKey(dataset: Dataset, key: string): Flight | undefined {
  return dataset.flights.find((f) => f.key === key);
}

/**
 * 校验一条运输链：从旅客实际到达的进港段（默认取消航班起飞机场）开始，
 * 逐段核对 MCT（进港 -> 下一段关舱）与时刻连续性。
 * `inbound` 描述旅客当前所在位置（最后实际承运段到达）。
 */
export function checkRoute(
  dataset: Dataset,
  segKeys: string[],
  inbound: { station: string; terminal?: string; arrival: string },
): RouteCheck {
  const reasons: PlanReason[] = [];
  const segments: PlanSegment[] = [];
  const connections: RouteCheck['connections'] = [];

  let prevArrival = inbound.arrival;
  let prevTerminal = inbound.terminal;
  let prevStation = inbound.station;

  for (let i = 0; i < segKeys.length; i += 1) {
    const f = flightByKey(dataset, segKeys[i]);
    if (!f) {
      reasons.push({ code: 'UNKNOWN_SEGMENT', message: `航段 ${segKeys[i]} 不在机场/航班资料中` });
      return { segments, reasons, connections };
    }
    if (f.cancelled) {
      reasons.push({ code: 'SEGMENT_CANCELLED', message: `${f.key} 已取消` });
    }
    const gateTime = f.gateCloses ?? f.departure;
    if (!gateTime) reasons.push({ code: 'NO_GATE_TIME', message: `${f.key} 缺少关舱/起飞时刻` });

    if (i === 0) {
      if (f.from !== inbound.station) {
        reasons.push({
          code: 'WRONG_ORIGIN',
          message: `首段 ${f.key} 从 ${f.from} 出发，旅客当前在 ${inbound.station}`,
        });
      }
    } else {
      const prev = flightByKey(dataset, segKeys[i - 1])!;
      if (f.from !== prev.to) {
        reasons.push({ code: 'ROUTE_BREAK', message: `${prev.key} 到达 ${prev.to}，下段 ${f.key} 从 ${f.from} 出发` });
      }
    }

    if (gateTime) {
      const mct = requiredMctMinutes(dataset, prevStation, prevTerminal, f.departTerminal);
      if (mct === null) {
        reasons.push({ code: 'NO_MCT', message: `机场 ${prevStation} 缺少转机时间标准` });
      } else {
        const available = (ts(gateTime) - ts(prevArrival)) / 60000;
        connections.push({
          station: prevStation,
          available,
          required: mct,
          crossTerminal: !!prevTerminal && !!f.departTerminal && prevTerminal !== f.departTerminal,
        });
        if (available < mct) {
          reasons.push({
            code: 'MCT_VIOLATION',
            message: `${prevStation} 转机仅 ${available.toFixed(0)} 分钟（${
              prevTerminal ?? '?'
            }→${f.departTerminal ?? '?'}${
              prevTerminal && f.departTerminal && prevTerminal !== f.departTerminal ? '，跨楼' : ''
            }），低于最短 ${mct} 分钟`,
          });
        }
      }
    }

    segments.push({
      flightKey: f.key,
      carrier: f.key.split('-')[0],
      from: f.from,
      to: f.to,
      departTerminal: f.departTerminal,
      arrivalTerminal: f.arrivalTerminal,
      gateCloses: f.gateCloses,
      arrival: f.arrival,
    });

    if (f.arrival) {
      prevArrival = f.arrival;
      prevTerminal = f.arrivalTerminal;
      prevStation = f.to;
    } else if (gateTime) {
      // 没有到达时刻时无法继续校验后续连接
      prevArrival = gateTime;
      prevTerminal = f.departTerminal;
      prevStation = f.to;
    }
  }
  return { segments, reasons, connections };
}

/** 旅客在取消点之前最后实际承运段的到达位置 */
export function currentInbound(
  dataset: Dataset,
  couponById: Map<string, Coupon>,
  pax: PaxKey,
  originStation: string,
): { station: string; terminal?: string; arrival: string } {
  const flown = [...couponById.values()].filter(
    (c) => c.pax === pax && (c.lifecycle === 'FLOWN' || c.status === 'F'),
  );
  const arrivals = flown
    .map((c) => ({ c, f: flightByKey(dataset, c.flightKey) }))
    .filter((x): x is { c: Coupon; f: Flight } => !!x.f?.arrival)
    .sort((a, b) => ts(b.f.arrival!) - ts(a.f.arrival!));
  const last = arrivals[0];
  if (last) {
    return { station: last.f.to, terminal: last.f.arrivalTerminal, arrival: last.f.arrival! };
  }
  return { station: originStation, arrival: dataset.cutoff.exchangeOpens };
}

function quoteStateAt(q: Quote, nowMs: number): PlanCandidate['quoteState'] {
  if (q.supersededBy) return 'SUPERSEDED';
  if (nowMs > ts(q.ticketUntil)) return 'EXPIRED';
  if (nowMs > ts(q.revalidateUntil)) return 'NEEDS_REVALIDATION';
  return 'FRESH';
}

function deadlineFor(dataset: Dataset, segments: PlanSegment[], q: Quote): string {
  const firstGate = segments[0]?.gateCloses;
  const deadlines = [ts(q.ticketUntil)];
  if (firstGate) {
    deadlines.push(ts(firstGate) - dataset.cutoff.advanceMinutes * 60000);
  }
  return new Date(Math.min(...deadlines)).toISOString();
}

/** 生成一个单元的全部候选方案 */
export function proposeForUnit(dataset: Dataset, unit: TravelUnit, ctx: PlanContext): UnitPlan {
  const couponById = couponMap(dataset, ctx.couponById);
  const originFlight = ctx.cancelledFlightKey ? flightByKey(dataset, ctx.cancelledFlightKey) : undefined;
  const origin = originFlight?.from ?? 'DMW';
  const caseDest = ctx.caseDestinations;
  const allowedDest = caseDest ? unit.destinations.filter((d) => caseDest.includes(d)) : unit.destinations;

  const candidates: PlanCandidate[] = [];
  const rejected: UnitPlan['rejected'] = [];

  // ---- 1) 仍可用的原票联（未取消航班上的 OPEN/RESTORED 票联） ----
  for (const pax of unit.paxKeys) {
    const inbound = currentInbound(dataset, couponById, pax, origin);
    const usable = [...couponById.values()].filter(
      (c) =>
        c.pax === pax &&
        (c.lifecycle === 'OPEN' || c.lifecycle === 'RESTORED') &&
        !flightByKey(dataset, c.flightKey)?.cancelled,
    );
    for (const c of usable) {
      const f = flightByKey(dataset, c.flightKey)!;
      if (f.from !== origin) continue;
      const route = checkRoute(dataset, [c.flightKey], inbound);
      const reasons = [...route.reasons];
      if (!allowedDest.includes(f.to)) {
        reasons.push({ code: 'DEST_NOT_ALLOWED', message: `${f.to} 不在该单元授权目的地 ${allowedDest.join('/')} 内` });
      }
      if (f.arrival && ts(f.arrival) > ts(unit.latestArrival)) {
        reasons.push({ code: 'ARRIVAL_TOO_LATE', message: `到达 ${f.arrival} 晚于旅客窗口 ${unit.latestArrival}` });
      }
      const plan: PlanCandidate = {
        planId: `PLAN-${unit.unitId}-COUPON-${c.id.replace('/', '-')}`,
        unitId: unit.unitId,
        kind: 'existing-coupon',
        carrier: f.key.split('-')[0],
        segments: route.segments,
        destination: f.to,
        arrivesAt: f.arrival ?? '',
        feasible: reasons.length === 0,
        reasons,
        adults: unit.adults.length,
        infants: unit.infants.length,
        oldCouponIds: [],
        usableCouponIds: [c.id],
      };
      // 缺少到达时刻的原票联不臆造到达窗口结论（数据边界），仅在有到达时刻时校验
      if (plan.feasible) candidates.push(plan);
      else rejected.push({ ref: c.id, kind: 'coupon', reasons });
    }
  }

  // ---- 2) 合作航司报价方案 ----
  const quotes = [...dataset.quotes, ...(ctx.extraQuotes ?? [])];
  const seenQuote = new Set<string>();
  for (const q of quotes) {
    if (seenQuote.has(q.quoteId)) continue;
    seenQuote.add(q.quoteId);
    const state = quoteStateAt(q, ctx.nowMs);
    const inbound = currentInbound(dataset, couponById, unit.adults[0] ?? unit.paxKeys[0], origin);
    const route = checkRoute(dataset, q.segmentKeys, inbound);
    const reasons = [...route.reasons];

    const finalSeg = route.segments[route.segments.length - 1];
    if (finalSeg && !allowedDest.includes(finalSeg.to)) {
      reasons.push({
        code: 'DEST_NOT_ALLOWED',
        message: `报价目的地 ${finalSeg.to} 不在授权范围 ${allowedDest.join('/')}`,
      });
    }
    if (finalSeg?.arrival && ts(finalSeg.arrival) > ts(unit.latestArrival)) {
      reasons.push({ code: 'ARRIVAL_TOO_LATE', message: `到达晚于 ${unit.latestArrival}` });
    }

    const usage = ctx.usage?.get(q.quoteId) ?? { adults: 0, infants: 0 };
    if (q.capacity - usage.adults < unit.adults.length) {
      reasons.push({
        code: 'CAPACITY_ADULT',
        message: `报价 ${q.quoteId} 成人舱位余 ${q.capacity - usage.adults}，单元需 ${unit.adults.length}（整组担保，不能单独确认）`,
      });
    }
    if (q.infantCapacity - usage.infants < unit.infants.length) {
      reasons.push({
        code: 'CAPACITY_INFANT',
        message: `报价 ${q.quoteId} 婴儿容量余 ${q.infantCapacity - usage.infants}，单元需 ${unit.infants.length}`,
      });
    }
    if (state === 'EXPIRED') {
      reasons.push({ code: 'QUOTE_EXPIRED', message: `报价已于 ${q.ticketUntil} 失效，不得用于启动新划转` });
    } else if (state === 'SUPERSEDED') {
      reasons.push({ code: 'QUOTE_SUPERSEDED', message: `旧报价已被 ${q.supersededBy} 取代，不能重新卖` });
    } else if (state === 'NEEDS_REVALIDATION') {
      reasons.push({ code: 'QUOTE_REVALIDATE', message: `已过 revalidateUntil ${q.revalidateUntil}，接单前须重新核价核舱` });
    }

    // 待换开的取消航段票联：单元每位旅客在取消航班上的票联
    const cancelledCoupons = unit.paxKeys
      .map((p) =>
        [...couponById.values()].find(
          (c) => c.pax === p && c.flightKey === ctx.cancelledFlightKey &&
            (c.lifecycle === 'OPEN' || c.lifecycle === 'CONTROLLED' || c.lifecycle === 'RESTORED'),
        ),
      )
      .filter((c): c is Coupon => !!c)
      .map((c) => c.id);

    const deadline = deadlineFor(dataset, route.segments, q);
    const plan: PlanCandidate = {
      planId: `PLAN-${unit.unitId}-${q.quoteId}`,
      unitId: unit.unitId,
      kind: 'quote',
      quoteId: q.quoteId,
      carrier: q.carrier,
      segments: route.segments.map((s, i) => ({ ...s, share: q.segmentShares[i] })),
      destination: finalSeg?.to ?? '',
      arrivesAt: finalSeg?.arrival ?? '',
      acceptDeadline: deadline,
      adults: unit.adults.length,
      infants: unit.infants.length,
      perAdultSettlementMinor: undefined, // 由 service 在接单时按锁定汇率计算
      currency: q.settlementCurrency,
      fxLocked: q.fx,
      feasible: reasons.every((r) => r.code !== 'QUOTE_EXPIRED' && r.code !== 'QUOTE_SUPERSEDED' &&
        r.code !== 'CAPACITY_ADULT' && r.code !== 'CAPACITY_INFANT' &&
        r.code !== 'MCT_VIOLATION' && r.code !== 'DEST_NOT_ALLOWED' &&
        r.code !== 'ARRIVAL_TOO_LATE' && r.code !== 'WRONG_ORIGIN' && r.code !== 'ROUTE_BREAK'),
      reasons,
      oldCouponIds: cancelledCoupons,
      usableCouponIds: [],
      quoteState: state,
    };
    // 结算额（每位成人）仅作展示；真正锁定在接单时
    if (plan.feasible && q.settlementCurrency) {
      plan.perAdultSettlementMinor = quoteToSettlement(q.fareMinor, q.fx);
    }
    if (plan.feasible && state === 'FRESH') candidates.push(plan);
    else rejected.push({ ref: q.quoteId, kind: 'quote', reasons });
  }

  return { unit, candidates, rejected };
}

export function proposeAll(dataset: Dataset, ctx: PlanContext): UnitPlan[] {
  const units = buildUnits(dataset, ctx.casePaxKeys, ctx.splitAdultGroup);
  return units.map((u) => proposeForUnit(dataset, u, ctx));
}
