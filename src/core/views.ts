// 柜台/保障中心读模型：谁现在可以登机、哪些行李已改挂接管、哪些部分仍待柜台处理；
// 以及交班快照（未明确的报价、票联/办理、行李、款项与已生效承诺）。
import type {
  Choice,
  PlanCandidate,
  ShiftSnapshot,
  AuthorizationScope,
} from '../domain/types.ts';
import type { RecoveryService } from './service.ts';
import { ts } from '../domain/primitives.ts';
import { effectiveUnitScope } from './authorization.ts';
import type { GroupStatus } from './baggage.ts';

export interface PaxCouponInventory {
  couponId: string;
  flightKey: string;
  sequence: number;
  sourceStatus: string;
  lifecycle: string;
  usableNow: boolean;
  retainedByOriginalCarrier: boolean;
  moneyMinor: number;
  note: string;
}

export interface CounterUnitView {
  unitId: string;
  paxKeys: string[];
  adults: string[];
  infants: string[];
  bindingReasons: Record<string, string>;
  baggageCondition: 'together' | 'delayed';
  plans: Array<{
    planId: string;
    kind: string;
    quoteId?: string;
    carrier: string;
    route: string;
    destination: string;
    arrivesAt: string;
    feasible: boolean;
    actionable: boolean;
    quoteState?: string;
    acceptDeadline?: string;
    perAdultSettlementMinor?: number;
    reasons: string[];
  }>;
  rejected: Array<{ ref: string; reasons: string[] }>;
  inventory: PaxCouponInventory[];
  choices: Array<{ choiceId: string; planId: string; status: string; channel: string; actor: string; submittedAt: string }>;
  boarding: Array<{ authId: string; couponId: string; flightKey: string; status: string; validUntil: string; pax: string }>;
  promise: 'UNCONDITIONAL' | 'CONDITIONAL_BAGGAGE' | 'NO_PROMISE';
  promiseReasons: string[];
  baggage: GroupStatus;
  effectiveChoiceId?: string;
  effectivePlanId?: string;
}

export interface CounterView {
  caseId: string;
  at: string;
  actorHint?: string;
  units: CounterUnitView[];
  /** 当前持有有效登机凭据、机场侧可登机的人（资格由机场/值机系统决定） */
  boardableNow: Array<{ pax: string; authId: string; couponId: string; flightKey: string; validUntil: string }>;
  /** 仍需柜台处理的事项 */
  pendingCounter: string[];
  summary: {
    units: number;
    effectiveUnits: number;
    conditionalPromiseUnits: number;
    boardablePax: number;
    bagsTotal: number;
    bagsConfirmed: number;
    pendingPayments: number;
  };
}

function routeText(p: PlanCandidate): string {
  return p.segments.map((s) => `${s.flightKey}(${s.from}→${s.to}${s.departTerminal ? '@' + s.departTerminal : ''})`).join(' + ');
}

function effectiveChoiceForUnit(service: RecoveryService, caseId: string, unitId: string): Choice | undefined {
  const choices = [...service.choices.values()].filter((c) => c.caseId === caseId && c.unitId === unitId);
  return choices.filter((c) => c.status === 'EFFECTIVE').sort((a, b) => ts(b.submittedAt) - ts(a.submittedAt))[0]
    ?? choices.sort((a, b) => ts(b.submittedAt) - ts(a.submittedAt))[0];
}

function planById(service: RecoveryService, caseId: string, planId: string): PlanCandidate | undefined {
  for (const up of service.planCase(caseId)) {
    const p = up.candidates.find((c) => c.planId === planId);
    if (p) return p;
  }
  return undefined;
}

