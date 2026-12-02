import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allocateByShares,
  quoteToSettlement,
  roundMinor,
  minutesBetween,
} from '../src/domain/primitives.ts';
import { checkRoute, requiredMctMinutes, proposeAll } from '../src/core/planning.ts';
import { dataset } from './helpers.ts';

test('金额分摊：按明示份额四舍五入且末行承接尾差', () => {
  assert.deepEqual(allocateByShares(12300, [0.43, 0.57]), [5289, 7011]);
  assert.deepEqual(allocateByShares(100, [1 / 3, 1 / 3, 1 / 3]), [33, 33, 34]);
  const parts = allocateByShares(12300, [0.43, 0.57]);
  assert.equal(parts.reduce((a, b) => a + b, 0), 12300);
  assert.throws(() => allocateByShares(100, [0.4, 0.4]), /份额合计应为 1/);
});

test('汇率换算锁定结算币最小单位（四舍五入）', () => {
  // Q-77：9060 XAR，fx 1.245（报价币/结算币）→ 7277 XME
  assert.equal(quoteToSettlement(9060, '1.245'), 7277);
  // Q-81：7200 / 1.254 → 5742
  assert.equal(quoteToSettlement(7200, '1.254'), 5742);
  assert.equal(quoteToSettlement(12300, '1'), 12300);
  assert.equal(roundMinor(2.5), 3);
  assert.throws(() => quoteToSettlement(100, '0'), /无效汇率/);
});

test('时刻比较正确处理跨偏移时区', () => {
  // 08:00+02 到 10:00+02 = 120 分钟
  assert.equal(minutesBetween('2027-03-28T08:00:00+02:00', '2027-03-28T10:00:00+02:00'), 120);
  // 12:45+01 到 14:00+01 = 75 分钟；跨偏移但同为 +01
  assert.equal(minutesBetween('2027-03-28T12:45:00+01:00', '2027-03-28T14:00:00+01:00'), 75);
});

test('MCT：同航站楼用 local，跨两航站楼用 interTerminal', () => {
  const d = dataset();
  assert.equal(requiredMctMinutes(d, 'DMW', 'D1', 'D1'), 34);
  assert.equal(requiredMctMinutes(d, 'DMW', 'D1', 'E2'), 73);
  assert.equal(requiredMctMinutes(d, 'BBJ', 'M2', 'M2'), 48);
  assert.equal(requiredMctMinutes(d, 'BBJ', 'M1', 'M2'), 90);
  assert.equal(requiredMctMinutes(d, 'ZZZ', 'A', 'B'), null);
});

test('Q-77 航线校验：HL-310 到达 D1 08:00 → RQ-529 E2 关舱 10:00，跨楼余量充足', () => {
  const d = dataset();
  const r = checkRoute(d, ['RQ-529'], { station: 'DMW', terminal: 'D1', arrival: '2027-03-28T08:00:00+02:00' });
  assert.equal(r.reasons.length, 0, r.reasons.map((x) => x.message).join(';'));
  assert.equal(r.connections[0].available, 120);
  assert.equal(r.connections[0].required, 73);
  assert.equal(r.connections[0].crossTerminal, true);
});

test('Q-80 两段航线校验：DMW D1→BBJ M2 同楼、BBJ M2→AAJ A1 同楼', () => {
  const d = dataset();
  const r = checkRoute(d, ['LG-103', 'LG-227'], { station: 'DMW', terminal: 'D1', arrival: '2027-03-28T08:00:00+02:00' });
  assert.equal(r.reasons.length, 0, r.reasons.map((x) => x.message).join(';'));
  assert.deepEqual(r.connections.map((c) => [c.available, c.required, c.crossTerminal]), [[135, 34, false], [75, 48, false]]);
});

test('MCT 不足时给出 MCT_VIOLATION（构造紧连接）', () => {
  const d = dataset();
  const r = checkRoute(d, ['RQ-529'], { station: 'DMW', terminal: 'D1', arrival: '2027-03-28T09:40:00+02:00' });
  assert(r.reasons.some((x) => x.code === 'MCT_VIOLATION'));
});

test('报价截止取 ticketUntil 与 关舱前 advanceMinutes 的较早者', () => {
  const d = dataset();
  const plans = proposeAll(d, {
    nowMs: Date.parse('2027-03-28T08:55:00+02:00'),
    casePaxKeys: ['P-41', 'P-42'],
    splitAdultGroup: true,
    cancelledFlightKey: 'HL-732',
  });
  const u1 = plans.find((p) => p.unit.unitId === 'U1-P-41+P-42')!;
  const q77 = u1.candidates.find((p) => p.quoteId === 'Q-77')!;
  // Q-77 ticketUntil 09:33+02 早于 10:00-26=09:34
  assert.equal(q77.acceptDeadline, new Date('2027-03-28T09:33:00+02:00').toISOString());
  const q80 = u1.candidates.find((p) => p.quoteId === 'Q-80')!;
  // Q-80 内部截点 10:15-26=09:49 早于 ticketUntil 09:57
  assert.equal(q80.acceptDeadline, new Date('2027-03-28T09:49:00+02:00').toISOString());
});
