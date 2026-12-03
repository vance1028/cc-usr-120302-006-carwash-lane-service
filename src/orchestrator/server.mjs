import { createServer } from '../common/http.mjs';

export function createOrchestratorServer(orchestrator) {
  return createServer([
    // 设备帧入口（车端回报 / 通道控制器上报）；包一层 body，避免业务字段 status 与 HTTP 状态约定冲突
    { method: 'POST', path: '/ingest', handler: ({ body }) => ({ body: orchestrator.ingest(body) }) },
    // 车主：选套餐与改约
    { method: 'POST', path: '/reservations', handler: ({ body }) => orchestrator.createReservation(body) },
    { method: 'POST', path: '/reservations/:id/reschedule', handler: ({ params, body }) => orchestrator.reschedule(params.id, body?.window) },
    // 到场与放行
    { method: 'POST', path: '/orders/:id/arrive', handler: ({ params }) => orchestrator.arrive(params.id) },
    { method: 'POST', path: '/orders/:id/admit', handler: ({ params, body }) => orchestrator.admit(params.id, body?.lane ?? null) },
    // 场站转位
    { method: 'POST', path: '/orders/:id/relocate', handler: ({ params, body }) => orchestrator.relocate(params.id, body?.to, body ?? {}) },
    // 订单完结（证据校验）
    { method: 'POST', path: '/orders/:id/complete', handler: ({ params }) => orchestrator.complete(params.id) },
    // 现场恢复/处置登记
    { method: 'POST', path: '/site-actions', handler: ({ body }) => orchestrator.registerSiteAction(body) },
    // 客服故障单
    { method: 'POST', path: '/tickets', handler: ({ body }) => ({ body: orchestrator.createTicket(body) }) },
    { method: 'GET', path: '/tickets/:id', handler: ({ params }) => orchestrator.ticketBrief(params.id) },
    // 查询
    { method: 'GET', path: '/orders/:id', handler: ({ params }) => orchestrator.orderView(params.id) },
    { method: 'GET', path: '/orders/:id/promise', handler: ({ params }) => orchestrator.promiseView(params.id) },
    { method: 'GET', path: '/lanes', handler: () => orchestrator.snapshot().lanes },
    { method: 'GET', path: '/state', handler: () => orchestrator.snapshot() },
  ]);
}
