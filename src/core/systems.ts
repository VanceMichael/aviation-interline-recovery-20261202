// 外部系统端口的本地实现（演练用）：
// - TicketingGateway：出票端 EXCHANGE/VOID 回报，可模拟回包丢失，但始终能按原办理编号查证
// - AirportSystem：机场 CONTROL/RELEASE/BOARDING_AUTH/撤销记录
// - RQCarrier：按 bookingRef 逐单查询的合作航司
// - LGCarrier：只给当日回报文件，按 opRef 逐项回报，批次 batchComplete 语义
import type {
  CarrierReplyRow,
  ExchangeCredential,
  ExchangeNewCoupon,
  Quote,
  TravelUnit,
  IsoTime,
  PaxKey,
} from '../domain/types.ts';
import { DomainError, newId } from '../domain/primitives.ts';

export interface CarrierRequest {
  handlingId: string;
  quote: Quote;
  unit: TravelUnit;
  nowIso: IsoTime;
}

export interface CarrierAcceptResult {
  outcome: 'ACCEPTED' | 'REJECTED' | 'PENDING' | 'UNKNOWN';
  bookingRef?: string;
  ackAt?: IsoTime;
  expiresAt?: IsoTime;
  reason?: string;
  /** LG 等文件渠道的 opRef（= 原办理编号） */
  opRef?: string;
}

export interface CarrierBooking {
  bookingRef: string;
  carrier: string;
  quoteId: string;
  handlingId: string;
  status: 'ACCEPTED' | 'RELEASED' | 'REJECTED';
  paxKeys: PaxKey[];
  segmentKeys: string[];
  ackAt: IsoTime;
  expiresAt?: IsoTime;
}

export interface CarrierPort {
  code: string;
  /** 是否支持按 bookingRef 单次查询 */
  queryableByBooking: boolean;
  requestAccept(req: CarrierRequest): CarrierAcceptResult;
  queryBooking(bookingRef: string): CarrierBooking | null;
  cancelBooking(bookingRef: string, atIso: IsoTime): boolean;
  ingestReplies?(rows: CarrierReplyRow[]): { batchId: string; batchComplete: boolean; applied: number }[];
  replyByOp?(opRef: string): CarrierReplyRow | undefined;
}

// ---------------- RQ：可逐单查询 ----------------

export class RQCarrier implements CarrierPort {
  code = 'RQ';
  queryableByBooking = true;
  bookings = new Map<string, CarrierBooking>();
  usedSeats = new Map<string, { adults: number; infants: number }>();
  /** 测试可脚本化的下一次受理结果 */
  scriptedNext?: Partial<CarrierAcceptResult>;

  requestAccept(req: CarrierRequest): CarrierAcceptResult {
    if (this.scriptedNext) {
      const s = this.scriptedNext;
      this.scriptedNext = undefined;
      if (s.outcome === 'REJECTED') return { outcome: 'REJECTED', reason: s.reason ?? 'RQ 拒绝' };
    }
    const q = req.quote;
    const used = this.usedSeats.get(q.quoteId) ?? { adults: 0, infants: 0 };
    if (used.adults + req.unit.adults.length > q.capacity || used.infants + req.unit.infants.length > q.infantCapacity) {
      return { outcome: 'REJECTED', reason: '舱位/婴儿容量不足' };
    }
    used.adults += req.unit.adults.length;
    used.infants += req.unit.infants.length;
    this.usedSeats.set(q.quoteId, used);
    const bookingRef = `RQ-BK-${q.quoteId.replace(/[^A-Za-z0-9]/g, '')}-${req.handlingId.slice(-4)}`;
    const booking: CarrierBooking = {
      bookingRef,
      carrier: 'RQ',
      quoteId: q.quoteId,
      handlingId: req.handlingId,
      status: 'ACCEPTED',
      paxKeys: req.unit.paxKeys,
      segmentKeys: q.segmentKeys,
      ackAt: req.nowIso,
      expiresAt: q.ticketUntil,
    };
    this.bookings.set(bookingRef, booking);
    return { outcome: 'ACCEPTED', bookingRef, ackAt: req.nowIso, expiresAt: q.ticketUntil };
  }

  queryBooking(bookingRef: string): CarrierBooking | null {
    return this.bookings.get(bookingRef) ?? null;
  }

  cancelBooking(bookingRef: string, _atIso: IsoTime): boolean {
    const b = this.bookings.get(bookingRef);
    if (!b || b.status !== 'ACCEPTED') return false;
    b.status = 'RELEASED';
    const used = this.usedSeats.get(b.quoteId);
    if (used) {
      used.adults = Math.max(0, used.adults - b.paxKeys.length);
    }
    return true;
  }
}

// ---------------- LG：当日回报文件 ----------------

export class LGCarrier implements CarrierPort {
  code = 'LG';
  queryableByBooking = false;
  bookings = new Map<string, CarrierBooking>();
  requests = new Map<string, { handlingId: string; quoteId: string; paxKeys: PaxKey[]; at: IsoTime }>();
  repliesByOp = new Map<string, CarrierReplyRow>();
  batches: Array<{ batchId: string; batchComplete: boolean; rows: number; ingestedAt: string }> = [];

