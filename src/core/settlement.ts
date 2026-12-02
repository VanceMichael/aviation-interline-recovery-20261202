// 联运收支台账：
// - 原票已用航段按原票分摊（整数最小单位）
// - 接续运价按合作航司接单时锁定的币种/汇率与段份额
// - 退款与附加服务替代各自带证据，同一份原服务价值不得算两次
// - 账期可部分接收；已结账期不可改写，冲回/补差进入下一可用期
import type {
  ClearingConfirmation,
  ExchangeCredential,
  SettlementLine,
  SettlementRow,
  Quote,
  Coupon,
} from '../domain/types.ts';
import { allocateByShares, newId, quoteToSettlement, roundMinor, ts } from '../domain/primitives.ts';

export interface PeriodState {
  period: string;
  closed: boolean;
  closedAt?: string;
}

export class SettlementRegister {
  lines: SettlementLine[] = [];
  /** 合作方结算清单原始行（settlement.csv 同构） */
  carrierStatement: SettlementRow[] = [];
  confirmations: ClearingConfirmation[] = [];
  periods = new Map<string, PeriodState>();
  /** 原票组件价值桶：couponId -> component -> 原值 */
  originalBuckets = new Map<string, { fare: number; tax: number; service: number }>();
  /** 桶价值处置记录，用于双重补偿检查 */
  dispositions: Array<{
    couponId: string;
    component: 'fare' | 'tax' | 'service';
    amountMinor: number;
    kind: 'flown' | 'refund' | 'exchange-applied' | 'exchange-reversed';
    evidenceRef: string;
    at: string;
  }> = [];

  constructor(statementRows: SettlementRow[] = []) {
    this.carrierStatement = statementRows;
    for (const r of statementRows) this.periods.set(r.period, { period: r.period, closed: false });
  }

  periodOpen(period: string): boolean {
    return !this.periods.get(period)?.closed;
  }

  private nextPeriod(period: string): string {
    const [y, m] = period.split('-').map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }

  /** 归属账期：当前期未关用当前期；已关则滚入下一可用期 */
  resolvePeriod(preferred: string): { period: string; rolled: boolean } {
    let p = preferred;
    let rolled = false;
    while (!this.periodOpen(p)) {
      p = this.nextPeriod(p);
      rolled = true;
    }
    if (!this.periods.has(p)) this.periods.set(p, { period: p, closed: false });
    return { period: p, rolled };
  }

  add(line: Omit<SettlementLine, 'lineId' | 'createdAt' | 'status'> & {
    lineId?: string;
    status?: SettlementLine['status'];
    createdAt?: string;
  }): SettlementLine {
    const resolved = this.resolvePeriod(line.period);
    const full: SettlementLine = {
      lineId: line.lineId ?? newId('SL'),
      createdAt: line.createdAt ?? new Date().toISOString(),
      status: line.status ?? 'PENDING',
      ...line,
      period: resolved.period,
      note: resolved.rolled ? `原属账期 ${line.period} 已结账，滚入 ${resolved.period}` : line.note,
    };
    this.lines.push(full);
    return full;
  }

  /** 登记原票组件价值桶（来自 coupons.tsv） */
  registerOriginalBuckets(coupons: Coupon[]): void {
    for (const c of coupons) {
      this.originalBuckets.set(c.id, {
        fare: c.fareMinor,
        tax: c.taxMinor,
        service: c.serviceMinor,
      });
    }
  }

  recordDisposition(d: (typeof this.dispositions)[number]): void {
    this.dispositions.push(d);
  }

