import { DomainError, postJson } from '../common/http.mjs';
import { frameKey, makeEnvelope, validateEnvelope } from '../common/frames.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 可选套餐（相位序列即“洗车套餐”）
export const PACKAGES = {
  standard: ['rinse', 'soap', 'finish'],
  express: ['rinse', 'finish'],
};

// 预约编排服务。
// 核心原则：订单状态只由“证据”推进——
//   车端回报洗车模式 ≠ 正在洗车（必须控制器确认 guideLocked）；
//   退出专用模式 / 退出信号丢失 / 实际离开是三个不同事实；
//   占用只能由该场次的实际出口事实（gate=out）或现场核实结束；
//   没有可靠退出证据时，已被算作空闲的通道不可放行下一辆；
//   旧车的帧（source/场次不匹配）与重传帧（source,boot,seq）不能影响新订单。
export class Orchestrator {
  constructor({ profiles, controllerUrl, clock = () => Date.now(), autoDrive = true, phasePacingMs = 80, exitWatchMs = 2000, tickMs = 100 }) {
    this.profiles = profiles;
    this.controllerUrl = controllerUrl;
    this.clock = clock; // 场景时钟（与 profiles 窗口同一基准的毫秒）
    this.autoDrive = autoDrive;
    this.phasePacingMs = phasePacingMs;
    this.exitWatchMs = exitWatchMs;

    this.orders = new Map();
    this.lanes = new Map();
    for (const [id, config] of Object.entries(profiles.lanes)) {
      this.lanes.set(id, { id, config, online: true, session: null, unconfirmed: [] });
    }
    this.seen = new Map();   // frameKey -> deliveryId（重传去重）
    this.stale = [];         // 旧车/无场次帧
    this.alerts = [];
    this.opsLog = [];        // 现场处置登记（运营系统）
    this.tickets = new Map();
    this.pumping = new Set();

    for (const [id, order] of Object.entries(profiles.orders ?? {})) {
      this.orders.set(id, {
        id,
        vehicle: order.vehicle,
        class: order.class,
        phases: [...order.phases],
        window: [...order.window],
        state: 'booked',
        lane: null,
        session: null,
        facts: this.blankFacts(),
        promise: null,
        safeForTransfer: false,
        history: [{ at: this.now(), event: 'booked' }],
      });
    }

    this.timer = setInterval(() => this.tick(), tickMs);
    this.timer.unref?.();
  }

  blankFacts() {
    return {
      arrivedAt: null, admittedAt: null,
      gateInAt: null, modeEnteredAt: null, guideLockedAt: null,
      phasesDone: [], obstructions: [],
      modeExitedAt: null,                       // 退出专用模式（车端事实）
      exitSignalLostAt: null,                   // 退出信号丢失（看门狗判定）
      gateOutAt: null, gateOutVia: null,        // 实际离开（可靠退出证据）
      siteVerifiedExitAt: null,                 // 现场核实离开
      completedAt: null, laneExits: [],
    };
  }

  close() { clearInterval(this.timer); }
  now() { return this.clock(); }

  hist(order, event, extra = {}) { order.history.push({ at: this.now(), event, ...extra }); }
  alert(type, order, extra = {}) { this.alerts.push({ at: this.now(), type, order: order?.id ?? order, ...extra }); }

  requireOrder(id) {
    const order = this.orders.get(id);
    if (!order) throw new DomainError('ORDER_UNKNOWN', `订单不存在: ${id}`, null, 404);
    return order;
  }

  releasable(lane) { return lane.online && !lane.session && lane.unconfirmed.length === 0; }
  remaining(order) { return order.phases.filter((p) => !order.facts.phasesDone.some((d) => d.phase === p)); }
  totalMs(order) { return order.phases.reduce((t, p) => t + (this.profiles.phaseTimesMs[p] ?? 0), 0); }
  remainingMs(order) { return this.remaining(order).reduce((t, p) => t + (this.profiles.phaseTimesMs[p] ?? 0), 0); }

  findSessionByVehicle(vehicle) {
    for (const lane of this.lanes.values()) {
      if (lane.session?.vehicle === vehicle) return { lane, session: lane.session };
    }
    return null;
  }

