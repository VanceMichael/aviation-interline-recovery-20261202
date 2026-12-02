import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BaggageManager } from '../src/core/baggage.ts';
import { fixtureService, dataset, assertDomainError } from './helpers.ts';
import { proposeAll } from '../src/core/planning.ts';
import type { BaggageScan } from '../src/domain/types.ts';

function q80Plan() {
  const plans = proposeAll(dataset(), {
    nowMs: Date.parse('2027-03-28T08:55:00+02:00'),
    casePaxKeys: ['P-41', 'P-42'], splitAdultGroup: true, cancelledFlightKey: 'HL-732',
  });
  const u1 = plans.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  return u1.candidates.find((p) => p.quoteId === 'Q-80')!;
}

function q77Plan() {
  const plans = proposeAll(dataset(), {
    nowMs: Date.parse('2027-03-28T08:55:00+02:00'),
    casePaxKeys: ['P-41', 'P-42'], splitAdultGroup: true, cancelledFlightKey: 'HL-732',
  });
  const u1 = plans.find((p) => p.unit.paxKeys.join('+') === 'P-41+P-42')!;
  return u1.candidates.find((p) => p.quoteId === 'Q-77')!;
}

test('初始状态：P-41 两件包分别有不同记录，旧 HANDOVER 绑定已取消 HL-732', () => {
  const svc = fixtureService();
  const b4341 = svc.baggage.resolveBagByTag('7710004341');
  const b4342 = svc.baggage.resolveBagByTag('7710004342');
  assert.equal(b4341.checks.length, 1);
  const stale = b4341.proofs.find((p) => p.action === 'HANDOVER')!;
  assert.equal(stale.transport, 'HL-732');
  assert.equal(stale.terminal, 'D1');
  const offload = b4342.proofs.find((p) => p.action === 'OFFLOAD')!;
  assert.equal(offload.transport, 'HL-310');
  // 扫描时刻早于上报时刻（补传）
  assert.ok(Date.parse(stale.scannedAt) < Date.parse(stale.reportedAt));
});

test('旧接手记录不能证明 Q-80(LG-103/D1) 也不能证明 Q-77(RQ-529/E2) 新行程', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  const g80 = bm.evaluateGroup(['7710004341', '7710004342'], q80Plan());
  assert.equal(g80.allConfirmed, false);
  assert.equal(g80.confirmedCount, 0);
  assert(g80.items.every((i) => !i.confirmedForPlan));
  const g77 = bm.evaluateGroup(['7710004341'], q77Plan());
  assert.equal(g77.allConfirmed, false);
  assert.match(g77.items[0].reason, /HL-732/);
});

test('改挂+逐件确认：一件确认不计全组完成；两件齐备才 allConfirmed', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  bm.createRetag({
    credentialId: 'RT-1', originalTag: '7710004341', newTag: 'T-R1',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1',
    at: '2027-03-28T09:30:00+02:00', planId: 'P-Q80',
  });
  bm.createRetag({
    credentialId: 'RT-2', originalTag: '7710004342', newTag: 'T-R2',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1',
    at: '2027-03-28T09:31:00+02:00', planId: 'P-Q80',
  });
  bm.confirmHandover({
    recordId: 'G-301', tag: 'T-R1', transport: 'LG-103', station: 'DMW', terminal: 'D1',
    scannedAt: '2027-03-28T09:31:00+02:00', reportedAt: '2027-03-28T09:32:00+02:00', custodian: 'LG-DMW-D1',
  });
  let g = bm.evaluateGroup(['7710004341', '7710004342'], q80Plan());
  assert.equal(g.confirmedCount, 1);
  assert.equal(g.allConfirmed, false);
  assert.equal(g.items[0].confirmedForPlan, true);
  assert.equal(g.items[1].confirmedForPlan, false);

  // 第二件通过补传扫描自动确认（scannedAt 与 reportedAt 分别保留）
  const scan: BaggageScan = {
    recordId: 'G-302', pax: 'P-41', tag: 'T-R2', flightKey: 'LG-103', custodyStation: 'DMW', terminal: 'D1',
    scannedAt: '2027-03-28T09:38:00+02:00', reportedAt: '2027-03-28T09:42:00+02:00', action: 'HANDOVER',
  };
  bm.ingestScan(scan);
  g = bm.evaluateGroup(['7710004341', '7710004342'], q80Plan());
  assert.equal(g.confirmedCount, 2);
  assert.equal(g.allConfirmed, true);
  const trace = bm.trace('7710004342');
  assert.equal(trace.currentCustodian, 'DMW D1 / LG-103 接管');
  assert(trace.chain.some((c) => c.kind === 'HANDOVER' && c.scannedAt === '2027-03-28T09:38:00+02:00' && c.reportedAt === '2027-03-28T09:42:00+02:00'));
});

