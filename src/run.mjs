// 本机演练运行器：接合成盘、两处值守台，完整走一笔夜班核查。
//
// 两幕可选：
//   --strategy shared     先按范围派共享现场核查，身份改变时重新划分；
//   --strategy preserve   先保有效已确认单，把不确定部分分成两个待核目标。
// 之后都做：断联补登、恢复后重复识别、缺口现场、独立异常、读回。

import { readFile } from 'node:fs/promises';
import { createBench } from '../tools/fixture.mjs';
import { startController, sleep } from './controller.mjs';
import { DrillStore } from './store.mjs';
import { createCenter } from './center.mjs';
import { startStation } from './station.mjs';
import { parseArgs } from './scenario.mjs';

const fixturePath = new URL('../fixtures/session.json', import.meta.url);

async function waitFor(condition, { timeout = 2500, interval = 10 } = {}) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await condition()) return true;
    await sleep(interval);
  }
  return false;
}

function compactTask(task) {
  return {
    id: task.id,
    caseId: task.caseId,
    station: task.station,
    area: task.area,
    kind: task.kind,
    emphasis: task.emphasis,
    delivery: task.delivery?.id ?? task.deliveryId ?? null,
  };
}

function stationAssignments(result) {
  const out = {};
  for (const station of ['east', 'west']) {
    out[station] = (result.byStation[station] ?? []).map(compactTask);
  }
  return out;
}

