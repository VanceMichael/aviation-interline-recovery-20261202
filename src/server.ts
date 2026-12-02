// 值机柜台与保障中心共同接入的 HTTP 服务（node:http，无第三方依赖）。
// 启动：npm run serve [PORT=8787]
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { RecoveryService } from './core/service.ts';
import { DomainError } from './domain/primitives.ts';
import type { BaggageScan, ClearingConfirmation, FlownEvent } from './domain/types.ts';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: any, svc: RecoveryService) => Promise<unknown> | unknown;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data, (_k, v) => (v instanceof Map ? [...v.entries()] : v));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function errorStatus(code: string): number {
  if (code.endsWith('NOT_FOUND')) return 404;
  if (code.startsWith('BAD_')) return 400;
  if (code === 'AUTH_SCOPE_EXCEEDED' || code === 'AUTH_PAX_MISMATCH' || code === 'NO_AUTHORIZATION' ||
    code === 'REVOCATION_NOT_AUTHORIZED' || code === 'QUOTE_EXPIRED' || code === 'QUOTE_SUPERSEDED' ||
    code === 'COUPON_CONTROLLED' || code === 'COUPON_USED_CONTROL' || code === 'COUPON_NOT_REFUNDABLE' ||
    code === 'COUPON_REFUNDED' || code === 'EXCHANGE_USED' || code === 'BOARDING_AUTH_ACTIVE' ||
    code === 'HANDOVER_TARGET_MISMATCH' || code === 'HANDOVER_NO_RETAG' || code === 'RECORD_ID_CONFLICT' ||
    code === 'BAG_PAX_MISMATCH' || code === 'TAG_CHAIN_CONFLICT' || code === 'HANDLING_ID_REUSED' ||
    code === 'PLAN_NOT_ACTIONABLE' || code === 'CASE_EXISTS') return 409;
  return 400;
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  return await new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new DomainError('BODY_TOO_LARGE', '请求体超过 4MB'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch (e) {
        reject(new DomainError('BAD_JSON', `请求体不是合法 JSON: ${(e as Error).message}`));
      }
    });
    req.on('error', reject);
  });
}

