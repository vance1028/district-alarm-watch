// 演练剧本：从两行夜班记录开始，到恢复后的重复识别与读回。
// 所有动作都是本机发送，不触达任何真实值守平台。
import { DrillStore } from './store.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clockOf(store) {
  return store.now();
}

// 用控制端推进到真实时间点，并等待设备事件落到领域层。
export async function advance(bench, controller, store, to) {
  const before = store.nodes.length;
  controller.send({ op: 'advance', to });
  await new Promise((resolve) => {
    const until = Date.now() + 1500;
    const done = () => {
      if (Date.now() > until) return resolve();
      setTimeout(done, 10);
    };
    done();
  });
  return { before, after: store.nodes.length };
}

export function makeControl(controllerPort) {
  // 与控制端复用 test/fixture 里的 client 形状；这里由调用方注入。
  return controllerPort;
}

// 用控制端推进到真实时间点；node:test 的环境里也能复用。
export async function advanceClock(controller, store, to, waitFor = null) {
  const before = store.nodes.length;
  await controller.advance(to);
  if (waitFor) await waitFor(() => store.nodes.length > before, { timeout: 400 });
  return { to, before, after: store.nodes.length };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const options = { strategy: 'shared', terminalLogs: true, seed: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strategy') options.strategy = argv[++i] ?? 'shared';
    else if (arg === '--no-terminal-logs') options.terminalLogs = false;
    else if (arg === '--seed') options.seed = Number(argv[++i]);
    else options[arg.replace(/^--/, '')] = true;
  }
  return options;
}

export function nodeIds(store, predicate) {
  return store.nodes.filter(predicate).map((node) => node.id);
}

export function findFacilitySegment(record, area) {
  return record.segments.find((segment) => segment.area === area) ?? null;
}

export function buildStory(store, fixture) {
  const params = fixture.parameters;
  const story = {
    steps: [],
    notes: [],
    ids: {},
  };
  const note = (text) => { story.notes.push({ at: store.now(), text }); };

  const pointRise = store.nodes.find((node) => node.kind === 'point' && node.state === 'rise');
  const summary = store.nodes.find((node) => node.kind === 'summary' && node.zone === 'bridge');
  const mapping = store.nodes.find((node) => node.kind === 'mapping' && node.zone === 'bridge');
  const sample = store.nodes.find((node) => node.kind === 'sample');
  const watch = store.nodes.find((node) => node.kind === 'watch');
  if (!pointRise || !summary) throw new Error('合成来件不足，无法编排演练');

  // 1. 夜班的两行记录：同一问句，两份还是带两个现场观测。
  const evidence = [pointRise.id, summary.id];
  const first = store.openCase({
    evidence,
    title: '连廊两行记录：点位起落 + 分区累计',
    cause: '点位 A 盘 P4 起落；B 盘 bridge 分区累计新增',
    meta: { origin: 'night-watch', questionId: 'q-1' },
  });
  story.ids.firstCase = first.id;

  const decision = store.askDuplicate({
    cases: [first.id],
    requestId: 'q-1',
    question: '应开两份值守核查，还是一份核查带两个现场观测？',
    window: { ...(params.shift.verifyWindow ?? []) , requiredBy: params.shift.bridgeRequiredBy },
  });
  story.ids.decision = decision.id;
  // 同一问句下，第二个候选案件（分区累计单独受理）保持平行，不擅自归一。
  const second = store.openCase({
    evidence: [summary.id],
    title: 'B 盘分区累计单独受理',
    cause: '分区累计只说明数量，点位身份未定',
    meta: { origin: 'night-watch', pairOf: first.id },
  });
  story.ids.secondCase = second.id;
  const secondDecision = store.askDuplicate({
    cases: [first.id, second.id],
    requestId: 'q-1',
    question: '两份记录是否同一次物理起落？',
    window: { ...(params.shift.verifyWindow ?? []), requiredBy: params.shift.bridgeRequiredBy },
  });
  story.ids.decisionPair = secondDecision.id;
  const pair = store.analyzePair(first.id, second.id);
  story.ids.pairVerdict = pair.verdict;
  note(`同一问句的解释：${pair.summary}；归并证据 ${pair.mergeable.length}，可能证据 ${pair.possible.length}`);
  story.steps.push({
    step: 'duplicate-question',
    question: secondDecision.question,
    verdict: pair.verdict,
    summary: pair.summary,
    mergeable: pair.mergeable.map((item) => ({ basis: item.basis, text: item.text })),
    possible: pair.possible.map((item) => ({ basis: item.basis, text: item.text })),
  });

  // 2. 适用时段：映射打在 effective=2；20-24 的“同一问”在 mapped 的 east 与可能的 west 之间。
  const mappingWindow = mapping ? { effective: mapping.effective, boot: mapping.gatewayBoot } : null;
  story.steps.push({
    step: 'time-and-mapping',
    clocks: params.clocks,
    mappingWindow,
    pointInterval: pointRise.time,
    summaryInterval: summary.time,
    explain: {
      point: store.explain(pointRise.id),
      summary: store.explain(summary.id),
      reset: store.nodes.filter((node) => node.kind === 'reset').map((node) => store.explain(node.id)),
    },
  });

  // 3. 复位只约束同盘同区同代次的累计；不能把点位当恢复。
  const resets = store.nodes.filter((node) => node.kind === 'reset');
  if (resets.length) {
    const resetEffect = store.explain(summary.id).resetEffect;
    story.steps.push({ step: 'reset-scope', resetEffect, resets: resets.map((node) => store.explain(node.id)) });
    note('分区累计清零后，点位 P4 的状态没有被这条复位约束');
  }

  // 4. watch 端口只记到 notified；人员实际到场须由值守台补登。
  const watchRecords = store.attendance.filter((item) => item.source === 'terminal-log');
  story.steps.push({
    step: 'terminal-receipts',
    attendance: watchRecords.map((item) => ({
      station: item.station, action: item.action, job: item.job, area: item.area,
    })),
    receipts: store.terminalReceipts.map((item) => ({ station: item.station, means: item.means })),
    note: '收到中心通知与人员实际到场分开记账',
  });
  return { story, first, second, decision, pair };
}
