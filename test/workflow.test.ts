import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureService } from './helpers.ts';
import { playMainScenario } from '../src/scenario.ts';

test('主剧本：44 项业务核查全部通过', () => {
  const svc = fixtureService();
  const result = playMainScenario(svc, () => {});
  const failed = result.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, failed.map((f) => `${f.name}: ${f.detail}`).join('\n'));
  assert.equal(result.checks.length, 44);
});

test('主剧本：全流程只产生 2 份换开凭据，且重复核查不产生第二份承运凭据', () => {
  const r = playMainScenario(fixtureService(), () => {});
  assert.equal(r.service.exchanges.size, 2); // P-43 Q-81（后作废）+ U1 Q-80
  assert.equal(r.u1Exchange.newCoupons.length, 4);
  // Q-81 换开已作废，其新票联 VOID、旧联 REFUNDED
  assert.equal(r.service.coupons.get('7710003421003/4')?.lifecycle, 'VOID');
  assert.equal(r.service.coupons.get('7710003421003/2')?.lifecycle, 'REFUNDED');
  // U1 四张新票联均 OPEN 且归属正确航段
  const u1Ids = ['7710003421001/3', '7710003421001/4', '7710003421002/3', '7710003421002/4'];
  for (const id of u1Ids) assert.equal(r.service.coupons.get(id)?.lifecycle, 'OPEN', id);
  // 原 F 票联仍归原承运人
  assert.equal(r.service.coupons.get('7710003421001/1')?.lifecycle, 'FLOWN');
  assert.equal(r.service.coupons.get('7710003421003/1')?.lifecycle, 'FLOWN');
});

test('主剧本：柜台视图在行李未齐时给附条件承诺，齐备后无条件且可登机', () => {
  const r = playMainScenario(fixtureService(), () => {});
  // 剧本执行过程中 09:34 的中间视图已在剧本核查中断言（1/2 件 → CONDITIONAL）；
  // 这里核验剧本捕获的 09:45 齐备视图与最终视图。
  const u1Late = r.viewAt0945.units.find((u) => u.unitId === 'U1-P-41+P-42')!;
  assert.equal(u1Late.baggage.confirmedCount, 2);
  assert.equal(u1Late.baggage.allConfirmed, true);
  assert.equal(u1Late.promise, 'UNCONDITIONAL');
  assert.equal(r.viewAt0945.summary.boardablePax, 2); // P-41、P-42 的 LG-103 登机凭据
  const finalView = r.service.counterView(r.caseId, '2027-03-28T10:10:00+02:00');
  const u1Final = finalView.units.find((u) => u.unitId === 'U1-P-41+P-42')!;
  assert.equal(u1Final.promise, 'UNCONDITIONAL');
  // P-43 人包分离条件下即使 4350 暂存也可给无条件客运承诺
  const u2Final = finalView.units.find((u) => u.unitId === 'U2-P-43')!;
  assert.equal(u2Final.promise, 'UNCONDITIONAL');
  // 换开生效但下游段/未开放值机的票联尚无 BOARDING_AUTH 时，柜台待办给出可执行动作
  assert(finalView.pendingCounter.some((p) => p.includes('BOARDING_AUTH')), finalView.pendingCounter.join('\n'));
});

test('主剧本：授权撤销只接受本人/机组；更窄授权不破坏已生效组合', () => {
  const r = playMainScenario(fixtureService(), () => {});
  assert.ok(r.negativeRevokeError); // 柜台角色被拒
  assert.ok(r.negativeScopeError);   // 窄授权下 AAQ 办理被拒
  // P-43 的 Q-81 组合在窄授权授予后仍然有效（之后才经本人撤销+显式作废）
  assert.equal(r.p43WebChoice.status, 'VOIDED'); // 最终经完整流程作废
  assert.equal(r.p43Auth.status, 'REVOKED');
  assert.equal(r.p43Auth.revokeRole, 'passenger');
});

test('主剧本：结算无双重补偿，且下一结算运行包含跨期调整', () => {
  const r = playMainScenario(fixtureService(), () => {});
  assert(r.doubleClaim.every((d) => d.ok));
  // 2027-03 已关账，DCS-2 撤销冲回在 2027-04
  const adj = r.nextRun.find((l) => l.evidenceRef === 'RV-DCS-2-AUDIT')!;
  assert.equal(adj.period, '2027-04');
  assert.equal(adj.amountMinor, 700);
  // 退款凭据与补购凭据都在
  assert(r.nextRun.some((l) => l.evidenceRef === 'REF-P43-HL732-01' && l.type === 'refund'));
  assert(r.nextRun.some((l) => l.evidenceRef === 'ANC-P43-MX225-01' && l.type === 'ancillary-replacement'));
});

test('主剧本：交班快照可被下一班直接用于接续', () => {
  const r = playMainScenario(fixtureService(), () => {});
  assert.equal(r.handover.fromActor, 'ops:zhou');
  assert.equal(r.handover.toActor, 'counter:lin-2');
  assert.equal(r.handover.snapshot.effectiveCombos.length, 2);
  assert(r.handover.snapshot.nextActions.length >= 3);
  // 下一班通过 resumeBatch 看到批次运输已完成；未决项在快照中
  assert.equal(r.resume.remaining.length, 0);
  assert(r.handover.snapshot.baggagePending.some((b) => b.tag === '7710004350'));
});