  markStale(frame, reason) {
    this.stale.push({ at: this.now(), reason, frame: { source: frame.source, boot: frame.boot, seq: frame.seq, kind: frame.kind } });
    return { status: 'stale', reason };
  }

  // ---------- 设备帧入口 ----------
  ingest(raw) {
    const envelope = raw?.frame
      ? makeEnvelope(raw.frame, raw.receivedAtMs ?? this.now(), raw.deliveryId)
      : raw;
    try {
      validateEnvelope(envelope);
    } catch (error) {
      throw new DomainError('ENVELOPE_INVALID', error.message, null, 400);
    }
    const frame = envelope.frame;
    const key = frameKey(frame);
    if (this.seen.has(key)) {
      return { status: 'duplicate', deliveryId: envelope.deliveryId, firstDelivery: this.seen.get(key) };
    }
    this.seen.set(key, envelope.deliveryId);

    const lane = this.lanes.get(frame.source);
    if (lane) lane.online = true; // 收到该通道的帧即视为链路可达

    let result;
    switch (frame.kind) {
      case 'arrival': result = this.onArrival(frame); break;
      case 'mode-report': result = this.onModeReport(frame); break;
      case 'occupancy': result = this.onOccupancy(frame); break;
      case 'phase-report': result = this.onPhaseReport(frame); break;
      case 'obstruction': result = this.onObstruction(frame); break;
      default: throw new DomainError('KIND_UNKNOWN', `未知消息类型: ${frame.kind}`, null, 400);
    }
    // 通道有帧到达，尝试恢复该通道上被中断的订单
    if (lane) {
      for (const order of this.orders.values()) {
        if (order.lane === lane.id && order.state === 'interrupted') this.pump(order.id);
      }
    }
    return result;
  }

  onArrival(frame) {
    const order = this.orders.get(frame.payload.order);
    if (!order) return this.markStale(frame, 'unknown-order');
    if (order.vehicle !== frame.payload.vehicle) return this.markStale(frame, 'vehicle-mismatch');
    if (order.state !== 'booked') return { status: 'applied', note: 'already-arrived', order: order.id };
    order.state = 'queued';
    order.facts.arrivedAt = frame.observedAtMs;
    this.hist(order, 'arrived');
    this.refreshPromise(order);
    return { status: 'applied', order: order.id, state: order.state };
  }

  onModeReport(frame) {
    const found = this.findSessionByVehicle(frame.source);
    if (!found) return this.markStale(frame, 'no-open-session'); // 旧车回报：无场次，忽略
    const order = this.orders.get(found.session.order);
    if (!order || order.id !== frame.payload.order) return this.markStale(frame, 'order-mismatch');
    if (frame.payload.entered) {
      // 关键：车端回报“已进入洗车模式”只是车端事实，订单不因此进入 washing
      order.facts.modeEnteredAt ??= frame.observedAtMs;
      this.hist(order, 'mode-entered');
    } else {
      order.facts.modeExitedAt ??= frame.observedAtMs;
      this.hist(order, 'mode-exited');
      if (order.state === 'washing') this.alert('mode-exited-during-wash', order);
    }
    this.derive(order);
    this.pump(order.id);
    return { status: 'applied', order: order.id, state: order.state };
  }

  onOccupancy(frame) {
    const lane = this.lanes.get(frame.source);
    if (!lane) return this.markStale(frame, 'unknown-lane');
    const session = lane.session;
    if (!session || session.vehicle !== frame.payload.vehicle) return this.markStale(frame, 'no-matching-session');
    const order = this.orders.get(session.order);
    if (!order) return this.markStale(frame, 'unknown-order');

    if (frame.payload.gate === 'in') {
      order.facts.gateInAt ??= frame.observedAtMs;
      if (frame.payload.guideLocked) {
        order.facts.guideLockedAt ??= frame.observedAtMs;
        this.hist(order, 'guide-locked');
      } else {
        this.hist(order, 'gate-in', { guideLocked: false });
      }
    } else if (frame.payload.gate === 'out') {
      const via = frame.payload.via ?? 'sensor';
      if (via === 'relocation') {
        // 转位迁出只是离开源通道，不是最终离场证据
        order.facts.laneExits.push({ lane: lane.id, at: frame.observedAtMs });
        this.hist(order, 'lane-exit-for-relocation', { lane: lane.id });
      } else {
        order.facts.gateOutAt ??= frame.observedAtMs;
        order.facts.gateOutVia = via;
        if (via === 'site-verified') order.facts.siteVerifiedExitAt ??= frame.observedAtMs;
        this.hist(order, 'gate-out', { via });
      }
      lane.session = null;
      lane.unconfirmed = lane.unconfirmed.filter((u) => u !== 'exit-signal-lost');
      this.tryComplete(order);
      this.refreshQueuedPromises();
    }
    this.derive(order);
    this.pump(order.id);
    return { status: 'applied', order: order.id, state: order.state };
  }

