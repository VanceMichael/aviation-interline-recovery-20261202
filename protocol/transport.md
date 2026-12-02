# 票务和承运来件
`coupons.tsv` 第一列的票号和联号以斜线分隔。状态 O 可换开，C 已交机场控制且必须向地服核对是否使用，F 已乘机。票联整联换开，票价、税和购置附加服务可分别归属。原票路线按 sequence 排列。局部故障时由 F 状态和地服有效登机表共同确认已履约范围。地服撤销登机有独立 recordId，并引用原登机 id。重复的相同记录沿用同一个 id。更正不能用同一个 id 附不同事实。
机场和承运人的时刻都用带偏移的 ISO 8601。各机场表的最小转机时间从进港到下一段关舱计算，涉及两航站楼按跨楼值，抵达日期必须符合旅客选择。报价 JSON 数量是当时的报价可用舱位，quoteId、revalidateUntil、ticketUntil、segmentKeys 和 currency 都属于该次报价。在价格与可收舱位改变时合作方返回新报价，旧报价不能重新卖。整组担保意味着成人、婴儿和有陪同绑定的旅客的任一必要承运段不能对外单独确认为可用。婴儿占用报价单列的 infantCapacity。
合作航司接受座位和后续放弃，出票航司出具换开或撤回凭据，机场只凭适用的换开凭据及自身值机结果处理新票联。合作航司回报 ACCEPTED（附独立 bookingRef 及期限）、REJECTED 或 UNKNOWN。出票端有 `EXCHANGE` 与 `VOID` 两类回报，后者须引用原换开凭据且受是否已经使用约束。所有结果以原办理编号查证，不以第二次办理来探测状态。各系统的命令标识只在本系统内唯一。文件示例是历史状态，新增交换可以使用本地合作端或录入相同格式的真实回报。

值机系统的 CONTROL 回报可把旧票联交机场。RELEASE 将未用票联交还出票系统，并引用本次 CONTROL。BOARDING_AUTH 是机场针对已换开新票联、当前航段和旅客发出的登机凭据，有自己的有效区间和撤销号。FLOWN 记录实际承运，撤销记录附原登记的 id，并不自动使原航段恢复为可用票联。每份申请有 travelCase、actor、paxKeys、desiredArrival、allowedDestinations、splitAdultGroup、baggageConsent、requestedAt。保障端可以办团体请求，柜台可以办理经旅客授权的变更。独立成年旅客可收紧自己的授权，绑在一起的旅客用有效授权的共同范围。先到的报价不形成运力承诺。
两家合作端的恢复方式不同。RQ 的承运回报按 bookingRef 可逐单查询。LG 用 `carrier-replies.csv` 的 opRef 对原请求逐项回报，ackAt 表示承运实际受理时间。该端日内可发部分批次，只有附 batchComplete=true 的批次才证明此次回报导出已经完成；完成导出仍不等于未列出的 opRef 被拒绝。
