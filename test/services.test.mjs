import test from 'node:test';
import assert from 'node:assert/strict';
import { startAll } from '../src/entry.mjs';
import { postJson, getJson } from '../src/common/http.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot(opts = {}) {
  const stack = await startAll({
    orchestratorPort: 0, lanePort: 0, vehiclePort: 0,
    startAtMs: 25_000, phasePacingMs: 10, exitWatchMs: 150, tickMs: 25,
    ...opts,
  });
  const O = stack.urls.orchestrator;
  const V = stack.urls.vehicles;
  for (const [vehicle, klass] of [['car-8', 'compact'], ['van-2', 'van'], ['car-9', 'compact']]) {
    await postJson(`${V}/vehicles`, { vehicle, class: klass });
  }
  return { stack, O, L: stack.urls.lanes, V };
}

async function waitFor(fn, { timeout = 5000, interval = 15 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor 超时');
    await sleep(interval);
  }
}

const order = (O, id) => getJson(`${O}/orders/${id}`);
const laneView = async (O, id) => (await getJson(`${O}/lanes`)).find((l) => l.id === id);

test('间隙：车端回报洗车模式但导轨未锁定，订单不计为洗车，后单倒计时暂停', async () => {
  const { stack, O, V } = await boot();
  try {
    // west 先被另一单占住，slot-4 只能等 north
    const other = await postJson(`${O}/reservations`, { vehicle: 'car-9', class: 'compact', package: 'standard', window: [25_000, 400_000] });
    await postJson(`${O}/orders/${other.id}/arrive`);
    await postJson(`${O}/orders/${other.id}/admit`, { lane: 'west' });

    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: false });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });
    await sleep(120);

    const gap = await order(O, 'slot-3');
    assert.equal(gap.state, 'entering'); // 不是 washing
    assert.equal(gap.facts.phasesDone.length, 0);

    await postJson(`${O}/orders/slot-4/arrive`);
    const promise = await getJson(`${O}/orders/slot-4/promise`);
    assert.equal(promise.countdownSeconds, null); // 倒计时暂停
    assert.equal(promise.promise.basis, 'front-not-washing');

    await postJson(`${V}/vehicles/car-8/ops`, { op: 'position', onGuide: true });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'washing');
    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');
    assert.deepEqual((await order(O, 'slot-3')).facts.phasesDone.map((d) => d.phase), ['rinse', 'soap', 'finish']);
  } finally {
    await stack.close();
  }
});

test('退出三事实：无可靠退出证据时通道不可放行，现场核实后方可', async () => {
  const { stack, O, V } = await boot();
  try {
    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');

    await postJson(`${V}/vehicles/car-8/ops`, { op: 'exit-mode', order: 'slot-3' }); // 事实一：退出专用模式
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-out', silent: true });   // 事实三发生但信号丢失
    await waitFor(async () => (await laneView(O, 'north')).unconfirmed.includes('exit-signal-lost'));

    await postJson(`${O}/orders/slot-4/arrive`);
    const rejected = await postJson(`${O}/orders/slot-4/admit`, { lane: 'north' }).catch((e) => e);
    assert.equal(rejected.code, 'NO_RELEASABLE_LANE');
    assert.ok(rejected.details.problems.some((p) => p.code === 'lane-not-releasable'));

    const ticket = await postJson(`${O}/tickets`, { lane: 'north', issue: '出口无信号' });
    const brief = await getJson(`${O}/tickets/${ticket.id}`);
    assert.deepEqual(brief.requiredOnSiteConfirmations.map((c) => c.condition), ['exit-signal-lost']);

    await postJson(`${O}/site-actions`, { type: 'verify-exit', lane: 'north' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'completed');
    assert.equal((await laneView(O, 'north')).releasable, true);

    await postJson(`${O}/orders/slot-4/admit`, { lane: 'north' });
    assert.equal((await order(O, 'slot-4')).state, 'admitted');
  } finally {
    await stack.close();
  }
});

test('通道离线：已发生的阶段动作在回连后按观察时刻还原', async () => {
  const { stack, O, L, V } = await boot({ phasePacingMs: 40 });
  try {
    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });
    await waitFor(async () => (await order(O, 'slot-3')).facts.phasesDone.length >= 1);

    await postJson(`${L}/lanes/north/link`, { up: false });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'interrupted');

    const session = (await order(O, 'slot-3')).session;
    await postJson(`${L}/lanes/north/local`, { type: 'run-phase', session, phase: 'soap' });
    await postJson(`${L}/lanes/north/local`, { type: 'run-phase', session, phase: 'finish' });
    // 离线期间编排侧还看不到
    assert.deepEqual((await order(O, 'slot-3')).facts.phasesDone.map((d) => d.phase), ['rinse']);

    await postJson(`${L}/lanes/north/link`, { up: true });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');
    const restored = await order(O, 'slot-3');
    assert.deepEqual(restored.facts.phasesDone.map((d) => d.phase), ['rinse', 'soap', 'finish']);
    // 还原的是观察时刻，不是送达时刻
    const controller = await getJson(`${L}/lanes/north/state`);
    assert.equal(controller.undelivered, 0);
  } finally {
    await stack.close();
  }
});

