// 联程航变接续服务 —— 领域类型定义。
// 所有时刻均保留带偏移的 ISO 8601 原值；金额均为最小货币单位整数。

export type PaxKey = string;
export type Airport = string;
export type FlightKey = string;
export type CouponId = string; // 票号/联号，如 7710003421001/2
export type IsoTime = string;

export type CouponStatus = 'O' | 'C' | 'F';
/** 服务内部票联生命周期（源文件状态 + 换开/退回等后续动作） */
export type CouponLifecycle =
  | 'OPEN' // O：在出票系统，可换开/退款
  | 'CONTROLLED' // C：已交机场控制，须核对是否使用
  | 'FLOWN' // F：已实际乘机，归原承运人
  | 'EXCHANGED' // 整联已换开，被新票联替代
  | 'VOID' // 换开被作废（新票联作废）
  | 'REFUNDED' // 未用票联已退款
  | 'RESTORED'; // 换开作废后原票联恢复为可用

export interface Coupon {
  id: CouponId;
  ticketNo: string;
  couponNo: number;
  sequence: number;
  pax: PaxKey;
  flightKey: FlightKey;
  status: CouponStatus; // 来源状态 O/C/F
  lifecycle: CouponLifecycle;
  fareMinor: number;
  taxMinor: number;
  serviceMinor: number;
  /** 换开后指向新票联 */
  replacedBy?: CouponId[];
  /** 作为换开产物时指向原票联 */
  replaces?: CouponId[];
  originExchangeRef?: string;
  /** 当前机场控制凭据引用（CONTROL 回报 id） */
  controlRef?: string;
}

export interface TravelerProfile {
  pax: PaxKey;
  /** 婴儿（该成人携带） */
  infant?: PaxKey;
  /** 父/母/监护人 */
  parent?: PaxKey;
  /** 需要陪同的旅客所依赖的陪同人 */
  accompaniedBy?: PaxKey;
  allowedDestinations?: Airport[];
  latestArrival?: IsoTime;
  /** together=旅客要求人包同到；separate=允许行李延迟/分开交付 */
  baggage?: 'together' | 'separate';
  requiresAccompaniment?: boolean;
}

export interface StationMct {
  /** 同航站楼最小转机分钟数（进港到达 -> 下一段关舱） */
  local: number;
  /** 跨航站楼最小转机分钟数 */
  interTerminal: number;
}

export interface Flight {
  key: FlightKey;
  from: Airport;
  to: Airport;
  departure?: IsoTime;
  gateCloses?: IsoTime;
  arrival?: IsoTime;
  departTerminal?: string;
  arrivalTerminal?: string;
  cancelled: boolean;
}

export interface Quote {
  quoteId: string;
  carrier: string; // RQ / LG / ...
  segmentKeys: FlightKey[];
  /** 报价可用成人座位数 */
  capacity: number;
  /** 报价单列的婴儿容量 */
  infantCapacity: number;
  revalidateUntil: IsoTime;
  ticketUntil: IsoTime;
  currency: string;
  /** 报价金额（报价币种，最小单位；含税口径，段份额按此分摊） */
  fareMinor: number;
  /** 各段份额，合计 1 */
  segmentShares: number[];
  settlementCurrency: string;
  /** 换算约定：1 结算币种最小单位 = fx 报价币种最小单位；结算额 = round(报价额 / fx) */
  fx: string;
  /** 报价是否已被新报价取代（价格/舱位变化后旧报价不可再卖） */
  supersededBy?: string;
  /** 反报价接纳后生成的新报价来源 */
  basedOn?: string;
}

export type BoardingAction = 'FLOWN' | 'BOARDING_AUTH' | 'REVOKE';

export interface BoardingRecord {
  recordId: string;
  pax: PaxKey;
  flightKey: FlightKey;
  at: IsoTime;
  action: 'FLOWN';
}

/** 机场登机凭据（BOARDING_AUTH） */
export interface BoardingAuth {
  authId: string; // 机场记录 id
  couponId: CouponId;
  pax: PaxKey;
  flightKey: FlightKey;
  issuedAt: IsoTime;
  validFrom: IsoTime;
  validUntil: IsoTime;
  status: 'ISSUED' | 'REVOKED';
  /** 撤销记录独立 id，引用原登机 id */
  revokeRecordId?: string;
  revokedAt?: IsoTime;
  revokeActor?: string;
  revokeRole?: 'passenger' | 'crew';
  revokeReason?: string;
}