const routes: Route[] = [
  { method: 'GET', pattern: /^\/health$/, keys: [], handler: (_r, _s, _u, _b, svc) => ({ ok: true, now: svc.nowIso() }) },
  {
    method: 'GET', pattern: /^\/api\/source$/, keys: [],
    handler: (_r, _s, _u, _b, svc) => ({
      cutoff: svc.dataset.cutoff,
      counts: {
        travelers: svc.dataset.travelers.length,
        flights: svc.dataset.flights.length,
        quotes: svc.dataset.quotes.length + svc.extraQuotes.length,
        coupons: svc.dataset.coupons.length,
        baggageScans: svc.dataset.baggageScans.length,
        carrierReplies: svc.dataset.carrierReplies.length,
        settlementRows: svc.dataset.settlementRows.length,
      },
      flights: svc.dataset.flights,
      quotes: [...svc.dataset.quotes, ...svc.extraQuotes],
    }),
  },
  { method: 'POST', pattern: /^\/api\/cases$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.openCase(b) },
  {
    method: 'GET', pattern: /^\/api\/cases\/([^/]+)$/, keys: ['caseId'],
    handler: (_r, _s, u, _b, svc) => ({ case: svc.cases.get(u.pathname.split('/').at(-1)!), view: svc.counterView(u.pathname.split('/').at(-1)!, u.searchParams.get('at') ?? undefined) }),
  },
  {
    method: 'GET', pattern: /^\/api\/cases\/([^/]+)\/plans$/, keys: ['caseId'],
    handler: (_r, _s, u, _b, svc) => svc.planCase(u.pathname.split('/')[3], u.searchParams.get('at') ? Date.parse(u.searchParams.get('at')!) : undefined),
  },
  {
    method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/authorizations$/, keys: ['caseId'],
    handler: (_r, _s, _u, b, svc) => svc.grantAuthorization(b),
  },
  { method: 'POST', pattern: /^\/api\/choices$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.submitChoice(b) },
  {
    method: 'POST', pattern: /^\/api\/choices\/([^/]+)\/accept$/, keys: ['choiceId'],
    handler: (_r, _s, u, b, svc) => svc.acceptChoice(u.pathname.split('/')[3], b.handlingId, { loseExchangeResponse: b.loseExchangeResponse, at: b.at }),
  },
  {
    method: 'POST', pattern: /^\/api\/handlings\/([^/]+)\/reconcile$/, keys: ['handlingId'],
    handler: (_r, _s, u, _b, svc) => svc.reconcileHandling(u.pathname.split('/')[3]),
  },
  { method: 'POST', pattern: /^\/api\/carrier-replies$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.ingestCarrierReplies(b.csv ?? b.rows) },
  {
    method: 'POST', pattern: /^\/api\/coupons\/([^/]+)\/control$/, keys: ['couponId'],
    handler: (_r, _s, u, b, svc) => svc.controlCoupon(decodeURIComponent(u.pathname.split('/')[3]), b),
  },
  {
    method: 'POST', pattern: /^\/api\/coupons\/([^/]+)\/release$/, keys: ['couponId'],
    handler: (_r, _s, u, b, svc) => svc.releaseCoupon(decodeURIComponent(u.pathname.split('/')[3]), b),
  },
  {
    method: 'POST', pattern: /^\/api\/coupons\/([^/]+)\/verify-usage$/, keys: ['couponId'],
    handler: (_r, _s, u, _b, svc) => svc.verifyCouponUsage(decodeURIComponent(u.pathname.split('/')[3])),
  },
  {
    method: 'POST', pattern: /^\/api\/coupons\/([^/]+)\/refund$/, keys: ['couponId'],
    handler: (_r, _s, u, b, svc) => svc.refundCoupon(decodeURIComponent(u.pathname.split('/')[3]), b),
  },
  { method: 'POST', pattern: /^\/api\/boarding-auth$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.issueBoardingAuth(b) },
  {
    method: 'POST', pattern: /^\/api\/boarding-auth\/([^/]+)\/revoke$/, keys: ['authId'],
    handler: (_r, _s, u, b, svc) => svc.revokeBoardingAuth({ ...b, authId: u.pathname.split('/')[3] }),
  },
  { method: 'POST', pattern: /^\/api\/flown$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.ingestFlown(b as FlownEvent) },
  {
    method: 'POST', pattern: /^\/api\/flown\/([^/]+)\/revoke$/, keys: ['recordId'],
    handler: (_r, _s, u, b, svc) => svc.revokeFlown({ ...b, recordId: u.pathname.split('/')[3] }),
  },
  { method: 'POST', pattern: /^\/api\/baggage\/scans$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.baggage.ingestScan(b as BaggageScan) },
  { method: 'POST', pattern: /^\/api\/baggage\/retag$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.baggage.createRetag(b) },
  { method: 'POST', pattern: /^\/api\/baggage\/handover$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.baggage.confirmHandover(b) },
  { method: 'POST', pattern: /^\/api\/baggage\/store$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.baggage.store(b) },
  { method: 'POST', pattern: /^\/api\/baggage\/deliver$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.baggage.deliver(b) },
  {
    method: 'GET', pattern: /^\/api\/baggage\/([^/]+)$/, keys: ['tag'],
    handler: (_r, _s, u, _b, svc) => svc.baggage.trace(decodeURIComponent(u.pathname.split('/')[3])),
  },
  { method: 'POST', pattern: /^\/api\/settlement\/statement\/reconcile$/, keys: [], handler: (_r, _s, _u, _b, svc) => svc.reconcileCarrierStatement() },
  {
    method: 'POST', pattern: /^\/api\/settlement\/clearing$/, keys: [],
    handler: (_r, _s, _u, b, svc) => svc.applyClearing(b.confirmations as ClearingConfirmation[]),
  },
  {
    method: 'POST', pattern: /^\/api\/settlement\/periods\/([^/]+)\/close$/, keys: ['period'],
    handler: (_r, _s, u, b, svc) => { svc.closePeriod(u.pathname.split('/')[4], b.at); return { closed: u.pathname.split('/')[4] }; },
  },
  {
    method: 'POST', pattern: /^\/api\/settlement\/revoke-boarding$/, keys: [],
    handler: (_r, _s, _u, b, svc) => svc.adjustRevokedBoarding(b.originalRef, b.revokeRecordId, b.preferredPeriod, b.at, b.reason),
  },
  { method: 'GET', pattern: /^\/api\/settlement\/run$/, keys: [], handler: (_r, _s, _u, _b, svc) => svc.nextSettlementRun() },
  { method: 'GET', pattern: /^\/api\/settlement\/lines$/, keys: [], handler: (_r, _s, _u, _b, svc) => svc.settlementLines() },
  { method: 'GET', pattern: /^\/api\/settlement\/periods$/, keys: [], handler: (_r, _s, _u, _b, svc) => svc.settlementPeriods() },
  {
    method: 'POST', pattern: /^\/api\/fees$/, keys: [],
    handler: (_r, _s, _u, b, svc) => b.kind === 'baggage-transfer' ? svc.recordBaggageFee(b) : svc.recordAgencyFee(b),
  },
  { method: 'POST', pattern: /^\/api\/ancillary$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.recordAncillary(b) },
  { method: 'POST', pattern: /^\/api\/batches$/, keys: [], handler: (_r, _s, _u, b, svc) => svc.startBatch(b) },
  {
    method: 'GET', pattern: /^\/api\/batches\/([^/]+)$/, keys: ['batchId'],
    handler: (_r, _s, u, _b, svc) => ({ batch: svc.batches.get(u.pathname.split('/')[3]), progress: svc.batchProgress(u.pathname.split('/')[3]) }),
  },
  {
    method: 'POST', pattern: /^\/api\/batches\/([^/]+)\/resume$/, keys: ['batchId'],
    handler: (_r, _s, u, _b, svc) => svc.resumeBatch(u.pathname.split('/')[3]),
  },
  {
    method: 'POST', pattern: /^\/api\/batches\/([^/]+)\/handover$/, keys: ['batchId'],
    handler: (_r, _s, u, b, svc) => svc.createHandover({ batchId: u.pathname.split('/')[3], fromActor: b.fromActor, toActor: b.toActor, at: b.at }),
  },
  {
    method: 'GET', pattern: /^\/api\/counter\/([^/]+)$/, keys: ['caseId'],
    handler: (_r, _s, u, _b, svc) => svc.counterView(u.pathname.split('/')[3], u.searchParams.get('at') ?? undefined),
  },
  {
    method: 'GET', pattern: /^\/api\/ops\/handover\/([^/]+)$/, keys: ['batchId'],
    handler: (_r, _s, u, _b, svc) => svc.shiftSnapshot(decodeURIComponent(u.pathname.split('/').at(-1)!), u.searchParams.get('at') ?? undefined),
  },
];

export function createHttpHandler(service: RecoveryService): http.RequestListener {
  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!route) {
        json(res, 404, { error: 'NOT_FOUND', message: `无此接口: ${req.method} ${url.pathname}` });
        return;
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      const data = await route.handler(req, res, url, body, service);
      if (!res.writableEnded) json(res, 200, { ok: true, data });
    } catch (e) {
      const err = e as DomainError;
      const code = err.code ?? 'INTERNAL';
      if (!res.writableEnded) json(res, errorStatus(code), { ok: false, error: code, message: err.message, details: err.details ?? null });
      else res.end();
    }
  };
}

export function createServer(service?: RecoveryService): http.Server {
  const svc = service ?? new RecoveryService();
  return http.createServer(createHttpHandler(svc));
}

// 直接运行时启动
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  const port = Number(process.env.PORT ?? 8787);
  const server = createServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`联程航变接续服务已启动: http://127.0.0.1:${port}/health`);
    console.log('  柜台视图示例: GET /api/counter/TC-HL732-20270328');
    console.log('  保障交班示例: GET /api/ops/handover/B-HL732-01');
  });
}
