// 联程航变接续服务（出票航司侧）：值机柜台与保障中心共同接入的应用服务。
// 所有写操作走带原办理编号的指令台账；外部系统以端口注入（默认本地模拟端）。
import type {
  AuthorizationGrant,
  AuthorizationScope,
  BatchState,
  BoardingAuth,
  BaggageScan,
  CarrierReplyRow,
  Choice,
  ClearingConfirmation,
  Coupon,
  Dataset,
  ExchangeCredential,
  FlightKey,
  FlownEvent,
  HandoverRecord,
  HandlingRecord,
  IsoTime,
  PlanCandidate,
  Quote,
  SettlementLine,
  TravelCase,
  TravelCaseInput,
  TravelUnit,
} from '../domain/types.ts';
import { DomainError, idFactory, ts, unique, allocateByShares, quoteToSettlement } from '../domain/primitives.ts';
import { loadFixtureDataset, parseCarrierRepliesCsv } from '../data/fixture.ts';
import { proposeAll, type PlanContext, type UnitPlan } from './planning.ts';
import { SettlementRegister } from './settlement.ts';
import { BaggageManager } from './baggage.ts';
import {
  AirportSystem,
  CarrierDirectory,
  LGCarrier,
  RQCarrier,
  TicketingGateway,
  type CarrierAcceptResult,
  type CarrierPort,
  type VoidReceipt,
} from './systems.ts';
import { checkScopeCovers, effectiveUnitScope } from './authorization.ts';
import { buildCounterView, buildShiftSnapshot } from './views.ts';

export interface ServiceOptions {
  /** 固定时刻（ISO/毫秒）或时钟函数；默认系统时钟 */
  now?: string | number | (() => number);
  dataset?: Dataset;
  carriers?: CarrierDirectory;
}

export interface ChoiceInput {
  caseId: string;
  planId: string;
  channel: Choice['channel'];
  actor: string;
  /** 显式授权凭据；缺省取该单元最新授权 */
  authId?: string;
  /** 柜台办理时的旅客授权凭据号 */
  consentRef?: string;
  at?: IsoTime;
}

export type AcceptOutcome =
  | { stage: 'EFFECTIVE'; choice: Choice; exchange?: ExchangeCredential }
  | { stage: 'CARRIER_PENDING'; choice: Choice; carrier: CarrierAcceptResult }
  | { stage: 'RECONCILE'; choice: Choice; reason: string }
  | { stage: 'CARRIER_REJECTED'; choice: Choice; reason: string }
  | { stage: 'EXISTING'; choice: Choice };

interface ChoiceContext {
  unit: TravelUnit;
  plan: PlanCandidate;
}

interface EventLogEntry {
  at: IsoTime;
  type: string;
  detail: string;
}

export class RecoveryService {
  readonly dataset: Dataset;
  readonly settlement: SettlementRegister;
  readonly baggage: BaggageManager;
  readonly gateway = new TicketingGateway();
  readonly airport = new AirportSystem();
  readonly carriers: CarrierDirectory;

  cases = new Map<string, TravelCase>();
  grants: AuthorizationGrant[] = [];
  choices = new Map<string, Choice>();
  choiceByHandling = new Map<string, string>();
  handlings = new Map<string, HandlingRecord>();
  coupons = new Map<string, Coupon>();
  auths = new Map<string, BoardingAuth>();
  authRevocations: Array<{ revokeRecordId: string; authId: string; at: IsoTime; actor: string; role: string; reason?: string }> = [];
  flown = new Map<string, FlownEvent>();
  exchanges = new Map<string, ExchangeCredential>();
  batches = new Map<string, BatchState>();
  carrierOutcomes = new Map<string, CarrierAcceptResult>();
  quoteUsage = new Map<string, { adults: number; infants: number }>();
  negotiations = new Map<string, { id: string; quoteId: string; offerMinor: number; currency: string; at: IsoTime; status: 'OFFERED' | 'ACCEPTED' | 'REJECTED'; newQuoteId?: string }>();
  events: EventLogEntry[] = [];
  extraQuotes: Dataset['quotes'] = [];

  private choiceIds = idFactory('CH');
  private grantIds = idFactory('AG');
  private handoverIds = idFactory('HO');
  private clock: () => number;

  constructor(opts: ServiceOptions = {}) {
    this.dataset = opts.dataset ?? loadFixtureDataset();
    this.clock =
      typeof opts.now === 'function'
        ? (opts.now as () => number)
        : typeof opts.now === 'number'
          ? () => opts.now as number
          : typeof opts.now === 'string'
            ? () => ts(opts.now as string)
            : () => Date.now();

    for (const c of this.dataset.coupons) this.coupons.set(c.id, { ...c });
    this.settlement = new SettlementRegister(this.dataset.settlementRows);
    this.settlement.registerOriginalBuckets([...this.coupons.values()]);
    this.baggage = new BaggageManager(this.dataset.baggageScans);
    this.carriers = opts.carriers ?? new CarrierDirectory([new RQCarrier(), new LGCarrier()]);

    // 种子：实际承运记录
    for (const b of this.dataset.boarding) {
      this.flown.set(b.recordId, { ...b, revoked: false });
    }
    // 种子：F 票联价值处置归原承运人；C 票联已有 CONTROL
    for (const c of this.dataset.coupons) {
      if (c.lifecycle === 'FLOWN') {
        const b = this.dataset.boarding.find((x) => x.pax === c.pax && x.flightKey === c.flightKey);
        const ev = b?.recordId ?? `SEED-${c.id}`;
        for (const [component, amount] of [['fare', c.fareMinor], ['tax', c.taxMinor], ['service', c.serviceMinor]] as const) {
          if (amount > 0) this.settlement.recordDisposition({ couponId: c.id, component, amountMinor: amount, kind: 'flown', evidenceRef: ev, at: b?.at ?? this.nowIso() });
        }
      }
      if (c.lifecycle === 'CONTROLLED' && c.controlRef) {
        this.airport.control(c.id, c.controlRef, '2027-03-28T05:00:00+02:00', 'checkin-system-seed');
      }
    }
    // 种子：LG 历史回报文件
    const lg = this.carriers.get('LG');
    if (lg.ingestReplies && this.dataset.carrierReplies.length) {
      lg.ingestReplies(this.dataset.carrierReplies);
      for (const r of this.dataset.carrierReplies) {
        this.carrierOutcomes.set(r.opRef, {
          outcome: r.status === 'ACCEPTED' ? 'ACCEPTED' : r.status === 'REJECTED' ? 'REJECTED' : 'UNKNOWN',
          bookingRef: r.bookingRef || undefined,
          ackAt: r.ackAt,
          expiresAt: r.ticketUntil,
          opRef: r.opRef,
        });
      }
    }
    this.log('SERVICE_INIT', `载入交换资料：${this.dataset.coupons.length} 票联 / ${this.dataset.quotes.length} 报价 / ${this.dataset.baggageScans.length} 行李扫描`);
  }

  nowMs(): number {
    return this.clock();
  }
  nowIso(): IsoTime {
    return new Date(this.nowMs()).toISOString();
  }
  private log(type: string, detail: string, at?: IsoTime): void {
    this.events.push({ at: at ?? this.nowIso(), type, detail });
  }

  // ---------------- 申请与授权 ----------------

