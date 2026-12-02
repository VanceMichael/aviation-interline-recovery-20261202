import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proposeAll, buildUnits } from '../src/core/planning.ts';
import { fixtureService, openStandardCase, dataset, CASE_ID, T0 } from './helpers.ts';
import type { Quote } from '../src/domain/types.ts';

const NOW = Date.parse(T0);

function ctx(overrides: Partial<Parameters<typeof proposeAll>[1]> = {}) {
  return {
    nowMs: NOW,
    casePaxKeys: ['P-41', 'P-42', 'P-43'],
    splitAdultGroup: true,
    cancelledFlightKey: 'HL-732',
    caseDestinations: ['AAJ', 'AAQ'],
    ...overrides,
  };
}

test('绑定单元 P-41+婴儿 P-42 不拆分；P-43 独立', () => {
  const d = fixtureService().dataset;
  const units = buildUnits(d, ['P-41', 'P-42', 'P-43'], true);
  assert.equal(units.length, 2);
  assert.deepEqual(units[0].paxKeys, ['P-41', 'P-42']);
  assert.deepEqual(units[0].infants, ['P-42']);
  assert.equal(units[0].baggage, 'together');
  assert.deepEqual(units[0].destinations, ['AAJ']); // 婴儿继承监护人目的地
  assert.equal(units[1].paxKeys[0], 'P-43');
  assert.deepEqual(units[1].destinations, ['AAJ', 'AAQ']);
});

test('splitAdultGroup=false 时整批一个单元（整组担保）', () => {
  const d = fixtureService().dataset;
  const units = buildUnits(d, ['P-41', 'P-42', 'P-43'], false);
  assert.equal(units.length, 1);
  assert.deepEqual(units[0].paxKeys.sort(), ['P-41', 'P-42', 'P-43']);
});

test('U1 可行方案为 Q-77 与 Q-80；Q-81 因目的地与婴儿容量被排除', () => {
  const plans = proposeAll(fixtureService().dataset, ctx());
  const u1 = plans.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  const ids = u1.candidates.map((c) => c.quoteId);
  assert.deepEqual(ids.sort(), ['Q-77', 'Q-80']);
  const q81rej = u1.rejected.find((r) => r.ref === 'Q-81')!;
  assert(q81rej.reasons.some((r) => r.code === 'DEST_NOT_ALLOWED'));
  assert(q81rej.reasons.some((r) => r.code === 'CAPACITY_INFANT'));
});

test('P-43 有 MX-225 原票联方案与 Q-81 AAQ 方案', () => {
  const plans = proposeAll(fixtureService().dataset, ctx());
  const u2 = plans.find((p) => p.unit.paxKeys[0] === 'P-43')!;
  assert(u2.candidates.some((c) => c.kind === 'existing-coupon' && c.usableCouponIds[0] === '7710003421003/3'));
  const q81 = u2.candidates.find((c) => c.quoteId === 'Q-81')!;
  assert.equal(q81.destination, 'AAQ');
  assert.equal(q81.perAdultSettlementMinor, 5742);
});

test('到达窗口：晚于旅客 latestArrival 的方案被拒', () => {
  const d = fixtureService().dataset;
  // 把 Q-81 到达改到 P-43 窗口之后
  const q81 = d.quotes.find((q) => q.quoteId === 'Q-81')!;
  const flights = d.flights;
  const f531 = flights.find((f) => f.key === 'RQ-531')!;
  const originalArrival = f531.arrival;
  f531.arrival = '2027-03-28T20:00:00+01:00';
  try {
    const plans = proposeAll(d, ctx());
    const u2 = plans.find((p) => p.unit.paxKeys[0] === 'P-43')!;
    const rej = u2.rejected.find((r) => r.ref === 'Q-81')!;
    assert(rej.reasons.some((r) => r.code === 'ARRIVAL_TOO_LATE'));
  } finally {
    f531.arrival = originalArrival;
  }
  void q81;
});

