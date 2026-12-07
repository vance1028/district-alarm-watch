// 端到端演练：真实合成台架端口 + 两处值守台，走完一笔核查。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runDrill } from '../src/run.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

function step(record, name) {
  return record.steps.find((item) => item.step === name);
}

test('共享优先：真实新建核查能读回原始事件、到岗与仍缺检查', async () => {
  const record = await runDrill({ fixture, strategy: 'shared' });
  assert.equal(record.errors.length, 0);

  const opened = step(record, 'case-opened-live');
  assert.ok(opened.caseId);
  assert.equal(opened.evidenceVisibleNow.length, 2);
  // 开案时只看到两行原始记录：东段可确认，西段仅可能（累计不点名）。
  assert.equal(opened.segmentsAtOpening.length, 2);
  assert.equal(opened.segmentsAtOpening.find((segment) => segment.area === 'east-bridge').status, 'confirmed');
  assert.equal(opened.segmentsAtOpening.find((segment) => segment.area === 'west-bridge').status, 'possible');

  const mapping = step(record, 'gateway-generation-and-window');
  assert.equal(mapping.mapping.applicable, true);
  assert.equal(mapping.summaryExplain.resetEffect.applies, false);

  const reset = step(record, 'reset-scope');
  assert.equal(reset.summary.resetEffect.applies, true);
  assert.equal(reset.pointStill.state, 'rise');

  assert.equal(step(record, 'terminal-log-not-arrival').arrivedRecorded, false);

  const dispatched = step(record, 'dispatched');
  assert.equal(dispatched.requestId, 'dispatch-request-1');
  assert.ok(dispatched.byStation.east.some((task) => task.kind === 'shared-check'));
  assert.ok(dispatched.byStation.west.some((task) => task.kind === 'continuation'));

  const signed = step(record, 'signed-locally');
  assert.ok(signed.signed.every((item) => item.signed?.by === item.station));
  assert.equal(typeof signed.crossStationSignRejected, 'string');

  const offline = step(record, 'offline-queued');
  assert.equal(offline.queuedWhileOffline, 3);
  assert.ok(offline.localRegister.every((item) => item.recordedOffline === true));
  const flushed = step(record, 'offline-flushed');
  assert.equal(flushed.pendingAfterReconnect, 0);
  assert.ok(flushed.attendance.some((item) => item.action === 'arrived'));

  const identity = step(record, 'shared-identity-change');
  assert.ok(identity.repartition.reason.includes('重新划分') || identity.repartition.reason.includes('共享'));

  const probe = step(record, 'same-key-different-probe');
  assert.equal(probe.relation.verdict, 'unrelated');

  const gap = step(record, 'missing-place-now-split');
  assert.equal(gap.children.length, 2);
  assert.ok(gap.missingChecks.some((task) => task.station === 'west'));

  const readback = record.readback;
  assert.equal(readback.caseId, opened.caseId);
  assert.equal(readback.originRawEvents.length, 2);
  assert.ok(readback.deliveries.every((delivery) => delivery.drill === true));
  assert.ok(readback.attendance.some((item) => item.action === 'arrived' && item.note.includes('断联')));
  assert.ok(readback.stillMissingFamily.some((task) => task.area === 'west-bridge'));
  assert.ok(readback.familyCases.some((item) => item.status === 'merged'));
});

test('保确认单：不确定部分分成两个待核目标，两处责任保持', async () => {
  const record = await runDrill({ fixture, strategy: 'preserve' });
  assert.equal(record.errors.length, 0);

  const dispatched = step(record, 'dispatched');
  assert.ok(dispatched.byStation.east.some((task) => task.kind === 'verify-target'));
  assert.ok(dispatched.byStation.west.some((task) => task.kind === 'verify-target'));
  assert.ok(!dispatched.byStation.east.some((task) => task.kind === 'shared-check'));

  const boundaries = step(record, 'two-responsibility-boundaries-kept');
  assert.equal(boundaries.retainedConfirmed[0].mode, 'retained');
  assert.equal(boundaries.pendingTargets.length, 2);
  assert.ok(boundaries.westIndependentAnomaly.id);

  const readback = record.readback;
  assert.ok(readback.attendance.some((item) => item.station === 'west' && item.action === 'arrived'));
  assert.ok(readback.attendance.some((item) => item.station === 'east' && item.action === 'arrived'));
  assert.ok(readback.deliveries.some((delivery) => delivery.kind === 'verify-target'));
  assert.ok(readback.originRawEvents.length >= 2);
});

test('两个策略都说清楚当时为何觉得可能是同一件事', async () => {
  const record = await runDrill({ fixture, strategy: 'shared' });
  const reconcile = step(record, 'reconcile-after-recovery');
  const possible = reconcile.pairs.filter((item) => item.verdict === 'possible');
  assert.ok(possible.length >= 1);
  assert.ok(possible.every((item) => item.summary.includes('两种可能')));
  assert.ok(reconcile.mergeDemo);
  assert.equal(reconcile.mergeDemo.verdict, 'mergeable');
  assert.ok(reconcile.mergeDemo.preservedAttendance
    .every((item) => item.originalCase && item.cause));
});