/** 实际承运记录及其撤销（撤销附原登记 id，使用独立 recordId） */
export interface FlownEvent {
  recordId: string;
  pax: PaxKey;
  flightKey: FlightKey;
  at: IsoTime;
  revoked: boolean;
  revokeRecordId?: string;
  revokedAt?: IsoTime;
  revokeActor?: string;
  revokeRole?: 'passenger' | 'crew' | 'airport-audit';
  reason?: string;
}

export interface BaggageScan {
  recordId: string;
  pax: PaxKey;
  tag: string;
  flightKey: FlightKey;
  custodyStation: Airport;
  terminal: string;
  scannedAt: IsoTime; // 扫描发生时刻
  reportedAt: IsoTime; // 补传/上报时刻
  action: 'CHECKED' | 'HANDOVER' | 'OFFLOAD' | 'DELIVERED';
}

export interface CarrierReplyRow {
  batchId: string;
  batchComplete: boolean;
  opRef: string;
  bookingRef: string;
  status: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN';
  ackAt: IsoTime;
  ticketUntil?: IsoTime;
  currency?: string;
}

export interface SettlementRow {
  originalRef: string; // 实际登机凭据 id
  lineRef: string;
  carrier: string;
  period: string; // YYYY-MM
  status: 'PAID' | 'PENDING';
  settledMinor: number;
  currency: string;
}

export interface CutoffConfig {
  advanceMinutes: number;
  exchangeOpens: IsoTime;
}

export interface Dataset {
  cutoff: CutoffConfig;
  travelers: TravelerProfile[];
  stations: Record<Airport, StationMct>;
  flights: Flight[];
  quotes: Quote[];
  boarding: BoardingRecord[];
  coupons: Coupon[];
  baggageScans: BaggageScan[];
  carrierReplies: CarrierReplyRow[];
  settlementRows: SettlementRow[];
}

/** 航变申请（travelCase），字段语义见 protocol/transport.md */
export interface TravelCaseInput {
  travelCase: string;
  actor: string;
  channel?: 'ops' | 'counter' | 'web';
  paxKeys: PaxKey[];
  /** 该批申请的目标到达时刻（可选，旅客个人窗口以 profile 为准） */
  desiredArrival?: IsoTime;
  allowedDestinations?: Airport[];
  splitAdultGroup: boolean;
  /** 批次行李条件：together=人包同到；delayed=允许延迟送包 */
  baggageConsent: 'together' | 'delayed';
  requestedAt: IsoTime;
  /** 触发本次航变的取消航班（按航班分批） */
  cancelledFlightKey?: FlightKey;
  batchId?: string;
}

export interface TravelCase extends TravelCaseInput {
  id: string;
  createdAt: IsoTime;
}

export type BaggageCondition = 'together' | 'delayed';

export interface AuthorizationScope {
  destinations: Airport[];
  latestArrival: IsoTime;
  baggage: BaggageCondition;
  /** 该成年旅客是否允许与同行成人分开处理 */
  splitAllowed: boolean;
}

export interface AuthorizationGrant {
  authId: string;
  pax: PaxKey;
  channel: 'web' | 'counter' | 'ops';
  actor: string;
  scope: AuthorizationScope;
  grantedAt: IsoTime;
  /** 由柜台办理时旅客授权凭据号 */
  consentRef?: string;
}

export type PlanSourceKind = 'existing-coupon' | 'quote';

export interface PlanSegment {
  flightKey: FlightKey;
  carrier: string;
  from: Airport;
  to: Airport;
  departTerminal?: string;
  arrivalTerminal?: string;
  gateCloses?: IsoTime;
  arrival?: IsoTime;
  /** 该段在报价中的份额 */
  share?: number;
}