test('接手运输/航站楼与改挂凭据不一致时拒绝（HANDOVER_TARGET_MISMATCH）', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  bm.createRetag({
    credentialId: 'RT-9', originalTag: '7710004341', newTag: 'T-R9',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1', at: '2027-03-28T09:30:00+02:00',
  });
  assertDomainError(() => bm.confirmHandover({
    tag: 'T-R9', retagCredentialId: 'RT-9', transport: 'LG-103', station: 'DMW', terminal: 'E2',
    scannedAt: '2027-03-28T09:33:00+02:00', custodian: 'x',
  }), 'HANDOVER_TARGET_MISMATCH');
});

test('同 recordId 相同记录幂等；同 id 不同事实冲突；标签归属必须一致', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  const scan = dataset().baggageScans[0];
  assert.doesNotThrow(() => bm.ingestScan(scan)); // 种子已含同 id
  const conflict = { ...scan, pax: 'P-99' };
  assertDomainError(() => bm.ingestScan(conflict), 'RECORD_ID_CONFLICT');
  const wrongOwner: BaggageScan = {
    recordId: 'G-NEW-1', pax: 'P-43', tag: '7710004341', flightKey: 'HL-310', custodyStation: 'BBJ', terminal: 'M1',
    scannedAt: '2027-03-28T05:40:00+01:00', reportedAt: '2027-03-28T05:41:00+01:00', action: 'CHECKED',
  };
  assertDomainError(() => bm.ingestScan(wrongOwner), 'BAG_PAX_MISMATCH');
});

test('允许延迟送包时可暂存（含截止时间与实际托管方）、改挂、到站取件', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  bm.store({
    tag: '7710004350', station: 'DMW', deadline: '2027-03-28T20:30:00+02:00',
    custodian: 'DMW 行李暂存处', at: '2027-03-28T09:45:00+02:00', recordId: 'ST-1',
  });
  const stored = bm.resolveBagByTag('7710004350');
  assert.equal(stored.storage?.custodian, 'DMW 行李暂存处');
  assert.equal(stored.currentCustodian, 'DMW 行李暂存处');
  bm.deliver({ tag: '7710004350', station: 'AAJ', at: '2027-03-28T18:00:00+01:00', recordId: 'DL-1' });
  assert.equal(bm.resolveBagByTag('7710004350').deliveredAt, '2027-03-28T18:00:00+01:00');
  const g = bm.evaluateGroup(['7710004350']);
  assert.equal(g.items[0].state, 'DELIVERED');
  assert.equal(g.allConfirmed, true);
});

test('方案航站楼变化后，旧的 D1 接手证明不再覆盖 E2 新行程', () => {
  const bm = new BaggageManager(dataset().baggageScans);
  bm.createRetag({
    credentialId: 'RT-X', originalTag: '7710004341', newTag: 'T-X',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1', at: '2027-03-28T09:30:00+02:00',
  });
  bm.confirmHandover({
    recordId: 'G-X', tag: 'T-X', transport: 'LG-103', station: 'DMW', terminal: 'D1',
    scannedAt: '2027-03-28T09:31:00+02:00', custodian: 'LG',
  });
  const g80 = bm.evaluateGroup(['7710004341'], q80Plan());
  assert.equal(g80.allConfirmed, true);
  const g77 = bm.evaluateGroup(['7710004341'], q77Plan());
  assert.equal(g77.allConfirmed, false);
  assert.match(g77.items[0].reason, /不符|不能证明/);
});
