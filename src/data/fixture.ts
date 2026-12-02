// 读取 exchange/ 下的联调资料（均为虚构业务记录），并提供同格式字符串解析，
// 使新增交换可以录入相同格式的真实回报。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type {
  BaggageScan,
  CarrierReplyRow,
  Coupon,
  Dataset,
  Flight,
  Quote,
  SettlementRow,
  TravelerProfile,
} from '../domain/types.ts';
import { DomainError } from '../domain/primitives.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EXCHANGE_DIR = join(HERE, '..', '..', 'exchange');

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function parseCouponsTsv(text: string): Coupon[] {
  const lines = text.trim().split('\n');
  return lines.slice(1).map((line) => {
    const [ref, sequence, pax, flight, status, fare, tax, service] = line.split('\t');
    const [ticketNo, couponNo] = ref.split('/');
    if (!ref || !pax || !flight || !status) {
      throw new DomainError('BAD_COUPON', `票联行不完整: ${line}`);
    }
    return {
      id: ref,
      ticketNo,
      couponNo: Number(couponNo),
      sequence: Number(sequence),
      pax,
      flightKey: flight,
      status: status as Coupon['status'],
      lifecycle:
        status === 'F' ? 'FLOWN' : status === 'C' ? 'CONTROLLED' : 'OPEN',
      fareMinor: Number(fare),
      taxMinor: Number(tax),
      serviceMinor: Number(service ?? '0'),
      // 来源中 C 票联表示已有 CONTROL 回报交机场
      controlRef: status === 'C' ? `CTL-SEED-${ref}` : undefined,
    };
  });
}

export function parseBaggageNdjson(text: string): BaggageScan[] {
  return text
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .map((line) => JSON.parse(line) as BaggageScan);
}

export function parseCarrierRepliesCsv(text: string): CarrierReplyRow[] {
  const lines = text.trim().split('\n');
  return lines.slice(1).filter((l) => l.trim()).map((line) => {
    const [batchId, batchComplete, opRef, bookingRef, status, ackAt, ticketUntil, currency] =
      line.split(',');
    return {
      batchId,
      batchComplete: batchComplete === 'true',
      opRef,
      bookingRef: bookingRef || '',
      status: status as CarrierReplyRow['status'],
      ackAt,
      ticketUntil: ticketUntil || undefined,
      currency: currency || undefined,
    };
  });
}

export function parseSettlementCsv(text: string): SettlementRow[] {
  const lines = text.trim().split('\n');
  return lines.slice(1).filter((l) => l.trim()).map((line) => {
    const [originalRef, lineRef, carrier, period, status, amount, currency] = line.split(',');
    return {
      originalRef,
      lineRef,
      carrier,
      period,
      status: status as SettlementRow['status'],
      settledMinor: Number(amount),
      currency,
    };
  });
}

interface FlightdeskJson {
  cutoff: Dataset['cutoff'];
  travelers: TravelerProfile[];
  stations: Dataset['stations'];
  flights: Flight[];
  quotes: Quote[];
  boarding: Dataset['boarding'];
}

export function parseFlightdeskJson(text: string): FlightdeskJson {
  return JSON.parse(text) as FlightdeskJson;
}

export function loadFixtureDataset(dir: string = DEFAULT_EXCHANGE_DIR): Dataset {
  const desk = parseFlightdeskJson(readText(join(dir, 'flightdesk.json')));
  const coupons = parseCouponsTsv(readText(join(dir, 'coupons.tsv')));
  const baggageScans = parseBaggageNdjson(readText(join(dir, 'baggage.ndjson')));
  const carrierReplies = parseCarrierRepliesCsv(readText(join(dir, 'carrier-replies.csv')));
  const settlementRows = parseSettlementCsv(readText(join(dir, 'settlement.csv')));
  return {
    cutoff: desk.cutoff,
    travelers: desk.travelers,
    stations: desk.stations,
    flights: desk.flights,
    quotes: desk.quotes,
    boarding: desk.boarding,
    coupons,
    baggageScans,
    carrierReplies,
    settlementRows,
  };
}
