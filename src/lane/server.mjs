import { createServer } from '../common/http.mjs';

export function createLaneServer(controller) {
  return createServer([
    // 编排指令（链路离线时 503）
    { method: 'POST', path: '/lanes/:id/commands', handler: ({ params, body }) => controller.command(params.id, body, 'orchestrator') },
    // 现场本地面板（离线也可用，动作进日志待回连重传）
    { method: 'POST', path: '/lanes/:id/local', handler: ({ params, body }) => controller.command(params.id, body, 'local') },
    // 物理传感器（车辆模拟器触发）
    { method: 'POST', path: '/lanes/:id/sensor', handler: ({ params, body }) => controller.sensor(params.id, body) },
    // 链路开关（模拟离线/回连）
    { method: 'POST', path: '/lanes/:id/link', handler: ({ params, body }) => controller.setLink(params.id, Boolean(body?.up)) },
    { method: 'GET', path: '/lanes/:id/state', handler: ({ params }) => controller.getState(params.id) },
    { method: 'GET', path: '/state', handler: () => controller.getAllState() },
  ]);
}