  /**
   * 换开成功后生成接续运输行：按接单时锁定的结算币总额与报价明示段份额
   * 分摊到每张新票联（每段一行），末行承接尾差。
   * 每位成人按报价 fareMinor 计价；婴儿报价未单列票价时按 0（与票联中婴儿 fare=0 一致）。
   */
  addContinuationForExchange(args: {
    exchange: ExchangeCredential;
    quote: Quote;
    paxAdultCountByPax?: Map<string, 'adult' | 'infant'>;
    nowIso: string;
    period: string;
    lineIdPrefix?: string;
  }): SettlementLine[] {
    const { exchange, quote, nowIso, period } = args;
    const created: SettlementLine[] = [];
    // 锁定汇率快照（跨日换汇后也不改变本行）
    const totalSettlementPerAdult = quoteToSettlement(quote.fareMinor, quote.fx);
    const segAmounts = allocateByShares(totalSettlementPerAdult, quote.segmentShares);

    for (const nc of exchange.newCoupons) {
      const isInfant = args.paxAdultCountByPax?.get(nc.pax) === 'infant';
      const amount = isInfant ? 0 : segAmounts[nc.segmentIndex] ?? 0;
      const segKey = quote.segmentKeys[nc.segmentIndex];
      created.push(
        this.add({
          type: 'continuation',
          direction: 'charge',
          currency: quote.settlementCurrency,
          amountMinor: amount,
          evidenceRef: exchange.exchangeRef,
          pax: nc.pax,
          couponId: nc.couponId,
          couponKind: 'replacement',
          carrier: quote.carrier,
          period,
          component: 'segment',
          quoteId: quote.quoteId,
          segmentKey: segKey,
          share: quote.segmentShares[nc.segmentIndex],
          fxLocked:
            quote.currency === quote.settlementCurrency
              ? undefined
              : { from: quote.currency, to: quote.settlementCurrency, rate: quote.fx },
          status: amount === 0 ? 'SETTLED' : 'CLAIMABLE',
          createdAt: nowIso,
          note: amount === 0
            ? `婴儿按报价规则段金额为 0；接续运价按报价 ${quote.quoteId} 锁定`
            : `接续运价按接单时报价 ${quote.quoteId} 锁定；段份额 ${quote.segmentShares[nc.segmentIndex]}`,
        }),
      );
    }
    return created;
  }

  /** 作废换开：其接续行置 VOID，不进入结算 */
  voidContinuationLines(exchangeRef: string, atIso: string): SettlementLine[] {
    const out: SettlementLine[] = [];
    for (const l of this.lines) {
      if (l.type === 'continuation' && l.evidenceRef === exchangeRef && l.status !== 'VOID') {
        l.status = 'VOID';
        l.note = `${l.note ?? ''}；换开 ${exchangeRef} 已于 ${atIso} 作废`.trim();
        out.push(l);
      }
    }
    return out;
  }

  /** 未用票联退款：按 fare/tax/service 组件分别出 Credit 行，共用退款凭据 */
  addRefundForCoupon(args: {
    coupon: Coupon;
    refundRef: string;
    atIso: string;
    period: string;
    components?: Array<'fare' | 'tax' | 'service'>;
  }): SettlementLine[] {
    const { coupon, refundRef, atIso, period } = args;
    const comps = args.components ?? ['fare', 'tax', 'service'];
    const map = { fare: coupon.fareMinor, tax: coupon.taxMinor, service: coupon.serviceMinor } as const;
    const out: SettlementLine[] = [];
    for (const comp of comps) {
      const amount = map[comp];
      if (amount <= 0) continue;
      out.push(
        this.add({
          type: 'refund',
          direction: 'credit',
          currency: 'XME', // 原票分摊币种以结算清单口径为 XME
          amountMinor: amount,
          evidenceRef: refundRef,
          pax: coupon.pax,
          couponId: coupon.id,
          couponKind: 'original',
          period,
          component: comp,
          status: 'PENDING',
          createdAt: atIso,
          note: `原票联 ${coupon.id} ${comp} 未使用退款`,
        }),
      );
      this.recordDisposition({
        couponId: coupon.id,
        component: comp,
        amountMinor: amount,
        kind: 'refund',
        evidenceRef: refundRef,
        at: atIso,
      });
    }
    return out;
  }

