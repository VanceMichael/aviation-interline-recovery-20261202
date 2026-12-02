import assert from 'node:assert/strict';
import { RecoveryService } from '../src/core/service.ts';
import { loadFixtureDataset } from '../src/data/fixture.ts';
import type { Dataset } from '../src/domain/types.ts';

export const T0 = '2027-03-28T08:55:00+02:00';

/** 以固定演练时钟构造服务（报价时效判断确定） */
export function fixtureService(now: string | number | (() => number) = T0): RecoveryService {
  return new RecoveryService({ now });
}

export function dataset(): Dataset {
  return loadFixtureDataset();
}

/** 断言同步抛错且错误码匹配 */
export function assertDomainError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    assert.equal((e as { code?: string }).code, code, `期望错误码 ${code}`);
    return;
  }
  assert.fail(`期望抛出 DomainError ${code}，但未抛出`);
}

export const CASE_ID = 'TC-TEST';
export const BATCH_ID = 'B-TEST';

/** 打开与主剧本同构的三旅客批次（不驱动后续流程） */
export function openStandardCase(svc: RecoveryService, id: string = CASE_ID): void {
  svc.openCase({
    travelCase: id,
    actor: 'ops:tester',
    channel: 'ops',
    paxKeys: ['P-41', 'P-42', 'P-43'],
    allowedDestinations: ['AAJ', 'AAQ'],
    splitAdultGroup: true,
    baggageConsent: 'together',
    requestedAt: T0,
    cancelledFlightKey: 'HL-732',
    batchId: BATCH_ID,
  });
}