test('旧车回报与重传：不能影响后来占用同一通道的订单', async () => {
  const { stack, O, L, V } = await boot();
  try {
    // car-8 在 north 完成一整单
    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'exit-mode', order: 'slot-3' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-out' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'completed');
    const oldSession = (await order(O, 'slot-3')).session;

    // car-9 新单占用 north
    const next = await postJson(`${O}/reservations`, { vehicle: 'car-9', class: 'compact', package: 'standard', window: [25_000, 400_000] });
    await postJson(`${O}/orders/${next.id}/arrive`);
    await postJson(`${O}/orders/${next.id}/admit`, { lane: 'north' });

    // 旧车迟到回报（新 seq）→ stale；同一帧重传 → duplicate
    const car8 = await getJson(`${V}/vehicles/car-8`);
    const frame = { source: 'car-8', boot: car8.boot, seq: 500, kind: 'mode-report', observedAtMs: 30_000, payload: { entered: true, mode: 'wash', order: 'slot-3' } };
    assert.equal((await postJson(`${O}/ingest`, { frame })).status, 'stale');
    assert.equal((await postJson(`${O}/ingest`, { frame })).status, 'duplicate');

    // 旧场次指令被控制器拒绝
    const mismatch = await postJson(`${L}/lanes/north/commands`, { type: 'run-phase', session: oldSession, phase: 'rinse' }).catch((e) => e);
    assert.equal(mismatch.code, 'SESSION_MISMATCH');

    const untouched = await order(O, next.id);
    assert.equal(untouched.state, 'admitted');
    assert.equal(untouched.facts.modeEnteredAt, null);
    assert.equal(untouched.facts.phasesDone.length, 0);
  } finally {
    await stack.close();
  }
});

test('转位：校验续做能力、剩余相位、车型与后客入场承诺', async () => {
  const { stack, O, L, V } = await boot({ phasePacingMs: 200 });
  try {
    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });
    await waitFor(async () => (await order(O, 'slot-3')).facts.phasesDone.length >= 1);
    const session = (await order(O, 'slot-3')).session;
    await postJson(`${L}/lanes/north/commands`, { type: 'obstruct', session, phase: 'soap' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'interrupted');

    // east 缺 soap 相位
    const toEast = await postJson(`${O}/orders/slot-3/relocate`, { to: 'east' }).catch((e) => e);
    assert.equal(toEast.code, 'RELOCATION_REJECTED');
    assert.ok(toEast.details.violations.some((v) => v.code === 'phases-unsupported'));

    // van-2 新约一单（窗口从当前开始），拿到 west 的入场承诺（van 只能去 north/west，north 被占）
    const next = await postJson(`${O}/reservations`, { vehicle: 'van-2', class: 'van', package: 'express', window: [25_000, 400_000] });
    await postJson(`${O}/orders/${next.id}/arrive`);
    assert.equal((await getJson(`${O}/orders/${next.id}/promise`)).promise.lane, 'west');
    const conflict = await postJson(`${O}/orders/slot-3/relocate`, { to: 'west' }).catch((e) => e);
    assert.ok(conflict.details.violations.some((v) => v.code === 'entry-promise-conflict'));

    await postJson(`${O}/orders/slot-3/relocate`, { to: 'west', renegotiate: true });
    const moved = await order(O, 'slot-3');
    assert.equal(moved.lane, 'west');
    assert.deepEqual(moved.facts.phasesDone.map((d) => d.phase), ['rinse']); // 已履约工序随单走

    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'west', onGuide: true });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'exit-mode', order: 'slot-3' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-out' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'completed');
    assert.deepEqual((await order(O, 'slot-3')).facts.phasesDone.map((d) => `${d.phase}@${d.lane}`), ['rinse@north', 'soap@west', 'finish@west']);
  } finally {
    await stack.close();
  }
});