  openCase(input: TravelCaseInput): TravelCase {
    const known = new Set(this.dataset.travelers.map((t) => t.pax));
    for (const p of input.paxKeys) {
      if (!known.has(p)) throw new DomainError('UNKNOWN_PAX', `旅客 ${p} 不在出票系统旅客资料中`);
    }
    if (this.cases.has(input.travelCase)) {
      throw new DomainError('CASE_EXISTS', `航变申请 ${input.travelCase} 已存在；结果以原办理编号查证`);
    }
    const c: TravelCase = { ...input, id: input.travelCase, createdAt: input.requestedAt };
    this.cases.set(c.id, c);
    this.log('CASE_OPEN', `航变申请 ${c.id}（${input.actor}/${input.channel ?? 'ops'}），旅客 ${input.paxKeys.join('+')}，split=${input.splitAdultGroup}，baggage=${input.baggageConsent}`, input.requestedAt);
    if (input.batchId) this.startBatch({ batchId: input.batchId, caseId: c.id, actor: input.actor, flightKey: input.cancelledFlightKey, at: input.requestedAt });
    return c;
  }

  grantAuthorization(input: {
    pax: string;
    channel: AuthorizationGrant['channel'];
    actor: string;
    scope: AuthorizationScope;
    at?: IsoTime;
    authId?: string;
    consentRef?: string;
  }): AuthorizationGrant {
    const g: AuthorizationGrant = {
      authId: input.authId ?? this.grantIds(),
      pax: input.pax,
      channel: input.channel,
      actor: input.actor,
      scope: input.scope,
      grantedAt: input.at ?? this.nowIso(),
      consentRef: input.consentRef,
    };
    this.grants.push(g);
    this.log('AUTH_GRANT', `${g.authId} ${g.pax}@${g.channel} 授权范围 [${g.scope.destinations.join('/')}] ≤${g.scope.latestArrival} baggage=${g.scope.baggage} split=${g.scope.splitAllowed}`, g.grantedAt);
    return g;
  }

  // ---------------- 方案 ----------------

  planContext(caseId: string, atMs?: number): PlanContext {
    const c = this.cases.get(caseId);
    if (!c) throw new DomainError('CASE_NOT_FOUND', `找不到申请 ${caseId}`);
    const usage = new Map(this.quoteUsage);
    return {
      nowMs: atMs ?? this.nowMs(),
      casePaxKeys: c.paxKeys,
      splitAdultGroup: c.splitAdultGroup,
      cancelledFlightKey: c.cancelledFlightKey,
      caseDestinations: c.allowedDestinations,
      couponById: this.coupons,
      extraQuotes: this.extraQuotes,
      usage,
    };
  }

  planCase(caseId: string, atMs?: number): UnitPlan[] {
    return proposeAll(this.dataset, this.planContext(caseId, atMs));
  }

  findPlan(caseId: string, planId: string): { unitPlan: UnitPlan; candidate: PlanCandidate } {
    for (const up of this.planCase(caseId)) {
      const cand = up.candidates.find((p) => p.planId === planId);
      if (cand) return { unitPlan: up, candidate: cand };
    }
    // 可能在 rejected 中（过期/越权等），一并返回以便给出可执行说明
    for (const up of this.planCase(caseId)) {
      const rej = up.rejected.find((r) => r.ref === planId || `PLAN-${up.unit.unitId}-${r.ref}` === planId);
      if (rej) {
        throw new DomainError('PLAN_NOT_ACTIONABLE', `方案 ${planId} 当前不可办理：${rej.reasons.map((r) => r.message).join('；')}`, rej);
      }
    }
    throw new DomainError('PLAN_NOT_FOUND', `找不到方案 ${planId}`);
  }

  // ---------------- 旅客选择 ----------------

  submitChoice(input: ChoiceInput): Choice {
    const c = this.cases.get(input.caseId);
    if (!c) throw new DomainError('CASE_NOT_FOUND', `找不到申请 ${input.caseId}`);
    const { unitPlan, candidate } = this.findPlan(input.caseId, input.planId);
    const at = input.at ?? this.nowIso();

    // 授权校验：显式 authId 优先，否则取单元有效共同范围
    let scope: AuthorizationScope | null = null;
    if (input.authId) {
      const g = this.grants.find((x) => x.authId === input.authId);
      if (!g) throw new DomainError('AUTH_NOT_FOUND', `授权 ${input.authId} 不存在`);
      if (!unitPlan.unit.paxKeys.includes(g.pax)) {
        throw new DomainError('AUTH_PAX_MISMATCH', `授权 ${input.authId} 属于 ${g.pax}，不能用于单元 ${unitPlan.unit.unitId}（${unitPlan.unit.paxKeys.join('+')}）`);
      }
      scope = g.scope;
    } else {
      scope = effectiveUnitScope(unitPlan.unit, this.grants, ts(at));
    }
    if (!scope) throw new DomainError('NO_AUTHORIZATION', `单元 ${unitPlan.unit.unitId} 没有有效授权，柜台办理须先取得旅客授权`);
    const violations = checkScopeCovers(scope, candidate);
    if (violations.length) throw new DomainError('AUTH_SCOPE_EXCEEDED', `选择超出授权范围：${violations.join('；')}`);

    // 提交时刻再次确认报价未过期（过期报价不得启动新划转）
    if (candidate.kind === 'quote' && candidate.quoteState === 'EXPIRED') {
      throw new DomainError('QUOTE_EXPIRED', `报价 ${candidate.quoteId} 已过期，不能用于新划转`);
    }
    if (candidate.kind === 'quote' && candidate.quoteState === 'SUPERSEDED') {
      throw new DomainError('QUOTE_SUPERSEDED', `报价 ${candidate.quoteId} 已被新报价取代`);
    }

    const choice: Choice = {
      choiceId: this.choiceIds(),
      caseId: c.id,
      unitId: unitPlan.unit.unitId,
      paxKeys: [...unitPlan.unit.paxKeys],
      planId: candidate.planId,
      quoteId: candidate.quoteId,
      channel: input.channel,
      actor: input.actor,
      authId: input.authId ?? this.grants.filter((g) => unitPlan.unit.paxKeys.includes(g.pax)).at(-1)?.authId ?? 'IMPLIED',
      submittedAt: at,
      status: 'SUBMITTED',
      history: [{ at, event: 'CHOICE_SUBMITTED', detail: `选择 ${candidate.planId}（${candidate.kind}${candidate.quoteId ? '/' + candidate.quoteId : ''}）` }],
    };
    this.choices.set(choice.choiceId, choice);
    this.choiceContexts.set(choice.choiceId, { unit: unitPlan.unit, plan: candidate });
    this.log('CHOICE_SUBMIT', `${choice.choiceId} 单元 ${choice.unitId} -> ${choice.planId}（${input.channel}/${input.actor}）`, at);
    return choice;
  }

  private choiceContexts = new Map<string, ChoiceContext>();

  getChoice(choiceId: string): Choice {
    const ch = this.choices.get(choiceId);
    if (!ch) throw new DomainError('CHOICE_NOT_FOUND', `选择 ${choiceId} 不存在`);
    return ch;
  }

  /** 旅客提交选择时锁定的方案快照（不受后续舱位占用/重新规划影响） */
  planSnapshotForChoice(choiceId: string): PlanCandidate | undefined {
    return this.choiceContexts.get(choiceId)?.plan;
  }

  // ---------------- 接纳选择（编排） ----------------