  onPhaseReport(frame) {
    const lane = this.lanes.get(frame.source);
    const session = lane?.session;
    if (!session || session.vehicle !== frame.payload.vehicle) return this.markStale(frame, 'no-matching-session');
    const order = this.orders.get(session.order);
    if (!order) return this.markStale(frame, 'unknown-order');
    if (frame.payload.complete && order.phases.includes(frame.payload.phase)
      && !order.facts.phasesDone.some((d) => d.phase === frame.payload.phase)) {
      // 迟到帧按观察时刻入账：离线期间已发生的阶段动作在回连后还原
      order.facts.phasesDone.push({ phase: frame.payload.phase, at: frame.observedAtMs, lane: lane.id });
      this.hist(order, 'phase-complete', { phase: frame.payload.phase, observedAt: frame.observedAtMs });
    }
    this.derive(order);
    this.pump(order.id);
    return { status: 'applied', order: order.id, state: order.state };
  }

  onObstruction(frame) {
    const lane = this.lanes.get(frame.source);
    const session = lane?.session;
    if (!session || session.vehicle !== frame.payload.vehicle) return this.markStale(frame, 'no-matching-session');
    const order = this.orders.get(session.order);
    if (!order) return this.markStale(frame, 'unknown-order');
    order.facts.obstructions.push({ phase: frame.payload.phase, at: frame.observedAtMs, stopped: Boolean(frame.payload.stopped) });
    if (frame.payload.stopped && order.state === 'washing') {
      order.state = 'interrupted';
      this.hist(order, 'obstructed', { phase: frame.payload.phase });
    }
    this.alert('obstruction', order, { phase: frame.payload.phase });
    return { status: 'applied', order: order.id, state: order.state };
  }

  // 由事实推导状态（唯一的状态推进点之一）
  derive(order) {
    if (order.state === 'admitted' && order.facts.gateInAt != null) {
      order.state = 'entering';
      this.hist(order, 'entering');
    }
    // 车端已回报洗车模式 + 控制器确认导轨锁定，才算开始洗车
    if (order.state === 'entering' && order.facts.modeEnteredAt != null && order.facts.guideLockedAt != null) {
      order.state = 'washing';
      this.hist(order, 'washing');
    }
    if (['washing', 'interrupted'].includes(order.state)
      && order.facts.phasesDone.length && this.remaining(order).length === 0) {
      order.state = 'exiting';
      this.hist(order, 'phases-complete');
    }
  }

  // 相位执行泵：只发指令，状态一律由回传的帧推进
  pump(orderId) {
    if (!this.autoDrive || this.pumping.has(orderId)) return;
    this.pumping.add(orderId);
    (async () => {
      try {
        for (;;) {
          const order = this.orders.get(orderId);
          if (!order || !['washing', 'interrupted'].includes(order.state)) return;
          const lane = this.lanes.get(order.lane);
          if (!lane?.online) {
            if (order.state === 'washing') { order.state = 'interrupted'; this.hist(order, 'link-down'); }
            return;
          }
          if (order.state === 'interrupted') { order.state = 'washing'; this.hist(order, 'resumed'); }
          const [next] = this.remaining(order);
          if (!next) return;
          await sleep(this.phasePacingMs);
          try {
            await postJson(`${this.controllerUrl}/lanes/${order.lane}/commands`, { type: 'run-phase', session: order.session, phase: next });
          } catch (error) {
            if (error.code === 'LINK_DOWN') {
              lane.online = false;
              order.state = 'interrupted';
              this.hist(order, 'link-down');
              return;
            }
            throw error;
          }
        }
      } catch (error) {
        this.alert('pump-error', { id: orderId }, { message: error.message });
      } finally {
        this.pumping.delete(orderId);
      }
    })();
  }

