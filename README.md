# 洗车通道的车辆模式确认与订单履约

订单与车、通道能力和实际工序。状态消息分别来自车机和机械控制器。合成数据不对应真实设备控制参数。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。
