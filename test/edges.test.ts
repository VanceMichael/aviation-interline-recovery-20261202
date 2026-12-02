import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecoveryService } from '../src/core/service.ts';
import { fixtureService, openStandardCase, assertDomainError, CASE_ID, T0 } from './helpers.ts';
import { playMainScenario } from '../src/scenario.ts';
import { LGCarrier } from '../src/core/systems.ts';
import { parseCarrierRepliesCsv } from '../src/data/fixture.ts';

test('RQ Q-77 路径：XAR 报价接单时锁定汇率，P-41 7277 XME，婴儿段 0', () => {
  const svc = fixtureService();
  openStandardCase(svc);
  svc.releaseCoupon('7710003421001/2', {
    controlRef: 'CTL-SEED-7710003421001/2', releaseRef: 'REL-Q77', at: T0, actor: 'counter:7',
  });
  svc.grantAuthorization({
    authId: 'AG-Q77', pax: 'P-41', channel: 'counter', actor: 'counter:7', at: T0,
    scope: { destinations: ['AAJ'], latestArrival: '2027-03-28T19:00:00+01:00', baggage: 'together', splitAllowed: true },
  });
  const plans = svc.planCase(CASE_ID);
  const q77 = plans[0].candidates.find((p) => p.quoteId === 'Q-77')!;
  const ch = svc.submitChoice({ caseId: CASE_ID, planId: q77.planId, channel: 'counter', actor: 'counter:7', authId: 'AG-Q77', at: T0 });
  const out = svc.acceptChoice(ch.choiceId, 'H-Q77-1', { at: T0 });
  assert.equal(out.stage, 'EFFECTIVE');
  const ex = out.exchange!;
  assert.deepEqual(ex.newCoupons.map((n) => `${n.pax}:${n.couponId}@${n.flightKey}`).sort(), [
    'P-41:7710003421001/3@RQ-529',
    'P-42:7710003421002/3@RQ-529',
  ]);
  const cont = svc.settlement.lines.filter((l) => l.evidenceRef === ex.exchangeRef && l.type === 'continuation');
  const p41 = cont.find((l) => l.pax === 'P-41')!;
  assert.equal(p41.amountMinor, 7277);
  assert.equal(p41.currency, 'XME');
  assert.deepEqual(p41.fxLocked, { from: 'XAR', to: 'XME', rate: '1.245' });
  const p42 = cont.find((l) => l.pax === 'P-42')!;
  assert.equal(p42.amountMinor, 0);
  assert.equal(p42.status, 'SETTLED');
  assert.equal(svc.carriers.get('RQ').queryBooking(ch.bookingRef!)?.status, 'ACCEPTED');
});

test('反报价被接纳后生成新报价并取代旧报价，旧报价不能再卖', () => {
  const svc = fixtureService();
  openStandardCase(svc, 'TC-CO');
  const plans = svc.planCase('TC-CO');
  const q77 = plans[0].candidates.find((p) => p.quoteId === 'Q-77')!;
  const neg = svc.submitCounterOffer({
    caseId: 'TC-CO', planId: q77.planId, offerMinor: 8800, currency: 'XAR',
    actor: 'counter:1', at: '2027-03-28T09:00:00+02:00',
  });
  const nq = svc.resolveCounterOffer(neg.negotiationId, 'ACCEPT', '2027-03-28T09:05:00+02:00')!;
  assert.equal(nq.quoteId, 'Q-77-CO1');
  assert.equal(nq.fareMinor, 8800);
  assert.equal(svc.dataset.quotes.find((q) => q.quoteId === 'Q-77')!.supersededBy, 'Q-77-CO1');
  const plans2 = svc.planCase('TC-CO');
  const u1 = plans2[0];
  assert(u1.rejected.some((r) => r.ref === 'Q-77' && r.reasons.some((x) => x.code === 'QUOTE_SUPERSEDED')));
  assert(u1.candidates.some((c) => c.quoteId === 'Q-77-CO1'));
  // 拒绝路径不产生新报价（对新报价再提反报价并拒绝）
  const newPlanId = u1.candidates.find((c) => c.quoteId === 'Q-77-CO1')!.planId;
  const neg2 = svc.submitCounterOffer({ caseId: 'TC-CO', planId: newPlanId, offerMinor: 1, actor: 'counter:1', at: '2027-03-28T09:10:00+02:00' });
  assert.equal(svc.resolveCounterOffer(neg2.negotiationId, 'REJECT', '2027-03-28T09:12:00+02:00'), null);
});

test('LG 日报：部分批次中已列出的 opRef 有效；未列出的 opRef 不得推断为拒绝', () => {
  const lg = new LGCarrier();
  const partial = parseCarrierRepliesCsv([
    'batchId,batchComplete,opRef,bookingRef,status,ackAt,ticketUntil,currency',
    'B-P1,false,OP-A,LG-BK-A,ACCEPTED,2027-03-28T09:00:00+02:00,2027-03-28T10:00:00+02:00,XME',
  ].join('\n'));
  const s1 = lg.ingestReplies(partial);
  assert.equal(s1[0].batchComplete, false);
  assert.equal(lg.replyByOp('OP-A')?.status, 'ACCEPTED');
  assert.equal(lg.replyByOp('OP-NOT-LISTED'), undefined);
  const complete = parseCarrierRepliesCsv([
    'batchId,batchComplete,opRef,bookingRef,status,ackAt,ticketUntil,currency',
    'B-P2,true,OP-B,,REJECTED,2027-03-28T09:05:00+02:00,,XME',
  ].join('\n'));
  lg.ingestReplies(complete);
  assert.equal(lg.replyByOp('OP-B')?.status, 'REJECTED');
  assert.equal(lg.replyByOp('OP-STILL-MISSING'), undefined); // 导出完成 ≠ 未列即拒绝
});