  // 看门狗：工序完成或车端已退出专用模式，却迟迟等不到出口事实 → 退出信号丢失
  tick() {
    const now = this.now();
    for (const order of this.orders.values()) {
      if (!order.lane) continue;
      const lane = this.lanes.get(order.lane);
      if (!lane?.session) continue;
      const facts = order.facts;
      if (facts.gateOutAt != null || facts.siteVerifiedExitAt != null) continue;
      const phasesDone = this.remaining(order).length === 0 && facts.phasesDone.length > 0;
      if (!phasesDone && facts.modeExitedAt == null) continue;
      const since = Math.max(facts.modeExitedAt ?? -Infinity, facts.phasesDone.at(-1)?.at ?? -Infinity);
      if (facts.exitSignalLostAt == null && now - since > this.exitWatchMs) {
        facts.exitSignalLostAt = now;
        if (!lane.unconfirmed.includes('exit-signal-lost')) lane.unconfirmed.push('exit-signal-lost');
        this.alert('exit-signal-lost', order, { lane: lane.id });
        this.hist(order, 'exit-signal-lost');
        this.refreshQueuedPromises();
      }
    }
  }

  // ---------- 入场承诺（倒计时只依据已确认事实） ----------
  refreshPromise(order) {
    if (order.state !== 'queued') return order.promise;
    const candidates = [];
    for (const lane of this.lanes.values()) {
      if (!lane.config.vehicles.includes(order.class)) continue;
      if (!order.phases.every((p) => lane.config.phases.includes(p))) continue;
      if (!lane.online) {
        candidates.push({ lane: lane.id, at: null, basis: 'lane-offline' });
      } else if (this.releasable(lane)) {
        candidates.push({ lane: lane.id, at: Math.max(this.now(), order.window[0]), basis: 'lane-ready' });
      } else {
        const front = lane.session ? this.orders.get(lane.session.order) : null;
        if (front?.state === 'washing') {
          // 前单确在洗车：可按已确认进度估计
          const eta = (front.facts.guideLockedAt ?? this.now()) + this.totalMs(front);
          candidates.push({ lane: lane.id, at: Math.max(eta, order.window[0]), basis: 'front-washing' });
        } else {
          // 前单未确认在洗（间隙/中断/退出未证实）：倒计时暂停，不空转
          candidates.push({ lane: lane.id, at: null, basis: lane.unconfirmed.length ? 'exit-unconfirmed' : 'front-not-washing' });
        }
      }
    }
    const timed = candidates.filter((c) => c.at != null).sort((a, b) => a.at - b.at);
    const best = timed[0] ?? candidates[0] ?? null;
    order.promise = best ? { ...best, issuedAt: this.now() } : null;
    return order.promise;
  }

  refreshQueuedPromises() {
    for (const order of this.orders.values()) {
      if (order.state === 'queued') this.refreshPromise(order);
    }
  }

  // ---------- 车主：选套餐 / 改约 ----------
  createReservation({ vehicle, class: klass, package: pkg, phases, window }) {
    const phaseList = phases ?? PACKAGES[pkg];
    if (!phaseList?.length) throw new DomainError('PACKAGE_UNKNOWN', `未知套餐: ${pkg}`, null, 400);
    if (!phaseList.every((p) => this.profiles.phaseTimesMs[p] != null)) {
      throw new DomainError('PHASE_UNKNOWN', '套餐包含未知相位', { phases: phaseList }, 400);
    }
    window ??= [this.now(), this.now() + 30 * 60_000];
    this.assertFulfillable(phaseList, window);
    const compatible = [...this.lanes.values()].filter(
      (lane) => lane.config.vehicles.includes(klass) && phaseList.every((p) => lane.config.phases.includes(p)),
    );
    if (!compatible.length) {
      throw new DomainError('NO_COMPATIBLE_LANE', '本场站没有能服务该车型+套餐的通道', { class: klass, phases: phaseList }, 409);
    }
    const id = `ord_${this.orders.size + 1}_${Math.random().toString(36).slice(2, 6)}`;
    const order = {
      id, vehicle, class: klass, phases: [...phaseList], window: [...window],
      state: 'booked', lane: null, session: null,
      facts: this.blankFacts(), promise: null, safeForTransfer: false,
      history: [{ at: this.now(), event: 'booked' }],
    };
    this.orders.set(id, order);
    return order;
  }