export interface PlanCandidate {
  planId: string;
  unitId: string;
  kind: PlanSourceKind;
  /** quote 方案的报价 id；existing 方案为 undefined */
  quoteId?: string;
  carrier: string;
  segments: PlanSegment[];
  destination: Airport;
  arrivesAt: IsoTime;
  acceptDeadline?: IsoTime;
  /** 成人/婴儿计价人数 */
  adults: number;
  infants: number;
  /** 锁定结算币金额（每位成人；婴儿按 0 计价） */
  perAdultSettlementMinor?: number;
  currency?: string;
  fxLocked?: string;
  feasible: boolean;
  /** 不可行/需处理原因码与说明 */
  reasons: PlanReason[];
  /** 方案依赖的原票联（existing 方案直接使用；quote 方案为待换开的取消航段票联） */
  oldCouponIds: CouponId[];
  /** existing 方案直接可用的原票联 */
  usableCouponIds: CouponId[];
  quoteState?: 'FRESH' | 'NEEDS_REVALIDATION' | 'EXPIRED' | 'SUPERSEDED';
}

export interface PlanReason {
  code: string;
  message: string;
}

export interface TravelUnit {
  unitId: string;
  paxKeys: PaxKey[];
  adults: PaxKey[];
  infants: PaxKey[];
  /** 绑定原因：infant=携带婴儿；assistance=陪同绑定 */
  bindingReasons: Record<PaxKey, string>;
  destinations: Airport[];
  latestArrival: IsoTime;
  baggage: BaggageCondition;
}

export type ChoiceStatus =
  | 'SUBMITTED' // 旅客已提交选择/授权，尚未被接纳
  | 'BLOCKED' // 校验/授权/报价问题，未改变任何下一步
  | 'CARRIER_PENDING' // 已请求合作航司，等待回报
  | 'RECONCILE' // 回包断点，正在按原办理编号核查
  | 'EFFECTIVE' // 换开凭据已取得，组合生效
  | 'VOIDED' // 已按凭据作废
  | 'SUPERSEDED'; // 被后续有效选择取代

export interface Choice {
  choiceId: string;
  caseId: string;
  unitId: string;
  paxKeys: PaxKey[];
  planId: string;
  quoteId?: string;
  channel: 'web' | 'counter' | 'ops';
  actor: string;
  authId: string;
  submittedAt: IsoTime;
  status: ChoiceStatus;
  handlingId?: string;
  exchangeRef?: string;
  bookingRef?: string;
  /** 反报价金额（报价币种最小单位） */
  counterOfferMinor?: number;
  counterOfferCurrency?: string;
  notes?: string[];
  history: Array<{ at: IsoTime; event: string; detail?: string }>;
}

/** 办理指令台账：所有结果以原办理编号查证，禁止第二次办理探测状态 */
export interface HandlingRecord {
  handlingId: string;
  caseId: string;
  choiceId?: string;
  kind: 'ACCEPT_PLAN' | 'EXCHANGE' | 'VOID_EXCHANGE' | 'REFUND' | 'BATCH_STEP';
  payload: unknown;
  status: 'CREATED' | 'SUBMITTED' | 'RECEIVED' | 'UNKNOWN' | 'FAILED' | 'DONE';
  createdAt: IsoTime;
  updatedAt: IsoTime;
  result?: unknown;
  /** 幂等重放次数 */
  replays: number;
}

export interface ExchangeNewCoupon {
  pax: PaxKey;
  couponId: CouponId;
  flightKey: FlightKey;
  segmentIndex: number;
}

export interface ExchangeCredential {
  exchangeRef: string;
  handlingId: string;
  caseId: string;
  quoteId: string;
  carrier: string;
  bookingRef?: string;
  issuedAt: IsoTime;
  oldCoupons: Array<{ pax: PaxKey; couponId: CouponId }>;
  newCoupons: ExchangeNewCoupon[];
  status: 'ISSUED' | 'VOIDED';
  voidRef?: string;
  voidedAt?: IsoTime;
  voidHandlingId?: string;
}

export type SettlementLineType =
  | 'original-proration' // 原票分摊
  | 'continuation' // 接续运输
  | 'refund' // 退款
  | 'ancillary-replacement' // 附加服务替代
  | 'agency-fee' // 代理费
  | 'baggage-transfer' // 行李转送费用
  | 'adjustment'; // 冲回/补差（进入下一可用期）