export function buildCounterView(service: RecoveryService, caseId: string, atIso?: string): CounterView {
  const c = service.cases.get(caseId);
  if (!c) throw new Error(`CASE_NOT_FOUND ${caseId}`);
  const at = atIso ?? service.nowIso();
  const unitPlans = service.planCase(caseId);
  const boardableNow: CounterView['boardableNow'] = [];
  const pendingCounter: string[] = [];

  const units: CounterUnitView[] = unitPlans.map((up) => {
    const u = up.unit;
    const effChoice = effectiveChoiceForUnit(service, caseId, u.unitId);
    // 生效组合以选择提交时锁定的方案快照为准（接单后舱位占用不应改变行李核对目标）
    const effPlan = (effChoice && service.planSnapshotForChoice(effChoice.choiceId))
      ?? (effChoice ? planById(service, caseId, effChoice.planId) : undefined);
    const isEffective = effChoice?.status === 'EFFECTIVE';

    // 票联清单：每个人还有哪些原服务能用、哪些归原承运人
    const inventory: PaxCouponInventory[] = u.paxKeys.flatMap((pax) =>
      [...service.coupons.values()]
        .filter((cp) => cp.pax === pax)
        .sort((a, b) => a.sequence - b.sequence)
        .map((cp) => {
          const f = service.dataset.flights.find((fl) => fl.key === cp.flightKey);
          let usableNow = false;
          let note = '';
          switch (cp.lifecycle) {
            case 'OPEN':
            case 'RESTORED':
              usableNow = !f?.cancelled;
              note = f?.cancelled ? `${cp.flightKey} 已取消，票联可换开/退款` : `${cp.flightKey} 未取消，可直接使用`;
              break;
            case 'CONTROLLED':
              note = '已交机场控制（C），须核对是否使用并 RELEASE 退回';
              break;
            case 'FLOWN':
              note = '已实际乘机，票联归原承运人，按原分摊结算';
              break;
            case 'EXCHANGED':
              note = `已整联换开为 ${(cp.replacedBy ?? []).join(',')}`;
              break;
            case 'VOID':
              note = '换开作废，新票联无效';
              break;
            case 'REFUNDED':
              note = '未用票联已退款';
              break;
          }
          return {
            couponId: cp.id, flightKey: cp.flightKey, sequence: cp.sequence,
            sourceStatus: cp.status, lifecycle: cp.lifecycle, usableNow,
            retainedByOriginalCarrier: cp.lifecycle === 'FLOWN',
            moneyMinor: cp.fareMinor + cp.taxMinor + cp.serviceMinor, note,
          };
        }),
    );

    // 登机凭据（机场系统事实）
    const boarding = [...service.auths.values()]
      .filter((a) => u.paxKeys.includes(a.pax))
      .map((a) => ({ authId: a.authId, couponId: a.couponId, flightKey: a.flightKey, status: a.status, validUntil: a.validUntil, pax: a.pax }));
    for (const a of boarding) {
      const auth = service.auths.get(a.authId)!;
      const nowMs = ts(at);
      if (auth.status === 'ISSUED' && nowMs >= ts(auth.validFrom) && nowMs <= ts(auth.validUntil)) {
        boardableNow.push({ pax: a.pax, authId: a.authId, couponId: a.couponId, flightKey: a.flightKey, validUntil: a.validUntil });
      }
    }

    // 行李逐件核对（以生效方案为目标；无生效方案时按最新提交方案评估）
    const targetPlan = isEffective && effPlan ? effPlan : up.candidates.find((p) => p.feasible) ?? effPlan;
    const tags = u.paxKeys.flatMap((p) => service.baggage.tagsForPax(p));
    const baggage = service.baggage.evaluateGroup(tags, targetPlan);

    // 承诺级别：人包同到条件未逐件确认 -> 不得给无条件登机承诺
    let promise: CounterUnitView['promise'] = 'NO_PROMISE';
    const promiseReasons: string[] = [];
    if (isEffective) {
      if (u.baggage === 'together') {
        if (baggage.total === 0) {
          promise = 'UNCONDITIONAL';
          promiseReasons.push('该单元无托运行李记录');
        } else if (baggage.allConfirmed) {
          promise = 'UNCONDITIONAL';
          promiseReasons.push('全部行李逐件确认已由实际接管方接手新行程');
        } else {
          promise = 'CONDITIONAL_BAGGAGE';
          for (const item of baggage.items.filter((i) => !i.confirmedForPlan)) {
            promiseReasons.push(`行李 ${item.tag}：${item.reason}`);
          }
        }
      } else {
        promise = 'UNCONDITIONAL';
        promiseReasons.push('旅客选择允许行李分开/延迟交付，客运侧可按所选条件承诺');
      }
    } else {
      promiseReasons.push('尚无已接纳生效的接续组合，不能作出登机承诺');
    }

    if (promise === 'CONDITIONAL_BAGGAGE') {
      pendingCounter.push(`单元 ${u.unitId}（${u.paxKeys.join('+')}）：人包同到条件下仍有行李未确认接手`);
    }
    const controlled = inventory.filter((i) => i.lifecycle === 'CONTROLLED');
    for (const i of controlled) pendingCounter.push(`票联 ${i.couponId}（${i.flightKey}）仍在机场控制，待核对使用并退回`);
    // 换开/原票组合已生效但机场尚未发出有效 BOARDING_AUTH：柜台可办理值机，或给旅客其他接续选择
    if (isEffective) {
      const effectiveCouponIds = new Set<string>();
      if (effChoice?.exchangeRef) {
        const ex = service.exchanges.get(effChoice.exchangeRef);
        for (const nc of ex?.newCoupons ?? []) effectiveCouponIds.add(nc.couponId);
      }
      for (const cp of inventory) {
        if (cp.lifecycle === 'OPEN' && effectiveCouponIds.has(cp.couponId)) effectiveCouponIds.add(cp.couponId);
        if (cp.lifecycle === 'OPEN' && effPlan?.kind === 'existing-coupon' && effPlan.usableCouponIds.includes(cp.couponId)) {
          effectiveCouponIds.add(cp.couponId);
        }
      }
      const validAuthCoupons = new Set(
        boarding.filter((b) => b.status === 'ISSUED' && ts(at) >= ts(service.auths.get(b.authId)!.validFrom) && ts(at) <= ts(service.auths.get(b.authId)!.validUntil))
          .map((b) => b.couponId),
      );
      const missing = [...effectiveCouponIds].filter((id) => !validAuthCoupons.has(id));
      if (missing.length > 0) {
        pendingCounter.push(`单元 ${u.unitId} 组合已生效但票联 ${missing.join(',')} 尚无有效机场登机凭据（BOARDING_AUTH）：柜台可办理值机签发，或向旅客提供其他报价/退款等可执行接续选择`);
      }
    }
    const pendingChoices = [...service.choices.values()].filter((ch) => ch.caseId === caseId && ch.unitId === u.unitId && ['SUBMITTED', 'CARRIER_PENDING', 'RECONCILE', 'BLOCKED'].includes(ch.status));
    for (const ch of pendingChoices) {
      pendingCounter.push(`选择 ${ch.choiceId}（${ch.status}）待处理：${ch.planId}`);
    }

    return {
      unitId: u.unitId, paxKeys: u.paxKeys, adults: u.adults, infants: u.infants,
      bindingReasons: u.bindingReasons, baggageCondition: u.baggage,
      plans: up.candidates.map((p) => ({
        planId: p.planId, kind: p.kind, quoteId: p.quoteId, carrier: p.carrier,
        route: routeText(p), destination: p.destination, arrivesAt: p.arrivesAt,
        feasible: p.feasible,
        actionable: p.feasible && p.quoteState === 'FRESH',
        quoteState: p.quoteState, acceptDeadline: p.acceptDeadline,
        perAdultSettlementMinor: p.perAdultSettlementMinor,
        reasons: p.reasons.map((r) => r.message),
      })),
      rejected: up.rejected.map((r) => ({ ref: r.ref, reasons: r.reasons.map((x) => x.message) })),
      inventory, boarding, promise, promiseReasons, baggage,
      effectiveChoiceId: isEffective ? effChoice?.choiceId : undefined,
      effectivePlanId: isEffective ? effChoice?.planId : undefined,
    };
  });

  const pendingPayments = service.settlement.lines.filter((l) => ['PENDING', 'CLAIMABLE', 'ADJUST_NEXT'].includes(l.status) && l.status !== 'VOID').length;
  if (pendingPayments > 0) pendingCounter.push(`结算台账有 ${pendingPayments} 行待认领/待清算`);

  return {
    caseId, at,
    units, boardableNow, pendingCounter: uniqueStrings(pendingCounter),
    summary: {
      units: units.length,
      effectiveUnits: units.filter((u) => u.effectiveChoiceId).length,
      conditionalPromiseUnits: units.filter((u) => u.promise === 'CONDITIONAL_BAGGAGE').length,
      boardablePax: new Set(boardableNow.map((b) => b.pax)).size,
      bagsTotal: units.reduce((a, u) => a + u.baggage.total, 0),
      bagsConfirmed: units.reduce((a, u) => a + u.baggage.confirmedCount, 0),
      pendingPayments,
    },
  };
}

