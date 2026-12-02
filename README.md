# 联程运输保障服务（air-recovery）

联程客票航段取消后，出票航司侧的**航变接续与核查服务**，供**值机柜台**与**保障中心**共同接入。
服务读得懂出票系统票联（`exchange/coupons.tsv`）、机场实际登机与行李扫描（`exchange/flightdesk.json`、`exchange/baggage.ndjson`）、
合作航司可售舱位与报价（`flightdesk.json` quotes、`exchange/carrier-replies.csv`）以及联运结算清单（`exchange/settlement.csv`），
并把“申请 → 方案 → 授权 → 承运接单 → 换开/撤回 → 机场登机 → 行李接管 → 结算 → 交班”做成带凭据、可核查、可幂等重放的流程。

联调资料均为虚构业务记录；`protocol/` 下三份文档定义了编号、状态与数据边界。

## 运行

要求 Node.js `>=22.18 <23`（直接运行 TypeScript，无需安装依赖）：

```bash
npm test          # node --test test/*.test.ts（含原交换资料可读性测试 + 49 项领域/流程/HTTP 测试）
npm run demo      # 用 exchange/ 真实资料跑完整 HL-732 航变剧本，44 项规则核查，打印交班快照
npm run serve     # 启动 HTTP 服务，默认 0.0.0.0:8787（PORT=8888 npm run serve）
```

`npm test` 中 `test/exchange.test.ts` 仍负责检查交换资料的可读性、编号引用和数据边界；
`test/workflow.test.ts` 等复用 `src/scenario.ts` 的同一剧本断言全部业务规则。

## 目录

```
src/domain/         类型、错误、时间/最小货币单位与分摊（尾差）
src/data/fixture.ts exchange/ 四份资料的读取与同格式字符串解析（可录入真实回报）
src/core/planning.ts   承运单元划分、MCT/跨楼、到达窗口、目的地、绑定不拆分、报价时效与整组舱位
src/core/authorization.ts  网页/柜台授权范围与共同范围（窄授权不破坏已生效组合）
src/core/systems.ts    端口适配器：出票网关(EXCHANGE/VOID/回包丢失+按办理编号查证)、
                       机场系统(CONTROL/RELEASE/BOARDING_AUTH/撤销)、RQ(按 bookingRef 查询)、LG(当日 CSV/opRef/批次语义)
src/core/baggage.ts    标签级责任链：CHECKED/HANDOVER/OFFLOAD、改挂凭据、逐件确认、暂存、交付、溯源
src/core/settlement.ts 原票分摊、接续锁定汇率与段份额、退款/补购/费用凭据、清算、关账滚期、双重补偿检查
src/core/service.ts    RecoveryService 应用门面与指令台账（handlingId 幂等）、批次与交班
src/core/views.ts      柜台视图（可登机/承诺级别/逐件行李/待办）与交班快照
src/scenario.ts        端到端演练剧本（demo 与 workflow 测试共用）
src/server.ts          node:http JSON API（柜台与保障中心接入）
test/                 单元/流程/HTTP 测试
```

## 典型流程（与演练剧本一致）

1. `openCase` 受理航变申请（`travelCase/actor/paxKeys/desiredArrival/allowedDestinations/splitAdultGroup/baggageConsent/requestedAt/cancelledFlightKey`），`startBatch` 按取消航班分批。
2. `planCase` 得到每个承运单元的可行方案与被拒原因：
   - P-41+婴儿 P-42 为硬绑定单元（目的地 AAJ、19:00+01 窗口、人包同到）；Q-77(RQ-529) 经 D1→E2 跨楼 MCT 73 分钟可行，Q-80(LG-103+LG-227) 经 DMW/BBJ 同楼 MCT 可行；Q-81(RQ-531→AAQ) 因目的地与婴儿容量被该单元拒绝。
   - P-43 独立成人：可直接使用未取消原票联 `7710003421003/3`(MX-225)，也可选 Q-81→AAQ。
3. `grantAuthorization` + `submitChoice`：选择只是旅客意图；只有 `acceptChoice` 走完“承运接单 → 出票 EXCHANGE 凭据”才使组合生效。
4. P-43 网页选 Q-81 生效（RQ 同步 ACCEPTED，旧联 `/2` 整联换为 RQ-531 新联 `/4`，机场签发 `BA-P43-RQ531`）；
   柜台随后给出**更窄授权**（仅 AAJ）——仅追加授权，不改动已生效组合；越界再选 AAQ 被拒。
   之后由旅客**本人**撤销登机凭据（柜台角色撤销返回 `REVOCATION_NOT_AUTHORIZED`），`voidExchange` 凭原换开凭据作废（未使用约束），
   改走 MX-225；HL-732 旧联按 fare/tax/service 退款 23100，附加服务 700 单独出替代凭据并关联退款。
5. P-41 的 HL-732 票联来源状态为 `C`：`verifyCouponUsage` 核对无 HL-732 有效登机后，`releaseCoupon` 凭引用本次 CONTROL 的 RELEASE 退回，才能换开。
6. U1 选 Q-80 走 LG：请求以 `opRef=handlingId` 进入当日回报；录入 `carrier-replies.csv` 同格式批次 `B20270328-03`（`batchComplete=true`）得到 ACCEPTED `LG-BK-2271`。
   剧本刻意让出票 EXCHANGE 回包丢失（指令已执行）：选择进入 `RECONCILE`，`reconcileHandling` 只按**原办理编号**核查 LG 回报与出票网关凭据，
   补入 4 张新票联（P-41/P-42 × LG-103/LG-227）；重复核查与重放不产生第二份凭据（网关 EXCHANGE 调用仅 1 次）。