  requestAccept(req: CarrierRequest): CarrierAcceptResult {
    // LG 不提供同步接单确认：请求以 opRef=原办理编号进入当日回报导出
    this.requests.set(req.handlingId, {
      handlingId: req.handlingId,
      quoteId: req.quote.quoteId,
      paxKeys: req.unit.paxKeys,
      at: req.nowIso,
    });
    return { outcome: 'PENDING', opRef: req.handlingId, ackAt: req.nowIso };
  }

  ingestReplies(rows: CarrierReplyRow[]): { batchId: string; batchComplete: boolean; applied: number }[] {
    const byBatch = new Map<string, CarrierReplyRow[]>();
    for (const r of rows) {
      if (!byBatch.has(r.batchId)) byBatch.set(r.batchId, []);
      byBatch.get(r.batchId)!.push(r);
      this.repliesByOp.set(r.opRef, r);
      if (r.status === 'ACCEPTED' && r.bookingRef) {
        const req = this.requests.get(r.opRef);
        this.bookings.set(r.bookingRef, {
          bookingRef: r.bookingRef,
          carrier: 'LG',
          quoteId: req?.quoteId ?? 'Q-LG-UNKNOWN',
          handlingId: r.opRef,
          status: 'ACCEPTED',
          paxKeys: req?.paxKeys ?? [],
          segmentKeys: [],
          ackAt: r.ackAt,
          expiresAt: r.ticketUntil,
        });
      }
    }
    const summary = [...byBatch.entries()].map(([batchId, rs]) => {
      const complete = rs[0]?.batchComplete ?? false;
      this.batches.push({ batchId, batchComplete: complete, rows: rs.length, ingestedAt: new Date().toISOString() });
      return { batchId, batchComplete: complete, applied: rs.length };
    });
    return summary;
  }

  replyByOp(opRef: string): CarrierReplyRow | undefined {
    return this.repliesByOp.get(opRef);
  }

  queryBooking(_bookingRef: string): CarrierBooking | null {
    // LG 不支持按 bookingRef 单次查询；只能按 opRef 查回报文件
    return null;
  }

  cancelBooking(bookingRef: string, atIso: IsoTime): boolean {
    const b = this.bookings.get(bookingRef);
    if (!b || b.status !== 'ACCEPTED') return false;
    b.status = 'RELEASED';
    // 放弃座位同样以后续回报/撤回凭据为准；本地先标记
    b.ackAt = atIso;
    return true;
  }
}

export class CarrierDirectory {
  private ports = new Map<string, CarrierPort>();
  constructor(ports: CarrierPort[] = [new RQCarrier(), new LGCarrier()]) {
    for (const p of ports) this.ports.set(p.code, p);
  }
  get(code: string): CarrierPort {
    const p = this.ports.get(code);
    if (!p) throw new DomainError('NO_CARRIER_ADAPTER', `没有合作航司 ${code} 的接入适配器`);
    return p;
  }
  all(): CarrierPort[] {
    return [...this.ports.values()];
  }
}

// ---------------- 出票网关（EXCHANGE / VOID） ----------------

export interface ExchangeItemCommand {
  pax: PaxKey;
  oldCouponId: string;
  ticketNo: string;
  /** 该旧联换开为哪些新航段（按报价 segmentKeys 顺序） */
  segments: Array<{ flightKey: string; segmentIndex: number }>;
}

export interface ExchangeCommand {
  handlingId: string;
  caseId: string;
  quoteId: string;
  carrier: string;
  bookingRef?: string;
  nowIso: IsoTime;
  items: ExchangeItemCommand[];
  /** 各票号当前最大联号，新联号依次递增 */
  maxCouponNo: Map<string, number>;
}

export interface VoidReceipt {
  voidRef: string;
  exchangeRef: string;
  handlingId: string;
  issuedAt: IsoTime;
  reason?: string;
}

export class TicketingGateway {
  /** handlingId -> 已执行的换开回执（即使回包丢失也保留，供按原办理编号查证） */
  receiptsByHandling = new Map<string, ExchangeCredential>();
  receiptsByRef = new Map<string, ExchangeCredential>();
  voidsByExchangeRef = new Map<string, VoidReceipt>();
  /** 设置后，执行成功但回包丢失（模拟网络断点） */
  loseResponseFor = new Set<string>();
  /** 记录每次调用，便于断言没有用第二次办理探测 */
  calls: Array<{ kind: 'EXCHANGE' | 'VOID'; handlingId: string; at: string }> = [];