test('完结：缺工序或缺退出证据都不能完结，证据齐全自动完结', async () => {
  const { stack, O, V } = await boot();
  try {
    await postJson(`${O}/orders/slot-3/arrive`);
    await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-in', lane: 'north', onGuide: true });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'enter-mode', order: 'slot-3' });

    const early = await postJson(`${O}/orders/slot-3/complete`).catch((e) => e);
    assert.equal(early.code, 'COMPLETION_GAPS');
    assert.ok(early.details.gaps.some((g) => g.code === 'phases-remaining'));

    await waitFor(async () => (await order(O, 'slot-3')).state === 'exiting');
    const noExit = await postJson(`${O}/orders/slot-3/complete`).catch((e) => e);
    assert.ok(noExit.details.gaps.some((g) => g.code === 'exit-evidence-missing'));

    await postJson(`${V}/vehicles/car-8/ops`, { op: 'exit-mode', order: 'slot-3' });
    await postJson(`${V}/vehicles/car-8/ops`, { op: 'drive-out' });
    await waitFor(async () => (await order(O, 'slot-3')).state === 'completed');
    const again = await postJson(`${O}/orders/slot-3/complete`);
    assert.equal(again.state, 'completed');
  } finally {
    await stack.close();
  }
});

test('改约：只能在仍可兑现的窗口内移动', async () => {
  const { stack, O } = await boot();
  try {
    const now = (await getJson(`${O}/state`)).at;
    const tooSmall = await postJson(`${O}/reservations/slot-4/reschedule`, { window: [now, now + 5_000] }).catch((e) => e);
    assert.equal(tooSmall.code, 'WINDOW_CANNOT_FULFILL');

    const moved = await postJson(`${O}/reservations/slot-4/reschedule`, { window: [now + 60_000, now + 180_000] });
    assert.deepEqual(moved.window, [now + 60_000, now + 180_000]);

    const badPackage = await postJson(`${O}/reservations`, { vehicle: 'car-9', class: 'compact', package: 'deluxe' }).catch((e) => e);
    assert.equal(badPackage.code, 'PACKAGE_UNKNOWN');

    const noLane = await postJson(`${O}/reservations`, { vehicle: 'car-9', class: 'truck', package: 'express' }).catch((e) => e);
    assert.equal(noLane.code, 'NO_COMPATIBLE_LANE');
  } finally {
    await stack.close();
  }
});

test('不兼容通道拒绝放行，并给出原因', async () => {
  const { stack, O } = await boot();
  try {
    await postJson(`${O}/orders/slot-4/arrive`); // van-2 / van / [rinse,finish]
    const rejected = await postJson(`${O}/orders/slot-4/admit`, { lane: 'east' }).catch((e) => e);
    assert.equal(rejected.code, 'NO_RELEASABLE_LANE');
    assert.ok(rejected.details.problems.some((p) => p.code === 'vehicle-unsupported' && p.lane === 'east'));

    await postJson(`${O}/orders/slot-4/admit`, { lane: 'west' }); // west 支持 van
    assert.equal((await order(O, 'slot-4')).lane, 'west');
  } finally {
    await stack.close();
  }
});
