import { readFileSync } from 'node:fs';
import { LaneController } from './lane/controller.mjs';
import { createLaneServer } from './lane/server.mjs';
import { VehicleSimulator } from './vehicle/simulator.mjs';
import { createVehicleServer } from './vehicle/server.mjs';
import { Orchestrator } from './orchestrator/service.mjs';
import { createOrchestratorServer } from './orchestrator/server.mjs';
import { listen, close } from './common/http.mjs';

// 一键起三个本地服务：车端模拟器、通道控制器、预约编排。
// 三者共用一个场景时钟（与 fixtures/profiles.json 的窗口同一基准）。
export async function startAll({
  profilesPath = new URL('../fixtures/profiles.json', import.meta.url),
  orchestratorPort = 4300,
  lanePort = 4301,
  vehiclePort = 4302,
  startAtMs = 0,
  autoDrive = true,
  phasePacingMs = 80,
  exitWatchMs = 2000,
  logFile = null,
} = {}) {
  const profiles = JSON.parse(readFileSync(profilesPath, 'utf8'));
  const epoch = Date.now() - startAtMs;
  const clock = () => Date.now() - epoch;

  const controller = new LaneController({ lanes: profiles.lanes, clock, logFile });
  const laneServer = createLaneServer(controller);
  const lanePortActual = await listen(laneServer, lanePort);

  const simulator = new VehicleSimulator({ clock });
  const vehicleServer = createVehicleServer(simulator);
  const vehiclePortActual = await listen(vehicleServer, vehiclePort);

  const orchestrator = new Orchestrator({
    profiles,
    controllerUrl: `http://127.0.0.1:${lanePortActual}`,
    clock,
    autoDrive,
    phasePacingMs,
    exitWatchMs,
  });
  const orchestratorServer = createOrchestratorServer(orchestrator);
  const orchestratorPortActual = await listen(orchestratorServer, orchestratorPort);

  controller.orchestratorUrl = `http://127.0.0.1:${orchestratorPortActual}`;
  simulator.orchestratorUrl = `http://127.0.0.1:${orchestratorPortActual}`;
  simulator.controllerUrl = `http://127.0.0.1:${lanePortActual}`;

  const base = (port) => `http://127.0.0.1:${port}`;
  return {
    profiles,
    controller,
    simulator,
    orchestrator,
    urls: {
      orchestrator: base(orchestratorPortActual),
      lanes: base(lanePortActual),
      vehicles: base(vehiclePortActual),
    },
    async close() {
      orchestrator.close();
      await Promise.all([close(orchestratorServer), close(laneServer), close(vehicleServer)]);
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const stack = await startAll({ logFile: 'var/lanes.jsonl' });
  const { orchestrator, lanes, vehicles } = stack.urls;
  console.log('无人洗车场站本地服务已启动（场景时钟从 0 开始，profiles 窗口单位为启动后毫秒）');
  console.log(`  预约编排  ${orchestrator}  （车主选套餐/改约、放行、转位、完结、现场处置、故障单）`);
  console.log(`  通道控制  ${lanes}  （场次/导轨/相位/传感器，离线模拟 POST /lanes/:id/link）`);
  console.log(`  车端模拟  ${vehicles}  （POST /vehicles 登记，POST /vehicles/:id/ops 操作并出回执）`);
  console.log('示例：');
  console.log(`  curl -XPOST ${vehicles}/vehicles -d '{"vehicle":"car-8","class":"compact"}' -H 'content-type: application/json'`);
  console.log(`  curl -XPOST ${orchestrator}/orders/slot-3/arrive`);
  console.log(`  curl -XPOST ${orchestrator}/orders/slot-3/admit -d '{"lane":"north"}' -H 'content-type: application/json'`);
  console.log(`  curl ${orchestrator}/state`);
}