test('过期报价进入 rejected(QUOTE_EXPIRED)，不能启动新划转', () => {
  const base = dataset().quotes.find((q) => q.quoteId === 'Q-77')!;
  const expiredQuote: Quote = {
    ...base,
    quoteId: 'Q-EXPIRED',
    revalidateUntil: '2027-03-28T08:00:00+02:00',
    ticketUntil: '2027-03-28T08:30:00+02:00',
  };
  const direct = proposeAll(dataset(), ctx({ extraQuotes: [expiredQuote] }));
  const u1 = direct.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  const rej = u1.rejected.find((r) => r.ref === 'Q-EXPIRED')!;
  assert(rej.reasons.some((r) => r.code === 'QUOTE_EXPIRED'));
  assert(!u1.candidates.some((c) => c.quoteId === 'Q-EXPIRED'));

  // 服务层：录入过期报价后，柜台提交该方案被拒（findPlan 以 PLAN_NOT_ACTIONABLE 包装原因码）
  const svc = fixtureService();
  openStandardCase(svc, 'TC-EXPIRED');
  svc.ingestQuotes([expiredQuote]);
  const plans = svc.planCase('TC-EXPIRED');
  const u1svc = plans.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  const expiredPlanId = `PLAN-${u1svc.unit.unitId}-Q-EXPIRED`;
  try {
    svc.submitChoice({ caseId: 'TC-EXPIRED', planId: expiredPlanId, channel: 'counter', actor: 'counter:7', authId: 'NONE', at: T0 });
    assert.fail('应拒绝过期报价选择');
  } catch (e) {
    assert.equal((e as { code: string }).code, 'PLAN_NOT_ACTIONABLE');
    const details = (e as { details: { reasons: Array<{ code: string }> } }).details;
    assert(details.reasons.some((r) => r.code === 'QUOTE_EXPIRED'));
  }
});

test('整组舱位担保：报价成人容量不足覆盖单元时整体不可选', () => {
  const tiny: Quote = {
    ...fixtureService().dataset.quotes.find((q) => q.quoteId === 'Q-77')!,
    quoteId: 'Q-TINY', capacity: 1, infantCapacity: 0,
  };
  const plans = proposeAll(fixtureService().dataset, ctx({ extraQuotes: [tiny] }));
  const u1 = plans.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  const rej = u1.rejected.find((r) => r.ref === 'Q-TINY')!;
  assert(rej.reasons.some((r) => r.code === 'CAPACITY_ADULT' || r.code === 'CAPACITY_INFANT'));
});

test('服务端流程：受控 C 票联未释放时接纳换开被 COUPON_CONTROLLED 拦截', () => {
  const svc = fixtureService();
  openStandardCase(svc);
  svc.grantAuthorization({
    authId: 'AG1', pax: 'P-41', channel: 'counter', actor: 'counter:7', at: T0,
    scope: { destinations: ['AAJ'], latestArrival: '2027-03-28T19:00:00+01:00', baggage: 'together', splitAllowed: true },
  });
  const plans = svc.planCase(CASE_ID);
  const q80 = plans[0].candidates.find((p) => p.quoteId === 'Q-80')!;
  const ch = svc.submitChoice({ caseId: CASE_ID, planId: q80.planId, channel: 'counter', actor: 'counter:7', authId: 'AG1', at: T0 });
  // P-41 的 /2 是 C，P-42 的 /2 是 O；LG 渠道先 PENDING，回报后才到换开；
  // 这里直接用 RQ Q-77 走同步路径验证控制拦截更直接：
  const q77 = plans[0].candidates.find((p) => p.quoteId === 'Q-77')!;
  const ch2 = svc.submitChoice({ caseId: CASE_ID, planId: q77.planId, channel: 'counter', actor: 'counter:7', authId: 'AG1', at: T0 });
  assert.throws(
    () => svc.acceptChoice(ch2.choiceId, 'H-CONTROL-TEST', { at: T0 }),
    /COUPON_CONTROLLED|仍在机场控制/,
  );
  void ch;
});
