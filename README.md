# 洗车通道的车辆模式确认与订单履约

订单与车、通道能力和实际工序。状态消息分别来自车机和机械控制器。合成数据不对应真实设备控制参数。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。

## 本地服务

三个可本地运行的服务，共用与 `profiles.json` 窗口同一基准的场景时钟：

| 服务 | 默认端口 | 职责 |
| --- | --- | --- |
| 预约编排 `src/orchestrator/` | 4300 | 车主选套餐与改约、到场排队、放行、场站转位、订单完结、现场处置登记、客服故障单 |
| 通道控制器 `src/lane/` | 4301 | 场次（session）、导轨锁定、相位执行、出口传感器；离线缓冲、回连按原帧重传 |
| 车端模拟器 `src/vehicle/` | 4302 | 接收新操作并产生回执；模式变化以 `mode-report` 帧回报 |

- `npm start` 启动全部三个服务（通道日志持久化到 `var/lanes.jsonl`，重启可还原）。
- `npm run demo` 现场演示：间隙不计洗车、退出三事实、离线还原、旧车回报、转位、改约、工单。
- `npm run replay` 把 `fixtures/capture.ndjson` 逐条喂给编排服务并核对结果。
- `npm test` 运行采集资料测试与服务测试。

### 关键规则

- 车端回报“已进入洗车模式”只是车端事实；订单进入 `washing` 必须有控制器的 `guideLocked`。间隙中后一张预约的倒计时暂停（`promise.at = null`），不空转。
- 车辆退出专用模式、退出信号丢失、实际离开是三个不同事实。占用只能由该场次的实际出口事实（`gate=out`）或现场核实（`verify-exit`）结束；没有可靠退出证据时，已被算作空闲的通道不可放行下一辆。
- 旧车的帧（source/场次不匹配）记为 stale，重传帧按 `(source, boot, seq)` 去重；旧场次指令被控制器以 `SESSION_MISMATCH` 拒绝。
- 通道离线时编排指令被拒绝（503），本地动作写入持久日志，回连后按原帧重传，编排侧按观察时刻还原已发生的阶段动作。
- 转位校验：目标通道的 `resumeAfter` 是否接受最后已完成相位、剩余相位与车型是否受支持、目标通道可否放行、后一位顾客已收到的入场承诺（冲突时需 `renegotiate:true` 重签）。
- 订单完结必须证据齐全（工序齐 + 可靠退出证据），不提供人工强标；客服故障单可查真实占位、已履约工序、入场/续做指引与需要现场确认的条件。

### 编排 API 摘要

| 方法与路径 | 说明 |
| --- | --- |
| `POST /reservations` · `POST /reservations/:id/reschedule` | 车主选套餐（`package: standard\|express` 或显式 `phases`）；改约仅限仍可兑现的窗口 |
| `POST /orders/:id/arrive` · `POST /orders/:id/admit` | 登记到达（排队）；放行到兼容且可放行的通道 |
| `POST /orders/:id/relocate` | 场站转位 `{to, renegotiate?}` |
| `POST /orders/:id/complete` | 订单完结（缺证据返回 409 与缺口清单） |
| `POST /site-actions` | 现场处置登记：`verify-exit` / `make-safe` / 其他仅登记 |
| `POST /tickets` · `GET /tickets/:id` | 客服故障单与核查简报 |
| `POST /ingest` | 设备帧入口（车端回报、控制器上报、采集回放） |
| `GET /orders/:id` · `GET /orders/:id/promise` · `GET /lanes` · `GET /state` | 订单、入场承诺倒计时、通道与全场状态 |

通道控制器：`POST /lanes/:id/commands`（编排指令）、`POST /lanes/:id/local`（现场本地面板，离线可用）、`POST /lanes/:id/sensor`、`POST /lanes/:id/link {up}`（离线/回连模拟）。
车端模拟器：`POST /vehicles`、`POST /vehicles/:id/ops`（`enter-mode` / `exit-mode` / `drive-in` / `position` / `drive-out`，`drive-out` 带 `silent:true` 模拟退出信号丢失）。
