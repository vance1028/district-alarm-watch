// 领域层契约：时间解释、复位范围、归并证据、出勤保留、缺口检查。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DrillStore, DrillError, mergeSegments, stationForArea } from '../src/store.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const params = fixture.parameters;

function seededStore() {
  let now = 0;
  const store = new DrillStore(params, { now: () => now });
  const setNow = (value) => { now = value; };
  const point = store.ingest({
    device: 'point', boot: 2, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4 },
  });
  const summary = store.ingest({
    device: 'zone', boot: 3, index: 1, kind: 'summary',
    body: { panel: 'b', zone: 'bridge', generation: 5, count: 1, span: [1, 7] },
  });
  const mapping = store.ingest({
    device: 'map', boot: 4, index: 1, kind: 'mapping',
    body: { zone: 'bridge', areas: ['east-bridge', 'west-bridge'], effective: 2 },
  });
  const reset = store.ingest({
    device: 'zone', boot: 3, index: 2, kind: 'reset',
    body: { panel: 'b', zone: 'bridge', generation: 5, count: 0 },
  });
  return { store, setNow, point, summary, mapping, reset };
}

test('时间按各自设备时钟区间解释，不按网关到达顺序定先后', () => {
  const { store, point, summary } = seededStore();
  assert.deepEqual(point.time, { lo: 3, hi: 5 });
  assert.deepEqual(summary.time, { lo: -2, hi: 10 });
  // 到达时刻 summary(6) 晚于 point(4)，但区间重叠，不能断言先后。
  assert.ok(store.relation(point.id, summary.id).overlap);
});

test('复位只约束同盘同区同代次累计，不证明点位恢复', () => {
  const { store, point, summary, reset } = seededStore();
  const explained = store.explain(summary.id);
  assert.equal(explained.resetEffect.applies, true);
  assert.equal(explained.state, 'cleared');
  assert.notEqual(store.nodeById.get(point.id).state, 'fall');
  assert.match(store.explain(reset.id).reasons.join(''), /不证明点位/);
});

test('跨盘或跨代次的复位不影响别的累计', () => {
  const { store, summary } = seededStore();
  const foreign = store.ingest({
    device: 'zone', boot: 3, index: 3, kind: 'reset',
    body: { panel: 'c', zone: 'bridge', generation: 5, count: 0 },
  });
  assert.equal(store.nodeById.get(summary.id).state, 'cleared'); // 只被同盘复位清掉一次
  assert.equal(store.explain(summary.id).resetEffect.applies, true);
  assert.equal(store.nodeById.get(foreign.id).panel, 'c');
  const crossGen = store.ingest({
    device: 'zone', boot: 3, index: 4, kind: 'reset',
    body: { panel: 'b', zone: 'bridge', generation: 6, count: 0 },
  });
  assert.equal(crossGen.generation, 6);
  assert.equal(store.nodeById.get(summary.id).resets.length, 1);
});

test('晚到的映射按 effective 适用时段回填，但不跨越网关代次', () => {
  let now = 0;
  const store = new DrillStore(params, { now: () => now });
  const summary = store.ingest({
    device: 'zone', boot: 3, index: 1, kind: 'summary',
    body: { panel: 'b', zone: 'bridge', generation: 5, count: 1, span: [1, 7] },
  });
  assert.equal(summary.areas, null);
  store.ingest({
    device: 'map', boot: 4, index: 1, kind: 'mapping',
    body: { zone: 'bridge', areas: ['east-bridge', 'west-bridge'], effective: 2 },
  });
  assert.deepEqual(summary.areas, ['east-bridge', 'west-bridge']);
  assert.equal(summary.mapping.partial, true);

  // 网关重启到 boot 5 后，boot 4 的映射不再跨代次解释新累计。
  store.deviceBoots.set('map', 5);
  const afterReboot = store.ingest({
    device: 'zone', boot: 3, index: 2, kind: 'summary',
    body: { panel: 'b', zone: 'bridge', generation: 5, count: 1, span: [8, 12] },
  });
  assert.equal(afterReboot.areas, null);
  assert.equal(afterReboot.mapping.applicable, false);

  // 新代次的映射到达后才重新细化；早于 effective 的前半段在本代内没有映射，
  // 不能拿旧代次映射补，故只保留新版覆盖的区域。
  store.ingest({
    device: 'map', boot: 5, index: 1, kind: 'mapping',
    body: { zone: 'bridge', areas: ['west-bridge'], effective: 8 },
  });
  assert.deepEqual(afterReboot.areas, ['west-bridge']);
  assert.equal(afterReboot.mapping.gatewayBoot, 5);
  assert.equal(afterReboot.mapping.partial, true);
});

