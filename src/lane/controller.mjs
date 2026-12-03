import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DomainError, postJson } from '../common/http.mjs';
import { frameKey, makeEnvelope } from '../common/frames.mjs';

let receiptSeq = 0;

// 通道控制器：管理场站全部通道（场次、导轨、相位执行、出口传感器）。
// 每条指令都产生回执；每个状态变化都先写持久日志再上报。
// 链路离线时：编排指令被拒绝（503），本地操作与传感器照常工作，
// 帧进入未送达队列，回连后按原帧重传（更换投递编号，保留 source/boot/seq）。
export class LaneController {
  constructor({ lanes, orchestratorUrl = null, clock = () => Date.now(), logFile = null }) {
    this.orchestratorUrl = orchestratorUrl;
    this.clock = clock;
    this.logFile = logFile;
    this.lanes = new Map();
    for (const [id, config] of Object.entries(lanes)) {
      this.lanes.set(id, {
        id,
        config,
        linkUp: true,
        boot: `boot_${id}_${Math.floor(this.clock())}`,
        seq: 0,
        sessionSeq: 0,
        session: null,          // { id, order, vehicle, openedAt, gateInAt, guideLockedAt, phasesDone[] }
        undelivered: new Map(), // frameKey -> frame（离线或投递失败的帧）
      });
    }
    if (logFile) {
      mkdirSync(dirname(logFile), { recursive: true });
      if (existsSync(logFile)) this.replayLog(logFile);
    }
  }

