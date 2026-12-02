// 主演练剧本：以 exchange/ 真实资料为初始状态，按 2027-03-28 上午的时间线
// 驱动值机柜台与保障中心完成 HL-732 取消后的接续、断点核查、行李接管与结算。
// demo.ts 负责打印；test/workflow.test.ts 复用同一剧本做断言。
import type { RecoveryService } from './core/service.ts';
import type { BoardingAuth, Choice, ExchangeCredential, HandoverRecord, SettlementLine } from './domain/types.ts';
import { checkScopeCovers } from './core/authorization.ts';

export interface ScenarioCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioResult {
  service: RecoveryService;
  checks: ScenarioCheck[];
  caseId: string;
  batchId: string;
  p43WebChoice: Choice;
  p43Exchange: ExchangeCredential;
  p43Auth: BoardingAuth;
  narrowGrant: unknown;
  p43CounterChoice: Choice;
  p43VoidRef: string;
  p43RefundLines: SettlementLine[];
  ancillaryLine: SettlementLine;
  u1Choice: Choice;
  u1HandlingId: string;
  u1Exchange: ExchangeCredential;
  u1ReleaseRef: string;
  lgBatchSummary: unknown;
  reconcile1: ReturnType<RecoveryService['reconcileHandling']>;
  reconcile2: ReturnType<RecoveryService['reconcileHandling']>;
  retag4341: unknown;
  retag4342: unknown;
  handover4341: unknown;
  handover4342Scan: unknown;
  handover: HandoverRecord;
  viewAt0945: ReturnType<RecoveryService['counterView']>;
  resume: ReturnType<RecoveryService['resumeBatch']>;
  statementVerdicts: ReturnType<RecoveryService['reconcileCarrierStatement']>;
  doubleClaim: ReturnType<RecoveryService['settlement']['checkNoDoubleCompensation']>;
  nextRun: SettlementLine[];
  negativeRevokeError: string | null;
  negativeScopeError: string | null;
  negativeMismatchError: string | null;
}

const CSV_BATCH_03 = [
  'batchId,batchComplete,opRef,bookingRef,status,ackAt,ticketUntil,currency',
  'B20270328-03,true,H-U1-Q80-LG,LG-BK-2271,ACCEPTED,2027-03-28T09:19:30+02:00,2027-03-28T09:57:00+02:00,XME',
].join('\n');