  acceptChoice(choiceId: string, handlingId: string, opts: { loseExchangeResponse?: boolean; at?: IsoTime } = {}): AcceptOutcome {
    const choice = this.getChoice(choiceId);
    const at = opts.at ?? this.nowIso();
    if (choice.status === 'EFFECTIVE' && choice.handlingId === handlingId) {
      return { stage: 'EFFECTIVE', choice, exchange: this.exchanges.get(choice.exchangeRef!) };
    }
    if (this.choiceByHandling.has(handlingId) && this.choiceByHandling.get(handlingId) !== choiceId) {
      throw new DomainError('HANDLING_ID_REUSED', `办理编号 ${handlingId} 已属于另一个选择；所有结果以原办理编号查证`);
    }
    const ctx = this.choiceContexts.get(choiceId)!;
    const { candidate } = this.findPlan(choice.caseId, choice.planId);
    const h = this.ensureHandling(handlingId, choice.caseId, choiceId, 'ACCEPT_PLAN', { planId: choice.planId, at }, at);

    // 已生效组合的幂等重放
    if (choice.status === 'EFFECTIVE') {
      return { stage: 'EFFECTIVE', choice, exchange: this.exchanges.get(choice.exchangeRef!) };
    }
    if (choice.status === 'VOIDED') throw new DomainError('CHOICE_VOIDED', `选择 ${choiceId} 已随换开作废，不能重复接纳`);

    // 授权在接纳时仍须覆盖方案（更窄授权若已生效且覆盖则通过；不覆盖则拒绝，但不破坏既已生效的其他组合）
    const scope = effectiveUnitScope(ctx.unit, this.grants, ts(at));
    if (scope) {
      const v = checkScopeCovers(scope, candidate);
      if (v.length) throw new DomainError('AUTH_SCOPE_NARROWED', `当前有效授权范围已收窄，不能接纳该选择：${v.join('；')}`);
    }

    if (candidate.kind === 'existing-coupon') {
      const couponId = candidate.usableCouponIds[0];
      const coupon = this.coupons.get(couponId)!;
      if (coupon.lifecycle !== 'OPEN' && coupon.lifecycle !== 'RESTORED') {
        throw new DomainError('COUPON_NOT_USABLE', `原票联 ${couponId} 当前状态 ${coupon.lifecycle}，不能直接使用`);
      }
      choice.status = 'EFFECTIVE';
      choice.handlingId = handlingId;
      choice.history.push({ at, event: 'EXISTING_COUPON_USED', detail: `旅客直接使用仍可用原票联 ${couponId}（${coupon.flightKey}）` });
      this.choiceByHandling.set(handlingId, choiceId);
      h.status = 'DONE';
      h.result = { kind: 'existing-coupon', couponId };
      this.markBatchUnit(choice, 'DONE', `使用原票联 ${couponId} 接续 ${candidate.segments.map((s) => s.flightKey).join('→')}`, at, [handlingId], []);
      this.log('CHOICE_EFFECTIVE', `${choice.choiceId} 生效：原票联 ${couponId}`, at);
      return { stage: 'EXISTING', choice };
    }

    // quote 方案
    const quote = this.dataset.quotes.find((q) => q.quoteId === candidate.quoteId)
      ?? this.extraQuotes.find((q) => q.quoteId === candidate.quoteId);
    if (!quote) throw new DomainError('QUOTE_NOT_FOUND', `报价 ${candidate.quoteId} 不存在`);
    if (candidate.quoteState === 'EXPIRED' || ts(at) > ts(quote.ticketUntil)) {
      throw new DomainError('QUOTE_EXPIRED', `报价 ${quote.quoteId} 已过期（ticketUntil ${quote.ticketUntil}），不得启动新划转`);
    }
    if (candidate.quoteState === 'NEEDS_REVALIDATION') {
      throw new DomainError('QUOTE_REVALIDATION_REQUIRED', `报价 ${quote.quoteId} 已过 revalidateUntil，须先重新核价核舱并取得新报价`);
    }

    // 待换开旧票联必须已从机场控制退回（OPEN）
    for (const oldId of candidate.oldCouponIds) {
      const old = this.coupons.get(oldId);
      if (!old) throw new DomainError('COUPON_NOT_FOUND', `旧票联 ${oldId} 不存在`);
      if (old.lifecycle === 'CONTROLLED') {
        throw new DomainError('COUPON_CONTROLLED', `原票联 ${oldId} 仍在机场控制（C），须先核对使用情况并 RELEASE 退回后才能换开`, { couponId: oldId, controlRef: old.controlRef });
      }
      if (old.lifecycle !== 'OPEN' && old.lifecycle !== 'RESTORED') {
        throw new DomainError('COUPON_LIFECYCLE_BLOCKED', `旧票联 ${oldId} 状态 ${old.lifecycle}，不可换开`);
      }
    }

    const port = this.carriers.get(quote.carrier);
    this.choiceByHandling.set(handlingId, choiceId);
    choice.handlingId = handlingId;

    // LG 等文件渠道：先请求，等待回报文件；RQ：同步受理
    const existingCarrier = this.carrierOutcomes.get(handlingId);
    let carrierRes: CarrierAcceptResult | undefined = existingCarrier;
    if (!carrierRes || carrierRes.outcome === 'PENDING') {
      carrierRes = port.requestAccept({ handlingId, quote, unit: ctx.unit, nowIso: at });
      this.carrierOutcomes.set(handlingId, carrierRes);
    }

    if (carrierRes.outcome === 'PENDING') {
      choice.status = 'CARRIER_PENDING';
      choice.history.push({ at, event: 'CARRIER_REQUESTED', detail: `${quote.carrier} 渠道已发请求 opRef=${handlingId}，等待当日回报` });
      h.status = 'SUBMITTED';
      this.markBatchUnit(choice, 'IN_PROGRESS', `已请求 ${quote.carrier} 座位（opRef ${handlingId}），等待回报`, at, [handlingId], []);
      this.log('CARRIER_PENDING', `${choice.choiceId} -> ${quote.carrier} ${handlingId} 等待回报`, at);
      return { stage: 'CARRIER_PENDING', choice, carrier: carrierRes };
    }
    if (carrierRes.outcome === 'REJECTED' || carrierRes.outcome === 'UNKNOWN' && !carrierRes.bookingRef) {
      if (carrierRes.outcome === 'REJECTED') {
        choice.status = 'BLOCKED';
        h.status = 'FAILED';
        choice.history.push({ at, event: 'CARRIER_REJECTED', detail: carrierRes.reason ?? '合作航司拒绝' });
        this.markBatchUnit(choice, 'BLOCKED', `合作航司拒绝：${carrierRes.reason ?? ''}`, at, [handlingId], []);
        return { stage: 'CARRIER_REJECTED', choice, reason: carrierRes.reason ?? 'REJECTED' };
      }
    }
    if (carrierRes.outcome === 'ACCEPTED' && carrierRes.bookingRef) {
      choice.bookingRef = carrierRes.bookingRef;
      return this.executeExchange(choice, candidate, quote, handlingId, carrierRes.bookingRef, opts, at, h);
    }
    // UNKNOWN 且无 bookingRef：进入核查，不第二次办理
    choice.status = 'RECONCILE';
    h.status = 'UNKNOWN';
    return { stage: 'RECONCILE', choice, reason: '承运回报 UNKNOWN，按原办理编号核查' };
  }

  private ensureHandling(handlingId: string, caseId: string, choiceId: string, kind: HandlingRecord['kind'], payload: unknown, at: IsoTime): HandlingRecord {
    const exist = this.handlings.get(handlingId);
    if (exist) {
      exist.replays += 1;
      return exist;
    }
    const h: HandlingRecord = {
      handlingId, caseId, choiceId, kind, payload,
      status: 'CREATED', createdAt: at, updatedAt: at, replays: 0,
    };
    this.handlings.set(handlingId, h);
    return h;
  }

