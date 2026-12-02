// 基础工具：领域错误、时间、最小货币单位、ID。

export class DomainError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code: string, message: string, details?: unknown): never {
  throw new DomainError(code, message, details);
}

/** 解析带偏移 ISO 8601 为 epoch 毫秒；非法即报错 */
export function ts(iso: string | undefined): number {
  if (iso === undefined) throw new DomainError('BAD_TIME', '缺少时间字段');
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new DomainError('BAD_TIME', `无法解析时间: ${iso}`);
  return t;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** a 到 b 之间的分钟数（b - a），可为小数 */
export function minutesBetween(aIso: string, bIso: string): number {
  return (ts(bIso) - ts(aIso)) / 60000;
}

export function isBefore(a: string, b: string): boolean {
  return ts(a) < ts(b);
}
export function isAfter(a: string, b: string): boolean {
  return ts(a) > ts(b);
}
export function isWithin(now: number, deadlineIso: string): boolean {
  return now <= ts(deadlineIso);
}

/** 四舍五入到整数最小单位（正数 half-up） */
export function roundMinor(n: number): number {
  return Math.sign(n) * Math.floor(Math.abs(n) + 0.5);
}

/**
 * 按明示份额把总额分摊到各行，逐行四舍五入，末行承接尾差，
 * 保证分摊之和与总额完全一致（accounts.md：末行承接尾差）。
 */
export function allocateByShares(totalMinor: number, shares: number[]): number[] {
  if (shares.length === 0) return [];
  const sum = shares.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 1e-9) {
    throw new DomainError('BAD_SHARES', `份额合计应为 1，实际 ${sum}`);
  }
  const out = shares.slice(0, -1).map((s) => roundMinor(totalMinor * s));
  out.push(totalMinor - out.reduce((a, b) => a + b, 0));
  return out;
}

/**
 * 报价币种 -> 结算币种。
 * 约定 fx 为「1 结算币种最小单位 = fx 报价币种最小单位」，
 * 故结算额 = round(报价额 / fx)。fx 锁定在接单时刻并随凭据留存。
 */
export function quoteToSettlement(quoteMinor: number, fx: string): number {
  const rate = Number(fx);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new DomainError('BAD_FX', `无效汇率: ${fx}`);
  }
  return roundMinor(quoteMinor / rate);
}

let counter = 0;
/** 生成进程内唯一 ID（带前缀）；测试可传入固定序列或直接指定 id */
export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}`;
}

/** 确定性 ID 生成器（测试/演示用） */
export function idFactory(prefix: string, start = 0): () => string {
  let n = start;
  return () => {
    n += 1;
    return `${prefix}-${String(n).padStart(4, '0')}`;
  };
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