test('已登上第一段替代航班后下游取消：整单作废被 EXCHANGE_USED 拦截，只能改后续段', () => {
  const clock = { t: Date.parse(T0) };
  const svc = new RecoveryService({ now: () => clock.t });
  const r = playMainScenario(svc, () => {});
  assert.equal(r.checks.every((c) => c.ok), true);

  // U1 已实际登上 Q-80 第一段 LG-103（两名旅客）
  svc.ingestFlown({ recordId: 'DCS-NEW-P41-LG103', pax: 'P-41', flightKey: 'LG-103', at: '2027-03-28T12:50:00+01:00', action: 'FLOWN', revoked: false });
  svc.ingestFlown({ recordId: 'DCS-NEW-P42-LG103', pax: 'P-42', flightKey: 'LG-103', at: '2027-03-28T12:50:00+01:00', action: 'FLOWN', revoked: false });
  // 下游 LG-227 取消
  svc.dataset.flights.find((f) => f.key === 'LG-227')!.cancelled = true;

  // 试图作废包含已飞第一段的 Q-80 换开 -> 拒绝
  assertDomainError(
    () => svc.voidExchange('EXR-H-U1-Q80-LG', 'H-VOID-TRY', { actor: 'counter:lin-2', at: '2027-03-28T13:05:00+01:00' }),
    'EXCHANGE_USED',
  );
  assert.equal(svc.coupons.get('7710003421001/3')?.lifecycle, 'FLOWN');
  assert.equal(svc.coupons.get('7710003421002/3')?.lifecycle, 'FLOWN');
  assert.equal(svc.exchanges.get('EXR-H-U1-Q80-LG')?.status, 'ISSUED');

  // 下一班坐席为剩余下游段开辟新申请：旅客此刻在 BBJ M2
  svc.dataset.flights.push({
    key: 'RQ-540', from: 'BBJ', to: 'AAJ', departTerminal: 'M2',
    gateCloses: '2027-03-28T15:30:00+01:00', arrival: '2027-03-28T17:00:00+01:00', arrivalTerminal: 'A1', cancelled: false,
  });
  svc.ingestQuotes([{
    quoteId: 'Q-DOWN-1', carrier: 'RQ', segmentKeys: ['RQ-540'], capacity: 2, infantCapacity: 1,
    revalidateUntil: '2027-03-28T14:30:00+01:00', ticketUntil: '2027-03-28T15:00:00+01:00',
    currency: 'XME', fareMinor: 4200, segmentShares: [1], settlementCurrency: 'XME', fx: '1',
  }]);
  clock.t = Date.parse('2027-03-28T13:10:00+01:00');
  svc.openCase({
    travelCase: 'TC-DOWNSTREAM', actor: 'counter:lin-2', channel: 'counter',
    paxKeys: ['P-41', 'P-42'], allowedDestinations: ['AAJ'], splitAdultGroup: true,
    baggageConsent: 'together', requestedAt: '2027-03-28T13:10:00+01:00',
    cancelledFlightKey: 'LG-227', batchId: 'B-DOWN',
  });
  svc.grantAuthorization({
    authId: 'AG-DOWN', pax: 'P-41', channel: 'counter', actor: 'counter:lin-2', at: '2027-03-28T13:05:00+01:00',
    scope: { destinations: ['AAJ'], latestArrival: '2027-03-28T19:00:00+01:00', baggage: 'together', splitAllowed: true },
  });
  const plans = svc.planCase('TC-DOWNSTREAM');
  assert.equal(plans[0].candidates.length, 1);
  const down = plans[0].candidates[0];
  assert.equal(down.quoteId, 'Q-DOWN-1');
  assert.deepEqual(down.oldCouponIds.sort(), ['7710003421001/4', '7710003421002/4']);
  const ch = svc.submitChoice({
    caseId: 'TC-DOWNSTREAM', planId: down.planId, channel: 'counter', actor: 'counter:lin-2',
    authId: 'AG-DOWN', at: '2027-03-28T13:12:00+01:00',
  });
  const out = svc.acceptChoice(ch.choiceId, 'H-DOWN-1', { at: '2027-03-28T13:12:00+01:00' });
  assert.equal(out.stage, 'EFFECTIVE');
  const ex2 = out.exchange!;
  assert.deepEqual(ex2.oldCoupons.map((o) => o.couponId).sort(), ['7710003421001/4', '7710003421002/4']);
  assert.deepEqual(ex2.newCoupons.map((n) => `${n.couponId}@${n.flightKey}`).sort(), [
    '7710003421001/5@RQ-540',
    '7710003421002/5@RQ-540',
  ]);
  // 已飞第一段不受影响，原 Q-80 凭据仍有效
  assert.equal(svc.coupons.get('7710003421001/3')?.lifecycle, 'FLOWN');
  assert.equal(svc.exchanges.get('EXR-H-U1-Q80-LG')?.status, 'ISSUED');
  assert.equal(svc.batchProgress('B-DOWN').done, 1);
});

test('新的不正常航班申请可在同一服务上直接受理并给出方案', () => {
  const svc = fixtureService();
  svc.openCase({
    travelCase: 'TC-NEW-FLIGHT', actor: 'ops:zhou', channel: 'ops',
    paxKeys: ['P-43'], allowedDestinations: ['AAJ', 'AAQ'], splitAdultGroup: true,
    baggageConsent: 'delayed', requestedAt: T0, cancelledFlightKey: 'HL-732',
  });
  const view = svc.counterView('TC-NEW-FLIGHT');
  assert.equal(view.units.length, 1);
  assert(view.units[0].plans.length >= 3);
  assert.equal(view.summary.units, 1);
});