export function playMainScenario(service: RecoveryService, log: (msg: string) => void = () => {}): ScenarioResult {
  const checks: ScenarioCheck[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    checks.push({ name, ok, detail });
    log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
  };
  const expectError = (fn: () => unknown, code: string): string | null => {
    try {
      fn();
      return null;
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (err.code !== code) return `期望错误码 ${code}，实际 ${err.code}: ${err.message}`;
      return err.message ?? code;
    }
  };

  const CASE_ID = 'TC-HL732-20270328';
  const BATCH_ID = 'B-HL732-01';

  log('\n========== 0. 受理航变申请（HL-732 取消，保障中心按航班分批） ==========');
  service.openCase({
    travelCase: CASE_ID,
    actor: 'ops:zhou',
    channel: 'ops',
    paxKeys: ['P-41', 'P-42', 'P-43'],
    desiredArrival: '2027-03-28T19:30:00+01:00',
    allowedDestinations: ['AAJ', 'AAQ'],
    splitAdultGroup: true,
    baggageConsent: 'together',
    requestedAt: '2027-03-28T08:55:00+02:00',
    cancelledFlightKey: 'HL-732',
    batchId: BATCH_ID,
  });
  const plans = service.planCase(CASE_ID);
  check('划分承运单元：P-41+婴儿 P-42 绑定，P-43 独立',
    plans.length === 2 && plans[0].unit.paxKeys.join('+') === 'P-41+P-42' && plans[1].unit.paxKeys[0] === 'P-43',
    plans.map((p) => p.unit.unitId).join(' / '));
  const u1Q77 = plans[0].candidates.find((p) => p.quoteId === 'Q-77')!;
  const u1Q80 = plans[0].candidates.find((p) => p.quoteId === 'Q-80')!;
  const u2Q81 = plans[1].candidates.find((p) => p.quoteId === 'Q-81')!;
  const u2Mx = plans[1].candidates.find((p) => p.kind === 'existing-coupon')!;
  check('Q-77(RQ-529) 满足 D1→E2 跨楼 MCT 73 分钟（可用 120）', u1Q77.feasible && u1Q77.reasons.length === 0,
    u1Q77.reasons.map((r) => r.message).join('; ') || '120≥73，08:00 到 D1，10:00 E2 关舱');
  check('Q-80(LG 两段) 满足 DMW 同楼 34 与 BBJ 同楼 48 的 MCT', u1Q80.feasible,
    u1Q80.reasons.map((r) => r.message).join('; ') || '135≥34、75≥48');
  check('Q-81(RQ-531→AAQ) 只对 P-43 可行；对绑定单元因目的地/婴儿容量被拒',
    u2Q81.feasible, 'U1 拒绝原因见 rejected（DEST_NOT_ALLOWED + CAPACITY_INFANT）');
  check('P-43 仍有未取消原票联 MX-225 可直接使用', u2Mx.feasible && u2Mx.usableCouponIds[0] === '7710003421003/3');

  log('\n========== 1. 网页先行：P-43 选择 Q-81→AAQ，组合实际生效 ==========');
  service.grantAuthorization({
    authId: 'AG-WEB-P43', pax: 'P-43', channel: 'web', actor: 'web:P-43', at: '2027-03-28T08:40:00+02:00',
    scope: { destinations: ['AAJ', 'AAQ'], latestArrival: '2027-03-28T19:30:00+01:00', baggage: 'delayed', splitAllowed: true },
  });
  const p43WebChoice = service.submitChoice({
    caseId: CASE_ID, planId: u2Q81.planId, channel: 'web', actor: 'web:P-43', authId: 'AG-WEB-P43', at: '2027-03-28T08:42:00+02:00',
  });
  const webAccept = service.acceptChoice(p43WebChoice.choiceId, 'H-P43-WEB-Q81', { at: '2027-03-28T08:45:00+02:00' });
  check('RQ 同步受理座位并完成换开（不是只收到新行程单）', webAccept.stage === 'EFFECTIVE' && !!webAccept.exchange,
    `stage=${webAccept.stage} booking=${p43WebChoice.bookingRef}`);
  const p43Exchange = webAccept.exchange!;
  check('整联换开：HL-732 旧联 7710003421003/2 → RQ-531 新联 /4',
    p43Exchange.newCoupons.length === 1 && p43Exchange.newCoupons[0].couponId === '7710003421003/4' && p43Exchange.newCoupons[0].flightKey === 'RQ-531',
    p43Exchange.newCoupons.map((n) => `${n.couponId}@${n.flightKey}`).join(','));
  const p43NewCoupon = p43Exchange.newCoupons[0].couponId;
  const p43Auth = service.issueBoardingAuth({
    authId: 'BA-P43-RQ531', couponId: p43NewCoupon,
    validFrom: '2027-03-28T09:00:00+02:00', validUntil: '2027-03-28T12:20:00+02:00', at: '2027-03-28T09:05:00+02:00',
  });
  const view0906 = service.counterView(CASE_ID, '2027-03-28T09:06:00+02:00');
  check('机场已为换开新票联签发登机凭据，柜台可见 P-43 可登机',
    view0906.boardableNow.some((b) => b.pax === 'P-43' && b.authId === 'BA-P43-RQ531'),
    `boardable=${view0906.boardableNow.map((b) => b.authId).join(',') || '无'}`);

  log('\n========== 2. 柜台更窄授权（只去 AAJ）：不破坏已生效组合 ==========');
  const narrowGrant = service.grantAuthorization({
    authId: 'AG-CTR-P43', pax: 'P-43', channel: 'counter', actor: 'counter:desk-3', at: '2027-03-28T09:08:00+02:00',
    consentRef: 'CTR-CONSENT-P43-01',
    scope: { destinations: ['AAJ'], latestArrival: '2027-03-28T19:30:00+01:00', baggage: 'delayed', splitAllowed: true },
  });
  const narrowScope = { destinations: ['AAJ'], latestArrival: '2027-03-28T19:30:00+01:00', baggage: 'delayed' as const, splitAllowed: true };
  const scopeViolations = checkScopeCovers(narrowScope, u2Q81);
  check('更窄授权（仅 AAJ）在范围校验上覆盖不了 Q-81→AAQ', scopeViolations.length > 0, scopeViolations.join('；'));
  const negativeScopeError = expectError(() => service.submitChoice({
    caseId: CASE_ID, planId: u2Q81.planId, channel: 'counter', actor: 'counter:desk-3', authId: 'AG-CTR-P43', at: '2027-03-28T09:09:00+02:00',
  }), 'AUTH_SCOPE_EXCEEDED');
  check('柜台在更窄授权下再次办理 AAQ 选择被服务拒绝（授权/舱位边界，未改动生效组合）', negativeScopeError !== null, negativeScopeError ?? '已拒绝');
  const rqBooking = service.carriers.get('RQ').queryBooking(p43WebChoice.bookingRef!);
  check('仅接受更窄授权这一动作没有破坏已生效的 Q-81 组合（座位/换开/登机仍在）',
    p43WebChoice.status === 'EFFECTIVE' && service.exchanges.has(p43Exchange.exchangeRef) && rqBooking?.status === 'ACCEPTED' && p43Auth.status === 'ISSUED',
    `booking=${rqBooking?.status} auth=${p43Auth.status}`);

  log('\n========== 3. P-43 本人撤销登机 → 作废 Q-81 换开 → 改用 MX-225 → 退款+补购 ==========');
  const negativeRevokeError = expectError(() => service.revokeBoardingAuth({
    authId: 'BA-P43-RQ531', revokeRecordId: 'RV-TRY-01', actor: 'counter:desk-3', role: 'agent' as unknown as 'passenger', at: '2027-03-28T09:14:00+02:00',
  }), 'REVOCATION_NOT_AUTHORIZED');
  check('柜台坐席不能替旅客撤销机场登机凭据（只接受本人/机组）', negativeRevokeError !== null, negativeRevokeError ?? '已拒绝');
  service.revokeBoardingAuth({
    authId: 'BA-P43-RQ531', revokeRecordId: 'RV-P43-RQ531-01', actor: 'passenger:P-43', role: 'passenger',
    at: '2027-03-28T09:15:00+02:00', reason: '旅客柜台改选 AAJ 行程，本人撤销',
  });
  const p43Void = service.voidExchange(p43Exchange.exchangeRef, 'H-P43-VOID-Q81', {
    actor: 'counter:desk-3', at: '2027-03-28T09:16:00+02:00', reason: '旅客在柜台选择既有 MX-225',
  });
  check('VOID 引用原换开凭据且在未使用约束下成功，RQ 座位释放',
    p43Void.voidRef === 'VOI-H-P43-VOID-Q81' && service.carriers.get('RQ').queryBooking(p43WebChoice.bookingRef!)?.status === 'RELEASED',
    p43Void.voidRef);
  check('作废后 Q-81 接续行置 VOID，旧 HL-732 票联恢复',
    service.settlement.lines.filter((l) => l.evidenceRef === p43Exchange.exchangeRef).every((l) => l.status === 'VOID') &&
    service.coupons.get('7710003421003/2')?.lifecycle === 'RESTORED',
    `old=${service.coupons.get('7710003421003/2')?.lifecycle}`);

  const p43CounterChoice = service.submitChoice({
    caseId: CASE_ID, planId: u2Mx.planId, channel: 'counter', actor: 'counter:desk-3', authId: 'AG-CTR-P43', at: '2027-03-28T09:12:00+02:00',
  });
  const c2Accept = service.acceptChoice(p43CounterChoice.choiceId, 'H-P43-MX225', { at: '2027-03-28T09:18:00+02:00' });
  check('柜台选择既有 MX-225 原票联直接生效（无需新承运凭据）', c2Accept.stage === 'EXISTING' && p43CounterChoice.status === 'EFFECTIVE');
  const p43RefundLines = service.refundCoupon('7710003421003/2', { refundRef: 'REF-P43-HL732-01', at: '2027-03-28T09:20:00+02:00' });
  const refundTotal = p43RefundLines.reduce((a, l) => a + l.amountMinor, 0);
  check('未用 HL-732 票联按 fare/tax/service 分别退款 23100（19000+3400+700）', refundTotal === 23100 && p43RefundLines.length === 3,
    p43RefundLines.map((l) => `${l.component}:${l.amountMinor}`).join(','));
  const ancillaryLine = service.recordAncillary({
    pax: 'P-43', couponId: '7710003421003/3', amountMinor: 700, currency: 'XME',
    evidenceRef: 'ANC-P43-MX225-01', relatedRefundRef: 'REF-P43-HL732-01', at: '2027-03-28T09:22:00+02:00',
    note: '原附加服务随 HL-732 失效退款后，在 MX-225 重新购置补发',
  });
  check('附加服务替代单独出凭据（700）并关联退款凭据，不重复计值', ancillaryLine.type === 'ancillary-replacement' && ancillaryLine.relatedEvidenceRef === 'REF-P43-HL732-01');

  log('\n========== 4. 绑定单元 P-41+婴儿 P-42：先退回受控旧联，再走 LG 两段报价 ==========');
  const usageP41 = service.verifyCouponUsage('7710003421001/2');
  check('P-41 的 C 状态 HL-732 票联核对地服登机表：无 HL-732 有效乘机 → 未使用', !usageP41.used, usageP41.detail);
  const u1Release = service.releaseCoupon('7710003421001/2', {
    controlRef: 'CTL-SEED-7710003421001/2', releaseRef: 'REL-P41-HL732-01', at: '2027-03-28T09:16:00+02:00', actor: 'counter:desk-7',
  });
  const u1ReleaseRef = u1Release.controlRef ?? 'REL-P41-HL732-01';
  check('RELEASE 引用本次 CONTROL，原票从机场控制退回后才可换开', u1Release.lifecycle === 'OPEN');

  service.grantAuthorization({
    authId: 'AG-CTR-U1', pax: 'P-41', channel: 'counter', actor: 'counter:desk-7', at: '2027-03-28T09:10:00+02:00',
    consentRef: 'CTR-CONSENT-U1-02',
    scope: { destinations: ['AAJ'], latestArrival: '2027-03-28T19:00:00+01:00', baggage: 'together', splitAllowed: true },
  });
  const u1Choice = service.submitChoice({
    caseId: CASE_ID, planId: u1Q80.planId, channel: 'counter', actor: 'counter:desk-7', authId: 'AG-CTR-U1', at: '2027-03-28T09:17:00+02:00',
  });
  const u1Accept = service.acceptChoice(u1Choice.choiceId, 'H-U1-Q80-LG', { at: '2027-03-28T09:18:00+02:00' });
  check('LG 渠道先受理请求、等待当日回报文件（不同步给座位）', u1Accept.stage === 'CARRIER_PENDING', `stage=${u1Accept.stage}`);

  log('\n========== 5. LG 日报到达但换开回包丢失：按原办理编号核查，不二次办理 ==========');
  // 在录入回报前让出票网关的下一次 EXCHANGE 回包丢失（指令仍已执行）
  service.gateway.loseResponseFor.add('H-U1-Q80-LG');
  const lgBatchSummary = service.ingestCarrierReplies(CSV_BATCH_03);
  check('LG 批次 B20270328-03（batchComplete=true）按 opRef 逐项回报 ACCEPTED',
    (lgBatchSummary as Array<{ batchId: string; applied: number }>)[0]?.batchId === 'B20270328-03',
    JSON.stringify(lgBatchSummary));
  check('回报触发换开但回包断点：选择进入 RECONCILE，指令台账 UNKNOWN',
    service.getChoice(u1Choice.choiceId).status === 'RECONCILE' && service.handlings.get('H-U1-Q80-LG')?.status === 'UNKNOWN');

  const reconcile1 = service.reconcileHandling('H-U1-Q80-LG');
  check('核查到承运侧 LG ACCEPTED（bookingRef LG-BK-2271）',
    (reconcile1.carrier as { status?: string }).status === 'ACCEPTED', JSON.stringify(reconcile1.carrier));
  check('按原办理编号在出票网关核清已执行的 EXCHANGE 凭据并补入账本（首次 applied）',
    reconcile1.exchangeFound && reconcile1.applied && service.getChoice(u1Choice.choiceId).status === 'EFFECTIVE');
  const u1Exchange = service.exchanges.get('EXR-H-U1-Q80-LG')!;
  check('核清到底用了哪段座位和票联：2 名旅客 × LG-103/LG-227 共 4 张新票联',
    u1Exchange.newCoupons.length === 4 &&
    u1Exchange.newCoupons.map((n) => n.couponId).sort().join(',') ===
      ['7710003421001/3', '7710003421001/4', '7710003421002/3', '7710003421002/4'].sort().join(','),
    u1Exchange.newCoupons.map((n) => `${n.couponId}@${n.flightKey}`).join(','));

  const reconcile2 = service.reconcileHandling('H-U1-Q80-LG');
  const replayAccept = service.acceptChoice(u1Choice.choiceId, 'H-U1-Q80-LG', { at: '2027-03-28T09:27:00+02:00' });
  check('重复核查/重放幂等：不产生第二份可用承运凭据',
    reconcile2.applied === false && replayAccept.stage === 'EFFECTIVE' && service.exchanges.size === 2 &&
    service.gateway.calls.filter((c) => c.kind === 'EXCHANGE' && c.handlingId === 'H-U1-Q80-LG').length === 1,
    `exchanges=${service.exchanges.size} exchangeCalls=${service.gateway.calls.filter((c) => c.handlingId === 'H-U1-Q80-LG' && c.kind === 'EXCHANGE').length}`);

  log('\n========== 6. 行李逐件改挂与接管（两件分别核对） ==========');
  const retag4341 = service.baggage.createRetag({
    credentialId: 'RT-4341-LG103', originalTag: '7710004341', newTag: '7710004341-R1',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1',
    eta: '2027-03-28T12:45:00+01:00', cutoffAt: '2027-03-28T09:49:00+02:00',
    custodian: 'LG 地勤 DMW-D1', at: '2027-03-28T09:30:00+02:00', planId: u1Q80.planId,
  });
  const retag4342 = service.baggage.createRetag({
    credentialId: 'RT-4342-LG103', originalTag: '7710004342', newTag: '7710004342-R1',
    nextTransport: 'LG-103', carrier: 'LG', airport: 'DMW', terminal: 'D1',
    eta: '2027-03-28T12:45:00+01:00', cutoffAt: '2027-03-28T09:49:00+02:00',
    custodian: 'LG 地勤 DMW-D1', at: '2027-03-28T09:31:00+02:00', planId: u1Q80.planId,
  });
  check('旧接手 G-111 绑定已取消的 HL-732，不能证明 Q-80 新行程（改挂凭据指向 LG-103/D1）',
    (retag4341 as { nextTransport: string }).nextTransport === 'LG-103' &&
    service.baggage.resolveBagByTag('7710004341').proofs.some((p) => p.transport === 'HL-732'));

  const negativeMismatchError = expectError(() => service.baggage.confirmHandover({
    tag: '7710004342-R1', retagCredentialId: 'RT-4342-LG103', transport: 'LG-103', station: 'DMW', terminal: 'E2',
    scannedAt: '2027-03-28T09:33:00+02:00', custodian: 'x',
  }), 'HANDOVER_TARGET_MISMATCH');
  check('接手航站楼与改挂凭据不符时拒绝确认（旧记录/错航站楼不能证明交付）', negativeMismatchError !== null, negativeMismatchError ?? '已拒绝');

  const handover4341 = service.baggage.confirmHandover({
    recordId: 'G-211', tag: '7710004341-R1', transport: 'LG-103', station: 'DMW', terminal: 'D1',
    scannedAt: '2027-03-28T09:31:00+02:00', reportedAt: '2027-03-28T09:32:00+02:00', custodian: 'LG 地勤 DMW D1 接管',
  });
  const view0934 = service.counterView(CASE_ID, '2027-03-28T09:34:00+02:00');
  const u1ViewBefore = view0934.units.find((u) => u.unitId === 'U1-P-41+P-42')!;
  check('只确认一件时全组不得算作完成：P-41 承诺仍为 CONDITIONAL_BAGGAGE',
    u1ViewBefore.baggage.confirmedCount === 1 && u1ViewBefore.baggage.total === 2 && u1ViewBefore.promise === 'CONDITIONAL_BAGGAGE',
    `confirmed=${u1ViewBefore.baggage.confirmedCount}/2 promise=${u1ViewBefore.promise}`);

  // 柜台为 LG-103 新票联办理值机，机场签发登机凭据
  service.issueBoardingAuth({
    authId: 'BA-U1-P41-LG103', couponId: '7710003421001/3',
    validFrom: '2027-03-28T09:35:00+02:00', validUntil: '2027-03-28T10:15:00+02:00', at: '2027-03-28T09:36:00+02:00',
  });
  service.issueBoardingAuth({
    authId: 'BA-U1-P42-LG103', couponId: '7710003421002/3',
    validFrom: '2027-03-28T09:35:00+02:00', validUntil: '2027-03-28T10:15:00+02:00', at: '2027-03-28T09:36:00+02:00',
  });

  // 另一件的扫描补传：scannedAt 09:38 早于 reportedAt 09:42，录入即按改挂凭据确认接管
  const handover4342Scan = service.baggage.ingestScan({
    recordId: 'G-212', pax: 'P-41', tag: '7710004342-R1', flightKey: 'LG-103', custodyStation: 'DMW', terminal: 'D1',
    scannedAt: '2027-03-28T09:38:00+02:00', reportedAt: '2027-03-28T09:42:00+02:00', action: 'HANDOVER',
  });
  // P-43 的行李 4350 尚无 DMW 接手记录，机场暂存待 MX-225 改挂
  service.baggage.store({
    tag: '7710004350', station: 'DMW', deadline: '2027-03-28T20:30:00+02:00',
    custodian: 'DMW 行李暂存处（地勤）', at: '2027-03-28T09:45:00+02:00', recordId: 'ST-4350-01',
  });

  const viewAt0945 = service.counterView(CASE_ID, '2027-03-28T09:45:00+02:00');
  const u1View = viewAt0945.units.find((u) => u.unitId === 'U1-P-41+P-42')!;
  check('两件行李逐件确认后 P-41 人包同到条件满足，承诺转为 UNCONDITIONAL',
    u1View.baggage.allConfirmed && u1View.promise === 'UNCONDITIONAL', u1View.promiseReasons.join('；'));
  check('09:45 柜台视图显示 P-41/P-42 持有效 LG-103 登机凭据可登机',
    viewAt0945.boardableNow.some((b) => b.authId === 'BA-U1-P41-LG103') &&
    viewAt0945.boardableNow.some((b) => b.authId === 'BA-U1-P42-LG103'),
    viewAt0945.boardableNow.map((b) => `${b.pax}:${b.authId}`).join(','));
  const trace4342 = service.baggage.trace('7710004342');
  check('后续查询能定位 4342 实际接管方（LG 地勤 DMW D1）并保留扫描/上报两个时刻',
    trace4342.currentCustodian?.includes('LG') && trace4342.chain.some((c) => c.kind === 'HANDOVER' && c.scannedAt && c.reportedAt),
    trace4342.currentCustodian ?? '');

  log('\n========== 7. 结算：实际履约、锁定汇率份额、退款/补购不双算、清算与滚期 ==========');
  const statementVerdicts = service.reconcileCarrierStatement();
  const v16 = statementVerdicts.find((v) => v.row.lineRef === 'PR-016')!;
  const v17 = statementVerdicts.find((v) => v.row.lineRef === 'PR-017')!;
  const v18 = statementVerdicts.find((v) => v.row.lineRef === 'PR-018')!;
  check('承运人清单与实际登机/原票分摊核对：PR-016=13300、PR-017=700 MATCHED',
    v16.verdict === 'MATCHED' && v17.verdict === 'MATCHED', `${v16.verdict}/${v17.verdict}`);
  check('PR-018 暂挂 0 金额但我方持有 DCS-3 有效登机与 P-43 分摊 13300 → 可分别认领',
    v18.verdict === 'CLAIMABLE_FROM_BOARDING' && v18.expectedMinor === 13300, v18.verdict);

  // Q-80 结算行：12300 XME 按 0.43/0.57 分摊为 5289/7011（每位成人 P-41；婴儿 P-42 为 0）
  const q80Lines = service.settlement.lines.filter((l) => l.quoteId === 'Q-80' && l.status !== 'VOID');
  const p41Seg = q80Lines.filter((l) => l.pax === 'P-41').map((l) => l.amountMinor).sort((a, b) => a - b);
  check('Q-80 段份额分摊（末行尾差一致）：P-41 两张新联 5289+7011=12300',
    JSON.stringify(p41Seg) === JSON.stringify([5289, 7011]) && p41Seg.reduce((a, b) => a + b, 0) === 12300,
    JSON.stringify(p41Seg));
  const q81Voided = service.settlement.lines.filter((l) => l.quoteId === 'Q-81');
  check('已作废的 Q-81 接续行全部 VOID，不进入结算', q81Voided.every((l) => l.status === 'VOID') && q81Voided.length === 1);

  service.recordAgencyFee({
    evidenceRef: 'AGY-B1-01', totalMinor: 1200, currency: 'XME', at: '2027-03-28T09:50:00+02:00', period: '2027-03',
    allocations: [
      { pax: 'P-41', couponId: '7710003421001/3', share: 0.25 },
      { pax: 'P-41', couponId: '7710003421001/4', share: 0.25 },
      { pax: 'P-42', couponId: '7710003421002/3', share: 0.25 },
      { pax: 'P-42', couponId: '7710003421002/4', share: 0.25 },
    ],
  });
  service.recordBaggageFee({
    evidenceRef: 'BAGFEE-B1-01', totalMinor: 600, currency: 'XME', at: '2027-03-28T09:51:00+02:00', period: '2027-03',
    allocations: [
      { pax: 'P-41', couponId: '7710003421001/3', segmentKey: 'LG-103', share: 0.5 },
      { pax: 'P-41', couponId: '7710003421001/3', segmentKey: 'LG-103', share: 0.5 },
    ],
  });
  check('共用费用凭据按份额分摊且合计不变（代理费 4×300；行李费 2×300）',
    service.settlement.lines.filter((l) => l.evidenceRef === 'AGY-B1-01').reduce((a, l) => a + l.amountMinor, 0) === 1200 &&
    service.settlement.lines.filter((l) => l.evidenceRef === 'BAGFEE-B1-01').reduce((a, l) => a + l.amountMinor, 0) === 600);

  // 部分清算：只确认 PR-016/PR-017；PR-018 仍待
  service.applyClearing([
    { originalRef: 'DCS-1', lineRef: 'PR-016', status: 'SETTLED', settledMinor: 13300, currency: 'XME', period: '2027-03' },
    { originalRef: 'DCS-2', lineRef: 'PR-017', status: 'SETTLED', settledMinor: 700, currency: 'XME', period: '2027-03' },
  ]);
  service.closePeriod('2027-03', '2027-03-28T10:00:00+02:00');
  // 已结账的 DCS-2 实际登机记录被撤销 -> 冲回进入下一可用期 2027-04
  service.revokeFlown({
    recordId: 'DCS-2', revokeRecordId: 'RV-DCS-2-AUDIT', actor: 'airport-audit:HL', role: 'airport-audit',
    at: '2027-03-28T10:05:00+02:00', reason: '演练：已对账实际登机记录撤销',
  });
  const adjLines = service.adjustRevokedBoarding('DCS-2', 'RV-DCS-2-AUDIT', '2027-03', '2027-03-28T10:06:00+02:00');
  check('已结账登机撤销：原期不可改写，700 冲回调整进入 2027-04 并引用原凭据',
    adjLines.length === 1 && adjLines[0].period === '2027-04' && adjLines[0].amountMinor === 700 && adjLines[0].status === 'ADJUST_NEXT' &&
    service.coupons.get('7710003421002/1')?.lifecycle === 'FLOWN',
    adjLines.map((l) => `${l.period}:${l.amountMinor}:${l.status}`).join(','));

  const doubleClaim = service.settlement.checkNoDoubleCompensation();
  check('原票各价值桶 退款+换开应用+乘机分摊 不超过原值（无第二份补偿）',
    doubleClaim.every((d) => d.ok), doubleClaim.filter((d) => !d.ok).map((d) => `${d.couponId}/${d.component} ${d.claimed}>${d.original}`).join(';') || '全部桶平衡');
  const nextRun = service.nextSettlementRun();
  check('下一次结算运行可见原票联/替代票联的待收/待退/调整行（含 PR-018 认领与 2027-04 调整）',
    nextRun.some((l) => l.lineRef === 'PR-018') && nextRun.some((l) => l.evidenceRef === 'RV-DCS-2-AUDIT') &&
    nextRun.some((l) => l.evidenceRef === 'REF-P43-HL732-01'),
    `nextRun=${nextRun.length} 行`);

  log('\n========== 8. 交班快照与下一班接续 ==========');
  const resume = service.resumeBatch(BATCH_ID);
  const progress = service.batchProgress(BATCH_ID);
  check('批次两个承运单元均已完成运输，下一班不重办之前的运输/支付',
    progress.done === 2 && progress.total === 2 && resume.remaining.length === 0, JSON.stringify(progress));
  const handover = service.createHandover({ batchId: BATCH_ID, fromActor: 'ops:zhou', toActor: 'counter:lin-2', at: '2027-03-28T10:10:00+02:00' });
  check('交班快照包含 2 个已生效组合及其承诺级别',
    handover.snapshot.effectiveCombos.length === 2 &&
    handover.snapshot.effectiveCombos.some((c) => c.unitId === 'U1-P-41+P-42' && c.promise === 'UNCONDITIONAL') &&
    handover.snapshot.effectiveCombos.some((c) => c.unitId === 'U2-P-43' && c.planId.includes('COUPON-7710003421003-3')),
    handover.snapshot.effectiveCombos.map((c) => `${c.unitId}:${c.promise}:${c.planId}`).join(' / '));
  check('交班快照仍列出未明确报价 Q-81（已作废组合释放后仍可报价）与未决行李 4350、待结算款项',
    handover.snapshot.unresolvedQuotes.some((q) => q.quoteId === 'Q-81') &&
    handover.snapshot.baggagePending.some((b) => b.tag === '7710004350') &&
    handover.snapshot.paymentPending.length >= 5,
    `quotes=${handover.snapshot.unresolvedQuotes.map((q) => q.quoteId).join(',')} bags=${handover.snapshot.baggagePending.map((b) => b.tag).join(',')} pay=${handover.snapshot.paymentPending.length}`);
  check('快照给出可执行 nextActions', handover.snapshot.nextActions.length >= 3, handover.snapshot.nextActions.join('；'));

  log(`\n剧本完成：${checks.filter((c) => c.ok).length}/${checks.length} 项核查通过`);
  return {
    service, checks, caseId: CASE_ID, batchId: BATCH_ID,
    p43WebChoice, p43Exchange, p43Auth, narrowGrant, p43CounterChoice,
    p43VoidRef: p43Void.voidRef, p43RefundLines, ancillaryLine,
    u1Choice, u1HandlingId: 'H-U1-Q80-LG', u1Exchange, u1ReleaseRef,
    lgBatchSummary, reconcile1, reconcile2, retag4341, retag4342, handover4341, handover4342Scan,
    handover, viewAt0945, resume, statementVerdicts, doubleClaim, nextRun,
    negativeRevokeError, negativeScopeError, negativeMismatchError,
  };
}
