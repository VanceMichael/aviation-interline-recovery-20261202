import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (name: string): string => readFileSync(new URL('../exchange/' + name, import.meta.url), 'utf8').trim();
const manifest = JSON.parse(read('flightdesk.json'));

test('报价、旅客与票联引用均能在出票系统核对', () => {
  const couponRows = read('coupons.tsv').split('\n').slice(1).map(row => row.split('\t'));
  const travelers = new Set(manifest.travelers.map(({pax}) => pax));
  const segments = new Set(manifest.flights.map(({key}) => key));
  assert.equal(new Set(couponRows.map(row => row[0])).size, couponRows.length);
  for (const [, , pax, flight, status, ...money] of couponRows) {
    assert(travelers.has(pax));
    assert(segments.has(flight));
    assert(['O', 'C', 'F'].includes(status));
    assert(money.every(value => /^\d+$/.test(value)));
  }
  for (const quote of manifest.quotes) {
    assert(quote.segmentKeys.every(key => segments.has(key)));
    assert(quote.ticketUntil && Date.parse(quote.ticketUntil) >= Date.parse(quote.revalidateUntil));
    assert.equal(quote.segmentKeys.length, quote.segmentShares.length);
  }
});

test('托运标签与实际行李扫描分开，上报时刻可能改变记录顺序', () => {
  const rows = read('baggage.ndjson').split('\n').map(line => JSON.parse(line));
  const checked = new Map(rows.filter(row => row.action === 'CHECKED').map(row => [row.tag, row.pax]));
  assert.equal(new Set(rows.map(row => row.recordId)).size, rows.length);
  assert(rows.every(row => checked.get(row.tag) === row.pax && Date.parse(row.scannedAt) <= Date.parse(row.reportedAt)));
  const dmw = rows.filter(row => row.custodyStation === 'DMW');
  assert(Date.parse(dmw[0].scannedAt) > Date.parse(dmw[1].scannedAt));
});

test('原始账项能定位独立的实际登机凭据', () => {
  const records = new Set(manifest.boarding.map(({recordId}) => recordId));
  const rows = read('settlement.csv').split('\n').slice(1).map(row => row.split(','));
  assert(rows.every(([ref, , carrier, period, status, amount]) => records.has(ref) && carrier && /^\d{4}-\d{2}$/.test(period) && (status === 'PAID' ? Number(amount) > 0 : Number(amount) === 0)));
});
