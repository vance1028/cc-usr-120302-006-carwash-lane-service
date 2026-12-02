# 采集资料

洗车阶段名是模拟相位。guideLocked 表示控制器观察到导轨已就绪。占用只能由该场次的实际出口事实或现场核实结束。resumeAfter 列出该通道接受的最后一个已完成阶段，能够接续还需剩余相位与车辆类型都受支持。现场状态与预约窗口均为模拟输入。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `arrival` | `order`、`vehicle` |
| `mode-report` | `entered`、`mode`、`order` |
| `obstruction` | `phase`、`stopped`、`vehicle` |
| `occupancy` | `gate`、`guideLocked`、`vehicle` |
| `phase-report` | `complete`、`phase`、`vehicle` |