export interface SettlementLine {
  lineId: string;
  type: SettlementLineType;
  direction: 'charge' | 'credit';
  currency: string;
  amountMinor: number; // 始终为正，方向由 direction 表示
  evidenceRef: string; // 业务证据号
  pax?: PaxKey;
  couponId?: CouponId; // 归属原票联或替代票联
  couponKind?: 'original' | 'replacement';
  carrier?: string;
  period: string; // 归属账期 YYYY-MM
  component?: 'fare' | 'tax' | 'service' | 'segment' | 'fee';
  quoteId?: string;
  segmentKey?: FlightKey;
  share?: number;
  fxLocked?: { from: string; to: string; rate: string };
  originalRef?: string; // 原登机凭据/原账行引用
  lineRef?: string; // 合作方清单行号
  status: 'PENDING' | 'CLAIMABLE' | 'PAID' | 'SETTLED' | 'VOID' | 'ADJUST_NEXT';
  relatedEvidenceRef?: string;
  note?: string;
  createdAt: IsoTime;
}

export interface ClearingConfirmation {
  originalRef: string;
  lineRef: string;
  status: string;
  settledMinor: number;
  currency: string;
  period: string;
}

export interface RetagCredential {
  credentialId: string;
  originalTag: string;
  newTag: string;
  pax: PaxKey;
  nextTransport: FlightKey;
  carrier: string;
  airport: Airport;
  terminal: string;
  eta?: IsoTime;
  cutoffAt?: IsoTime;
  custodian?: string;
  issuedAt: IsoTime;
  status: 'ISSUED' | 'CONFIRMED' | 'SUPERSEDED';
  /** 该改挂凭据服务于哪个接续方案（方案/截点变化后旧凭据不能证明新行程） */
  planId?: string;
}

export interface BagStorage {
  tag: string;
  station: Airport;
  deadline: IsoTime;
  custodian: string;
  at: IsoTime;
  recordId: string;
}

export interface BagHandoverProof {
  recordId: string;
  tag: string; // 实际扫描标签（可能是替代 tag）
  chainTag: string; // 原始 tag
  pax: PaxKey;
  transport: FlightKey;
  station: Airport;
  terminal: string;
  scannedAt: IsoTime;
  reportedAt: IsoTime;
  custodian: string;
  action: 'HANDOVER' | 'OFFLOAD';
  retagCredentialId?: string;
}

export interface BagState {
  originalTag: string;
  pax: PaxKey;
  checks: BaggageScan[]; // 原始 CHECKED 记录
  scans: BaggageScan[]; // 该 tag 链上全部扫描（含新 tag）
  retags: RetagCredential[];
  proofs: BagHandoverProof[];
  storage?: BagStorage;
  deliveredAt?: IsoTime;
  deliveryStation?: Airport;
  currentCustodian?: string;
  currentStation?: Airport;
  currentTerminal?: string;
}

export interface BatchUnitResult {
  unitId: string;
  paxKeys: PaxKey[];
  status: 'PENDING' | 'IN_PROGRESS' | 'DONE' | 'BLOCKED' | 'WAITING_RECONCILE';
  choiceIds: string[];
  handlingIds: string[];
  exchangeRefs: string[];
  updatedAt: IsoTime;
  summary: string;
}

export interface BatchState {
  batchId: string;
  caseId: string;
  flightKey?: FlightKey;
  actor: string;
  createdAt: IsoTime;
  units: Record<string, BatchUnitResult>;
  handovers: HandoverRecord[];
}

export interface HandoverRecord {
  handoverId: string;
  batchId: string;
  fromActor: string;
  toActor: string;
  at: IsoTime;
  snapshot: ShiftSnapshot;
}

export interface ShiftSnapshot {
  at: IsoTime;
  effectiveCombos: Array<{
    unitId: string;
    paxKeys: PaxKey[];
    planId: string;
    exchangeRef?: string;
    bookingRef?: string;
    boarding: Array<{ couponId: CouponId; flightKey: FlightKey; authId: string; status: string }>;
    promise: 'UNCONDITIONAL' | 'CONDITIONAL_BAGGAGE' | 'NO_PROMISE';
    promiseReasons: string[];
  }>;
  unresolvedQuotes: Array<{ quoteId: string; carrier: string; expiresAt: string; state: string }>;
  unresolvedHandlings: Array<{ handlingId: string; kind: string; status: string; note: string }>;
  baggagePending: Array<{ tag: string; pax: PaxKey; reason: string; custodian?: string }>;
  paymentPending: Array<{ lineId: string; type: string; amountMinor: number; currency: string; status: string; evidenceRef: string }>;
  nextActions: string[];
}