  replayLog(file) {
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const record = JSON.parse(line);
      const lane = this.lanes.get(record.lane);
      if (!lane) continue;
      if (record.type === 'frame') {
        lane.seq = Math.max(lane.seq, record.frame.seq);
        lane.undelivered.set(frameKey(record.frame), record.frame);
      } else if (record.type === 'delivered') {
        lane.undelivered.delete(record.key);
      } else if (record.type === 'session') {
        lane.session = record.session;
        lane.sessionSeq = Math.max(lane.sessionSeq, Number(record.session.id.split('_').pop()) || 0);
      } else if (record.type === 'session-closed') {
        if (lane.session?.id === record.sessionId) lane.session = null;
      } else if (record.type === 'link') {
        lane.linkUp = record.up;
      }
    }
  }

  append(record) {
    if (this.logFile) appendFileSync(this.logFile, JSON.stringify(record) + '\n');
  }

  lane(id) {
    const lane = this.lanes.get(id);
    if (!lane) throw new DomainError('LANE_UNKNOWN', `通道不存在: ${id}`, null, 404);
    return lane;
  }

  receipt(laneId, command, accepted, extra = {}) {
    return { receiptId: `rcpt_${++receiptSeq}`, lane: laneId, command, accepted, at: this.clock(), ...extra };
  }

  async emit(lane, kind, payload) {
    const frame = { source: lane.id, boot: lane.boot, seq: ++lane.seq, kind, observedAtMs: this.clock(), payload };
    this.append({ type: 'frame', lane: lane.id, frame });
    if (!lane.linkUp || !this.orchestratorUrl) {
      lane.undelivered.set(frameKey(frame), frame);
      return frame;
    }
    try {
      await postJson(`${this.orchestratorUrl}/ingest`, makeEnvelope(frame, this.clock()));
      this.append({ type: 'delivered', lane: lane.id, key: frameKey(frame) });
    } catch {
      lane.undelivered.set(frameKey(frame), frame); // 投递失败不丢帧，等待重传
    }
    return frame;
  }

  async setLink(id, up) {
    const lane = this.lane(id);
    lane.linkUp = Boolean(up);
    this.append({ type: 'link', lane: id, up: lane.linkUp });
    if (lane.linkUp && lane.undelivered.size) {
      // 回连后重传离线期间发生的帧（原帧保留，投递编号换新）
      const frames = [...lane.undelivered.values()].sort((a, b) => a.seq - b.seq);
      for (const frame of frames) {
        try {
          await postJson(`${this.orchestratorUrl}/ingest`, makeEnvelope(frame, this.clock()));
          lane.undelivered.delete(frameKey(frame));
          this.append({ type: 'delivered', lane: id, key: frameKey(frame) });
        } catch { /* 仍不可达，保留到下次 */ }
      }
    }
    return { lane: id, linkUp: lane.linkUp, undelivered: lane.undelivered.size };
  }

  requireSession(lane, cmd) {
    const session = lane.session;
    if (!session) throw new DomainError('NO_SESSION', '通道当前没有开场次', null, 409);
    if (cmd.session && cmd.session !== session.id) {
      throw new DomainError('SESSION_MISMATCH', '场次不匹配（可能是上一场次的旧指令）', { expected: session.id, got: cmd.session }, 409);
    }
    return session;
  }

  async command(id, cmd, origin = 'orchestrator') {
    const lane = this.lane(id);
    if (!lane.linkUp && origin === 'orchestrator') {
      throw new DomainError('LINK_DOWN', `通道 ${id} 链路离线，编排指令被拒绝`, null, 503);
    }
    switch (cmd.type) {
      case 'admit': {
        if (lane.session) throw new DomainError('SESSION_ACTIVE', '通道已有未结束场次，不能放行下一辆', { session: lane.session }, 409);
        const session = {
          id: `sess_${id}_${++lane.sessionSeq}`,
          order: cmd.order,
          vehicle: cmd.vehicle,
          openedAt: this.clock(),
          gateInAt: null,
          guideLockedAt: null,
          phasesDone: [],
        };
        lane.session = session;
        this.append({ type: 'session', lane: id, session });
        return this.receipt(id, cmd.type, true, { session });
      }
      case 'run-phase': {
        const session = this.requireSession(lane, cmd);
        if (!lane.config.phases.includes(cmd.phase)) {
          throw new DomainError('PHASE_UNSUPPORTED', `通道 ${id} 不支持相位 ${cmd.phase}`, null, 409);
        }
        if (!session.gateInAt) throw new DomainError('VEHICLE_NOT_IN', '车辆未进入通道，不能执行相位', null, 409);
        if (!session.guideLockedAt) throw new DomainError('GUIDE_NOT_LOCKED', '导轨未锁定，不能执行相位', null, 409);
        session.phasesDone.push({ phase: cmd.phase, at: this.clock() });
        await this.emit(lane, 'phase-report', { vehicle: session.vehicle, phase: cmd.phase, complete: true });
        return this.receipt(id, cmd.type, true, { session: session.id, phase: cmd.phase });
      }
      case 'obstruct': {
        const session = this.requireSession(lane, cmd);
        await this.emit(lane, 'obstruction', { vehicle: session.vehicle, phase: cmd.phase, stopped: true });
        return this.receipt(id, cmd.type, true, { session: session.id });
      }
      case 'close-session': {
        const session = this.requireSession(lane, cmd);
        // 占用只能由实际出口事实或现场核实结束（docs/capture.md）
        await this.emit(lane, 'occupancy', { vehicle: session.vehicle, gate: 'out', via: cmd.via ?? 'site-verified' });
        lane.session = null;
        this.append({ type: 'session-closed', lane: id, sessionId: session.id });
        return this.receipt(id, cmd.type, true, { session: session.id });
      }
      default:
        throw new DomainError('COMMAND_UNKNOWN', `未知指令: ${cmd.type}`, null, 400);
    }
  }

  // 传感器是本地物理输入，链路离线也接收
  async sensor(id, event) {
    const lane = this.lane(id);
    const session = lane.session;
    switch (event.type) {
      case 'gate-in': {
        if (!session) throw new DomainError('NO_SESSION', '无场次，拒绝入场信号', null, 409);
        if (session.vehicle !== event.vehicle) throw new DomainError('VEHICLE_MISMATCH', '入场车辆与场次不符', { expected: session.vehicle, got: event.vehicle }, 409);
        session.gateInAt = this.clock();
        if (event.onGuide) session.guideLockedAt = this.clock();
        await this.emit(lane, 'occupancy', { vehicle: session.vehicle, gate: 'in', guideLocked: Boolean(event.onGuide) });
        return this.receipt(id, 'sensor:gate-in', true, { session: session.id });
      }
      case 'guide': {
        if (!session) throw new DomainError('NO_SESSION', '无场次，拒绝导轨信号', null, 409);
        if (session.vehicle !== event.vehicle) throw new DomainError('VEHICLE_MISMATCH', '车辆与场次不符', null, 409);
        if (event.onGuide && !session.guideLockedAt) session.guideLockedAt = this.clock();
        await this.emit(lane, 'occupancy', { vehicle: session.vehicle, gate: 'in', guideLocked: Boolean(event.onGuide) });
        return this.receipt(id, 'sensor:guide', true, { session: session.id });
      }
      case 'gate-out': {
        if (!session) throw new DomainError('NO_SESSION', '无场次，拒绝出场信号', null, 409);
        await this.emit(lane, 'occupancy', { vehicle: session.vehicle, gate: 'out', via: 'sensor' });
        lane.session = null;
        this.append({ type: 'session-closed', lane: id, sessionId: session.id });
        return this.receipt(id, 'sensor:gate-out', true, {});
      }
      default:
        throw new DomainError('SENSOR_UNKNOWN', `未知传感器事件: ${event.type}`, null, 400);
    }
  }

  getState(id) {
    const lane = this.lane(id);
    return {
      id,
      linkUp: lane.linkUp,
      session: lane.session,
      undelivered: lane.undelivered.size,
      phases: lane.config.phases,
      vehicles: lane.config.vehicles,
      resumeAfter: lane.config.resumeAfter,
    };
  }

  getAllState() {
    return [...this.lanes.keys()].map((id) => this.getState(id));
  }
}