  /** 附加服务替代（重新购置补发），与原服务退款通过 relatedEvidenceRef 关联但各自凭据 */
  addAncillaryReplacement(args: {
    pax: string;
    couponId: string; // 新行程票联
    amountMinor: number;
    currency: string;
    evidenceRef: string;
    relatedRefundRef?: string;
    atIso: string;
    period: string;
    note?: string;
  }): SettlementLine {
    return this.add({
      type: 'ancillary-replacement',
      direction: 'charge',
      currency: args.currency,
      amountMinor: args.amountMinor,
      evidenceRef: args.evidenceRef,
      relatedEvidenceRef: args.relatedRefundRef,
      pax: args.pax,
      couponId: args.couponId,
      couponKind: 'replacement',
      period: args.period,
      component: 'service',
      status: 'PENDING',
      createdAt: args.atIso,
      note: args.note ?? '原附加服务随航变失效后在新行程重新购置补发',
    });
  }

  /**
   * 多笔共用同一费用凭据（如代理费/行李费凭证）：按印明币种与份额分摊，
   * 末行承接尾差。allocations 每项给出归属与份额。
   */
  addSharedFeeVoucher(args: {
    evidenceRef: string;
    feeType: 'agency-fee' | 'baggage-transfer';
    totalMinor: number;
    currency: string;
    atIso: string;
    period: string;
    allocations: Array<{ pax?: string; couponId?: string; couponKind?: 'original' | 'replacement'; share: number; segmentKey?: string }>;
  }): SettlementLine[] {
    const amounts = allocateByShares(args.totalMinor, args.allocations.map((a) => a.share));
    return args.allocations.map((a, i) =>
      this.add({
        type: args.feeType,
        direction: 'charge',
        currency: args.currency,
        amountMinor: amounts[i],
        evidenceRef: args.evidenceRef,
        pax: a.pax,
        couponId: a.couponId,
        couponKind: a.couponKind,
        period: args.period,
        component: 'fee',
        segmentKey: a.segmentKey,
        share: a.share,
        status: 'PENDING',
        createdAt: args.atIso,
        note: `${args.feeType === 'agency-fee' ? '改票代理费' : '行李转送费'}凭据 ${args.evidenceRef} 按份额 ${a.share} 分摊（末行尾差）`,
      }),
    );
  }

  /**
   * 核对合作方结算清单与我方实际乘机（FLOWN 有效记录 + 票联分摊）。
   * 返回每行核对结论；未报有效登机/归属不能独立证明的保持 PENDING/CLAIMABLE。
   */
  reconcileStatement(
    boardingById: Map<string, { recordId: string; pax: string; flightKey: string; revoked: boolean }>,
    couponByPaxFlight: Map<string, Coupon>,
  ): Array<{ row: SettlementRow; expectedMinor: number | null; verdict: string }> {
    const out: Array<{ row: SettlementRow; expectedMinor: number | null; verdict: string }> = [];
    for (const row of this.carrierStatement) {
      const b = boardingById.get(row.originalRef);
      if (!b) {
        this.add({
          type: 'original-proration', direction: 'charge', currency: row.currency,
          amountMinor: row.settledMinor || 0, evidenceRef: row.lineRef,
          originalRef: row.originalRef, lineRef: row.lineRef, carrier: row.carrier, period: row.period,
          status: 'PENDING', createdAt: new Date().toISOString(),
          note: '清单行无法定位独立的有效实际登机凭据，归属不能证明，暂不能结',
        });
        out.push({ row, expectedMinor: null, verdict: 'NO_BOARDING_RECORD' });
        continue;
      }
      const coupon = couponByPaxFlight.get(`${b.pax}|${b.flightKey}`);
      const expected = coupon ? coupon.fareMinor + coupon.taxMinor + coupon.serviceMinor : null;
      if (b.revoked) {
        this.add({
          type: 'original-proration', direction: 'charge', currency: row.currency,
          amountMinor: expected ?? row.settledMinor ?? 0, evidenceRef: row.lineRef,
          originalRef: row.originalRef, lineRef: row.lineRef, carrier: row.carrier, period: row.period,
          couponId: coupon?.id, couponKind: 'original', component: 'fare',
          status: 'PENDING', createdAt: new Date().toISOString(),
          note: `对应实际登机 ${b.recordId} 已被撤销（${b.revokeRecordId ?? '见撤销记录'}），该款项待更正或冲回`,
        });
        out.push({ row, expectedMinor: expected, verdict: 'BOARDING_REVOKED' });
        continue;
      }
      if (row.status === 'PAID' && row.settledMinor > 0) {
        // 以对账实收为已付
        const line = this.add({
          type: 'original-proration',
          direction: 'charge',
          currency: row.currency,
          amountMinor: row.settledMinor,
          evidenceRef: row.lineRef,
          originalRef: row.originalRef,
          lineRef: row.lineRef,
          carrier: row.carrier,
          period: row.period,
          couponId: coupon?.id,
          couponKind: 'original',
          component: 'fare',
          status: 'PAID',
          createdAt: new Date().toISOString(),
          note: `承运人清单 ${row.carrier} ${row.lineRef} 对应实际登机 ${row.originalRef}`,
        });
        line.status = 'PAID';
        this.periods.set(row.period, this.periods.get(row.period) ?? { period: row.period, closed: false });
        out.push({ row, expectedMinor: expected, verdict: expected === row.settledMinor ? 'MATCHED' : 'AMOUNT_MISMATCH' });
      } else {
        // PENDING 且金额 0：已交运但未有效结算；若我方有有效登机凭据则可认领
        const claimable = !!b && !b.revoked && !!coupon;
        this.add({
          type: 'original-proration',
          direction: 'charge',
          currency: row.currency,
          amountMinor: expected ?? 0,
          evidenceRef: row.lineRef,
          originalRef: row.originalRef,
          lineRef: row.lineRef,
          carrier: row.carrier,
          period: row.period,
          couponId: coupon?.id,
          couponKind: 'original',
          component: 'fare',
          status: claimable ? 'CLAIMABLE' : 'PENDING',
          createdAt: new Date().toISOString(),
          note: claimable
            ? `清单暂挂（${row.lineRef}），但我方持有有效登机 ${row.originalRef} 与原票分摊 ${expected}，可分别认领`
            : '缺少可独立证明的归属或有效登机，暂不能结',
        });
        out.push({ row, expectedMinor: expected, verdict: claimable ? 'CLAIMABLE_FROM_BOARDING' : 'UNPROVABLE' });
      }
    }
    return out;
  }

