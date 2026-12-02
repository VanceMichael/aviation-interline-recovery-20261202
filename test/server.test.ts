import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import type { Server } from 'node:http';
import { createServer } from '../src/server.ts';
import { RecoveryService } from '../src/core/service.ts';
import { T0 } from './helpers.ts';

let server: Server;
let base: string;

async function start() {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  const svc = new RecoveryService({ now: T0 });
  server = createServer(svc);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
}

async function api(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, {
    headers: { 'content-type': 'application/json' },
    ...init,
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const body = await res.json();
  return { status: res.status, body };
}

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

test('HTTP：健康检查与来源摘要', async () => {
  await start();
  const h = await api('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  const s = await api('/api/source');
  assert.equal(s.body.data.counts.coupons, 7);
  assert.equal(s.body.data.counts.quotes, 3);
});

test('HTTP：柜台与保障中心可经 API 完成 P-43 网页选择到登机可见', async () => {
  const open = await api('/api/cases', {
    method: 'POST',
    body: {
      travelCase: 'TC-HTTP', actor: 'ops:web', channel: 'ops',
      paxKeys: ['P-41', 'P-42', 'P-43'], allowedDestinations: ['AAJ', 'AAQ'],
      splitAdultGroup: true, baggageConsent: 'together', requestedAt: T0,
      cancelledFlightKey: 'HL-732', batchId: 'B-HTTP',
    },
  });
  assert.equal(open.status, 200);
  assert.equal(open.body.data.id, 'TC-HTTP');

  const plans = await api('/api/cases/TC-HTTP/plans');
  const u2 = plans.body.data.find((p: any) => p.unit.paxKeys[0] === 'P-43');
  const q81 = u2.candidates.find((p: any) => p.quoteId === 'Q-81');
  assert.ok(q81);

  const grant = await api('/api/cases/TC-HTTP/authorizations', {
    method: 'POST',
    body: {
      authId: 'AG-HTTP-P43', pax: 'P-43', channel: 'web', actor: 'web:P-43', at: '2027-03-28T08:40:00+02:00',
      scope: { destinations: ['AAJ', 'AAQ'], latestArrival: '2027-03-28T19:30:00+01:00', baggage: 'delayed', splitAllowed: true },
    },
  });
  assert.equal(grant.status, 200);

  const choice = await api('/api/choices', {
    method: 'POST',
    body: { caseId: 'TC-HTTP', planId: q81.planId, channel: 'web', actor: 'web:P-43', authId: 'AG-HTTP-P43', at: '2027-03-28T08:42:00+02:00' },
  });
  assert.equal(choice.status, 200, JSON.stringify(choice.body));
  const choiceId = choice.body.data.choiceId;

  const accept = await api(`/api/choices/${choiceId}/accept`, {
    method: 'POST',
    body: { handlingId: 'H-HTTP-Q81', at: '2027-03-28T08:45:00+02:00' },
  });
  assert.equal(accept.status, 200, JSON.stringify(accept.body));
  assert.equal(accept.body.data.stage, 'EFFECTIVE');
  const newCoupon = accept.body.data.exchange.newCoupons[0].couponId;
  assert.equal(newCoupon, '7710003421003/4');

  const auth = await api('/api/boarding-auth', {
    method: 'POST',
    body: {
      authId: 'BA-HTTP-1', couponId: newCoupon,
      validFrom: '2027-03-28T09:00:00+02:00', validUntil: '2027-03-28T12:20:00+02:00', at: '2027-03-28T09:05:00+02:00',
    },
  });
  assert.equal(auth.status, 200);

  const view = await api('/api/counter/TC-HTTP?at=2027-03-28T09:06:00%2B02:00');
  assert.equal(view.status, 200);
  assert.ok(view.body.data.boardableNow.some((b: any) => b.authId === 'BA-HTTP-1'));

  // 无权撤销 -> 409
  const badRevoke = await api('/api/boarding-auth/BA-HTTP-1/revoke', {
    method: 'POST',
    body: { revokeRecordId: 'RV-X', actor: 'counter:9', role: 'agent', at: '2027-03-28T09:10:00+02:00' },
  });
  assert.equal(badRevoke.status, 409);
  assert.equal(badRevoke.body.error, 'REVOCATION_NOT_AUTHORIZED');

  // 行李查询接口
  const bag = await api('/api/baggage/7710004341');
  assert.equal(bag.status, 200);
  assert.ok(bag.body.data.chain.length >= 2);

  // 未知路由 404
  const missing = await api('/api/nope');
  assert.equal(missing.status, 404);
});

test('HTTP：LG 回报录入与交班快照', async () => {
  await start();
  // 直接开案并建批次
  await api('/api/cases', {
    method: 'POST',
    body: {
      travelCase: 'TC-HTTP2', actor: 'ops:zhou', channel: 'ops',
      paxKeys: ['P-41', 'P-42'], allowedDestinations: ['AAJ'], splitAdultGroup: true,
      baggageConsent: 'together', requestedAt: T0, cancelledFlightKey: 'HL-732', batchId: 'B-HTTP2',
    },
  });
  const replies = await api('/api/carrier-replies', {
    method: 'POST',
    body: {
      csv: [
        'batchId,batchComplete,opRef,bookingRef,status,ackAt,ticketUntil,currency',
        'B-X,true,H-X,LG-BK-X,ACCEPTED,2027-03-28T09:00:00+02:00,2027-03-28T09:57:00+02:00,XME',
      ].join('\n'),
    },
  });
  assert.equal(replies.status, 200);
  assert.equal(replies.body.data[0].batchId, 'B-X');

  const handover = await api('/api/batches/B-HTTP2/handover', {
    method: 'POST',
    body: { fromActor: 'ops:zhou', toActor: 'counter:lin', at: '2027-03-28T10:10:00+02:00' },
  });
  assert.equal(handover.status, 200);
  assert.ok(handover.body.data.snapshot.nextActions.length >= 1);

  const snap = await api('/api/ops/handover/B-HTTP2?at=2027-03-28T10:10:00%2B02:00');
  assert.equal(snap.status, 200);
  assert.equal(snap.body.data.at, '2027-03-28T10:10:00+02:00');
});