  exchange(cmd: ExchangeCommand): ExchangeCredential {
    this.calls.push({ kind: 'EXCHANGE', handlingId: cmd.handlingId, at: cmd.nowIso });
    const existing = this.receiptsByHandling.get(cmd.handlingId);
    if (existing) return existing; // 同一原办理编号幂等

    const exchangeRef = `EXR-${cmd.handlingId}`;
    const newCoupons: ExchangeNewCoupon[] = [];
    for (const item of cmd.items) {
      let nextNo = cmd.maxCouponNo.get(item.ticketNo) ?? 0;
      for (const seg of item.segments) {
        nextNo += 1;
        const couponId = `${item.ticketNo}/${nextNo}`;
        newCoupons.push({ pax: item.pax, couponId, flightKey: seg.flightKey, segmentIndex: seg.segmentIndex });
      }
      cmd.maxCouponNo.set(item.ticketNo, nextNo);
    }
    const cred: ExchangeCredential = {
      exchangeRef,
      handlingId: cmd.handlingId,
      caseId: cmd.caseId,
      quoteId: cmd.quoteId,
      carrier: cmd.carrier,
      bookingRef: cmd.bookingRef,
      issuedAt: cmd.nowIso,
      oldCoupons: cmd.items.map((i) => ({ pax: i.pax, couponId: i.oldCouponId })),
      newCoupons,
      status: 'ISSUED',
    };
    this.receiptsByHandling.set(cmd.handlingId, cred);
    this.receiptsByRef.set(exchangeRef, cred);

    if (this.loseResponseFor.has(cmd.handlingId)) {
      this.loseResponseFor.delete(cmd.handlingId);
      throw new DomainError('EXCHANGE_RESPONSE_LOST', '换开指令已受理但回包超时丢失，须按原办理编号核查');
    }
    return cred;
  }

  findByHandling(handlingId: string): ExchangeCredential | undefined {
    return this.receiptsByHandling.get(handlingId);
  }

  findByRef(exchangeRef: string): ExchangeCredential | undefined {
    return this.receiptsByRef.get(exchangeRef);
  }

  voidExchange(exchangeRef: string, handlingId: string, nowIso: IsoTime, reason?: string): VoidReceipt {
    this.calls.push({ kind: 'VOID', handlingId, at: nowIso });
    const cred = this.receiptsByRef.get(exchangeRef);
    if (!cred) throw new DomainError('EXCHANGE_NOT_FOUND', `找不到换开凭据 ${exchangeRef}`);
    if (cred.status === 'VOIDED') {
      return this.voidsByExchangeRef.get(exchangeRef)!;
    }
    const receipt: VoidReceipt = {
      voidRef: `VOI-${handlingId}`,
      exchangeRef,
      handlingId,
      issuedAt: nowIso,
      reason,
    };
    cred.status = 'VOIDED';
    cred.voidRef = receipt.voidRef;
    cred.voidedAt = nowIso;
    cred.voidHandlingId = handlingId;
    this.voidsByExchangeRef.set(exchangeRef, receipt);
    return receipt;
  }

  snapshot(): unknown {
    return {
      receiptsByHandling: [...this.receiptsByHandling.entries()],
      receiptsByRef: [...this.receiptsByRef.entries()],
      voidsByExchangeRef: [...this.voidsByExchangeRef.entries()],
      calls: this.calls,
    };
  }
}

// ---------------- 机场系统（控制/登机凭据） ----------------

export interface ControlRecord {
  controlRef: string;
  couponId: string;
  kind: 'CONTROL' | 'RELEASE';
  at: IsoTime;
  /** RELEASE 引用本次 CONTROL */
  referencesControl?: string;
  actor?: string;
}

export class AirportSystem {
  records: ControlRecord[] = [];
  authIds = new Set<string>();
  revokeIds = new Set<string>();

  control(couponId: string, controlRef: string, atIso: IsoTime, actor?: string): ControlRecord {
    const rec: ControlRecord = { controlRef, couponId, kind: 'CONTROL', at: atIso, actor };
    this.records.push(rec);
    return rec;
  }

  release(couponId: string, controlRef: string, releaseRef: string, atIso: IsoTime, actor?: string): ControlRecord {
    const control = this.records.find((r) => r.controlRef === controlRef && r.kind === 'CONTROL' && r.couponId === couponId);
    if (!control) {
      throw new DomainError('CONTROL_NOT_FOUND', `RELEASE 引用的 CONTROL ${controlRef} 不存在或不属于 ${couponId}`);
    }
    const already = this.records.find((r) => r.kind === 'RELEASE' && r.referencesControl === controlRef);
    if (already) return already; // 同一 CONTROL 的 RELEASE 幂等
    const rec: ControlRecord = {
      controlRef: releaseRef,
      couponId,
      kind: 'RELEASE',
      at: atIso,
      referencesControl: controlRef,
      actor,
    };
    this.records.push(rec);
    return rec;
  }

  hasActiveControl(couponId: string): boolean {
    const controls = this.records.filter((r) => r.couponId === couponId && r.kind === 'CONTROL');
    return controls.some((c) => !this.records.some((r) => r.kind === 'RELEASE' && r.referencesControl === c.controlRef));
  }
}

export function makeId(prefix: string): string {
  return newId(prefix);
}