  reschedule(orderId, window) {
    const order = this.requireOrder(orderId);
    if (!['booked', 'queued'].includes(order.state)) {
      throw new DomainError('NOT_MOVABLE', `订单状态 ${order.state} 不可改约`, null, 409);
    }
    if (!Array.isArray(window) || window.length !== 2) {
      throw new DomainError('WINDOW_INVALID', '需要 window: [开始, 结束]', null, 400);
    }
    this.assertFulfillable(order.phases, window); // 只能在仍可兑现的窗口内移动
    order.window = [...window];
    this.hist(order, 'rescheduled', { window });
    if (order.state === 'queued') this.refreshPromise(order);
    return order;
  }

  assertFulfillable(phases, window) {
    const [start, end] = window;
    if (!(end > start)) throw new DomainError('WINDOW_INVALID', '窗口无效', null, 400);
    const total = phases.reduce((t, p) => t + (this.profiles.phaseTimesMs[p] ?? 0), 0);
    if (end - Math.max(start, this.now()) < total) {
      throw new DomainError('WINDOW_CANNOT_FULFILL', '该窗口内已无法兑现完整套餐', { totalMs: total }, 409);
    }
  }

  arrive(orderId) {
    const order = this.requireOrder(orderId);
    if (order.state !== 'booked') throw new DomainError('NOT_BOOKED', `订单状态 ${order.state}，不能登记到达`, null, 409);
    order.state = 'queued';
    order.facts.arrivedAt = this.now();
    this.hist(order, 'arrived');
    this.refreshPromise(order);
    return order;
  }

  // ---------- 放行 ----------
  laneProblems(order, laneId) {
    const lane = this.lanes.get(laneId);
    const problems = [];
    if (!lane.config.vehicles.includes(order.class)) problems.push({ code: 'vehicle-unsupported', lane: laneId });
    const missing = order.phases.filter((p) => !lane.config.phases.includes(p));
    if (missing.length) problems.push({ code: 'phases-unsupported', lane: laneId, missing });
    if (!lane.online) problems.push({ code: 'lane-offline', lane: laneId });
    if (!this.releasable(lane)) problems.push({ code: 'lane-not-releasable', lane: laneId, session: lane.session, unconfirmed: lane.unconfirmed });
    return problems;
  }

  async admit(orderId, laneId = null) {
    const order = this.requireOrder(orderId);
    if (order.state !== 'queued') throw new DomainError('ORDER_NOT_QUEUED', `订单状态 ${order.state} 不可放行`, null, 409);
    if (this.now() > order.window[1]) throw new DomainError('WINDOW_EXPIRED', '预约窗口已过，请先改约', { window: order.window }, 409);
    const candidates = laneId ? [laneId] : [...this.lanes.keys()];
    const problems = [];
    let chosen = null;
    for (const id of candidates) {
      const lane = this.lanes.get(id);
      if (!lane) throw new DomainError('LANE_UNKNOWN', `通道不存在: ${id}`, null, 404);
      const found = this.laneProblems(order, id);
      if (found.length) { problems.push(...found); continue; }
      chosen = id;
      break;
    }
    if (!chosen) throw new DomainError('NO_RELEASABLE_LANE', '当前没有可放行的兼容通道', { problems }, 409);
    const receipt = await postJson(`${this.controllerUrl}/lanes/${chosen}/commands`, { type: 'admit', order: order.id, vehicle: order.vehicle });
    order.state = 'admitted';
    order.lane = chosen;
    order.session = receipt.session.id;
    order.facts.admittedAt = this.now();
    this.lanes.get(chosen).session = { id: receipt.session.id, order: order.id, vehicle: order.vehicle, openedAt: this.now() };
    this.hist(order, 'admitted', { lane: chosen, session: order.session });
    this.refreshQueuedPromises();
    return order;
  }