  /** 执行出票端 EXCHANGE；回包丢失时转为 RECONCILE，指令台账保留已执行凭据 */
  private executeExchange(
    choice: Choice,
    candidate: PlanCandidate,
    quote: Dataset['quotes'][number],
    handlingId: string,
    bookingRef: string,
    opts: { loseExchangeResponse?: boolean } | undefined,
    at: IsoTime,
    h: HandlingRecord,
  ): AcceptOutcome {
    const ctx = this.choiceContexts.get(choice.choiceId)!;
    if (opts?.loseExchangeResponse) this.gateway.loseResponseFor.add(handlingId);

    const maxCouponNo = new Map<string, number>();
    for (const c of this.coupons.values()) {
      maxCouponNo.set(c.ticketNo, Math.max(maxCouponNo.get(c.ticketNo) ?? 0, c.couponNo));
    }
    const items = candidate.oldCouponIds.map((oldId) => {
      const old = this.coupons.get(oldId)!;
      return {
        pax: old.pax,
        oldCouponId: oldId,
        ticketNo: old.ticketNo,
        segments: quote.segmentKeys.map((k, i) => ({ flightKey: k, segmentIndex: i })),
      };
    });

    let receipt: ExchangeCredential;
    try {
      receipt = this.gateway.exchange({
        handlingId, caseId: choice.caseId, quoteId: quote.quoteId, carrier: quote.carrier,
        bookingRef, nowIso: at, items, maxCouponNo,
      });
    } catch (e) {
      if (e instanceof DomainError && e.code === 'EXCHANGE_RESPONSE_LOST') {
        h.status = 'UNKNOWN';
        h.updatedAt = at;
        choice.status = 'RECONCILE';
        choice.history.push({ at, event: 'EXCHANGE_RESPONSE_LOST', detail: '换开指令已受理但回包未达；先按原办理编号核查座位与票联，禁止二次办理' });
        this.markBatchUnit(choice, 'WAITING_RECONCILE', `换开回包断点 ${handlingId}，待核查`, at, [handlingId], []);
        this.log('EXCHANGE_LOST', `${handlingId} 回包丢失，进入核查`, at);
        return { stage: 'RECONCILE', choice, reason: e.message };
      }
      throw e;
    }

    this.applyExchangeReceipt(receipt, choice, ctx.unit, quote, at);
    h.status = 'DONE';
    h.updatedAt = at;
    h.result = receipt;
    choice.status = 'EFFECTIVE';
    choice.exchangeRef = receipt.exchangeRef;
    choice.bookingRef = bookingRef;
    choice.history.push({ at, event: 'EXCHANGE_RECEIVED', detail: `换开凭据 ${receipt.exchangeRef}：${receipt.newCoupons.length} 张新票联` });
    this.markBatchUnit(choice, 'DONE', `换开 ${receipt.exchangeRef} 生效，新票联 ${receipt.newCoupons.map((n) => n.couponId).join(',')}`, at, [handlingId], [receipt.exchangeRef]);
    this.log('CHOICE_EFFECTIVE', `${choice.choiceId} 换开生效 ${receipt.exchangeRef} booking=${bookingRef}`, at);
    return { stage: 'EFFECTIVE', choice, exchange: receipt };
  }

  /** 将换开回执（或核查到的网关凭据）应用到票联/结算台账；幂等 */
  applyExchangeReceipt(receipt: ExchangeCredential, choice: Choice, unit: TravelUnit, quote: Quote, at: IsoTime): ExchangeCredential {
    const existing = this.exchanges.get(receipt.exchangeRef);
    if (existing) return existing;
    this.exchanges.set(receipt.exchangeRef, receipt);

    const infantSet = new Set(unit.infants);
    const roleMap = new Map<string, 'adult' | 'infant'>([...unit.adults.map((p) => [p, 'adult' as const]), ...unit.infants.map((p) => [p, 'infant' as const])]);

    for (const old of receipt.oldCoupons) {
      const oldCoupon = this.coupons.get(old.couponId);
      if (oldCoupon) {
        oldCoupon.lifecycle = 'EXCHANGED';
        oldCoupon.replacedBy = receipt.newCoupons.filter((n) => n.pax === old.pax).map((n) => n.couponId);
        for (const [component, amount] of [['fare', oldCoupon.fareMinor], ['tax', oldCoupon.taxMinor], ['service', oldCoupon.serviceMinor]] as const) {
          if (amount > 0) this.settlement.recordDisposition({ couponId: old.couponId, component, amountMinor: amount, kind: 'exchange-applied', evidenceRef: receipt.exchangeRef, at });
        }
      }
    }
    for (const nc of receipt.newCoupons) {
      const [ticketNo, couponNoStr] = nc.couponId.split('/');
      const seg = quote.segmentKeys[nc.segmentIndex];
      const amounts = this.segmentAmountsFor(quote, roleMap.get(nc.pax) === 'infant' ? 0 : 1);
      const coupon: Coupon = {
        id: nc.couponId,
        ticketNo,
        couponNo: Number(couponNoStr),
        sequence: nc.segmentIndex + 1,
        pax: nc.pax,
        flightKey: nc.flightKey,
        status: 'O',
        lifecycle: 'OPEN',
        fareMinor: amounts[nc.segmentIndex] ?? 0,
        taxMinor: 0,
        serviceMinor: 0,
        replaces: receipt.oldCoupons.filter((o) => o.pax === nc.pax).map((o) => o.couponId),
        originExchangeRef: receipt.exchangeRef,
      };
      this.coupons.set(nc.couponId, coupon);
      void seg;
    }

    this.settlement.addContinuationForExchange({ exchange: receipt, quote, paxAdultCountByPax: roleMap, nowIso: at, period: at.slice(0, 7) || this.nowIso().slice(0, 7) });
    const u = this.quoteUsage.get(quote.quoteId) ?? { adults: 0, infants: 0 };
    u.adults += unit.adults.length;
    u.infants += unit.infants.length;
    this.quoteUsage.set(quote.quoteId, u);
    this.log('EXCHANGE_APPLIED', `${receipt.exchangeRef} 应用：旧联 ${receipt.oldCoupons.map((o) => o.couponId).join(',')} -> 新联 ${receipt.newCoupons.map((n) => n.couponId).join(',')}`, at);
    return receipt;
  }

  /** 报价总额按份额+尾差分摊到段（结算币） */
  segmentAmountsFor(quote: Quote, adultCount: number): number[] {
    if (adultCount === 0) return quote.segmentShares.map(() => 0);
    const total = quoteToSettlement(quote.fareMinor, quote.fx) * adultCount;
    return allocateByShares(total, quote.segmentShares);
  }

