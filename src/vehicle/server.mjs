import { createServer } from '../common/http.mjs';

export function createVehicleServer(simulator) {
  return createServer([
    { method: 'POST', path: '/vehicles', handler: ({ body }) => simulator.register(body) },
    { method: 'GET', path: '/vehicles/:id', handler: ({ params }) => simulator.getState(params.id) },
    { method: 'POST', path: '/vehicles/:id/ops', handler: ({ params, body }) => simulator.op(params.id, body) },
    { method: 'GET', path: '/state', handler: () => simulator.getAllState() },
  ]);
}
