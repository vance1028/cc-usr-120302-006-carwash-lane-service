import assert from 'node:assert/strict';
import { startAll } from '../src/entry.mjs';
import { postJson, getJson } from '../src/common/http.mjs';

// 现场演示：把需求里的关键事实规则完整跑一遍。
// 场景时钟从 25000ms 开始（落在 slot-3 的预约窗口 [21000,100000] 内）。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => console.log(`\n=== ${text} ===`);
const show = (label, value) => console.log(`${label}:`, JSON.stringify(value));

async function waitFor(fn, { timeout = 6000, interval = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor 超时');
    await sleep(interval);
  }
}

const stack = await startAll({
  orchestratorPort: 0, lanePort: 0, vehiclePort: 0,
  startAtMs: 25_000, phasePacingMs: 120, exitWatchMs: 500, tickMs: 50,
});
const O = stack.urls.orchestrator;
const L = stack.urls.lanes;
const V = stack.urls.vehicles;

try {
  for (const [vehicle, klass] of [['car-8', 'compact'], ['van-2', 'van'], ['car-9', 'compact'], ['car-10', 'compact']]) {
    await postJson(`${V}/vehicles`, { vehicle, class: klass });
  }

  // ---------------------------------------------------------------------
  say('场景一：排队后前车停在通道里 —— 车端已回报洗车模式，导轨未锁定');
  await postJson(`${O}/orders/slot-3/arrive`);
  await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
  await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: false }); // 停在通道里，没上导轨
  await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });            // 车端回报已进入洗车模式
  await sleep(150);

  const gap = await getJson(`${O}/orders/slot-3`);
  show('slot-3 状态（车端已回报、导轨未锁定）', { state: gap.state, modeEnteredAt: gap.facts.modeEnteredAt, guideLockedAt: gap.facts.guideLockedAt, phasesDone: gap.facts.phasesDone });
  assert.equal(gap.state, 'entering');            // 不计为正在洗车
  assert.equal(gap.facts.phasesDone.length, 0);   // 未消耗任何工序

  // 另一单把 west 占住，让 slot-4 只能等 north
  const slot5 = await postJson(`${O}/reservations`, { vehicle: 'car-9', class: 'compact', package: 'standard', window: [25_000, 400_000] });
  await postJson(`${O}/orders/${slot5.id}/arrive`);
  await postJson(`${O}/orders/${slot5.id}/admit`, { lane: 'west' });

  await postJson(`${O}/orders/slot-4/arrive`);
  const promise4 = await getJson(`${O}/orders/slot-4/promise`);
  show('slot-4 入场承诺（前单未确认在洗）', promise4);
  assert.equal(promise4.countdownSeconds, null);  // 倒计时暂停，不空转
  assert.equal(promise4.promise.basis, 'front-not-washing');

  const ticket1 = await postJson(`${O}/tickets`, { order: 'slot-3', issue: '客服远程核查：前车是否已消耗服务' });
  const brief1 = await getJson(`${O}/tickets/${ticket1.id}`);
  show('工单一瞥（已履约工序）', { state: brief1.order.state, phasesDone: brief1.order.phasesDone, occupancy: brief1.lane.session });
  assert.equal(brief1.order.phasesDone.length, 0); // 客服看到的是 0 道工序，而不是“整套已消耗”

  // ---------------------------------------------------------------------
  say('场景二：导轨锁定才真正开洗；退出三事实分离，无证据不放行');
  await postJson(`${V}/vehicles/car-8/ops`, { op: 'position', onGuide: true }); // 挪上导轨
  await waitFor(async () => (await getJson(`${O}/orders/slot-3`)).state === 'washing');
  await waitFor(async () => (await getJson(`${O}/orders/slot-3`)).state === 'exiting');
  show('slot-3 工序', (await getJson(`${O}/orders/slot-3`)).facts.phasesDone);

  await postJson(`${V}/vehicles/car-8/ops`, { op: 'exit-mode', order: 'slot-3' }); // 退出专用模式（事实一）
  await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-out', silent: true });   // 实际离开但退出信号丢失（事实二缺失）
  await waitFor(async () => (await getJson(`${O}/lanes`)).find((l) => l.id === 'north').unconfirmed.includes('exit-signal-lost'));
  show('north 未确认物理状态', (await getJson(`${O}/lanes`)).find((l) => l.id === 'north').unconfirmed);

  const blocked = await postJson(`${O}/orders/slot-4/admit`, { lane: 'north' }).catch((e) => e);
  show('无退出证据时放行 north', { error: blocked.code, problems: blocked.details?.problems?.map((p) => p.code) });
  assert.equal(blocked.code, 'NO_RELEASABLE_LANE'); // 已被算作空闲也不放行

  const ticket2 = await postJson(`${O}/tickets`, { lane: 'north', issue: '出口传感器未上报，下一辆能否进' });
  const brief2 = await getJson(`${O}/tickets/${ticket2.id}`);
  show('工单：需要现场确认的条件', brief2.requiredOnSiteConfirmations);
  assert.deepEqual(brief2.requiredOnSiteConfirmations.map((c) => c.condition), ['exit-signal-lost']);

  await postJson(`${O}/site-actions`, { type: 'verify-exit', lane: 'north', note: '现场目检通道已空', operator: '班长01' });
  await waitFor(async () => (await getJson(`${O}/orders/slot-3`)).state === 'completed');
  show('现场核实后 slot-3', { state: (await getJson(`${O}/orders/slot-3`)).state, gateOutVia: (await getJson(`${O}/orders/slot-3`)).facts.gateOutVia });

  // ---------------------------------------------------------------------
  say('场景三：通道离线，已发生的阶段动作回连后还原');
  await postJson(`${O}/orders/slot-4/admit`, { lane: 'north' });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'enter-mode', order: 'slot-4' });
  await waitFor(async () => (await getJson(`${O}/orders/slot-4`)).facts.phasesDone.length >= 1);

  await postJson(`${L}/lanes/north/link`, { up: false }); // 链路离线
  await waitFor(async () => (await getJson(`${O}/orders/slot-4`)).state === 'interrupted');
  const session4 = (await getJson(`${O}/orders/slot-4`)).session;
  // 离线期间，现场本地完成了剩余相位（编排侧暂时看不到）
  await postJson(`${L}/lanes/north/local`, { type: 'run-phase', session: session4, phase: 'finish' });
  const duringOffline = await getJson(`${O}/orders/slot-4`);
  show('离线期间编排侧已履约工序（尚未还原）', duringOffline.facts.phasesDone.map((d) => d.phase));
  assert.deepEqual(duringOffline.facts.phasesDone.map((d) => d.phase), ['rinse']);

  await postJson(`${L}/lanes/north/link`, { up: true }); // 回连 → 控制器按原帧重传
  await waitFor(async () => (await getJson(`${O}/orders/slot-4`)).state === 'exiting');
  const restored = await getJson(`${O}/orders/slot-4`);
  show('回连后还原的工序', restored.facts.phasesDone);
  assert.deepEqual(restored.facts.phasesDone.map((d) => d.phase), ['rinse', 'finish']);

  await postJson(`${V}/vehicles/van-2/ops`, { op: 'exit-mode', order: 'slot-4' });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'drive-out' }); // 正常驶离（传感器上报）
  await waitFor(async () => (await getJson(`${O}/orders/slot-4`)).state === 'completed');

  // ---------------------------------------------------------------------
  say('场景四：旧车的回报不能启动后来占用同一通道的订单');
  await postJson(`${V}/vehicles/car-9/ops`, { op: 'drive-in', lane: 'west', onGuide: true });
  await postJson(`${V}/vehicles/car-9/ops`, { op: 'enter-mode', order: slot5.id });
  await waitFor(async () => (await getJson(`${O}/orders/${slot5.id}`)).state === 'exiting');
  await postJson(`${V}/vehicles/car-9/ops`, { op: 'exit-mode', order: slot5.id });
  await postJson(`${V}/vehicles/car-9/ops`, { op: 'drive-out' });
  await waitFor(async () => (await getJson(`${O}/orders/${slot5.id}`)).state === 'completed');
  const slot5Session = (await getJson(`${O}/orders/${slot5.id}`)).session;

  const slot6 = await postJson(`${O}/reservations`, { vehicle: 'car-10', class: 'compact', package: 'standard', window: [25_000, 400_000] });
  await postJson(`${O}/orders/${slot6.id}/arrive`);
  await postJson(`${O}/orders/${slot6.id}/admit`, { lane: 'west' });

  const car9 = await getJson(`${V}/vehicles/car-9`);
  const staleFrame = {
    source: 'car-9', boot: car9.boot, seq: 900, kind: 'mode-report',
    observedAtMs: (await getJson(`${O}/state`)).at,
    payload: { entered: true, mode: 'wash', order: slot5.id },
  };
  const staleResult = await postJson(`${O}/ingest`, { frame: staleFrame });
  const dupResult = await postJson(`${O}/ingest`, { frame: staleFrame });
  show('旧车迟到回报', staleResult);
  show('同一帧重传', dupResult);
  assert.equal(staleResult.status, 'stale');
  assert.equal(dupResult.status, 'duplicate');

  const mismatch = await postJson(`${L}/lanes/west/commands`, { type: 'run-phase', session: slot5Session, phase: 'rinse' }).catch((e) => e);
  show('旧场次指令', { error: mismatch.code });
  assert.equal(mismatch.code, 'SESSION_MISMATCH');

  const untouched = await getJson(`${O}/orders/${slot6.id}`);
  assert.equal(untouched.state, 'admitted');           // 新订单不受旧车回报影响
  assert.equal(untouched.facts.modeEnteredAt, null);

  // ---------------------------------------------------------------------
  say('场景五：场站转位 —— 续做能力、剩余套餐、后客入场承诺');
  await postJson(`${V}/vehicles/car-10/ops`, { op: 'drive-in', lane: 'west', onGuide: true });
  await postJson(`${V}/vehicles/car-10/ops`, { op: 'enter-mode', order: slot6.id });
  await waitFor(async () => (await getJson(`${O}/orders/${slot6.id}`)).facts.phasesDone.length >= 1);
  const session6 = (await getJson(`${O}/orders/${slot6.id}`)).session;
  await postJson(`${L}/lanes/west/commands`, { type: 'obstruct', session: session6, phase: 'soap' }); // 设备故障
  await waitFor(async () => (await getJson(`${O}/orders/${slot6.id}`)).state === 'interrupted');

  const toEast = await postJson(`${O}/orders/${slot6.id}/relocate`, { to: 'east' }).catch((e) => e);
  show('转位 east（缺 soap 相位）', toEast.details?.violations?.map((v) => v.code));
  assert.equal(toEast.code, 'RELOCATION_REJECTED');
  assert.ok(toEast.details.violations.some((v) => v.code === 'phases-unsupported'));

  // van-2 再约一单，拿到 north 的入场承诺
  const slot7 = await postJson(`${O}/reservations`, { vehicle: 'van-2', class: 'van', package: 'express', window: [25_000, 400_000] });
  await postJson(`${O}/orders/${slot7.id}/arrive`);
  const promise7 = await getJson(`${O}/orders/${slot7.id}/promise`);
  show('slot-7 已收到的入场承诺', promise7.promise);
  assert.equal(promise7.promise.lane, 'north');

  const conflict = await postJson(`${O}/orders/${slot6.id}/relocate`, { to: 'north' }).catch((e) => e);
  show('转位 north（与后客承诺冲突）', conflict.details?.violations?.map((v) => v.code));
  assert.ok(conflict.details.violations.some((v) => v.code === 'entry-promise-conflict'));

  await postJson(`${O}/orders/${slot6.id}/relocate`, { to: 'north', renegotiate: true });
  const moved = await getJson(`${O}/orders/${slot6.id}`);
  show('转位后 slot-6', { state: moved.state, lane: moved.lane, phasesDone: moved.facts.phasesDone });
  assert.equal(moved.lane, 'north');
  assert.deepEqual(moved.facts.phasesDone.map((d) => d.phase), ['rinse']); // 已履约工序随单走

  await postJson(`${V}/vehicles/car-10/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
  await waitFor(async () => (await getJson(`${O}/orders/${slot6.id}`)).state === 'exiting');

  const earlyComplete = await postJson(`${O}/orders/${slot6.id}/complete`).catch((e) => e);
  show('无退出证据时完结订单', { error: earlyComplete.code, gaps: earlyComplete.details?.gaps?.map((g) => g.code) });
  assert.equal(earlyComplete.code, 'COMPLETION_GAPS'); // 不能靠人工标记完成来恢复队列

  await postJson(`${V}/vehicles/car-10/ops`, { op: 'exit-mode', order: slot6.id });
  await postJson(`${V}/vehicles/car-10/ops`, { op: 'drive-out' });
  await waitFor(async () => (await getJson(`${O}/orders/${slot6.id}`)).state === 'completed');
  const done6 = await getJson(`${O}/orders/${slot6.id}`);
  show('slot-6 跨通道履约记录', done6.facts.phasesDone);
  assert.deepEqual(done6.facts.phasesDone.map((d) => `${d.phase}@${d.lane}`), ['rinse@west', 'soap@north', 'finish@north']);

  // ---------------------------------------------------------------------
  say('场景六：改约只能在仍可兑现的窗口内移动');
  const nowMs = (await getJson(`${O}/state`)).at;
  const tooSmall = await postJson(`${O}/reservations/${slot7.id}/reschedule`, { window: [nowMs, nowMs + 10_000] }).catch((e) => e);
  show('过小的窗口', { error: tooSmall.code });
  assert.equal(tooSmall.code, 'WINDOW_CANNOT_FULFILL');
  await postJson(`${O}/reservations/${slot7.id}/reschedule`, { window: [nowMs, nowMs + 120_000] });
  show('改约成功', (await getJson(`${O}/orders/${slot7.id}`)).window);

  await postJson(`${O}/orders/${slot7.id}/admit`, { lane: 'north' });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'enter-mode', order: slot7.id });
  await waitFor(async () => (await getJson(`${O}/orders/${slot7.id}`)).state === 'exiting');
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'exit-mode', order: slot7.id });
  await postJson(`${V}/vehicles/van-2/ops`, { op: 'drive-out' });
  await waitFor(async () => (await getJson(`${O}/orders/${slot7.id}`)).state === 'completed');

  // ---------------------------------------------------------------------
  say('场景七：客服故障单总览');
  const ticket3 = await postJson(`${O}/tickets`, { order: slot6.id, issue: '顾客投诉中途换通道，要求说明' });
  const brief3 = await getJson(`${O}/tickets/${ticket3.id}`);
  show('真实占位', brief3.lane.session);
  show('已履约工序', brief3.order.phasesDone);
  show('顾客指引', brief3.customer);
  show('现场处置登记', (await getJson(`${O}/state`)).opsLog);

  const final = await getJson(`${O}/state`);
  show('全部订单', final.orders.map((o) => `${o.id}:${o.state}`));
  assert.ok(final.orders.every((o) => o.state === 'completed' || o.state === 'queued' || o.state === 'booked'));
  console.log('\n场景演示完成：全部断言通过。');
} finally {
  await stack.close();
}