  /** 按原办理编号核查断点指令：承运回报 + 出票凭据，绝不以第二次办理探测 */
  reconcileHandling(handlingId: string): {
    handling: HandlingRecord;
    carrier: unknown;
    exchangeFound: boolean;
    applied: boolean;
    choiceStatus?: string;
  } {
    const h = this.handlings.get(handlingId);
    if (!h) throw new DomainError('HANDLING_NOT_FOUND', `没有原办理编号 ${handlingId}`);
    const choiceId = this.choiceByHandling.get(handlingId) ?? h.choiceId;
    const choice = choiceId ? this.choices.get(choiceId) : undefined;
    const ctx = choice ? this.choiceContexts.get(choice.choiceId) : undefined;

    // 1) 承运侧核查
    let carrier: unknown = this.carrierOutcomes.get(handlingId) ?? null;
    if (ctx) {
      const quote = this.dataset.quotes.find((q) => q.quoteId === ctx.plan.quoteId) ?? this.extraQuotes.find((q) => q.quoteId === ctx.plan.quoteId);
      if (quote) {
        const port: CarrierPort = this.carriers.get(quote.carrier);
        if (port.queryableByBooking && choice?.bookingRef) {
          const b = port.queryBooking(choice.bookingRef);
          carrier = { channel: 'RQ-query', booking: b ? { ref: b.bookingRef, status: b.status } : null };
        } else if (quote.carrier === 'LG') {
          const row = (port as LGCarrier).replyByOp?.(handlingId);
          carrier = row
            ? { channel: 'LG-report', batchId: row.batchId, batchComplete: row.batchComplete, opRef: row.opRef, status: row.status, bookingRef: row.bookingRef, ackAt: row.ackAt }
            : { channel: 'LG-report', status: 'WAITING_REPORT', note: '当日回报文件尚未列出该 opRef；批次未完成也不能推断拒绝' };
        }
      }
    }

    // 2) 出票侧核查：按原办理编号查网关已执行凭据
    const receipt = this.gateway.findByHandling(handlingId);
    let applied = false;
    if (receipt && choice && ctx && !this.exchanges.has(receipt.exchangeRef)) {
      const quote = this.dataset.quotes.find((q) => q.quoteId === ctx.plan.quoteId) ?? this.extraQuotes.find((q) => q.quoteId === ctx.plan.quoteId)!;
      this.applyExchangeReceipt(receipt, choice, ctx.unit, quote, this.nowIso());
      choice.status = 'EFFECTIVE';
      choice.exchangeRef = receipt.exchangeRef;
      if (receipt.bookingRef) choice.bookingRef = receipt.bookingRef;
      choice.history.push({ at: this.nowIso(), event: 'RECONCILED', detail: `按原办理编号核查到换开凭据 ${receipt.exchangeRef}，已补入账本（幂等）` });
      this.markBatchUnit(choice, 'DONE', `核查补入换开 ${receipt.exchangeRef}`, this.nowIso(), [handlingId], [receipt.exchangeRef]);
      h.status = 'DONE';
      applied = true;
    } else if (receipt && choice?.status === 'RECONCILE') {
      // 凭据已在账本（极端重入）
      choice.status = 'EFFECTIVE';
      h.status = 'DONE';
      applied = true;
    } else if (!receipt) {
      h.status = 'UNKNOWN';
    }

    this.log('RECONCILE', `${handlingId} 核查：carrier=${JSON.stringify(carrier)} exchange=${!!receipt} applied=${applied}`);
    return { handling: h, carrier, exchangeFound: !!receipt, applied, choiceStatus: choice?.status };
  }

  /** 录入合作航司回报文件（CSV 同 carrier-replies.csv 格式）或行对象 */
  ingestCarrierReplies(input: string | CarrierReplyRow[]): { batchId: string; batchComplete: boolean; applied: number }[] {
    const rows = typeof input === 'string' ? parseCarrierRepliesCsv(input) : input;
    const lg = this.carriers.get('LG') as LGCarrier;
    const summary = lg.ingestReplies(rows);
    for (const r of rows) {
      this.carrierOutcomes.set(r.opRef, {
        outcome: r.status === 'ACCEPTED' ? 'ACCEPTED' : r.status === 'REJECTED' ? 'REJECTED' : 'UNKNOWN',
        bookingRef: r.bookingRef || undefined,
        ackAt: r.ackAt,
        expiresAt: r.ticketUntil,
        opRef: r.opRef,
      });
      const choiceId = this.choiceByHandling.get(r.opRef);
      const choice = choiceId ? this.choices.get(choiceId) : undefined;
      if (!choice) continue;
      if (r.status === 'ACCEPTED' && r.bookingRef) {
        choice.bookingRef = r.bookingRef;
        choice.history.push({ at: r.ackAt, event: 'CARRIER_ACCEPTED', detail: `批次 ${r.batchId}（complete=${r.batchComplete}）回报 ACCEPTED bookingRef=${r.bookingRef}` });
        // 回报到达后继续出票换开步骤
        const ctx = this.choiceContexts.get(choice.choiceId)!;
        const quote = this.dataset.quotes.find((q) => q.quoteId === ctx.plan.quoteId) ?? this.extraQuotes.find((q) => q.quoteId === ctx.plan.quoteId)!;
        const out = this.executeExchange(choice, ctx.plan, quote, r.opRef, r.bookingRef, undefined, r.ackAt, this.ensureHandling(r.opRef, choice.caseId, choice.choiceId, 'ACCEPT_PLAN', {}, r.ackAt));
        if (out.stage === 'EFFECTIVE') this.log('CARRIER_REPLY_APPLIED', `${r.opRef} 回报后换开生效`);
      } else if (r.status === 'REJECTED') {
        choice.status = 'BLOCKED';
        choice.history.push({ at: r.ackAt, event: 'CARRIER_REJECTED', detail: `批次 ${r.batchId} 回报 REJECTED` });
        this.handlings.get(r.opRef) && (this.handlings.get(r.opRef)!.status = 'FAILED');
        this.markBatchUnit(choice, 'BLOCKED', '合作航司日报回报 REJECTED', r.ackAt, [r.opRef], []);
      }
    }
    this.log('CARRIER_REPLIES_INGEST', `录入 ${rows.length} 行回报：${summary.map((s) => `${s.batchId}/${s.batchComplete}`).join(', ')}`);
    return summary;
  }

  // ---------------- 机场控制 / 登机凭据 ----------------

  /** 录入值机系统 CONTROL 回报（旧票联交机场） */
  controlCoupon(couponId: string, input: { controlRef: string; at?: IsoTime; actor?: string }): Coupon {
    const c = this.coupons.get(couponId);
    if (!c) throw new DomainError('COUPON_NOT_FOUND', `票联 ${couponId} 不存在`);
    const at = input.at ?? this.nowIso();
    this.airport.control(couponId, input.controlRef, at, input.actor);
    c.lifecycle = 'CONTROLLED';
    c.controlRef = input.controlRef;
    this.log('CONTROL', `${couponId} 交机场控制 ${input.controlRef}`, at);
    return c;
  }

  /** 核对 C 票联是否已实际使用（有效 FLOWN 登机表） */
  verifyCouponUsage(couponId: string): { used: boolean; evidence?: string; detail: string } {
    const c = this.coupons.get(couponId);
    if (!c) throw new DomainError('COUPON_NOT_FOUND', `票联 ${couponId} 不存在`);
    const flown = [...this.flown.values()].find((f) => f.pax === c.pax && f.flightKey === c.flightKey && !f.revoked);
    if (flown) return { used: true, evidence: flown.recordId, detail: `${c.pax} 在 ${c.flightKey} 有有效实际登机 ${flown.recordId}` };
    const auth = [...this.auths.values()].find((a) => a.pax === c.pax && a.flightKey === c.flightKey && a.status === 'ISSUED');
    if (auth) return { used: true, evidence: auth.authId, detail: `${c.pax} 在 ${c.flightKey} 有有效登机凭据 ${auth.authId}` };
    return { used: false, detail: `${c.pax} 在 ${c.flightKey} 无有效登机/乘机记录` };
  }

  /** RELEASE：未用票联从机场控制退回出票系统，并引用本次 CONTROL；已使用不得退回换开 */
  releaseCoupon(couponId: string, input: { controlRef: string; releaseRef?: string; at?: IsoTime; actor?: string }): Coupon {
    const c = this.coupons.get(couponId);
    if (!c) throw new DomainError('COUPON_NOT_FOUND', `票联 ${couponId} 不存在`);
    const usage = this.verifyCouponUsage(couponId);
    if (usage.used) {
      throw new DomainError('COUPON_USED_CONTROL', `${couponId} 已使用（${usage.evidence}），F 状态票联归原承运人，不能退回换开`, usage);
    }
    const at = input.at ?? this.nowIso();
    const releaseRef = input.releaseRef ?? `REL-${couponId}`;
    this.airport.release(couponId, input.controlRef, releaseRef, at, input.actor);
    c.lifecycle = 'OPEN';
    c.controlRef = undefined;
    this.log('RELEASE', `${couponId} 凭 ${releaseRef}（引用 CONTROL ${input.controlRef}）退回出票系统`, at);
    return c;
  }

