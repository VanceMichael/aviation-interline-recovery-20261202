import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SettlementRegister } from '../src/core/settlement.ts';
import { loadFixtureDataset } from '../src/data/fixture.ts';
import type { ExchangeCredential, Quote, SettlementRow } from '../src/domain/types.ts';

function statementRows(): SettlementRow[] {
  return loadFixtureDataset().settlementRows;
}

function fakeExchange(overrides: Partial<ExchangeCredential> = {}): ExchangeCredential {
  return {
    exchangeRef: 'EXR-T', handlingId: 'H-T', caseId: 'TC-T', quoteId: 'Q-T', carrier: 'RQ',
    issuedAt: '2027-03-28T09:00:00+02:00',
    oldCoupons: [{ pax: 'P-1', couponId: 'T/2' }],
    newCoupons: [{ pax: 'P-1', couponId: 'T/3', flightKey: 'RQ-1', segmentIndex: 0 }],
    status: 'ISSUED',
    ...overrides,
  };
}

test('合作方清单核对：PAID 行以实收入账，PENDING 行凭有效登机可认领', () => {
  const reg = new SettlementRegister(statementRows());
  const boarding = new Map([
    ['DCS-1', { recordId: 'DCS-1', pax: 'P-41', flightKey: 'HL-310', revoked: false }],
    ['DCS-2', { recordId: 'DCS-2', pax: 'P-42', flightKey: 'HL-310', revoked: false }],
    ['DCS-3', { recordId: 'DCS-3', pax: 'P-43', flightKey: 'HL-310', revoked: false }],
  ]);
  const coupons = new Map(loadFixtureDataset().coupons.map((c) => [`${c.pax}|${c.flightKey}`, c]));
  const verdicts = reg.reconcileStatement(boarding, coupons);
  const byRef = Object.fromEntries(verdicts.map((v) => [v.row.lineRef, v]));
  assert.equal(byRef['PR-016'].verdict, 'MATCHED');
  assert.equal(byRef['PR-017'].verdict, 'MATCHED');
  assert.equal(byRef['PR-018'].verdict, 'CLAIMABLE_FROM_BOARDING');
  assert.equal(byRef['PR-018'].expectedMinor, 13300);
  const paidLine = reg.lines.find((l) => l.lineRef === 'PR-016')!;
  assert.equal(paidLine.status, 'PAID');
  assert.equal(paidLine.amountMinor, 13300);
});

test('已撤销登机记录不能支撑认领', () => {
  const reg = new SettlementRegister([{ originalRef: 'DCS-3', lineRef: 'PR-018', carrier: 'HL', period: '2027-03', status: 'PENDING', settledMinor: 0, currency: 'XME' }]);
  const boarding = new Map([['DCS-3', { recordId: 'DCS-3', pax: 'P-43', flightKey: 'HL-310', revoked: true }]]);
  const coupons = new Map(loadFixtureDataset().coupons.map((c) => [`${c.pax}|${c.flightKey}`, c]));
  const verdicts = reg.reconcileStatement(boarding, coupons);
  assert.equal(verdicts[0].verdict, 'BOARDING_REVOKED');
});

test('接续行按接单锁定汇率与段份额分摊，汇率快照随凭据留存', () => {
  const reg = new SettlementRegister();
  const quote: Quote = {
    quoteId: 'Q-77', carrier: 'RQ', segmentKeys: ['RQ-529'], capacity: 2, infantCapacity: 1,
    revalidateUntil: 'x', ticketUntil: 'y', currency: 'XAR', fareMinor: 9060, segmentShares: [1],
    settlementCurrency: 'XME', fx: '1.245',
  };
  const ex = fakeExchange({ quoteId: 'Q-77', newCoupons: [{ pax: 'P-41', couponId: 'T/3', flightKey: 'RQ-529', segmentIndex: 0 }] });
  const lines = reg.addContinuationForExchange({ exchange: ex, quote, nowIso: '2027-03-28T09:00:00+02:00', period: '2027-03' });
  assert.equal(lines[0].amountMinor, 7277);
  assert.deepEqual(lines[0].fxLocked, { from: 'XAR', to: 'XME', rate: '1.245' });
  // 之后汇率变化不影响已锁定行
  quote.fx = '9.999';
  assert.equal(lines[0].amountMinor, 7277);
});

test('两段报价按份额分摊且末行尾差；作废换开的接续行置 VOID', () => {
  const reg = new SettlementRegister();
  const quote: Quote = {
    quoteId: 'Q-80', carrier: 'LG', segmentKeys: ['LG-103', 'LG-227'], capacity: 3, infantCapacity: 1,
    revalidateUntil: 'x', ticketUntil: 'y', currency: 'XME', fareMinor: 12300, segmentShares: [0.43, 0.57],
    settlementCurrency: 'XME', fx: '1',
  };
  const ex = fakeExchange({
    quoteId: 'Q-80', exchangeRef: 'EXR-80',
    oldCoupons: [{ pax: 'P-41', couponId: 'T/2' }],
    newCoupons: [
      { pax: 'P-41', couponId: 'T/3', flightKey: 'LG-103', segmentIndex: 0 },
      { pax: 'P-41', couponId: 'T/4', flightKey: 'LG-227', segmentIndex: 1 },
    ],
  });
  const lines = reg.addContinuationForExchange({ exchange: ex, quote, nowIso: 't', period: '2027-03' });
  assert.deepEqual(lines.map((l) => l.amountMinor), [5289, 7011]);
  reg.voidContinuationLines('EXR-80', '2027-03-28T10:00:00+02:00');
  assert(lines.every((l) => l.status === 'VOID'));
});