test('同探头序列才归并；不同序列即使同名同键也分开', () => {
  const { store } = seededStore();
  const first = store.ingest({
    device: 'probe-east', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'E-08' },
  });
  const same = store.ingest({
    device: 'probe-mid', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'E-08' },
  });
  const other = store.ingest({
    device: 'probe-west', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'W-99' },
  });
  assert.equal(store.relation(first.id, same.id).verdict, 'mergeable');
  assert.equal(store.relation(first.id, other.id).verdict, 'unrelated');
});

test('分区累计与点位只有可能解释时保留双解释', () => {
  const { store, point, summary } = seededStore();
  const relation = store.relation(point.id, summary.id);
  assert.equal(relation.verdict, 'possible');
  assert.ok(relation.reasons.some((reason) => reason.includes('不点名')));
  const first = store.openCase({ evidence: [point.id] });
  const second = store.openCase({ evidence: [summary.id] });
  const decision = store.askDuplicate({ cases: [first.id, second.id] });
  assert.equal(decision.pairs[0].verdict, 'possible');
});

test('mergeCases 拒绝没有证据支持的归并', () => {
  const { store, point, summary } = seededStore();
  const a = store.openCase({ evidence: [point.id], segments: [{ area: 'east-bridge', status: 'confirmed' }] });
  const b = store.openCase({ evidence: [summary.id], segments: [{ area: 'west-bridge', status: 'possible' }] });
  assert.throws(() => store.mergeCases([a.id, b.id]), DrillError);
});

test('合并后已发生的出勤挂回各自原始现场与起因', () => {
  const { store } = seededStore();
  const east = store.ingest({
    device: 'p-east', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'C-42' },
  });
  const west = store.ingest({
    device: 'p-west', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'fall', ts: 5, probe: 'C-42' },
  });
  const left = store.openCase({ evidence: [east.id], segments: [{ area: 'east-bridge', status: 'confirmed' }], cause: '东段起因' });
  const right = store.openCase({ evidence: [west.id], segments: [{ area: 'west-bridge', status: 'possible' }], cause: '西段起因' });
  store.recordAction({ caseId: left.id, station: 'east', action: 'arrived', area: 'east-bridge', note: '东段到岗' });
  store.recordAction({ caseId: right.id, station: 'west', action: 'arrived', area: 'west-bridge', note: '西段到岗' });
  const merged = store.mergeCases([left.id, right.id], { reason: '同一探头序列' });
  const view = store.familyView(merged.id);
  assert.equal(view.attendance.length, 2);
  assert.ok(view.attendance.every((item) => item.preservedFrom));
  assert.equal(view.attendance.find((item) => item.area === 'west-bridge').cause, '西段起因');
});

test('发现只当一处实际分属两处时为缺口发起现场检查', () => {
  const { store, point, summary } = seededStore();
  const origin = store.openCase({ evidence: [point.id, summary.id] });
  const result = store.splitCase(origin.id, {
    targets: [
      { area: 'east-bridge', status: 'confirmed', evidence: [point.id] },
      { area: 'west-bridge', status: 'possible', evidence: [] },
    ],
  });
  assert.equal(result.children.length, 2);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].station, 'west');
  assert.equal(result.missing[0].kind, 'missing-check');
});