  // ---------- 场站转位 ----------
  async relocate(orderId, toLaneId, { renegotiate = false, operator = 'ops' } = {}) {
    const order = this.requireOrder(orderId);
    if (!['entering', 'washing', 'interrupted'].includes(order.state)) {
      throw new DomainError('ORDER_NOT_RELOCATABLE', `订单状态 ${order.state} 不可转位`, null, 409);
    }
    const target = this.lanes.get(toLaneId);
    if (!target) throw new DomainError('LANE_UNKNOWN', `通道不存在: ${toLaneId}`, null, 404);
    const done = order.facts.phasesDone.map((d) => d.phase);
    const lastCompleted = done.at(-1) ?? null;
    const remaining = this.remaining(order);
    const violations = [];

    // 1) 已执行的部分能否安全续做：目标通道须接受该“最后已完成相位”
    if (lastCompleted !== null && !order.safeForTransfer && !target.config.resumeAfter.includes(lastCompleted)) {
      violations.push({
        code: 'resume-not-accepted',
        lastCompleted,
        accepted: target.config.resumeAfter,
        hint: '登记现场处置 make-safe 后方可转位',
      });
    }
    // 2) 目标通道是否支持剩余套餐与车型
    const missing = remaining.filter((p) => !target.config.phases.includes(p));
    if (missing.length) violations.push({ code: 'phases-unsupported', missing, remaining });
    if (!target.config.vehicles.includes(order.class)) violations.push({ code: 'vehicle-unsupported', class: order.class });
    // 3) 目标通道可放行
    if (!target.online) violations.push({ code: 'lane-offline', lane: toLaneId });
    if (!this.releasable(target)) violations.push({ code: 'lane-not-releasable', lane: toLaneId, session: target.session, unconfirmed: target.unconfirmed });
    // 4) 后一位顾客已经收到的入场承诺
    const projectedFreeAt = this.now() + this.remainingMs(order);
    const conflicts = [...this.orders.values()]
      .filter((o) => o.id !== order.id && o.state === 'queued'
        && o.promise?.lane === toLaneId && o.promise.at != null && o.promise.at < projectedFreeAt)
      .map((o) => ({ order: o.id, promisedAt: o.promise.at }));
    if (conflicts.length && !renegotiate) {
      violations.push({ code: 'entry-promise-conflict', conflicts, projectedFreeAt, hint: '确认重签承诺请传 renegotiate:true' });
    }
    if (violations.length) throw new DomainError('RELOCATION_REJECTED', '转位条件不满足', { violations }, 409);

    const fromLane = order.lane;
    // 现场处置登记：人员到场把车移出源通道（源场次以现场核实结束）
    await this.registerSiteAction({ type: 'relocate-out', lane: fromLane, order: order.id, note: `转位至 ${toLaneId}`, operator });
    // 目标通道开新场次；本通道的入场/锁定事实重新开始
    const receipt = await postJson(`${this.controllerUrl}/lanes/${toLaneId}/commands`, { type: 'admit', order: order.id, vehicle: order.vehicle });
    order.lane = toLaneId;
    order.session = receipt.session.id;
    order.state = 'entering';
    order.facts.gateInAt = null;
    order.facts.guideLockedAt = null;
    target.session = { id: receipt.session.id, order: order.id, vehicle: order.vehicle, openedAt: this.now() };
    this.hist(order, 'relocated', { from: fromLane, to: toLaneId, phasesCarried: done.length });
    for (const conflict of conflicts) {
      const queued = this.orders.get(conflict.order);
      if (queued) this.refreshPromise(queued); // 重签被影响的承诺
    }
    this.refreshQueuedPromises();
    this.pump(order.id);
    return order;
  }

