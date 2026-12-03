import assert from 'node:assert/strict';
import { startAll } from '../src/entry.mjs';
import { postJson, getJson } from '../src/common/http.mjs';
import { readCapture } from '../tools/read-capture.mjs';

// 把 fixtures/capture.ndjson 逐条喂给编排服务（观察模式 autoDrive:false），
// 验证：间隙不计洗车、迟到帧按观察时刻还原、重传去重、退出未证实不放行。

const say = (text) => console.log(`\n=== ${text} ===`);

const stack = await startAll({
  orchestratorPort: 0, lanePort: 0, vehiclePort: 0,
  startAtMs: 26_000, autoDrive: false, exitWatchMs: 60_000,
});
const O = stack.urls.orchestrator;

try {
  // 采集开始时 slot-3 已获准进入 north（窗口 [21000,100000]，当前 26000）
  await postJson(`${O}/orders/slot-3/arrive`);
  await postJson(`${O}/orders/slot-3/admit`, { lane: 'north' });

  say('逐条回放 fixtures/capture.ndjson');
  const capture = readCapture(new URL('../fixtures/capture.ndjson', import.meta.url));
  const results = [];
  for (const envelope of capture) {
    const result = await postJson(`${O}/ingest`, envelope);
    results.push(result);
    console.log(`${envelope.deliveryId.padEnd(10)} ${envelope.frame.kind.padEnd(12)} observed=${envelope.frame.observedAtMs} → ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
  }

  say('回放结果核对');
  const slot3 = await getJson(`${O}/orders/slot-3`);
  const slot4 = await getJson(`${O}/orders/slot-4`);
  const lanes = await getJson(`${O}/lanes`);
  const north = lanes.find((l) => l.id === 'north');

  // 1) 间隙没有被记成洗车：车端 28000 回报模式，导轨 40000 才锁定
  assert.equal(slot3.facts.modeEnteredAt, 28_000);
  assert.equal(slot3.facts.guideLockedAt, 40_000);
  assert.ok(slot3.history.find((h) => h.event === 'washing').at !== slot3.facts.modeEnteredAt);
  console.log('间隙事实: modeEnteredAt=28000, guideLockedAt=40000 —— 洗车从导轨锁定起算');

  // 2) 迟到帧按观察时刻还原：rinse 在 62000 完成，95000 才送达
  assert.deepEqual(slot3.facts.phasesDone, [{ phase: 'rinse', at: 62_000, lane: 'north' }]);
  console.log('迟到还原: phasesDone =', JSON.stringify(slot3.facts.phasesDone));

  // 3)  obstruction 使订单中断，soap 未完成
  assert.equal(slot3.state, 'interrupted');
  assert.deepEqual(slot3.facts.obstructions.map((o) => o.phase), ['soap']);

  // 4) 重传去重
  assert.equal(results.at(-1).status, 'duplicate');
  console.log('重传去重: retry-d01 → duplicate');

  // 5) 没有出口事实：north 占用未结束，slot-4 只能去 west
  assert.equal(north.releasable, false);
  assert.equal(north.session.order, 'slot-3');
  assert.equal(slot4.state, 'queued');
  const promise4 = await getJson(`${O}/orders/slot-4/promise`);
  console.log('slot-4 承诺:', JSON.stringify(promise4.promise));
  assert.equal(promise4.promise.lane, 'west'); // north 被占，west 可兑现

  const ticket = await postJson(`${O}/tickets`, { order: 'slot-3', issue: '回放采集后客服核查' });
  const brief = await getJson(`${O}/tickets/${ticket.id}`);
  console.log('工单真实占位:', JSON.stringify(brief.lane.session));
  console.log('工单已履约工序:', JSON.stringify(brief.order.phasesDone));
  console.log('顾客指引:', JSON.stringify(brief.customer));
  assert.equal(brief.lane.session.order, 'slot-3');

  console.log('\n回放完成：全部断言通过。');
} finally {
  await stack.close();
}
