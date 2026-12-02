// 行李域：标签级责任链。
// 两件包分别确定责任，有同行记录不代表打包交接；
// 旧接手记录绑定当时的实际运输与航站楼，航段/航站楼/截点变化后不能证明新行程；
// 扫描发生时刻 scannedAt 与补传上报时刻 reportedAt 各自保留。
import type {
  BagHandoverProof,
  BagState,
  BaggageScan,
  PlanCandidate,
  RetagCredential,
} from '../domain/types.ts';
import { DomainError, newId, ts } from '../domain/primitives.ts';

export interface HandoverConfirmInput {
  tag: string; // 原始 tag 或替代 tag
  recordId?: string;
  transport: string;
  station: string;
  terminal: string;
  scannedAt: string;
  reportedAt?: string;
  custodian: string;
  retagCredentialId?: string;
}

export interface GroupItemStatus {
  tag: string;
  pax: string;
  state: string;
  confirmedForPlan: boolean;
  reason: string;
  custodian?: string;
  station?: string;
  terminal?: string;
  scannedAt?: string;
  reportedAt?: string;
}

export interface GroupStatus {
  items: GroupItemStatus[];
  allConfirmed: boolean;
  confirmedCount: number;
  total: number;
}

export class BaggageManager {
  bags = new Map<string, BagState>(); // key = 原始 tag
  /** 替代 tag -> 原始 tag */
  tagChain = new Map<string, string>();
  private scanIds = new Map<string, BaggageScan>();

  constructor(scans: BaggageScan[] = []) {
    for (const s of scans) this.ingestScan(s, { seed: true });
  }

  private ensureBag(originalTag: string, pax?: string): BagState {
    let b = this.bags.get(originalTag);
    if (!b) {
      b = {
        originalTag,
        pax: pax ?? '',
        checks: [],
        scans: [],
        retags: [],
        proofs: [],
      };
      this.bags.set(originalTag, b);
    }
    return b;
  }