  // ---------- 现场处置（运营系统登记；未确认的物理状态保留在 lane.unconfirmed） ----------
  async registerSiteAction({ type, lane: laneId, order: orderId = null, note = '', operator = 'ops' }) {
    const record = { id: `act_${this.opsLog.length + 1}`, type, lane: laneId ?? null, order: orderId, note, operator, at: this.now() };
    this.opsLog.push(record);
    const lane = laneId ? this.lanes.get(laneId) : null;
    const order = orderId ? this.orders.get(orderId) : null;
    switch (type) {
      case 'verify-exit': { // 现场核实车辆已离开 → 该场次以现场核实结束
        if (!lane?.session) throw new DomainError('NO_SESSION', '通道没有可核实的场次', null, 409);
        await this.closeSessionRemote(laneId, lane.session.id, 'site-verified');
        break;
      }
      case 'relocate-out': { // 转位迁出（由 relocate 调用）
        if (!lane?.session) throw new DomainError('NO_SESSION', '通道没有可迁出的场次', null, 409);
        await this.closeSessionRemote(laneId, lane.session.id, 'relocation');
        break;
      }
      case 'make-safe': { // 现场确认车辆可安全移动（解除续做限制）
        if (!order) throw new DomainError('ORDER_UNKNOWN', `订单不存在: ${orderId}`, null, 404);
        order.safeForTransfer = true;
        this.hist(order, 'made-safe');
        break;
      }
      default:
        break; // 其他处置仅登记，不改变任何物理状态标记
    }
    return record;
  }

  async closeSessionRemote(laneId, sessionId, via) {
    try {
      await postJson(`${this.controllerUrl}/lanes/${laneId}/commands`, { type: 'close-session', session: sessionId, via });
    } catch (error) {
      if (error.code !== 'LINK_DOWN') throw error;
      // 链路离线时走现场本地面板，帧进日志待回连重传
      await postJson(`${this.controllerUrl}/lanes/${laneId}/local`, { type: 'close-session', session: sessionId, via });
    }
  }

  // ---------- 订单完结（必须证据齐全，不提供人工强标） ----------
  completionGaps(order) {
    const gaps = [];
    const remaining = this.remaining(order);
    if (remaining.length) gaps.push({ code: 'phases-remaining', phases: remaining });
    const exitEvidence = order.facts.gateOutAt != null || order.facts.siteVerifiedExitAt != null;
    if (!exitEvidence) {
      gaps.push({ code: 'exit-evidence-missing', hint: '需要该场次实际出口事实（gate=out）或现场核实（verify-exit）' });
    }
    return gaps;
  }

  tryComplete(order) {
    if (order.state === 'completed') return true;
    if (!['entering', 'washing', 'interrupted', 'exiting'].includes(order.state)) return false;
    if (this.completionGaps(order).length) return false;
    order.state = 'completed';
    order.facts.completedAt = this.now();
    this.hist(order, 'completed');
    return true;
  }

  complete(orderId) {
    const order = this.requireOrder(orderId);
    if (order.state === 'completed') return order;
    const gaps = this.completionGaps(order);
    if (gaps.length) throw new DomainError('COMPLETION_GAPS', '订单完结缺少证据，不能人工标记完成', { gaps }, 409);
    this.tryComplete(order);
    return order;
  }

  // ---------- 客服故障单 ----------
  createTicket({ order: orderId = null, lane: laneId = null, issue = '' }) {
    if (!orderId && !laneId) throw new DomainError('TICKET_TARGET_REQUIRED', '故障单需要关联订单或通道', null, 400);
    const ticket = { id: `tkt_${this.tickets.size + 1}`, order: orderId, lane: laneId, issue, status: 'open', at: this.now() };
    this.tickets.set(ticket.id, ticket);
    return ticket;
  }

