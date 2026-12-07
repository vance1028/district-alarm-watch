# 合成终端通讯

台架只开放本机地址。JSON 行用 UTF-8 换行分隔，binary 以前置两字节大端长度分隔，udp 以一个 UDP 报文承载一条 UTF-8 JSON。最大载荷 16384 字节。TCP 数据块不代表消息边界。

设备端可用 hello，UDP 用 listen 注册接收推送；请求以 id 配对收件回应。received 只证明接到请求，真实观测单独推送。设备事件外层是 device、at、boot、index、kind、body，设备重启后 index 重新起算。read 可带 boot 和 after，结果给剩余 events、近期 receipts 和 gap。同一条历史读回口径不能跨代次解释。body 中各设备的真实时间应按下面的现场字段解释。

现场控制端用 JSON 行。advance 带 to 时钟发送已有观察；inject 指定 device、kind 和 body 可送入新的观察；isolate、resume、restart、drop-reply 可作用在单一设备。commands 查询设备已经收到的请求及收到时的设备代次。params 使用台架 fixtures/session.json 的 parameters，已有来件仅用于本地合成联调。

## 现场来件

点 报 panel、gen、key、state 和 ts。可选 probe 给探头序列，用于判断两个点是否同一物理探头。summary 报 panel、zone、generation、count 和 span，count 是该区尚保持的观测数。reset 只说明该盘对应区实际清除，只约束同盘、同区、同代次的累计；分区累计清零不证明点位恢复。watch 报 station、job、action、area，action 可取 notified、arrived、observed；acknowledged 只表示终端收到，不等于人员到场。早盘秒钟偏差区间由 clocks 给出。点表修订取有效时段和实际接入；同网关 boot 不等同于盘 gen。资源仅为演练核查，不接任何真实值守平台。

## 演练端（本套交付）

`npm run drill` 会把台架、演练中心和东/西两处值守台一起起在本机。中心对值守台另开一条换行 JSON 端口，端口随台架公布：

- 值守台首次发 `identify` 并带 `station`（`east`/`west`）；中心回 `welcome` 和当前任务、通知。
- 中心推送 `delivery`（带 `drill: true`）、`task`；值守台只能 `sign` 自己那份通知。
- 值守台动作 `notified` / `arrived` / `observed` 可带本地 `localId`；断联时先本地队列，重连后补交，同一 id 不会重复入账。
- 兄弟编号在审计步骤 `record.steps` 里可见；`readback` 从原始核查沿拆分、合并家族读回。