export async function runDrill({ fixture, strategy = 'shared', keepRunning = false,
  output = null, stationFactory = null } = {}) {
  const bench = await createBench(fixture);
  const record = {
    bench: bench.addresses,
    strategy,
    steps: [],
    errors: [],
    notes: [],
  };
  const liveFixture = {
    ...fixture,
    devices: fixture.devices.map((device) => ({
      ...device,
      port: bench.addresses.devices[device.id]?.port ?? null,
    })),
  };
  let sceneTime = 0;
  const store = new DrillStore(fixture.parameters, { now: () => sceneTime });
  const center = await createCenter({ fixture: liveFixture, store, quiet: true });
  center.on('log', (entry) => {
    if (entry.kind === 'reject' || entry.kind === 'station-error') {
      record.errors.push({ code: entry.kind, text: entry.detail });
    }
  });
  const controller = await startController(bench.addresses.controller);
  // 领域层收到的每次值守动作都留痕，便于核对“发出”与“中心受理”的差别。
  store.on('attendance', (item) => {
    record.steps.push({ step: 'center-accepted-action', station: item.station,
      action: item.action, caseId: item.caseId, area: item.area, note: item.note });
  });

  const makeStation = stationFactory ?? ((options) => startStation({
    station: options.station,
    port: center.port,
    onEvent: (event) => center.emit('station-event', event),
  }));
  const east = await makeStation({ station: 'east', center });
  const west = await makeStation({ station: 'west', center });
  await east.connect();
  await west.connect();
  await waitFor(() => center.clients.get('east')?.online && center.clients.get('west')?.online);

  const advance = async (to) => {
    const before = store.nodes.length;
    sceneTime = to;
    await controller.advance(to);
    await waitFor(() => store.nodes.length > before, { timeout: 700 });
    await sleep(30);
    return to;
  };

  // ---- 第一幕：夜间两行记录先见，核查当时就开 ----
  await advance(10);
  const rise = store.nodes.find((node) => node.kind === 'point' && node.state === 'rise');
  const summary = store.nodes.find((node) => node.kind === 'summary' && node.zone === 'bridge');
  if (!rise || !summary) throw new Error('夜班两行记录没有到齐');

  // 用当前可见的原始事件新建核查；此刻还没看到 mapping、sample、reset。
  const origin = center.startCaseFromLive({
    evidence: [rise.id, summary.id],
    title: '夜班连廊两行记录',
    cause: '点位 A 盘 P4 起；B 盘 bridge 分区累计新增',
    meta: { origin: 'night-watch' },
    segments: [
      { area: 'east-bridge', status: 'confirmed', basis: [rise.id],
        note: '点表 P4 单区域，盘端证据可落到东段' },
      { area: 'west-bridge', status: 'possible', basis: [summary.id],
        note: '分区累计只证明可能在东西两段之一，累计数不点名具体点位' },
    ],
  });
  const openedView = center.caseView(origin.id);
  record.steps.push({
    step: 'case-opened-live',
    caseId: origin.id,
    openedAt: origin.openedAt,
    question: '两行记录 = 两份值守核查，还是一份核查带两个现场观测？',
    evidenceVisibleNow: openedView.evidence.map((item) => item.raw),
    segmentsAtOpening: openedView.segments,
  });

  const decision = store.askDuplicate({
    cases: [origin.id],
    requestId: 'dispatch-request-1',
    question: '从连廊两行记录出发：应开两份值守核查，还是一份核查带两个现场观测？',
    window: {
      from: fixture.parameters.shift.verifyWindow?.[0],
      to: fixture.parameters.shift.verifyWindow?.[1],
      requiredBy: fixture.parameters.shift.bridgeRequiredBy,
    },
  });

  // ---- 晚到网关带来的映射：按 effective 适用时段回填；当前代次不一致则不套用 ----
  await advance(13);
  const mapping = store.nodes.find((node) => node.kind === 'mapping' && node.zone === 'bridge');
  if (!mapping) throw new Error('mapping 没有到');
  const mappingBoot = store.deviceBoots.get('map') ?? mapping.boot;
  const mappingCurrent = mapping.boot === mappingBoot;
  if (!mappingCurrent) {
    record.errors.push({
      code: 'mapping-wrong-generation',
      text: `映射来件 boot ${mapping.boot} 与当前网关代次 ${mappingBoot} 不同，不能解释当前分区`,
    });
  }
  const summaryAfterMapping = store.explain(summary.id);
  const originAfterMapping = center.caseView(origin.id);
  record.steps.push({
    step: 'gateway-generation-and-window',
    mapping: {
      zone: mapping.zone, areas: mapping.areas, effective: mapping.effective,
      gatewayBoot: mapping.boot, currentGatewayBoot: mappingBoot, applicable: mappingCurrent,
    },
    clocks: fixture.parameters.clocks,
    pointInterval: rise.time,
    summaryInterval: summary.time,
    summaryExplain: summaryAfterMapping,
    segmentsAfterMapping: originAfterMapping.segments,
    mappingAppliedNow: summaryAfterMapping.reasons[0],
  });

  // 复位只约束该盘实际复位的累积；不证明点位恢复。
  await advance(15);
  const reset = store.nodes.find((node) => node.kind === 'reset');
  record.steps.push({
    step: 'reset-scope',
    reset: reset ? store.explain(reset.id) : null,
    summary: store.explain(summary.id),
    pointStill: { id: rise.id, state: store.nodeById.get(rise.id).state,
      text: '分区累计清零不改变点位 P4 的起落状态' },
  });

  // 值守端日志只证明 notified；人员到场需值守台或现场单独的 arrived。
  await advance(18);
  const watchLog = store.attendance.find((item) => item.source === 'terminal-log');
  record.steps.push({
    step: 'terminal-log-not-arrival',
    log: watchLog ? { station: watchLog.station, action: watchLog.action,
      caseId: watchLog.caseId, job: watchLog.job, area: watchLog.area } : null,
    arrivedRecorded: store.attendance.some((item) => item.action === 'arrived'),
    text: '终端日志的 notified/acknowledged 不等于人员实际到场',
  });

  // ---- 派单：同一请求下两套策略 ----
  await advance(22);
  const plans = store.buildPlans(decision.id);
  record.steps.push({
    step: 'dispatch-options',
    requestId: decision.requestId,
    options: plans.plans.map((plan) => ({
      id: plan.id,
      name: plan.name,
      strategy: plan.strategy,
      tasks: plan.tasks.map((task) => ({ station: task.station, area: task.area,
        kind: task.kind, emphasis: task.emphasis })),
      partition: plan.partition,
      notes: plan.notes,
    })),
  });

  const chosen = strategy === 'preserve'
    ? plans.plans.find((plan) => plan.strategy === 'preserve-confirmed')
    : plans.plans.find((plan) => plan.strategy === 'shared-first');
  const dispatch = store.dispatch(chosen.id);
  // 中心推送是异步的：等两处值守台都实际收到自己那份派单通知再签认。
  await waitFor(() => east.delivered.some((item) => item.station === 'east')
    && west.delivered.some((item) => item.station === 'west'), { timeout: 800 });
  await sleep(30);
  record.steps.push({
    step: 'dispatched',
    requestId: dispatch.requestId,
    plan: chosen.name,
    byStation: stationAssignments(dispatch),
    deliveries: {
      east: east.delivered.map((item) => ({ id: item.id, caseId: item.caseId, area: item.area, kind: item.kind })),
      west: west.delivered.map((item) => ({ id: item.id, caseId: item.caseId, area: item.area, kind: item.kind })),
    },
  });

  // ---- 两处值守台各自签认自己手里的通知 ----
  // 只签自己站的；东楼先签自己的接续单，西楼的现场单留作断联补登素材。
  const stationDelivery = (list, station) => list.find((item) => item.station === station) ?? null;
  const eastDelivery = stationDelivery(east.delivered, 'east');
  const westDelivery = stationDelivery(west.delivered, 'west');
  const signErrors = [];
  for (const [station, stationObj, delivery] of [['east', east, eastDelivery], ['west', west, westDelivery]]) {
    if (!delivery) { signErrors.push({ station, error: '本台没有收到通知' }); continue; }
    try {
      stationObj.sign(delivery.id);
    } catch (error) {
      signErrors.push({ station, error: error.message });
    }
  }
  await sleep(60);
  // 跨台签认必须被拒绝：西楼试图签东楼的通知。
  let crossSignError = null;
  const eastOnly = east.delivered.find((item) => item.station === 'east' && item.id !== eastDelivery?.id);
  if (eastOnly) {
    try {
      west.sign(eastOnly.id);
      crossSignError = '未拒绝';
    } catch (error) {
      crossSignError = error.message;
    }
  }
  await waitFor(() => eastDelivery && westDelivery
    && store.deliveries.get(eastDelivery.id)?.signed
    && store.deliveries.get(westDelivery.id)?.signed, { timeout: 800 });
  record.steps.push({
    step: 'signed-locally',
    signed: [eastDelivery, westDelivery].filter(Boolean).map((item) => ({
      station: item.station,
      id: item.id,
      signed: store.deliveries.get(item.id)?.signed ?? null,
    })),
    crossStationSignRejected: crossSignError,
    errors: signErrors,
  });

  // ---- 西楼值守台短时断联：仍登记已通知、到岗、区域、结论 ----
  // 以本台实际收到的派单通知为准（不自造中心通知）。
  west.disconnect();
  await sleep(20);
  if (westDelivery) {
    west.notified({ caseId: westDelivery.caseId, area: westDelivery.area, note: '断联中：已核对到中心通知' });
    west.arrived({ caseId: westDelivery.caseId, area: westDelivery.area, note: '断联中仍登记实际到岗' });
    west.observed({ caseId: westDelivery.caseId, area: westDelivery.area,
      note: '断联中现场结论：西段未见明火，身份仍可能在东或西' });
  }
  record.steps.push({
    step: 'offline-queued',
    station: 'west',
    queuedWhileOffline: west.pending.length,
    localRegisteredNow: west.local.filter((item) => item.kind === 'action').length,
    localRegister: west.local.filter((item) => item.kind === 'action').map((item) => ({
      action: item.action, area: item.area, note: item.note, recordedOffline: item.recordedOffline,
    })),
    arrivesEvenOffline: true,
  });
  await west.connect();
  await waitFor(() => west.pending.length === 0, { timeout: 1500 });
  await waitFor(() => store.attendance.some((item) => item.station === 'west' && item.action === 'arrived'), { timeout: 800 });
  record.steps.push({
    step: 'offline-flushed',
    pendingAfterReconnect: west.pending.length,
    attendance: store.attendance.filter((item) => item.station === 'west').map((item) => ({
      action: item.action, area: item.area, note: item.note, caseId: item.caseId,
    })),
  });

  // ---- 现场两个可能解释保留：东段盘端证据 + 分区累计可能在东或西 ----
  const statesBeforeBranch = store.analyzePair(origin.id, origin.id);
  record.notes.push({ at: sceneTime,
    text: '同一物理起落只有证据支持才归并；东段已确认，西段仅可能，保留双解释' });

  if (strategy === 'shared') {
    // 先做一次共享区域的演练核查。
    const sharedTask = dispatch.tasks.find((task) => task.kind === 'shared-check');
    if (sharedTask) {
      east.arrived({ caseId: sharedTask.caseId, area: sharedTask.area, note: '共享段范围核查到场' });
      east.observed({ caseId: sharedTask.caseId, area: sharedTask.area,
        note: '共享段无新明火；此单只覆盖共用段，不是任何一侧的完成单' });
    }
    // 身份改变：第二个探头到达，点表只说明它可能落在东西两段之一；
    // 已完成的共享单必须重新划分受理与未覆盖项，不能当作西段的完成单。
    const identity = store.ingest({
      device: 'injected-second-probe',
      boot: 1,
      index: 1,
      kind: 'point',
      body: { panel: 'a', gen: 2, key: 'P5', state: 'rise', ts: 16, probe: 'W-77' },
    });
    const repartition = store.repartition(chosen.id, {
      evidence: [identity.id],
      reason: '第二探头 P5 到达，共享核查不能再当任何一侧的完成单',
    });
    record.steps.push({
      step: 'shared-identity-change',
      sharedOrderEarly: true,
      evidence: { id: identity.id, key: identity.pointKey, areas: identity.areas, time: identity.time },
      repartition: {
        reason: repartition.reason,
        updated: repartition.result.map((item) => ({ taskId: item.taskId, area: item.area, evidence: item.evidence })),
      },
      partitionNow: JSON.parse(JSON.stringify(chosen.partition)),
      cost: '随后身份改变时要重新划分受理和未覆盖项',
    });
    // 接续：两侧各做自己的段。
    for (const task of dispatch.tasks.filter((item) => item.kind === 'continuation')) {
      const stationObj = task.station === 'east' ? east : west;
      // 西楼刚重连，先让队列补交完再追加后续动作，避免顺序错乱。
      await waitFor(() => stationObj.pending.length === 0, { timeout: 800 });
      stationObj.notified({ caseId: task.caseId, area: task.area, note: `${task.station} 接续受理` });
      stationObj.arrived({ caseId: task.caseId, area: task.area, note: `${task.station} 接续到场` });
      stationObj.observed({ caseId: task.caseId, area: task.area,
        note: task.station === 'west' ? '西段接续：未发现明火；身份与东段独立' : '东段接续：未发现明火' });
    }
    await sleep(60);
  } else {
    // 先保有效已确认单；不确定部分分成两个待核目标。
    const targets = dispatch.tasks.filter((task) => task.kind === 'verify-target');
    for (const task of targets) {
      const stationObj = task.station === 'east' ? east : west;
      // 西楼刚重连；等队列补交完再记后续，免得断联动作与接续动作混序。
      await waitFor(() => stationObj.pending.length === 0, { timeout: 800 });
      stationObj.notified({ caseId: task.caseId, area: task.area, note: `${task.station} 待核目标受理` });
      stationObj.arrived({ caseId: task.caseId, area: task.area, note: `${task.station} 待核目标到场` });
      stationObj.observed({ caseId: task.caseId, area: task.area,
        note: task.station === 'west'
          ? '西段第二来源核对：无明火；分段确认前保持西楼责任'
          : '东段第二来源核对：无明火；确认单继续有效' });
    }
    await sleep(120);
    // 西段另有一个非连廊的独立异常，保持并行办理。
    const westOther = store.openCase({
      evidence: [],
      title: '西楼独立异常：配电室烟感单点故障',
      segments: [{ area: 'west-annex', status: 'possible', basis: [], note: '与本连廊起落无关' }],
      meta: { anomaly: true, station: 'west', priority: 'high' },
    });
    record.steps.push({
      step: 'two-responsibility-boundaries-kept',
      retainedConfirmed: chosen.partition.accepted,
      pendingTargets: targets.map(compactTask),
      westIndependentAnomaly: { id: westOther.id, title: westOther.title },
      cost: '可能需要更晚的实际合并',
    });
  }

  // ---- 恢复后重新识别重复案件；已发生出勤留在各自现场和起因 ----
  const recovery = store.reconcile();

  // 恢复后的第二来源到达：两条恢复记录携带同一探头序列 C-42，
  // 分别补进此前两笔独立受理的现场案件，再识别它们是否为同一物理起落。
  let mergeDemo = null;
  const liveStationCases = dispatch.tasks
    .filter((task) => task.kind !== 'shared-check')
    .map((task) => task.caseId)
    .filter((id, index, all) => all.indexOf(id) === index);
  if (liveStationCases.length >= 2) {
    // 选择出勤记录真正落账的两笔，保证合并前后的出勤可比对。
    liveStationCases.sort((a, b) => store.attendanceFor(b).length - store.attendanceFor(a).length);
    const [leftId, rightId] = liveStationCases;
    const recoveryA = store.ingest({
      device: 'recovery-a', boot: 1, index: 1, kind: 'point',
      body: { panel: 'a', gen: 2, key: 'P4', state: 'fall', ts: 30, probe: 'C-42' },
    });
    const recoveryB = store.ingest({
      device: 'recovery-b', boot: 1, index: 1, kind: 'point',
      body: { panel: 'a', gen: 2, key: 'P4', state: 'fall', ts: 30, probe: 'C-42' },
    });
    store.addEvidence(leftId, [recoveryA.id]);
    store.addEvidence(rightId, [recoveryB.id]);
    const left = store.cases.get(leftId);
    const right = store.cases.get(rightId);
    const relation = store.analyzePair(left.id, right.id);
    // 先给两处现场各自发出补证后的通知，再让人员到岗，避免“合并没有后续任务”。
    const pairDelivery = [];
    for (const [caseId, station, area] of [
      [left.id, 'west', 'west-bridge'],
      [right.id, 'east', 'east-bridge'],
    ]) {
      const { delivery } = store.issueDelivery({
        caseId,
        station,
        area,
        kind: 'recovered-verify',
        emphasis: '恢复后第二来源到达；先各自核对，再按证据决定是否合并管理',
      });
      pairDelivery.push({ station, delivery });
    }
    await sleep(80);
    for (const item of pairDelivery) {
      const stationObj = item.station === 'east' ? east : west;
      try {
        stationObj.sign(item.delivery.id);
      } catch {
        // 断联时由值守台本地登记，重连后补签。
        item.localPending = true;
      }
      stationObj.notified({ caseId: item.delivery.caseId, area: item.delivery.area,
        note: '恢复后第二来源通知已签收' });
      stationObj.arrived({ caseId: item.delivery.caseId, area: item.delivery.area,
        note: '恢复后第二来源已到岗核对' });
    }
    await waitFor(() => store.attendance.filter((item) => item.action === 'arrived').length > 0,
      { timeout: 800 });
    await sleep(80);
    const leftAttendance = store.attendanceFor(left.id).map((item) => ({
      station: item.station, action: item.action, area: item.area,
    }));
    const rightAttendance = store.attendanceFor(right.id).map((item) => ({
      station: item.station, action: item.action, area: item.area,
    }));
    mergeDemo = {
      cases: [left.id, right.id],
      verdict: relation.verdict,
      summary: relation.summary,
      attendanceBefore: { left: leftAttendance, right: rightAttendance },
    };
    if (relation.verdict === 'mergeable') {
      const merged = store.mergeCases([left.id, right.id], { reason: '恢复后第二来源为同一探头序列，合并管理后续' });
      mergeDemo.merged = merged.id;
      mergeDemo.preservedAttendance = merged.preservedAttendance.map((item) => ({
        station: item.station, action: item.action, area: item.area,
        originalCase: item.originalCase, cause: item.cause,
      }));
      mergeDemo.attendanceAfter = store.attendanceFor(merged.id).map((item) => ({
        station: item.station, action: item.action, area: item.area,
        preservedFrom: item.originalCase ?? item.reassignedFrom ?? null,
      }));
    } else {
      mergeDemo.preserved = '只有可能解释，未合并；两侧责任维持';
    }
  }
  // 同键名但探头序列不同：不能因为同名归并。
  record.steps.push({
    step: 'reconcile-after-recovery',
    pairs: recovery.pairs.map((item) => ({
      cases: item.cases, verdict: item.verdict, summary: item.summary,
      merged: item.merged ?? null,
    })),
    merged: recovery.merged?.id ?? null,
    mergeDemo,
    note: '只有证据支持才归并；合并管理只覆盖后续，合并前的出勤仍挂各自现场与起因',
  });

  // 同名点位、不同探头序列：不得因名称相同而合并。
  const probeEast = store.ingest({
    device: 'injected-probe-east', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'E-08' },
  });
  const probeWest = store.ingest({
    device: 'injected-probe-west', boot: 1, index: 1, kind: 'point',
    body: { panel: 'a', gen: 2, key: 'P4', state: 'rise', ts: 4, probe: 'W-99' },
  });
  const probeRelation = store.relation(probeEast.id, probeWest.id);
  record.steps.push({
    step: 'same-key-different-probe',
    eastPoint: { id: probeEast.id, raw: probeEast.raw.body },
    westPoint: { id: probeWest.id, raw: probeWest.raw.body },
    relation: { verdict: probeRelation.verdict, text: probeRelation.text, reasons: probeRelation.reasons },
    text: '同名点位、探头序列不同：不得因名称相同而合并',
  });

  // 等两处的接续/待核动作全部被中心受理，再拆分与读回。
  await waitFor(() => {
    const stations = new Set(store.attendance
      .filter((item) => item.action === 'arrived' && item.caseId)
      .map((item) => item.station));
    return stations.has('east') && stations.has('west');
  }, { timeout: 1500 });
  await sleep(120);

  // ---- 发现此前只当一处、实际分属两处：发起还缺的现场检查 ----
  const gaps = store.splitCase(origin.id, {
    targets: [
      { area: 'east-bridge', title: '东段现场（已确认）', status: 'confirmed',
        evidence: [rise.id], cause: '盘端点位证据确认东段' },
      { area: 'west-bridge', title: '西段现场（此前漏计）', status: 'possible',
        evidence: [], cause: '分区累计只证明可能在东西两段之一，西段还缺现场核查' },
    ],
    reason: '此前只当一处，现发现实际分属两处',
  });
  record.steps.push({
    step: 'missing-place-now-split',
    original: origin.id,
    children: gaps.children.map((child) => ({ id: child.id, title: child.title,
      area: child.meta.area, status: child.status })),
    missingChecks: gaps.missing.map(compactTask),
    text: '实际分属两处时，为没有检查的现场发起还缺的现场检查',
  });

  // 两边的非常见独立异常同时办理，不因合并而被吞。
  const anomalyTasks = [];
  for (const [station, area, title] of [
    ['east', 'east-annex', '东楼独立异常：泵房压力骤降'],
    ['west', 'west-annex', '西楼独立异常：配电室烟感单点故障'],
  ]) {
    const record = store.openCase({
      evidence: [],
      title,
      segments: [{ area, status: 'possible', basis: [], note: '与连廊起落无关' }],
      meta: { anomaly: true, station, priority: 'high' },
    });
    const task = store.addTask({
      caseId: record.id,
      station,
      area,
      kind: 'independent-check',
      emphasis: '非常见独立异常：按本楼自己的重点单独办理，不受连廊归并影响',
      description: title,
    });
    record.taskIds.push(task.id);
    anomalyTasks.push({ station, caseId: record.id, taskId: task.id, title });
  }
  record.steps.push({
    step: 'independent-anomalies-parallel',
    anomalies: anomalyTasks,
    bothStationsHoldOwn: true,
    text: '非常见独立异常在两边各自受理，不并入连廊案；两处可同时办理',
  });

  // ---- 读回：从真实新建的这笔核查 ----
  const readback = readbackFor(center, origin.id);
  record.readback = readback;
  record.steps.push({ step: 'readback', caseId: origin.id });
  record.history = store.nodes.map((node) => ({
    id: node.id, device: node.device, boot: node.boot, index: node.index,
    kind: node.kind, at: node.at, state: node.state, time: node.time, areas: node.areas,
    raw: node.raw,
  }));

  const stop = async () => {
    east.close();
    west.close();
    controller.close();
    await center.close();
    await bench.close();
  };
  if (keepRunning) {
    console.log(JSON.stringify(bench.addresses, null, 2));
    console.log('演练已就绪，Ctrl+C 停止。');
    await new Promise((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  }
  await stop();
  if (output) await output(record);
  return record;
}

function readbackFor(center, caseId) {
  // 一笔核查之后可能拆分、被另立现场、或合并；读回沿家族一起取。
  const family = center.store.familyView(caseId);
  const primary = family.primary;
  const children = primary.splits ?? [];
  return {
    caseId,
    status: primary.status,
    openedAt: primary.openedAt,
    title: primary.title,
    originRawEvents: primary.evidence.filter((item) => item.visibleAtOpening).map((item) => ({
      id: item.id,
      kind: item.kind,
      raw: item.raw,
      readAtThisMoment: item.interpretation,
    })),
    laterRawEvents: primary.evidence.filter((item) => !item.visibleAtOpening).map((item) => ({
      id: item.id, kind: item.kind, raw: item.raw,
    })),
    currentHandling: {
      status: primary.status,
      mergedInto: primary.mergedInto,
      mergedFrom: primary.mergedFrom,
      mergedIntoCase: primary.mergedInto,
      splitInto: primary.splitInto,
      splits: children.map((child) => ({ id: child.id, title: child.title,
        area: child.meta?.area ?? null, status: child.status,
        segments: child.segments, tasks: child.taskIds })),
      segments: primary.segments,
    },
    familyCases: family.cases.map((record) => ({
      id: record.id, title: record.title, status: record.status,
      station: record.meta.station, derivedFrom: record.meta.derivedFrom,
    })),
    deliveries: family.deliveries
      .filter((delivery, index, all) => all.findIndex((other) => other.id === delivery.id) === index)
      .map((delivery) => ({
        id: delivery.id, caseId: delivery.caseId, station: delivery.station,
        area: delivery.area, kind: delivery.kind, signed: delivery.signed, drill: true,
      })),
    attendance: family.attendance.map((item) => ({
      station: item.station, action: item.action, area: item.area, caseId: item.caseId,
      note: item.note, reaches: item.reaches, preservedFrom: item.preservedFrom,
    })),
    stillMissingFamily: family.missingChecks.map(compactTask),
    outstandingFamily: family.outstanding.map(compactTask),
    note: '原始事件按当时可见的读回口径；后续证据单列，不覆盖当时解释',
  };
}

if (process.argv[1] && process.argv[1].endsWith('run.mjs')) {
  const options = parseArgs();
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  await runDrill({
    fixture,
    strategy: options.strategy === 'preserve' ? 'preserve' : 'shared',
    keepRunning: options['keep-running'] === true,
    output: async (record) => {
      process.stdout.write(JSON.stringify(record, null, 2) + '\n');
    },
  });
}