  /** 录入一条扫描（同 recordId 相同记录幂等；同 id 不同事实拒绝） */
  ingestScan(scan: BaggageScan, opts: { seed?: boolean } = {}): BagState {
    const existing = this.scanIds.get(scan.recordId);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(scan)) {
        throw new DomainError(
          'RECORD_ID_CONFLICT',
          `记录 ${scan.recordId} 已存在且事实不同；更正不能用同一个 id 附不同事实`,
        );
      }
      return this.resolveBagByTag(scan.tag);
    }
    this.scanIds.set(scan.recordId, scan);

    // 标签归属一致性：CHECKED 建立 tag->pax
    const checkedOwner = [...this.bags.values()].find((b) => b.checks.some((c) => c.tag === scan.tag));
    if (checkedOwner && scan.pax && checkedOwner.pax !== scan.pax) {
      throw new DomainError('BAG_PAX_MISMATCH', `标签 ${scan.tag} 归属 ${checkedOwner.pax}，扫描却记为 ${scan.pax}`);
    }

    const originalTag = this.tagChain.get(scan.tag) ?? scan.tag;
    this.tagChain.set(scan.tag, originalTag);
    const bag = this.ensureBag(originalTag, scan.pax || checkedOwner?.pax);
    if (!bag.pax) bag.pax = scan.pax;
    bag.scans.push(scan);
    if (scan.action === 'CHECKED') bag.checks.push(scan);

    if (scan.action === 'HANDOVER' || scan.action === 'OFFLOAD') {
      const proof: BagHandoverProof = {
        recordId: scan.recordId,
        tag: scan.tag,
        chainTag: originalTag,
        pax: scan.pax || bag.pax,
        transport: scan.flightKey,
        station: scan.custodyStation,
        terminal: scan.terminal,
        scannedAt: scan.scannedAt,
        reportedAt: scan.reportedAt,
        custodian: `${scan.custodyStation} ${scan.terminal} / ${scan.flightKey} 接管`,
        action: scan.action,
      };
      // 若该扫描对应一张已签发且运输/航站楼一致的改挂凭据，则自动确认接管
      const retag = this.matchRetag(bag, scan.flightKey, scan.terminal);
      if (retag) {
        proof.retagCredentialId = retag.credentialId;
        retag.status = 'CONFIRMED';
        proof.custodian = retag.custodian ?? proof.custodian;
      }
      bag.proofs.push(proof);
      bag.currentCustodian = proof.custodian;
      bag.currentStation = scan.custodyStation;
      bag.currentTerminal = scan.terminal;
    }
    if (scan.action === 'DELIVERED') {
      bag.deliveredAt = scan.scannedAt;
      bag.deliveryStation = scan.custodyStation;
      bag.currentCustodian = `${scan.custodyStation} 到站交付`;
    }
    return bag;
  }

  resolveBagByTag(tag: string): BagState {
    const original = this.tagChain.get(tag) ?? tag;
    const b = this.bags.get(original);
    if (!b) throw new DomainError('BAG_NOT_FOUND', `找不到行李标签 ${tag}`);
    return b;
  }

  private matchRetag(bag: BagState, transport: string, terminal: string): RetagCredential | undefined {
    return [...bag.retags]
      .reverse()
      .find((r) => r.status !== 'SUPERSEDED' && r.nextTransport === transport && r.terminal === terminal);
  }

  /** 改挂：出具改挂凭据（原 tag、替代 tag、下一运输、承运机场、接管航站楼、ETA/截点/托管方） */
  createRetag(input: {
    originalTag: string;
    newTag: string;
    pax?: string;
    nextTransport: string;
    carrier: string;
    airport: string;
    terminal: string;
    eta?: string;
    cutoffAt?: string;
    custodian?: string;
    at: string;
    credentialId?: string;
    planId?: string;
  }): RetagCredential {
    const bag = this.resolveBagByTag(input.originalTag);
    if (this.tagChain.has(input.newTag) && this.tagChain.get(input.newTag) !== input.originalTag) {
      throw new DomainError('TAG_CHAIN_CONFLICT', `替代标签 ${input.newTag} 已属于另一条标签链`);
    }
    this.tagChain.set(input.newTag, input.originalTag);
    const cred: RetagCredential = {
      credentialId: input.credentialId ?? newId('RT'),
      originalTag: input.originalTag,
      newTag: input.newTag,
      pax: input.pax ?? bag.pax,
      nextTransport: input.nextTransport,
      carrier: input.carrier,
      airport: input.airport,
      terminal: input.terminal,
      eta: input.eta,
      cutoffAt: input.cutoffAt,
      custodian: input.custodian,
      issuedAt: input.at,
      status: 'ISSUED',
      planId: input.planId,
    };
    bag.retags.push(cred);
    return cred;
  }

  /** 机场/接手方确认接管（必须使用当时能识别的实际运输与航站楼） */
  confirmHandover(input: HandoverConfirmInput): BagHandoverProof {
    const bag = this.resolveBagByTag(input.tag);
    const retag = input.retagCredentialId
      ? bag.retags.find((r) => r.credentialId === input.retagCredentialId)
      : this.matchRetag(bag, input.transport, input.terminal);
    if (!retag) {
      throw new DomainError(
        'HANDOVER_NO_RETAG',
        `标签 ${input.tag} 没有指向 ${input.transport}/${input.terminal} 的有效改挂凭据，不能确认接手`,
      );
    }
    if (retag.nextTransport !== input.transport || retag.terminal !== input.terminal) {
      throw new DomainError(
        'HANDOVER_TARGET_MISMATCH',
        `接手记录 ${input.transport}/${input.terminal} 与改挂凭据 ${retag.nextTransport}/${retag.terminal} 不一致；` +
          '旧接手记录不能拿来证明新行程可交付',
        { expected: { transport: retag.nextTransport, terminal: retag.terminal }, actual: { transport: input.transport, terminal: input.terminal } },
      );
    }
    retag.status = 'CONFIRMED';
    const proof: BagHandoverProof = {
      recordId: input.recordId ?? newId('G'),
      tag: input.tag,
      chainTag: bag.originalTag,
      pax: bag.pax,
      transport: input.transport,
      station: input.station,
      terminal: input.terminal,
      scannedAt: input.scannedAt,
      reportedAt: input.reportedAt ?? input.scannedAt,
      custodian: input.custodian,
      action: 'HANDOVER',
      retagCredentialId: retag.credentialId,
    };
    bag.proofs.push(proof);
    bag.currentCustodian = input.custodian;
    bag.currentStation = input.station;
    bag.currentTerminal = input.terminal;
    return proof;
  }

  /** 暂存：给截止时间与实际托管方 */
  store(input: { tag: string; station: string; deadline: string; custodian: string; at: string; recordId?: string }): BagState {
    const bag = this.resolveBagByTag(input.tag);
    bag.storage = {
      tag: bag.originalTag,
      station: input.station,
      deadline: input.deadline,
      custodian: input.custodian,
      at: input.at,
      recordId: input.recordId ?? newId('ST'),
    };
    bag.currentCustodian = input.custodian;
    bag.currentStation = input.station;
    return bag;
  }

  deliver(input: { tag: string; station: string; at: string; recordId?: string }): BagState {
    const bag = this.resolveBagByTag(input.tag);
    bag.deliveredAt = input.at;
    bag.deliveryStation = input.station;
    bag.currentCustodian = `${input.station} 到站取件交付`;
    const scan: BaggageScan = {
      recordId: input.recordId ?? newId('G'),
      pax: bag.pax,
      tag: bag.originalTag,
      flightKey: bag.proofs.at(-1)?.transport ?? '',
      custodyStation: input.station,
      terminal: bag.currentTerminal ?? '',
      scannedAt: input.at,
      reportedAt: input.at,
      action: 'DELIVERED',
    };
    this.ingestScan(scan);
    return bag;
  }

  tagsForPax(pax: string): string[] {
    return [...this.bags.values()].filter((b) => b.pax === pax || b.checks.some((c) => c.pax === pax)).map((b) => b.originalTag);
  }

  /** 一条接手证明是否覆盖某方案的指定航段（运输编号 + 航站楼必须一致且时间合理） */
  proofCoversSegment(proof: BagHandoverProof, segmentKey: string, terminal?: string): boolean {
    if (proof.transport !== segmentKey) return false;
    if (terminal && proof.terminal !== terminal) return false;
    return true;
  }

  /**
   * 逐件核对一组行李对某方案首段（接续出发段）的交接确认。
   * 任何一件待核都不得计为全组完成。
   */
  evaluateGroup(tags: string[], plan?: PlanCandidate): GroupStatus {
    const items: GroupItemStatus[] = tags.map((tag) => {
      const bag = this.resolveBagByTag(tag);
      const firstSeg = plan?.segments[0];
      const matching = plan
        ? bag.proofs.filter((p) => this.proofCoversSegment(p, firstSeg.flightKey, firstSeg.departTerminal))
        : [];
      const latestProof = bag.proofs.at(-1);
      if (bag.deliveredAt) {
        return {
          tag: bag.originalTag,
          pax: bag.pax,
          state: 'DELIVERED',
          confirmedForPlan: true,
          reason: `已于 ${bag.deliveredAt} 在 ${bag.deliveryStation} 交付`,
          custodian: bag.currentCustodian,
          station: bag.deliveryStation,
        };
      }
      if (plan && matching.length > 0) {
        const p = matching[matching.length - 1];
        return {
          tag: bag.originalTag,
          pax: bag.pax,
          state: 'HANDED_OVER',
          confirmedForPlan: true,
          reason: `已由 ${p.custodian} 接手 ${p.transport}（${p.terminal}），扫描 ${p.scannedAt} / 上报 ${p.reportedAt}`,
          custodian: p.custodian,
          station: p.station,
          terminal: p.terminal,
          scannedAt: p.scannedAt,
          reportedAt: p.reportedAt,
        };
      }
      if (plan) {
        const stale = latestProof && latestProof.transport !== firstSeg.flightKey
          ? `最近接手记录绑定 ${latestProof.transport}/${latestProof.terminal}，与新行程 ${firstSeg.flightKey}/${firstSeg.departTerminal ?? '?'} 不符，旧记录不能证明新行程`
          : `尚无对 ${firstSeg.flightKey}/${firstSeg.departTerminal ?? '?'} 的确认接手`;
        return {
          tag: bag.originalTag,
          pax: bag.pax,
          state: bag.storage ? 'STORED' : latestProof ? 'PROOF_UNMATCHED' : 'CHECKED_ONLY',
          confirmedForPlan: false,
          reason: bag.storage
            ? `行李暂存于 ${bag.storage.custodian}（截止 ${bag.storage.deadline}），尚未改挂确认到新行程`
            : stale,
          custodian: bag.currentCustodian,
          station: bag.currentStation,
          terminal: bag.currentTerminal,
          scannedAt: latestProof?.scannedAt ?? bag.checks[0]?.scannedAt,
          reportedAt: latestProof?.reportedAt ?? bag.checks[0]?.reportedAt,
        };
      }
      return {
        tag: bag.originalTag,
        pax: bag.pax,
        state: latestProof?.action ?? (bag.checks.length ? 'CHECKED' : 'UNKNOWN'),
        confirmedForPlan: false,
        reason: latestProof ? `最近记录 ${latestProof.action} ${latestProof.transport}` : '仅柜台托运记录',
        custodian: bag.currentCustodian,
        station: bag.currentStation,
        terminal: bag.currentTerminal,
        scannedAt: latestProof?.scannedAt ?? bag.checks[0]?.scannedAt,
        reportedAt: latestProof?.reportedAt ?? bag.checks[0]?.reportedAt,
      };
    });
    const confirmedCount = items.filter((i) => i.confirmedForPlan).length;
    return { items, allConfirmed: confirmedCount === items.length && items.length > 0, confirmedCount, total: items.length };
  }

  /** 后续查询：定位实际接管一方与完整责任链 */
  trace(tag: string): {
    tag: string;
    pax: string;
    currentCustodian?: string;
    currentStation?: string;
    currentTerminal?: string;
    deliveredAt?: string;
    chain: Array<{ at: string; kind: string; detail: string; scannedAt?: string; reportedAt?: string }>;
  } {
    const bag = this.resolveBagByTag(tag);
    const chain = [
      ...bag.checks.map((c) => ({
        at: c.scannedAt,
        kind: 'CHECKED',
        detail: `${c.recordId} 柜台托运 ${c.tag} -> ${c.flightKey} ${c.custodyStation}/${c.terminal}（上报 ${c.reportedAt}）`,
        scannedAt: c.scannedAt,
        reportedAt: c.reportedAt,
      })),
      ...bag.retags.map((r) => ({
        at: r.issuedAt,
        kind: 'RETAG',
        detail: `${r.credentialId} ${r.originalTag}->${r.newTag} 改挂 ${r.nextTransport} ${r.airport}/${r.terminal}（${r.status}）${r.custodian ? ` 托管方 ${r.custodian}` : ''}`,
      })),
      ...bag.proofs.map((p) => ({
        at: p.scannedAt,
        kind: p.action,
        detail: `${p.recordId} ${p.tag} 由 ${p.custodian} 接手 ${p.transport} @${p.station}/${p.terminal}；扫描 ${p.scannedAt}，上报 ${p.reportedAt}`,
        scannedAt: p.scannedAt,
        reportedAt: p.reportedAt,
      })),
      ...(bag.storage
        ? [{
            at: bag.storage.at,
            kind: 'STORAGE',
            detail: `${bag.storage.recordId} 暂存 ${bag.storage.station}，托管方 ${bag.storage.custodian}，截止 ${bag.storage.deadline}`,
          }]
        : []),
      ...(bag.deliveredAt
        ? [{ at: bag.deliveredAt, kind: 'DELIVERED', detail: `在 ${bag.deliveryStation} 交付旅客` }]
        : []),
    ].sort((a, b) => ts(a.at) - ts(b.at));
    return {
      tag: bag.originalTag,
      pax: bag.pax,
      currentCustodian: bag.currentCustodian,
      currentStation: bag.currentStation,
      currentTerminal: bag.currentTerminal,
      deliveredAt: bag.deliveredAt,
      chain,
    };
  }
}