  ticketBrief(ticketId) {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) throw new DomainError('TICKET_UNKNOWN', `故障单不存在: ${ticketId}`, null, 404);
    const order = ticket.order ? this.orders.get(ticket.order) : null;
    const laneId = ticket.lane ?? order?.lane ?? null;
    const lane = laneId ? this.lanes.get(laneId) : null;
    const brief = { ticket, generatedAt: this.now() };
    if (lane) {
      brief.lane = {
        id: lane.id,
        online: lane.online,
        releasable: this.releasable(lane),
        session: lane.session, // 真实占位：场次、订单、车辆
        unconfirmedPhysicalStates: lane.unconfirmed,
      };
    }
    if (order) {
      brief.order = {
        id: order.id,
        state: order.state,
        vehicle: order.vehicle,
        class: order.class,
        phases: order.phases,
        phasesDone: order.facts.phasesDone, // 已履约工序（含观察时刻与通道）
        remaining: this.remaining(order),
        facts: order.facts,
        promise: order.promise,
      };
      brief.customer = this.guidance(order); // 顾客何时还能入场或续做
      const gaps = this.completionGaps(order);
      if (gaps.length) brief.completionGaps = gaps;
    }
    brief.requiredOnSiteConfirmations = [];
    if (lane) {
      for (const condition of lane.unconfirmed) {
        brief.requiredOnSiteConfirmations.push({ lane: lane.id, condition });
      }
    }
    if (order && ['entering', 'washing', 'interrupted'].includes(order.state)) {
      const last = order.facts.phasesDone.at(-1)?.phase ?? null;
      if (last && !order.safeForTransfer) {
        const unaccepted = [...this.lanes.values()].filter((l) => !l.config.resumeAfter.includes(last)).map((l) => l.id);
        if (unaccepted.length) {
          brief.requiredOnSiteConfirmations.push({
            order: order.id,
            condition: 'resume-not-accepted-somewhere',
            lastCompleted: last,
            lanes: unaccepted,
            hint: '如需转位到这些通道，先登记 make-safe',
          });
        }
      }
    }
    brief.suggestedActions = this.suggestActions(order, lane);
    return brief;
  }

  guidance(order) {
    if (order.state === 'queued') {
      const promise = this.refreshPromise(order);
      return {
        type: 'entry-promise',
        promisedAt: promise?.at ?? null,
        basis: promise?.basis ?? 'no-compatible-lane',
        countdownSeconds: promise?.at != null ? Math.max(0, Math.ceil((promise.at - this.now()) / 1000)) : null,
      };
    }
    if (['entering', 'washing', 'interrupted'].includes(order.state)) {
      const lane = this.lanes.get(order.lane);
      return {
        type: 'resume',
        lane: order.lane,
        laneOnline: lane?.online ?? false,
        resumable: Boolean(lane?.online),
        estimatedRemainingMs: this.remainingMs(order),
        basis: lane?.online ? 'lane-online' : 'lane-offline-awaiting-reconnect',
      };
    }
    if (order.state === 'exiting') return { type: 'awaiting-exit-evidence' };
    if (order.state === 'completed') return { type: 'done' };
    return { type: order.state };
  }

  suggestActions(order, lane) {
    const actions = [];
    if (lane && !this.releasable(lane)) {
      if (lane.unconfirmed.includes('exit-signal-lost')) actions.push({ action: 'site-action', type: 'verify-exit', lane: lane.id });
      if (!lane.online) actions.push({ action: 'restore-link', lane: lane.id });
    }
    if (order && ['entering', 'washing', 'interrupted'].includes(order.state)) {
      actions.push({ action: 'relocate', order: order.id });
      actions.push({ action: 'site-action', type: 'make-safe', order: order.id });
    }
    return actions;
  }

  // ---------- 视图 ----------
  orderView(id) {
    const order = this.requireOrder(id);
    return {
      ...order,
      remaining: this.remaining(order),
      promise: order.state === 'queued' ? this.refreshPromise(order) : order.promise,
    };
  }

  promiseView(id) {
    const order = this.requireOrder(id);
    const promise = this.refreshPromise(order);
    return {
      order: id,
      state: order.state,
      promise,
      countdownSeconds: promise?.at != null ? Math.max(0, Math.ceil((promise.at - this.now()) / 1000)) : null,
    };
  }

  snapshot() {
    return {
      at: this.now(),
      lanes: [...this.lanes.values()].map((lane) => ({
        id: lane.id,
        online: lane.online,
        releasable: this.releasable(lane),
        session: lane.session,
        unconfirmed: lane.unconfirmed,
      })),
      orders: [...this.orders.values()].map((order) => ({
        id: order.id,
        vehicle: order.vehicle,
        class: order.class,
        state: order.state,
        lane: order.lane,
        phasesDone: order.facts.phasesDone.map((d) => d.phase),
        promise: order.promise,
      })),
      stale: this.stale,
      alerts: this.alerts,
      opsLog: this.opsLog,
      seenFrames: this.seen.size,
    };
  }
}