  issueBoardingAuth(input: {
    authId: string; couponId: string; validFrom: IsoTime; validUntil: IsoTime; at?: IsoTime;
  }): BoardingAuth {
    const c = this.coupons.get(input.couponId);
    if (!c) throw new DomainError('COUPON_NOT_FOUND', `票联 ${input.couponId} 不存在`);
    if (this.auths.has(input.authId)) throw new DomainError('AUTH_ID_EXISTS', `登机凭据 ${input.authId} 已存在`);
    const at = input.at ?? this.nowIso();
    const auth: BoardingAuth = {
      authId: input.authId, couponId: c.id, pax: c.pax, flightKey: c.flightKey,
      issuedAt: at, validFrom: input.validFrom, validUntil: input.validUntil, status: 'ISSUED',
    };
    this.auths.set(auth.authId, auth);
    this.airport.authIds.add(auth.authId);
    this.log('BOARDING_AUTH', `${auth.authId} 为 ${c.pax}/${c.id}/${c.flightKey} 签发登机凭据`, at);
    return auth;
  }

  /**
   * 撤销登机凭据：机场端只接受旅客本人或机组。
   * 撤销使用独立记录 id 并引用原登机 id；不自动恢复票联为可用。
   */
  revokeBoardingAuth(input: {
    authId: string; revokeRecordId: string; actor: string; role: 'passenger' | 'crew';
    at?: IsoTime; reason?: string;
  }): BoardingAuth {
    const auth = this.auths.get(input.authId);
    if (!auth) throw new DomainError('AUTH_NOT_FOUND', `登机凭据 ${input.authId} 不存在`);
    if (auth.status === 'REVOKED') return auth;
    if (input.role === 'passenger' && input.actor !== `passenger:${auth.pax}`) {
      throw new DomainError('REVOCATION_NOT_AUTHORIZED', `机场只接受旅客本人（passenger:${auth.pax}）或机组撤销 ${auth.authId}`);
    }
    if (input.role !== 'passenger' && input.role !== 'crew') {
      throw new DomainError('REVOCATION_NOT_AUTHORIZED', `角色 ${input.role} 无权撤销登机凭据`);
    }
    const at = input.at ?? this.nowIso();
    auth.status = 'REVOKED';
    auth.revokeRecordId = input.revokeRecordId;
    auth.revokedAt = at;
    auth.revokeActor = input.actor;
    auth.revokeRole = input.role;
    auth.revokeReason = input.reason;
    this.authRevocations.push({ revokeRecordId: input.revokeRecordId, authId: auth.authId, at, actor: input.actor, role: input.role, reason: input.reason });
    this.airport.revokeIds.add(input.revokeRecordId);
    this.log('BOARDING_REVOKE', `${input.revokeRecordId} 撤销 ${auth.authId}（${input.role}/${input.actor}）`, at);
    return auth;
  }

  /** 录入实际承运 FLOWN（重复相同记录沿用同一 id；同 id 不同事实拒绝） */
  ingestFlown(event: FlownEvent): FlownEvent {
    const exist = this.flown.get(event.recordId);
    if (exist) {
      if (JSON.stringify(exist) !== JSON.stringify(event)) throw new DomainError('RECORD_ID_CONFLICT', `登机记录 ${event.recordId} 同 id 附不同事实`);
      return exist;
    }
    this.flown.set(event.recordId, event);
    const coupon = [...this.coupons.values()].find((c) => c.pax === event.pax && c.flightKey === event.flightKey);
    if (coupon && (coupon.lifecycle === 'OPEN' || coupon.lifecycle === 'CONTROLLED')) {
      coupon.lifecycle = 'FLOWN';
      coupon.status = 'F';
      for (const [component, amount] of [['fare', coupon.fareMinor], ['tax', coupon.taxMinor], ['service', coupon.serviceMinor]] as const) {
        if (amount > 0) this.settlement.recordDisposition({ couponId: coupon.id, component, amountMinor: amount, kind: 'flown', evidenceRef: event.recordId, at: event.at });
      }
    }
    this.log('FLOWN', `${event.recordId} ${event.pax} ${event.flightKey} 实际承运`, event.at);
    return event;
  }

  /** 撤销已结账/已登记的实际登机：附原登记 id，不自动恢复原航段票联 */
  revokeFlown(input: { recordId: string; revokeRecordId: string; actor: string; role: 'passenger' | 'crew' | 'airport-audit'; at?: IsoTime; reason?: string }): FlownEvent {
    const ev = this.flown.get(input.recordId);
    if (!ev) throw new DomainError('FLOWN_NOT_FOUND', `实际登机记录 ${input.recordId} 不存在`);
    if (ev.revoked) return ev;
    const at = input.at ?? this.nowIso();
    ev.revoked = true;
    ev.revokeRecordId = input.revokeRecordId;
    ev.revokedAt = at;
    ev.revokeActor = input.actor;
    ev.revokeRole = input.role;
    ev.reason = input.reason;
    this.log('FLOWN_REVOKE', `${input.revokeRecordId} 撤销原登机 ${input.recordId}（不恢复票联）`, at);
    return ev;
  }

  // ---------------- 作废换开 / 退款 ----------------

  voidExchange(exchangeRef: string, handlingId: string, input: { actor: string; at?: IsoTime; reason?: string }): VoidReceipt {
    const cred = this.exchanges.get(exchangeRef) ?? this.gateway.findByRef(exchangeRef);
    if (!cred) throw new DomainError('EXCHANGE_NOT_FOUND', `换开凭据 ${exchangeRef} 不存在`);
    if (cred.status === 'VOIDED') return this.gateway.voidExchange(exchangeRef, handlingId, input.at ?? this.nowIso(), input.reason);

    // 使用约束：新票联任一航段已实际使用 -> 只能改后续服务
    for (const nc of cred.newCoupons) {
      const flown = [...this.flown.values()].find((f) => f.pax === nc.pax && f.flightKey === nc.flightKey && !f.revoked);
      if (flown) throw new DomainError('EXCHANGE_USED', `替代段 ${nc.flightKey}（${nc.couponId}）已实际乘机 ${flown.recordId}，只能改后续服务，不能作废该换开`);
      const activeAuth = [...this.auths.values()].find((a) => a.couponId === nc.couponId && a.status === 'ISSUED');
      if (activeAuth) throw new DomainError('BOARDING_AUTH_ACTIVE', `新票联 ${nc.couponId} 已有有效登机凭据 ${activeAuth.authId}；须先由本人或机组撤销后再作废换开`);
    }

    const at = input.at ?? this.nowIso();
    const receipt = this.gateway.voidExchange(exchangeRef, handlingId, at, input.reason);
    this.exchanges.set(exchangeRef, cred);
    this.settlement.voidContinuationLines(exchangeRef, at);

    // 冲回原票组件的换开应用，恢复原票联
    for (const old of cred.oldCoupons) {
      const oc = this.coupons.get(old.couponId);
      if (oc) {
        for (const [component, amount] of [['fare', oc.fareMinor], ['tax', oc.taxMinor], ['service', oc.serviceMinor]] as const) {
          if (amount > 0) this.settlement.recordDisposition({ couponId: old.couponId, component, amountMinor: amount, kind: 'exchange-reversed', evidenceRef: receipt.voidRef, at });
        }
        oc.lifecycle = 'RESTORED';
      }
    }
    for (const nc of cred.newCoupons) {
      const ncCoupon = this.coupons.get(nc.couponId);
      if (ncCoupon) ncCoupon.lifecycle = 'VOID';
    }
    if (cred.bookingRef) this.carriers.get(cred.carrier).cancelBooking(cred.bookingRef, at);

    const choice = [...this.choices.values()].find((ch) => ch.exchangeRef === exchangeRef);
    if (choice) {
      choice.status = 'VOIDED';
      choice.history.push({ at, event: 'EXCHANGE_VOIDED', detail: `凭 ${receipt.voidRef} 作废换开 ${exchangeRef}，原票联恢复` });
      this.markBatchUnit(choice, 'BLOCKED', `换开已作废 ${receipt.voidRef}，等待新选择`, at, [handlingId], [exchangeRef]);
      const ctx = this.choiceContexts.get(choice.choiceId);
      if (ctx) {
        const u = this.quoteUsage.get(ctx.plan.quoteId!);
        if (u) {
          u.adults = Math.max(0, u.adults - ctx.unit.adults.length);
          u.infants = Math.max(0, u.infants - ctx.unit.infants.length);
        }
      }
    }
    const h = this.ensureHandling(handlingId, cred.caseId, choice?.choiceId ?? '', 'VOID_EXCHANGE', { exchangeRef }, at);
    h.status = 'DONE';
    h.result = receipt;
    this.log('EXCHANGE_VOID', `${exchangeRef} 作废（${receipt.voidRef}）`, at);
    return receipt;
  }

