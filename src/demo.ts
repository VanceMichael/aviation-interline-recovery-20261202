#!/usr/bin/env node
// 端到端演练：npm run demo
// 以 exchange/ 联调资料为初始状态，完整走一遍 HL-732 航变接续、柜台/保障中心协作、
// 回包断点核查、行李逐件接管、结算与交班。
import { RecoveryService } from './core/service.ts';
import { playMainScenario } from './scenario.ts';

const service = new RecoveryService({ now: '2027-03-28T08:55:00+02:00' });

const result = playMainScenario(service, (msg) => console.log(msg));

const snapshot = result.handover.snapshot;
console.log('\n================ 交班快照（10:10，ops:zhou → counter:lin-2） ================');
console.log('\n[已生效承诺]');
for (const c of snapshot.effectiveCombos) {
  console.log(`  · ${c.unitId} [${c.paxKeys.join('+')}] plan=${c.planId}`);
  console.log(`    凭据 exchange=${c.exchangeRef ?? '-'} booking=${c.bookingRef ?? '-'}`);
  for (const b of c.boarding) console.log(`    登机 ${b.authId} ${b.pax ?? ''} ${b.couponId}@${b.flightKey} [${b.status}]`);
  console.log(`    承诺级别: ${c.promise}${c.promiseReasons.length ? '（' + c.promiseReasons.join('；') + '）' : ''}`);
}
console.log('\n[未明确报价]');
for (const q of snapshot.unresolvedQuotes) console.log(`  · ${q.quoteId} ${q.carrier} state=${q.state} expires=${q.expiresAt}`);
console.log('\n[未决办理]');
for (const h of snapshot.unresolvedHandlings) console.log(`  · ${h.handlingId} ${h.kind} ${h.status} — ${h.note}`);
if (snapshot.unresolvedHandlings.length === 0) console.log('  （无）');
console.log('\n[行李待核]');
for (const b of snapshot.baggagePending) console.log(`  · ${b.tag} (${b.pax}) ${b.reason}${b.custodian ? '；当前方=' + b.custodian : ''}`);
if (snapshot.baggagePending.length === 0) console.log('  （全部确认）');
console.log('\n[款项待办]');
for (const p of snapshot.paymentPending) console.log(`  · ${p.lineId} ${p.type} ${p.amountMinor} ${p.currency} [${p.status}] 证据=${p.evidenceRef}`);
console.log('\n[下一班动作]');
for (const a of snapshot.nextActions) console.log(`  - ${a}`);

const failed = result.checks.filter((c) => !c.ok);
console.log(`\n================ 核查结果：${result.checks.length - failed.length}/${result.checks.length} 通过 ================`);
if (failed.length > 0) {
  for (const f of failed) console.error(`FAIL ${f.name}: ${f.detail}`);
  process.exit(1);
}
console.log('全部业务规则核查通过。HTTP 服务可用 `npm run serve` 启动（默认端口 8787）。');