7. 行李逐件处理：`7710004341` 的旧 HANDOVER 绑定已取消的 HL-732，不能证明 Q-80；两件分别出具改挂凭据（新 tag、下一运输 LG-103、DMW/D1、ETA、截点、托管方）。
   4341 先确认接管 → 全组仍 `1/2`、P-41 承诺保持 `CONDITIONAL_BAGGAGE`；4342 的补传扫描（scannedAt 09:38 / reportedAt 09:42）录入后自动确认 → 承诺转 `UNCONDITIONAL`。
   P-43 的 `7710004350` 无 DMW 接手记录，机场办理暂存（截止时间+托管方），留在交班待办。
8. 结算：清单 PR-016/PR-017 与 DCS-1/DCS-2 及原票分摊 MATCHED；PR-018 暂挂 0 但我方持 DCS-3 有效登机与 13300 分摊 → `CLAIMABLE`；
   Q-80 的 12300 XME 按 0.43/0.57 分摊为 5289/7011（末行尾差）；Q-77 的 9060 XAR 按接单锁定 fx 1.245 折 7277 XME；
   代理费/行李费共用凭据按份额分摊；部分清算后关闭 2027-03，DCS-2 已结账记录被撤销 → 700 冲回调整滚入 2027-04 且原账行不改写；
   价值桶检查保证退款+换开应用+乘机分摊不超过原票价值（无第二份补偿）。
9. `createHandover` 生成交班快照：已生效组合与承诺级别、未明确报价（Q-81）、未决办理、逐件行李、待收/待付款项与 nextActions；
   下一班 `resumeBatch` 看到两个运输单元已 DONE，只继续行李/款项/新申请，不重办运输与支付。
10. 后续若 P-41 已登上第一段 LG-103（FLOWN）而 LG-227 再取消：`voidExchange` 对含已飞段的换开返回 `EXCHANGE_USED`；
    新申请以 BBJ M2 为当前位置规划下游 RQ-540，只换开 `/4` 下游票联，已飞 `/3` 保持 FLOWN 归原承运人（见 `test/edges.test.ts`）。

## HTTP 接入（节选）

所有写接口返回 `{ ok: true, data }`，业务错误返回 `{ ok: false, error: 错误码, message, details }` 与 4xx 状态。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/api/source` | 已载入资料计数与航班/报价 |
| POST | `/api/cases` | 受理航变申请（travelCase 字段同 protocol/transport.md） |
| GET | `/api/cases/:id/plans?at=` | 单元方案（含可行/拒绝原因、截点、锁定结算额展示） |
| GET | `/api/cases/:id` | 申请 + 柜台视图 |
| POST | `/api/cases/:id/authorizations` | 登记网页/柜台授权范围 |
| POST | `/api/choices` | 旅客提交选择（不改变下一步） |
| POST | `/api/choices/:id/accept` | 接纳选择，`{handlingId, loseExchangeResponse?}` 编排承运+换开 |
| POST | `/api/handlings/:id/reconcile` | 按原办理编号核查断点 |
| POST | `/api/carrier-replies` | 录入 LG 同格式 CSV `{csv}` 或行数组 |
| POST | `/api/coupons/:id/control` `/release` `/refund`、POST `/api/coupons/:id/verify-usage` | 机场控制/退回/退款/使用核对 |
| POST | `/api/boarding-auth`、`/api/boarding-auth/:id/revoke` | 机场登机凭据签发与本人/机组撤销 |
| POST | `/api/flown`、`/api/flown/:id/revoke` | 实际承运与撤销（独立 id 引用原 id） |
| POST | `/api/baggage/scans` `/retag` `/handover` `/store` `/deliver`，GET `/api/baggage/:tag` | 行李扫描、改挂、接管、暂存、交付、溯源 |
| POST | `/api/settlement/statement/reconcile`、`/clearing`、`/periods/:period/close`、`/revoke-boarding`、`/fees`、`/ancillary` | 结算核对/清算/关账/撤销调整/费用 |
| GET | `/api/settlement/run` `/lines` `/periods` | 下一结算运行、全部行、账期回查 |
| POST | `/api/batches`、GET `/api/batches/:id`、POST `/api/batches/:id/resume`、POST `/api/batches/:id/handover` | 分批、进度、续办、交班 |
| GET | `/api/counter/:caseId?at=` | 柜台视图（可登机人/承诺/行李/待办） |
| GET | `/api/ops/handover/:batchId?at=` | 交班快照 |

程序化接入直接使用 `RecoveryService`（`src/core/service.ts`），外部系统通过构造选项注入 `CarrierDirectory`/端口实现；
默认提供本地 RQ（可按 bookingRef 查询）与 LG（CSV 批次）模拟端，新增真实合作端时实现 `CarrierPort` 或录入同格式回报即可。

## 关键不变量（测试锁定）

- 同一 `handlingId` 的指令幂等；断点只核查不二次办理，换开凭据与新票联不重复产生。
- 报价过 `ticketUntil` 或被新报价取代后不得启动新划转；接单时锁定汇率/份额，后续汇率变化不改已锁行。
- 婴儿/陪同绑定单元整组可行或整组不可行；窄授权只追加，不自动破坏已生效组合。
- 票联状态机：`O/RESTORED → EXCHANGED →（VOID → RESTORED）/ REFUNDED`；`C` 须核对使用并 RELEASE；`F` 归原承运人且撤销登机不自动恢复票联。
- 登机撤销角色仅限旅客本人或机组；FLOWN 撤销使用独立 recordId 并引用原 id。
- 行李责任按 tag 逐件判定；接手证明必须匹配当前运输编号与航站楼；任一件未确认则全组未完成。
- 结算分摊之和恒等于凭据总额（末行尾差）；原票价值桶处置不超额；已关账期不可改写，更正进下一可用期。