test('共用费用凭据按份额分摊，末行承接尾差且合计不变', () => {
  const reg = new SettlementRegister();
  const lines = reg.addSharedFeeVoucher({
    evidenceRef: 'FEE-1', feeType: 'agency-fee', totalMinor: 100, currency: 'XME',
    atIso: '2027-03', period: '2027-03',
    allocations: [{ share: 1 / 3 }, { share: 1 / 3 }, { share: 1 / 3 }],
  });
  assert.deepEqual(lines.map((l) => l.amountMinor), [33, 33, 34]);
  assert.equal(lines.reduce((a, l) => a + l.amountMinor, 0), 100);
});

test('退款与换开应用/作废冲回的价值桶检查：同一份价值不得算两次', () => {
  const reg = new SettlementRegister();
  reg.originalBuckets.set('C/2', { fare: 19000, tax: 3400, service: 700 });
  // 换开应用
  for (const [component, amount] of [['fare', 19000], ['tax', 3400], ['service', 700]] as const) {
    reg.recordDisposition({ couponId: 'C/2', component, amountMinor: amount, kind: 'exchange-applied', evidenceRef: 'EXR', at: 't' });
  }
  assert(reg.checkNoDoubleCompensation().every((r) => r.ok));
  // 作废冲回
  for (const [component, amount] of [['fare', 19000], ['tax', 3400], ['service', 700]] as const) {
    reg.recordDisposition({ couponId: 'C/2', component, amountMinor: amount, kind: 'exchange-reversed', evidenceRef: 'VOI', at: 't' });
  }
  // 随后退款全额
  const coupon = { id: 'C/2', fareMinor: 19000, taxMinor: 3400, serviceMinor: 700 } as never;
  reg.addRefundForCoupon({ coupon, refundRef: 'REF', atIso: 't', period: '2027-03' });
  const report = reg.checkNoDoubleCompensation();
  assert(report.every((r) => r.ok), JSON.stringify(report));
  // 若有人在退款后仍保留换开应用（不冲回），检查必须报超
  reg.recordDisposition({ couponId: 'C/2', component: 'fare', amountMinor: 19000, kind: 'exchange-applied', evidenceRef: 'EXR2', at: 't' });
  const bad = reg.checkNoDoubleCompensation().find((r) => r.couponId === 'C/2' && r.component === 'fare')!;
  assert.equal(bad.ok, false);
  // 两次换开应用（19000×2）+ 退款 19000 - 作废冲回 19000 = 38000 > 原值 19000
  assert.equal(bad.claimed, 38000);
});

test('账期可部分清算；关闭后更正滚入下一可用期且原行不改写', () => {
  const reg = new SettlementRegister([
    { originalRef: 'DCS-1', lineRef: 'PR-016', carrier: 'HL', period: '2027-03', status: 'PAID', settledMinor: 13300, currency: 'XME' },
  ]);
  reg.reconcileStatement(
    new Map([['DCS-1', { recordId: 'DCS-1', pax: 'P-41', flightKey: 'HL-310', revoked: false }]]),
    new Map(loadFixtureDataset().coupons.map((c) => [`${c.pax}|${c.flightKey}`, c])),
  );
  reg.applyClearing([{ originalRef: 'DCS-1', lineRef: 'PR-016', status: 'SETTLED', settledMinor: 13300, currency: 'XME', period: '2027-03' }]);
  assert.equal(reg.lines.find((l) => l.lineRef === 'PR-016')!.status, 'SETTLED');
  reg.closePeriod('2027-03', '2027-03-28T10:00:00+02:00');
  const adj = reg.adjustRevokedBoarding({ originalRef: 'DCS-1', revokeRecordId: 'RV-1', preferredPeriod: '2027-03', atIso: '2027-03-28T10:05:00+02:00' });
  assert.equal(adj[0].period, '2027-04');
  assert.equal(adj[0].status, 'ADJUST_NEXT');
  // 原账行仍在 2027-03，未被改写金额
  const orig = reg.lines.find((l) => l.lineRef === 'PR-016')!;
  assert.equal(orig.period, '2027-03');
  assert.equal(orig.amountMinor, 13300);
  assert(reg.nextRun().some((l) => l.evidenceRef === 'RV-1'));
});

test('无有效登机凭据可定位的清单行保持 UNPROVABLE/PENDING（暂不能结）', () => {
  const reg = new SettlementRegister([
    { originalRef: 'DCS-9', lineRef: 'PR-099', carrier: 'HL', period: '2027-03', status: 'PENDING', settledMinor: 0, currency: 'XME' },
  ]);
  const verdicts = reg.reconcileStatement(new Map(), new Map());
  assert.equal(verdicts[0].verdict, 'NO_BOARDING_RECORD');
  const line = reg.lines.find((l) => l.lineRef === 'PR-099')!;
  assert.equal(line.status, 'PENDING');
  assert.equal(line.amountMinor, 0);
});

test('账期汇总区分 charge/credit/settled', () => {
  const reg = new SettlementRegister();
  reg.add({ type: 'continuation', direction: 'charge', currency: 'XME', amountMinor: 100, evidenceRef: 'E1', period: '2027-03', status: 'SETTLED' });
  reg.add({ type: 'refund', direction: 'credit', currency: 'XME', amountMinor: 40, evidenceRef: 'R1', period: '2027-03', status: 'PENDING' });
  const t = reg.periodTotals('2027-03');
  assert.equal(t.charge, 100);
  assert.equal(t.credit, 40);
  assert.equal(t.settled, 100);
});