test('同一派单请求下两套方案各有自己的责任重点', () => {
  const { store } = seededStore();
  const origin = store.openCase({
    evidence: store.nodes.filter((node) => ['point', 'summary'].includes(node.kind)).map((node) => node.id),
  });
  const decision = store.askDuplicate({ cases: [origin.id], requestId: 'r-1' });
  const { plans } = store.buildPlans(decision.id);
  const shared = plans.find((plan) => plan.strategy === 'shared-first');
  const preserve = plans.find((plan) => plan.strategy === 'preserve-confirmed');
  assert.ok(shared.tasks.some((task) => task.kind === 'shared-check'));
  assert.ok(shared.tasks.some((task) => task.station === 'west' && task.kind === 'continuation'));
  assert.ok(preserve.tasks.some((task) => task.station === 'west' && task.kind === 'verify-target'));
  assert.ok(preserve.tasks.some((task) => task.station === 'east' && task.kind === 'verify-target'));
  const dispatched = store.dispatch(preserve.id);
  assert.ok(dispatched.byStation.west.some((task) => task.kind === 'verify-target'));
  assert.ok(dispatched.byStation.east.some((task) => task.kind === 'verify-target'));
  assert.throws(() => store.dispatch(preserve.id), DrillError);
});

test('值守台只签认自己手里的通知，跨台签认被拒', () => {
  const { store, point } = seededStore();
  const record = store.openCase({ evidence: [point.id] });
  const { delivery } = store.issueDelivery({ caseId: record.id, station: 'east', area: 'east-bridge' });
  store.sign(delivery.id, { station: 'east', signature: 'east-ok' });
  assert.equal(delivery.signed.by, 'east');
  assert.throws(() => store.sign(delivery.id, { station: 'west' }), DrillError);
  assert.throws(() => store.sign(delivery.id, { station: 'east' }), /已经签认/);
});

test('收到中心通知与人员实际到场分开记账', () => {
  const { store, point } = seededStore();
  const record = store.openCase({ evidence: [point.id] });
  const notified = store.recordAction({ caseId: record.id, station: 'east', action: 'notified', area: 'east-bridge' });
  assert.equal(notified.action, 'notified');
  assert.equal(store.attendance.some((item) => item.action === 'arrived'), false);
  const arrived = store.recordAction({ caseId: record.id, station: 'east', action: 'arrived', area: 'east-bridge' });
  assert.equal(arrived.action, 'arrived');
});

test('终端日志 acknowledged 只记收到，不进人员出勤', () => {
  const { store } = seededStore();
  const receipt = store.ingestWatchLog({
    device: 'west', boot: 6, index: 1, kind: 'watch',
    body: { station: 'west', job: 'w-6', action: 'acknowledged', area: 'west-annex' },
  });
  assert.equal(receipt.means.includes('不等于人员到场'), true);
  assert.equal(store.attendance.length, 0);
  assert.equal(store.terminalReceipts.length, 1);
});

test('分段优先级：confirmed 不会被 possible 覆盖', () => {
  const merged = mergeSegments([
    { area: 'east-bridge', status: 'confirmed', basis: ['a'] },
    { area: 'east-bridge', status: 'possible', basis: ['b'] },
    { area: 'west-bridge', status: 'possible', basis: ['c'] },
  ]);
  assert.equal(merged.find((segment) => segment.area === 'east-bridge').status, 'confirmed');
  assert.equal(merged.find((segment) => segment.area === 'west-bridge').status, 'possible');
});

test('区域到值守台归属保持稳定', () => {
  assert.equal(stationForArea('east-bridge'), 'east');
  assert.equal(stationForArea('west-bridge'), 'west');
  assert.equal(stationForArea('west-annex'), 'west');
  assert.equal(stationForArea('east-annex'), 'east');
});