function uniqueStrings(arr: string[]): string[] {
  return [...new Set(arr)];
}

export function buildShiftSnapshot(service: RecoveryService, batchId: string, atIso: string): ShiftSnapshot {
  const batch = service.batches.get(batchId);
  if (!batch) throw new Error(`BATCH_NOT_FOUND ${batchId}`);
  const view = buildCounterView(service, batch.caseId, atIso);

  const effectiveCombos: ShiftSnapshot['effectiveCombos'] = [];
  for (const u of view.units) {
    if (!u.effectiveChoiceId) continue;
    const choice = service.choices.get(u.effectiveChoiceId)!;
    const exchange = choice.exchangeRef ? service.exchanges.get(choice.exchangeRef) : undefined;
    const boarding = u.boarding.map((b) => ({ couponId: b.couponId, flightKey: b.flightKey, authId: b.authId, status: b.status }));
    effectiveCombos.push({
      unitId: u.unitId,
      paxKeys: u.paxKeys,
      planId: u.effectivePlanId!,
      exchangeRef: choice.exchangeRef,
      bookingRef: choice.bookingRef,
      boarding,
      promise: u.promise,
      promiseReasons: u.promiseReasons,
    });
    void exchange;
  }

  // 未明确的报价：仍在有效期内但未被有效选择采用
  const usedQuoteIds = new Set([...service.choices.values()].filter((c) => c.status === 'EFFECTIVE').map((c) => c.quoteId).filter(Boolean));
  const unresolvedQuotes: ShiftSnapshot['unresolvedQuotes'] = [];
  for (const q of [...service.dataset.quotes, ...service.extraQuotes]) {
    const state = q.supersededBy ? 'SUPERSEDED' : ts(atIso) > ts(q.ticketUntil) ? 'EXPIRED' : ts(atIso) > ts(q.revalidateUntil) ? 'NEEDS_REVALIDATION' : 'FRESH';
    if (state === 'EXPIRED' || state === 'SUPERSEDED') continue;
    if (usedQuoteIds.has(q.quoteId)) continue;
    unresolvedQuotes.push({ quoteId: q.quoteId, carrier: q.carrier, expiresAt: q.ticketUntil, state });
  }
  // 反报价协商
  for (const n of service.negotiations.values()) {
    if (n.status === 'OFFERED') unresolvedQuotes.push({ quoteId: n.quoteId, carrier: 'COUNTER-OFFER', expiresAt: n.at, state: `COUNTER_OFFER ${n.offerMinor} ${n.currency}` });
  }

  const unresolvedHandlings: ShiftSnapshot['unresolvedHandlings'] = [...service.handlings.values()]
    .filter((h) => h.status === 'UNKNOWN' || h.status === 'SUBMITTED' || h.status === 'CREATED')
    .map((h) => ({
      handlingId: h.handlingId,
      kind: h.kind,
      status: h.status,
      note: h.status === 'UNKNOWN' ? '回包断点：按原办理编号 reconcile，禁止二次办理' : '已发指令等待回报/受理',
    }));

  const baggagePending: ShiftSnapshot['baggagePending'] = [];
  for (const u of view.units) {
    for (const item of u.baggage.items.filter((i) => !i.confirmedForPlan)) {
      baggagePending.push({ tag: item.tag, pax: item.pax, reason: item.reason, custodian: item.custodian });
    }
  }

  const paymentPending: ShiftSnapshot['paymentPending'] = service.settlement.lines
    .filter((l) => ['PENDING', 'CLAIMABLE', 'ADJUST_NEXT'].includes(l.status) && l.status !== 'VOID')
    .map((l) => ({ lineId: l.lineId, type: l.type, amountMinor: l.amountMinor, currency: l.currency, status: l.status, evidenceRef: l.evidenceRef }));

  const nextActions: string[] = [];
  if (unresolvedHandlings.some((h) => h.status === 'UNKNOWN')) nextActions.push('核查回包断点办理（reconcileHandling），确认实际使用的座位与票联');
  if (unresolvedHandlings.some((h) => h.status === 'SUBMITTED')) nextActions.push('录入 LG 当日回报或用 RQ bookingRef 查询承运结果');
  if (baggagePending.length) nextActions.push(`逐件跟进 ${baggagePending.length} 件未确认行李的改挂/接管/暂存/取件`);
  if (view.summary.conditionalPromiseUnits) nextActions.push('行李全件确认前，对人包同到旅客只给附条件承诺');
  if (paymentPending.length) nextActions.push(`清算/认领 ${paymentPending.length} 笔款项；已结账期不可改写，冲回/补差滚入下一可用期`);
  for (const p of view.pendingCounter) if (!nextActions.includes(p)) nextActions.push(p);
  if (nextActions.length === 0) nextActions.push('本批次无未决事项；可接待新的不正常航班申请');

  return { at: atIso, effectiveCombos, unresolvedQuotes, unresolvedHandlings, baggagePending, paymentPending, nextActions };
}

/** 供 HTTP/演示使用：授权范围摘要 */
export function scopeSummary(scope: AuthorizationScope): string {
  return `${scope.destinations.join('/')}@${scope.latestArrival} ${scope.baggage} split=${scope.splitAllowed}`;
}