  /** 录入清算确认；以对账实收为已付，一个账期可部分接收 */
  applyClearing(confirmations: ClearingConfirmation[]): SettlementLine[] {
    this.confirmations.push(...confirmations);
    const touched: SettlementLine[] = [];
    for (const c of confirmations) {
      const line = this.lines.find(
        (l) => l.lineRef === c.lineRef && l.originalRef === c.originalRef && l.period === c.period,
      );
      if (!line) continue;
      if (c.status === 'SETTLED' || c.status === 'PAID') {
        line.status = 'SETTLED';
        line.amountMinor = c.settledMinor || line.amountMinor;
      } else {
        line.status = 'PENDING';
      }
      touched.push(line);
    }
    return touched;
  }

  /** 关闭账期：之后任何更正只能进入下一可用期 */
  closePeriod(period: string, atIso: string): PeriodState {
    const p = this.periods.get(period) ?? { period, closed: false };
    p.closed = true;
    p.closedAt = atIso;
    this.periods.set(period, p);
    return p;
  }

  /**
   * 已结账的实际登机记录被撤销：先核对原行实际付出；
   * 原期不可改写，生成冲回/补差调整行到下一可用期，引用原凭据。
   */
  adjustRevokedBoarding(args: {
    originalRef: string;
    revokeRecordId: string;
    atIso: string;
    preferredPeriod: string;
    reason?: string;
  }): SettlementLine[] {
    const originals = this.lines.filter(
      (l) => l.originalRef === args.originalRef && (l.status === 'PAID' || l.status === 'SETTLED'),
    );
    const out: SettlementLine[] = [];
    for (const orig of originals) {
      const { period } = this.resolvePeriod(args.preferredPeriod);
      // 若原期仍开放，也按规则把更正落在原期？规则要求已出账期不可改写；
      // 调用方通常先 closePeriod。这里统一：若原行账期已关则滚期，否则留在原期做调整。
      const targetPeriod = this.periodOpen(orig.period) ? orig.period : period;
      out.push(
        this.add({
          type: 'adjustment',
          direction: 'credit',
          currency: orig.currency,
          amountMinor: orig.amountMinor,
          evidenceRef: args.revokeRecordId,
          originalRef: args.originalRef,
          lineRef: orig.lineRef,
          carrier: orig.carrier,
          couponId: orig.couponId,
          couponKind: orig.couponKind,
          period: targetPeriod,
          component: 'fare',
          status: 'ADJUST_NEXT',
          createdAt: args.atIso,
          relatedEvidenceRef: orig.evidenceRef,
          note: `已结账登机 ${args.originalRef} 被撤销（${args.revokeRecordId}）：冲回原实付 ${orig.amountMinor} ${orig.currency}；${args.reason ?? ''}`,
        }),
      );
      orig.status = 'ADJUST_NEXT';
    }
    return out;
  }