  refundCoupon(couponId: string, input: { refundRef: string; at?: IsoTime; period?: string; components?: Array<'fare' | 'tax' | 'service'> }): SettlementLine[] {
    const c = this.coupons.get(couponId);
    if (!c) throw new DomainError('COUPON_NOT_FOUND', `票联 ${couponId} 不存在`);
    if (c.lifecycle === 'REFUNDED') throw new DomainError('COUPON_REFUNDED', `票联 ${couponId} 已退款`);
    if (c.lifecycle !== 'OPEN' && c.lifecycle !== 'RESTORED') {
      throw new DomainError('COUPON_NOT_REFUNDABLE', `票联 ${couponId} 状态 ${c.lifecycle}，不可退款（已用票联归原承运人）`);
    }
    const at = input.at ?? this.nowIso();
    const period = input.period ?? at.slice(0, 7);
    const lines = this.settlement.addRefundForCoupon({ coupon: c, refundRef: input.refundRef, atIso: at, period, components: input.components });
    c.lifecycle = 'REFUNDED';
    this.log('REFUND', `${couponId} 退款凭据 ${input.refundRef}：${lines.reduce((a, l) => a + l.amountMinor, 0)} ${lines[0]?.currency ?? ''}`, at);
    return lines;
  }

  // ---------------- 反报价 / 新报价 ----------------

  submitCounterOffer(input: { caseId: string; planId: string; offerMinor: number; currency?: string; actor: string; at?: IsoTime }): { negotiationId: string; status: string } {
    const { candidate } = this.findPlan(input.caseId, input.planId);
    if (!candidate.quoteId) throw new DomainError('NOT_QUOTE_PLAN', '只能对报价方案提交反报价');
    const at = input.at ?? this.nowIso();
    const id = `NEG-${idFactory('N', 0)()}`;
    this.negotiations.set(id, {
      id, quoteId: candidate.quoteId, offerMinor: input.offerMinor, currency: input.currency ?? 'XME', at, status: 'OFFERED',
    });
    this.log('COUNTER_OFFER', `${id} 对 ${candidate.quoteId} 反报价 ${input.offerMinor}`, at);
    return { negotiationId: id, status: 'OFFERED' };
  }

  /** 合作方接纳反报价 -> 返回新报价（新 quoteId/新有效期），旧报价不得再卖 */
  resolveCounterOffer(negotiationId: string, decision: 'ACCEPT' | 'REJECT', at?: IsoTime): Quote | null {
    const n = this.negotiations.get(negotiationId);
    if (!n) throw new DomainError('NEG_NOT_FOUND', `反报价 ${negotiationId} 不存在`);
    const atIso = at ?? this.nowIso();
    if (decision === 'REJECT') {
      n.status = 'REJECTED';
      this.log('COUNTER_REJECT', `${negotiationId} 被拒绝`, atIso);
      return null;
    }
    const old = this.dataset.quotes.find((q) => q.quoteId === n.quoteId) ?? this.extraQuotes.find((q) => q.quoteId === n.quoteId)!;
    n.status = 'ACCEPTED';
    const newQuote: Quote = {
      ...old,
      quoteId: `${old.quoteId}-CO${this.extraQuotes.length + 1}`,
      fareMinor: n.offerMinor,
      revalidateUntil: new Date(ts(atIso) + 20 * 60000).toISOString(),
      ticketUntil: new Date(ts(atIso) + 40 * 60000).toISOString(),
      basedOn: old.quoteId,
      supersededBy: undefined,
    };
    old.supersededBy = newQuote.quoteId;
    this.extraQuotes.push(newQuote);
    n.newQuoteId = newQuote.quoteId;
    this.log('COUNTER_ACCEPT', `${negotiationId} 接纳，生成新报价 ${newQuote.quoteId}；旧报价 ${old.quoteId} 标记取代`, atIso);
    return newQuote;
  }

  /** 录入额外报价（同 flightdesk.json quotes 格式） */
  ingestQuotes(quotes: Quote[]): Quote[] {
    this.extraQuotes.push(...quotes);
    return quotes;
  }

  // ---------------- 结算便捷入口 ----------------

  reconcileCarrierStatement() {
    const boardingById = new Map([...this.flown.values()].map((f) => [f.recordId, f]));
    const couponByPaxFlight = new Map<string, Coupon>();
    for (const c of this.coupons.values()) couponByPaxFlight.set(`${c.pax}|${c.flightKey}`, c);
    return this.settlement.reconcileStatement(boardingById, couponByPaxFlight);
  }

  applyClearing(confirmations: ClearingConfirmation[]): SettlementLine[] {
    return this.settlement.applyClearing(confirmations);
  }

  /** 下一次结算运行的待处理行（委托结算台账） */
  nextSettlementRun(): SettlementLine[] {
    return this.settlement.nextRun();
  }

  /** 全部结算行（回查凭据） */
  settlementLines(): SettlementLine[] {
    return this.settlement.lines;
  }

  /** 已对账期次回查：状态与借贷/已结汇总 */
  settlementPeriods(): Array<{ period: string; closed: boolean; closedAt?: string; totals: ReturnType<SettlementRegister['periodTotals']> }> {
    return [...this.settlement.periods.entries()].map(([period, state]) => ({
      period, closed: state.closed, closedAt: state.closedAt, totals: this.settlement.periodTotals(period),
    })).sort((a, b) => a.period.localeCompare(b.period));
  }

  closePeriod(period: string, at?: IsoTime): void {
    this.settlement.closePeriod(period, at ?? this.nowIso());
  }

  adjustRevokedBoarding(originalRef: string, revokeRecordId: string, preferredPeriod: string, at?: IsoTime, reason?: string): SettlementLine[] {
    return this.settlement.adjustRevokedBoarding({ originalRef, revokeRecordId, atIso: at ?? this.nowIso(), preferredPeriod, reason });
  }

  recordAgencyFee(input: { evidenceRef: string; totalMinor: number; currency: string; at?: IsoTime; period?: string; allocations: Parameters<SettlementRegister['addSharedFeeVoucher']>[0]['allocations'] }): SettlementLine[] {
    return this.settlement.addSharedFeeVoucher({
      evidenceRef: input.evidenceRef, feeType: 'agency-fee', totalMinor: input.totalMinor, currency: input.currency,
      atIso: input.at ?? this.nowIso(), period: input.period ?? (input.at ?? this.nowIso()).slice(0, 7), allocations: input.allocations,
    });
  }

