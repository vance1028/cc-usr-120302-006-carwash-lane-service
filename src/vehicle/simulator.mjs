import { DomainError, postJson } from '../common/http.mjs';
import { makeEnvelope } from '../common/frames.mjs';

let receiptSeq = 0;

// 车端模拟器：接收新操作并产生回执。
// 模式变化以 mode-report 帧回报编排服务；进出通道触发通道控制器传感器。
export class VehicleSimulator {
  constructor({ orchestratorUrl = null, controllerUrl = null, clock = () => Date.now() }) {
    this.orchestratorUrl = orchestratorUrl;
    this.controllerUrl = controllerUrl;
    this.clock = clock;
    this.vehicles = new Map();
  }

  register({ vehicle, class: klass }) {
    if (!vehicle || !klass) throw new DomainError('VEHICLE_FIELDS_REQUIRED', '需要 vehicle 与 class 字段', null, 400);
    if (this.vehicles.has(vehicle)) throw new DomainError('VEHICLE_EXISTS', `车辆已登记: ${vehicle}`, null, 409);
    const record = {
      id: vehicle,
      class: klass,
      mode: 'normal',   // normal | wash（专用模式）
      lane: null,
      onGuide: false,
      gone: false,
      boot: `boot_${vehicle}_${Math.floor(this.clock())}`,
      seq: 0,
    };
    this.vehicles.set(vehicle, record);
    return record;
  }

  get(id) {
    const vehicle = this.vehicles.get(id);
    if (!vehicle) throw new DomainError('VEHICLE_UNKNOWN', `车辆未登记: ${id}`, null, 404);
    return vehicle;
  }

  receipt(vehicle, op, extra = {}) {
    return {
      receiptId: `rcpt_v_${++receiptSeq}`,
      vehicle: vehicle.id,
      op,
      accepted: true,
      at: this.clock(),
      mode: vehicle.mode,
      lane: vehicle.lane,
      ...extra,
    };
  }

  async report(vehicle, kind, payload) {
    const frame = { source: vehicle.id, boot: vehicle.boot, seq: ++vehicle.seq, kind, observedAtMs: this.clock(), payload };
    if (!this.orchestratorUrl) return frame;
    try {
      await postJson(`${this.orchestratorUrl}/ingest`, makeEnvelope(frame, this.clock()));
    } catch { /* 回报丢失由上层容错（编排侧不会据此推进订单） */ }
    return frame;
  }

  async op(id, cmd) {
    const vehicle = this.get(id);
    switch (cmd.op) {
      case 'enter-mode': // 进入洗车专用模式并回报（只是车端事实，不等于开始洗车）
        vehicle.mode = 'wash';
        await this.report(vehicle, 'mode-report', { entered: true, mode: 'wash', order: cmd.order });
        return this.receipt(vehicle, cmd.op);
      case 'exit-mode': // 退出专用模式（与实际离开是两个事实）
        vehicle.mode = 'normal';
        await this.report(vehicle, 'mode-report', { entered: false, mode: 'wash', order: cmd.order });
        return this.receipt(vehicle, cmd.op);
      case 'drive-in': { // 驶入通道；onGuide=false 模拟“停在通道里但没上导轨”
        vehicle.lane = cmd.lane;
        vehicle.onGuide = cmd.onGuide !== false;
        await postJson(`${this.controllerUrl}/lanes/${cmd.lane}/sensor`, { type: 'gate-in', vehicle: vehicle.id, onGuide: vehicle.onGuide });
        return this.receipt(vehicle, cmd.op, { onGuide: vehicle.onGuide });
      }
      case 'position': { // 挪上/挪下导轨
        if (!vehicle.lane) throw new DomainError('NOT_IN_LANE', '车辆不在通道内', null, 409);
        vehicle.onGuide = Boolean(cmd.onGuide);
        await postJson(`${this.controllerUrl}/lanes/${vehicle.lane}/sensor`, { type: 'guide', vehicle: vehicle.id, onGuide: vehicle.onGuide });
        return this.receipt(vehicle, cmd.op, { onGuide: vehicle.onGuide });
      }
      case 'drive-out': { // 驶离；silent 模拟“退出信号丢失”（传感器未上报）
        const lane = vehicle.lane;
        vehicle.lane = null;
        vehicle.gone = true;
        vehicle.onGuide = false;
        if (!cmd.silent && lane) {
          await postJson(`${this.controllerUrl}/lanes/${lane}/sensor`, { type: 'gate-out', vehicle: vehicle.id });
        }
        return this.receipt(vehicle, cmd.op, { silent: Boolean(cmd.silent), lane });
      }
      default:
        throw new DomainError('OP_UNKNOWN', `未知操作: ${cmd.op}`, null, 400);
    }
  }

  getState(id) {
    return this.get(id);
  }

  getAllState() {
    return [...this.vehicles.values()];
  }
}