  /** 下一次结算运行：属于原票联/替代票联的补收或退回、待认领/暂挂项 */
  nextRun(): SettlementLine[] {
    return this.lines.filter(
      (l) => l.status === 'PENDING' || l.status === 'CLAIMABLE' || l.status === 'ADJUST_NEXT',
    );
  }

  periodTotals(period: string): { charge: number; credit: number; settled: number; lines: number } {
    const ls = this.lines.filter((l) => l.period === period && l.status !== 'VOID');
    return {
      charge: ls.filter((l) => l.direction === 'charge').reduce((a, l) => a + l.amountMinor, 0),
      credit: ls.filter((l) => l.direction === 'credit').reduce((a, l) => a + l.amountMinor, 0),
      settled: ls.filter((l) => l.status === 'SETTLED' || l.status === 'PAID').reduce((a, l) => a + l.amountMinor, 0),
      lines: ls.length,
    };
  }

  /**
   * 双重补偿检查：对每个原票组件桶，
   * 已乘机分摊 + 有效换开应用 + 退款 <= 原值（换开作废的应用已冲回）。
   */
  checkNoDoubleCompensation(): Array<{ couponId: string; component: string; original: number; claimed: number; ok: boolean }> {
    const report: Array<{ couponId: string; component: string; original: number; claimed: number; ok: boolean }> = [];
    for (const [couponId, bucket] of this.originalBuckets) {
      for (const component of ['fare', 'tax', 'service'] as const) {
        const original = bucket[component];
        if (original === 0) continue;
        let claimed = 0;
        for (const d of this.dispositions) {
          if (d.couponId !== couponId || d.component !== component) continue;
          if (d.kind === 'exchange-applied') claimed += d.amountMinor;
          if (d.kind === 'refund') claimed += d.amountMinor;
          if (d.kind === 'exchange-reversed') claimed -= d.amountMinor;
        }
        // 已 F 票联的原分摊由清单核对行体现，这里通过 disposition flown 登记
        for (const d of this.dispositions) {
          if (d.couponId === couponId && d.component === component && d.kind === 'flown') claimed += d.amountMinor;
        }
        report.push({ couponId, component, original, claimed, ok: claimed <= original });
      }
    }
    return report;
  }

  /** 供快照/测试使用 */
  toJSON(): unknown {
    return {
      lines: this.lines,
      carrierStatement: this.carrierStatement,
      confirmations: this.confirmations,
      periods: [...this.periods.entries()],
      originalBuckets: [...this.originalBuckets.entries()],
      dispositions: this.dispositions,
    };
  }

  static fromJSON(data: ReturnType<SettlementRegister['toJSON']>): SettlementRegister {
    const d = data as {
      lines: SettlementLine[];
      carrierStatement: SettlementRow[];
      confirmations: ClearingConfirmation[];
      periods: [string, PeriodState][];
      originalBuckets: [string, { fare: number; tax: number; service: number }][];
      dispositions: SettlementRegister['dispositions'];
    };
    const r = new SettlementRegister(d.carrierStatement);
    r.lines = d.lines;
    r.confirmations = d.confirmations;
    r.periods = new Map(d.periods);
    r.originalBuckets = new Map(d.originalBuckets);
    r.dispositions = d.dispositions;
    return r;
  }
}

export { roundMinor, ts };