  recordBaggageFee(input: { evidenceRef: string; totalMinor: number; currency: string; at?: IsoTime; period?: string; allocations: Parameters<SettlementRegister['addSharedFeeVoucher']>[0]['allocations'] }): SettlementLine[] {
    return this.settlement.addSharedFeeVoucher({
      evidenceRef: input.evidenceRef, feeType: 'baggage-transfer', totalMinor: input.totalMinor, currency: input.currency,
      atIso: input.at ?? this.nowIso(), period: input.period ?? (input.at ?? this.nowIso()).slice(0, 7), allocations: input.allocations,
    });
  }

  recordAncillary(input: { pax: string; couponId: string; amountMinor: number; currency: string; evidenceRef: string; relatedRefundRef?: string; at?: IsoTime; period?: string; note?: string }): SettlementLine {
    const at = input.at ?? this.nowIso();
    return this.settlement.addAncillaryReplacement({ ...input, atIso: at, period: input.period ?? at.slice(0, 7) });
  }

  // ---------------- 批次与交班 ----------------

  startBatch(input: { batchId: string; caseId: string; actor: string; flightKey?: FlightKey; at?: IsoTime }): BatchState {
    const c = this.cases.get(input.caseId);
    if (!c) throw new DomainError('CASE_NOT_FOUND', `找不到申请 ${input.caseId}`);
    if (this.batches.has(input.batchId)) return this.batches.get(input.batchId)!;
    const plans = this.planCase(input.caseId);
    const batch: BatchState = {
      batchId: input.batchId, caseId: input.caseId, flightKey: input.flightKey ?? c.cancelledFlightKey,
      actor: input.actor, createdAt: input.at ?? this.nowIso(),
      units: Object.fromEntries(plans.map((up) => [up.unit.unitId, {
        unitId: up.unit.unitId, paxKeys: up.unit.paxKeys, status: 'PENDING' as const,
        choiceIds: [], handlingIds: [], exchangeRefs: [], updatedAt: input.at ?? this.nowIso(), summary: '待处理',
      }])),
      handovers: [],
    };
    this.batches.set(batch.batchId, batch);
    this.log('BATCH_START', `批次 ${batch.batchId}（${batch.flightKey ?? '-'}）含 ${plans.length} 个承运单元`, batch.createdAt);
    return batch;
  }

  private markBatchUnit(choice: Choice, status: BatchState['units'][string]['status'], summary: string, at: IsoTime, handlingIds: string[], exchangeRefs: string[]): void {
    for (const batch of this.batches.values()) {
      if (batch.caseId !== choice.caseId) continue;
      const u = batch.units[choice.unitId];
      if (!u) continue;
      u.status = status;
      u.summary = summary;
      u.updatedAt = at;
      u.choiceIds = unique([...u.choiceIds, choice.choiceId]);
      u.handlingIds = unique([...u.handlingIds, ...handlingIds]);
      u.exchangeRefs = unique([...u.exchangeRefs, ...exchangeRefs]);
    }
  }

  batchProgress(batchId: string): { total: number; done: number; blocked: number; waiting: number; pending: number } {
    const b = this.batches.get(batchId);
    if (!b) throw new DomainError('BATCH_NOT_FOUND', `批次 ${batchId} 不存在`);
    const us = Object.values(b.units);
    return {
      total: us.length,
      done: us.filter((u) => u.status === 'DONE').length,
      blocked: us.filter((u) => u.status === 'BLOCKED').length,
      waiting: us.filter((u) => u.status === 'WAITING_RECONCILE' || u.status === 'IN_PROGRESS').length,
      pending: us.filter((u) => u.status === 'PENDING').length,
    };
  }

  /** 下一班坐席接续：返回批次剩余单元与建议动作（不重办已完成运输/支付） */
  resumeBatch(batchId: string): { batch: BatchState; remaining: Array<{ unitId: string; paxKeys: string; status: string; nextActions: string[] }> } {
    const b = this.batches.get(batchId);
    if (!b) throw new DomainError('BATCH_NOT_FOUND', `批次 ${batchId} 不存在`);
    const view = buildCounterView(this, b.caseId);
    const remaining = Object.values(b.units)
      .filter((u) => u.status !== 'DONE')
      .map((u) => {
        const actions: string[] = [];
        const cv = view.units.find((x) => x.unitId === u.unitId);
        if (u.status === 'WAITING_RECONCILE') actions.push('按原办理编号调用 reconcile，核查承运回报与换开凭据');
        if (u.status === 'BLOCKED') actions.push('向旅客给出可执行接续选择（其他报价/原票联/退款），等待新授权');
        if (u.status === 'IN_PROGRESS') actions.push('录入合作航司回报文件或按 bookingRef 查询');
        if (u.status === 'PENDING') actions.push('生成方案并取得旅客授权后提交选择');
        if (cv?.baggage.some((g) => !g.confirmedForPlan)) actions.push('逐件核对行李改挂/接管，未确认件不得计入全组完成');
        if (cv?.promise === 'CONDITIONAL_BAGGAGE') actions.push('行李接手确认前只能给附条件承诺');
        return { unitId: u.unitId, paxKeys: u.paxKeys, status: u.status, nextActions: actions };
      });
    return { batch: b, remaining };
  }

  createHandover(input: { batchId: string; fromActor: string; toActor: string; at?: IsoTime }): HandoverRecord {
    const b = this.batches.get(input.batchId);
    if (!b) throw new DomainError('BATCH_NOT_FOUND', `批次 ${input.batchId} 不存在`);
    const at = input.at ?? this.nowIso();
    const snapshot = buildShiftSnapshot(this, input.batchId, at);
    const rec: HandoverRecord = { handoverId: this.handoverIds(), batchId: input.batchId, fromActor: input.fromActor, toActor: input.toActor, at, snapshot };
    b.handovers.push(rec);
    this.log('HANDOVER', `${rec.handoverId} ${input.fromActor} -> ${input.toActor}：${snapshot.nextActions.length} 项待办`, at);
    return rec;
  }

  // ---------------- 视图 ----------------

  counterView(caseId: string, atIso?: string) {
    return buildCounterView(this, caseId, atIso);
  }

  shiftSnapshot(batchId: string, at?: IsoTime) {
    return buildShiftSnapshot(this, batchId, at ?? this.nowIso());
  }

  /** 状态快照（交班/进程接续；外部系统台账一并导出） */
  exportSnapshot(): unknown {
    return {
      version: 1,
      cases: [...this.cases.entries()],
      grants: this.grants,
      choices: [...this.choices.entries()],
      choiceContexts: [...this.choiceContexts.entries()],
      choiceByHandling: [...this.choiceByHandling.entries()],
      handlings: [...this.handlings.entries()],
      coupons: [...this.coupons.entries()],
      auths: [...this.auths.entries()],
      authRevocations: this.authRevocations,
      flown: [...this.flown.entries()],
      exchanges: [...this.exchanges.entries()],
      batches: [...this.batches.entries()],
      carrierOutcomes: [...this.carrierOutcomes.entries()],
      quoteUsage: [...this.quoteUsage.entries()],
      negotiations: [...this.negotiations.entries()],
      extraQuotes: this.extraQuotes,
      events: this.events,
      settlement: this.settlement.toJSON(),
      gateway: this.gateway.snapshot(),
      baggage: [...this.baggage.bags.entries()],
      tagChain: [...this.baggage.tagChain.entries()],
    };
  }
}
