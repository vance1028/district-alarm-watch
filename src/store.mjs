// 演练案件的领域层。这里只做演练工单，不接任何真实值守平台。
//
// 三个铁律：
//   1. 时间只按各设备自己的误差区间解释，不把网关到达顺序当作发生顺序。
//   2. 复位只约束“该盘实际复位、且代次对得上”的分区累计；分区清零不证明点位恢复。
//   3. 只有证据支持同一物理起落才可归并；两种解释都可能成立时保留双解释。
import { EventEmitter } from 'node:events';
import {
  intervalFor, spanInterval, overlaps, overlap, describeInterval,
} from './clock.mjs';

let sequence = 0;
const next = (prefix) => `${prefix}-${++sequence}`;

const FIELD_ACTIONS = new Set(['notified', 'arrived', 'observed']);

function text(value, fallback = '') {
  return value === null || value === undefined ? fallback : String(value);
}

function clockNameFor(kind) {
  if (kind === 'point') return 'point';
  if (kind === 'summary' || kind === 'reset') return 'zone';
  if (kind === 'mapping' || kind === 'sample') return 'map';
  return 'watch';
}

function causeOf(nodes) {
  return nodes.map((node) => {
    if (node.kind === 'point') {
      return `点位 ${text(node.pointKey, '?')} ${node.state === 'fall' ? '降' : '起'}`
        + `（盘 ${text(node.panel, '?')} 代次 ${text(node.gen, '?')}，ts ${text(node.body?.ts, '?')}）`;
    }
    if (node.kind === 'summary') {
      return `分区 ${text(node.zone, '?')} 累计 ${text(node.count, '?')}`
        + `（盘 ${text(node.panel, '?')} 代次 ${text(node.generation, '?')}，span ${describeInterval(node.time)}）`;
    }
    if (node.kind === 'reset') {
      return `盘 ${text(node.panel, '?')} 分区 ${text(node.zone, '?')} 复位（代次 ${text(node.generation, '?')}）`;
    }
    if (node.kind === 'mapping') return `网关分区映射 ${text(node.zone, '?')} 修订`;
    if (node.kind === 'sample') return `连廊取样 ${text(node.body?.corridor, text(node.zone, '?'))}`;
    return `${text(node.kind, '?')} 来件`;
  }).join(' + ');
}

export class DrillError extends Error {
  constructor(message, code = 'invalid') {
    super(message);
    this.name = 'DrillError';
    this.code = code;
  }
}

export class DrillStore extends EventEmitter {
  constructor(parameters = {}, { now = () => 0 } = {}) {
    super();
    this.parameters = parameters;
    this.now = now;
    this.nodes = [];
    this.nodeById = new Map();
    this.zoneMappings = [];
    this.cases = new Map();
    this.attendance = [];
    this.terminalReceipts = [];
    this.deliveries = new Map();
    this.tasks = new Map();
    this.decisions = new Map();
    this.plans = new Map();
    this.mapBooting = new Map();
    this.deviceBoots = new Map();
    this.notes = [];
    this.snapshotCount = 0;
  }

  // ---------------------------------------------------------------- 来件

  ingest(event) {
    if (!event || typeof event !== 'object') throw new DrillError('来件不是对象');
    if (typeof event.kind !== 'string' || typeof event.device !== 'string') {
      throw new DrillError('来件缺少 device/kind');
    }
    const kind = event.kind;
    if (kind === 'watch') return this.ingestWatchLog(event);
    const node = this.#normalize(event);
    this.nodes.push(node);
    this.nodeById.set(node.id, node);
    if (kind === 'mapping') this.#registerMapping(node);
    if (kind === 'summary') this.#assignZoneAreas(node);
    if (kind === 'reset') this.#applyReset(node);
    if (kind === 'point' || kind === 'summary') this.#noteRepeatedReport(node);
    this.snapshotCount = this.nodes.length;
    this.emit('evidence', node);
    return node;
  }

  #normalize(event) {
    const kind = event.kind;
    const body = event.body ?? {};
    const at = Number.isFinite(event.at) ? event.at : this.now();
    const clock = clockNameFor(kind);
    const node = {
      id: `ev:${event.device}:${event.boot ?? '?'}:${event.index ?? '?'}`,
      device: event.device,
      boot: event.boot ?? null,
      index: event.index ?? null,
      kind,
      at,
      body,
      clock,
      raw: { device: event.device, at, boot: event.boot, index: event.index, kind, body },
      state: 'active',
      resets: [],
      mapping: null,
      duplicateOf: null,
    };
    if (kind === 'point') {
      node.panel = text(body.panel);
      node.gen = body.gen ?? null;
      node.pointKey = text(body.key);
      node.state = body.state === 'fall' ? 'fall' : 'rise';
      node.ts = body.ts;
      node.time = Number.isFinite(body.ts)
        ? intervalFor(this.parameters.clocks, 'point', body.ts)
        : intervalFor(this.parameters.clocks, 'point', at);
      node.areas = this.parameters.points?.[node.pointKey] ?? null;
      node.probe = body.probe ?? null;
      node.mode = node.areas ? (node.areas.length === 1 ? 'located' : 'ranging') : 'unmapped';
      if (!node.areas) {
        this.notes.push(`点位 ${node.pointKey || '?'} 不在点表内，位置未定，按独立异常保留`);
      }
      return node;
    }
    if (kind === 'summary') {
      node.panel = text(body.panel);
      node.zone = text(body.zone);
      node.generation = body.generation ?? null;
      node.count = body.count ?? null;
      node.span = Array.isArray(body.span) ? body.span : null;
      node.time = node.span
        ? spanInterval(this.parameters.clocks, 'zone', node.span)
        : intervalFor(this.parameters.clocks, 'zone', at);
      node.areas = null;
      node.mode = 'possible';
      return node;
    }
    if (kind === 'reset') {
      node.panel = text(body.panel);
      node.zone = text(body.zone);
      node.generation = body.generation ?? null;
      node.count = body.count ?? null;
      node.time = intervalFor(this.parameters.clocks, 'zone', at);
      node.mode = 'reset';
      return node;
    }
    if (kind === 'mapping') {
      node.zone = text(body.zone);
      node.areas = Array.isArray(body.areas) ? body.areas.slice() : [];
      node.effective = Number.isFinite(body.effective) ? body.effective : 0;
      node.gatewayBoot = event.boot ?? null;
      node.time = intervalFor(this.parameters.clocks, 'map', at);
      node.mode = 'mapping';
      return node;
    }
    if (kind === 'sample') {
      node.zone = text(body.corridor ?? body.zone);
      node.areas = Array.isArray(body.scope) ? body.scope.slice() : [];
      node.sample = { east: body.east ?? null, west: body.west ?? null };
      node.time = Number.isFinite(body.at)
        ? intervalFor(this.parameters.clocks, 'map', body.at)
        : intervalFor(this.parameters.clocks, 'map', at);
      node.mode = 'sample';
      return node;
    }
    node.time = intervalFor(this.parameters.clocks, clock, at);
    node.mode = 'informational';
    return node;
  }

  #registerMapping(node) {
    node.mode = 'mapping';
    this.zoneMappings.push(node);
    // 用中心从设备 hello 观测到的当前代次；未观测时退回来件自身。
    this.mapBooting.set('map', this.deviceBoots.get('map') ?? node.boot);
    // 映射晚到也要按 effective 适用时段回填此前已收到的分区累计。
    for (const summary of this.nodes) {
      if (summary.kind !== 'summary' || summary.zone !== node.zone) continue;
      this.#assignZoneAreas(summary);
    }
    // 已建案件里的分区来件在映射到达后才获得可区分区域；同步刷新案件分段。
    for (const record of this.cases.values()) {
      if (record.status === 'merged' || record.status === 'split') continue;
      if (!record.evidence.some((id) => {
        const candidate = this.nodeById.get(id);
        return candidate?.kind === 'summary' && candidate.zone === node.zone;
      })) continue;
      record.segments = mergeSegments([
        ...record.segments,
        ...this.#defaultSegments(record.evidence.map((id) => this.nodeById.get(id)).filter(Boolean)),
      ]);
      this.emit('case-update', record);
    }
  }

  #assignZoneAreas(summary) {
    const candidates = this.zoneMappings.filter((version) => version.zone === summary.zone);
    if (!candidates.length) return;
    const applicable = candidates.filter((version) => summary.time.hi >= version.effective);
    if (!applicable.length) return;
    // 同一网关代次下的版本可解释；网关重启后旧映射不再跨代次套用。
    // 只信中心观测到的当前 boot；用例里没有观测时退回来件自身。
    const observedBoot = this.deviceBoots.get('map');
    const trusted = applicable.filter((version) => {
      if (version.boot === null) return true;
      if (observedBoot === undefined) return true;
      return version.boot === observedBoot;
    });
    if (!trusted.length) {
      summary.mapping = { applicable: false, reason: '网关代次已变，旧映射不能跨代次解释' };
      return;
    }
    // 同一 zone 可能有多个修订：取“在分区时段内已生效的最晚一版”。
    const ordered = trusted.slice().sort((left, right) => left.effective - right.effective);
    const current = ordered.at(-1);
    const earlier = ordered.slice(0, -1);
    // 时段起点早于最新版生效时，前半段仍可能是旧版覆盖的区域；
    // 若旧版映射与新网关不在同一代次，则它不参与解释。
    const legacy = earlier.filter((version) => summary.time.hi >= version.effective);
    const partial = summary.time.lo < current.effective;
    const previousAreas = partial
      ? [...new Set(legacy.flatMap((version) => version.areas))]
      : [];
    summary.mapping = {
      applicable: true,
      version: current.id,
      effective: current.effective,
      gatewayBoot: current.boot,
      partial,
      window: { lo: Math.max(summary.time.lo, current.effective), hi: summary.time.hi },
      previous: previousAreas.length ? earlier.at(-1)?.id ?? null : summary.mapping?.previous ?? null,
      reason: partial
        ? `映射 effective=${current.effective} 只覆盖分区时段后半段；前半段仍可能是 ${previousAreas.join('、') || '旧分段'}`
        : `映射 effective=${current.effective}，网关代次一致`,
    };
    // 适用时段内存在多个版本时，区域取并集，不把已可能的分段静默删掉。
    summary.areas = [...new Set([...current.areas, ...previousAreas])];
    summary.mode = summary.areas.length === 1 ? 'located' : 'possible';
  }

  #applyReset(reset) {
    reset.state = 'reset';
    for (const node of this.nodes) {
      if (node.kind !== 'summary') continue;
      if (text(node.panel) !== text(reset.panel)) continue;
      if (text(node.zone) !== text(reset.zone)) continue;
      if (node.generation !== reset.generation) continue;
      // 同盘、同区、同代次的累计复位才约束这条累计。
      node.resets.push({ id: reset.id, at: reset.at, generation: reset.generation, count: reset.count });
      if (Number(reset.count) === 0) node.state = 'cleared';
    }
    // 明确指出复位不碰点位：旧分区累计清零不能当作点位恢复。
    this.notes.push(`复位 ${reset.id} 只约束盘 ${text(reset.panel)} 分区 ${text(reset.zone)}`
      + ` 代次 ${text(reset.generation)}，不证明任何点位已恢复`);
  }

  #noteRepeatedReport(node) {
    if (node.kind !== 'point') return;
    const same = this.nodes.find((other) => other !== node && other.kind === 'point'
      && other.panel === node.panel && other.pointKey === node.pointKey
      && other.gen === node.gen && other.state === node.state
      && overlaps(other.time, node.time));
    if (same) node.duplicateOf = same.id;
  }

  // 值守端日志端口来的 watch 记录；中心通知与人员动作分开记账。
  ingestWatchLog(event) {
    const body = event.body ?? {};
    const station = text(body.station ?? event.device);
    const action = text(body.action);
    // 终端会记 acknowledged：那只表示收到，不等于人员到场；中心另用 sign 记录签认。
    if (!FIELD_ACTIONS.has(action) && action !== 'acknowledged') {
      throw new DrillError(`未知值守动作 ${action || '?'}`);
    }
    if (action === 'acknowledged') {
      const receipt = {
        id: `log:${event.device}:${event.boot ?? '?'}:${event.index ?? '?'}`,
        station,
        job: body.job ?? null,
        area: body.area ?? null,
        action: 'acknowledged',
        at: Number.isFinite(event.at) ? event.at : this.now(),
        means: '终端确认收到，不等于人员到场',
        source: 'terminal-log',
        raw: event,
      };
      this.terminalReceipts.push(receipt);
      this.emit('terminal-receipt', receipt);
      return receipt;
    }
    const record = this.recordAction({
      station,
      action,
      job: body.job ?? null,
      area: body.area ?? null,
      caseId: body.caseId ?? null,
      at: Number.isFinite(event.at) ? event.at : this.now(),
      source: 'terminal-log',
      raw: event,
      recordId: `log:${event.device}:${event.boot ?? '?'}:${event.index ?? '?'}`,
    });
    this.emit('watch-log', record);
    return record;
  }

  // ---------------------------------------------------------------- 解释

  explain(nodeOrId) {
    const node = typeof nodeOrId === 'string' ? this.nodeById.get(nodeOrId) : nodeOrId;
    if (!node) throw new DrillError('没有这条来件');
    const explanation = {
      id: node.id,
      kind: node.kind,
      at: node.at,
      clock: node.clock,
      time: node.time,
      text: describeInterval(node.time),
      reasons: [],
      resetEffect: null,
    };
    if (node.kind === 'point') {
      explanation.reasons.push(`点表 ${node.pointKey} 适用区域 ${node.areas ? node.areas.join('、') : '未登记'}`);
      if (node.areas?.length === 1) {
        explanation.reasons.push(`单区域，盘端证据把位置落在 ${node.areas[0]}`);
      } else if (node.areas?.length > 1) {
        explanation.reasons.push(`点表登记 ${node.areas.length} 个区域，仅凭本条不能区分`);
      }
      if (node.duplicateOf) {
        explanation.reasons.push(`同盘同点同代次的重复上报，可归为同一次物理起落（另见 ${node.duplicateOf}）`);
      }
      explanation.resetEffect = {
        applies: false,
        text: '点位状态不受任何分区累计清零影响；分区复位只能约束该盘自己的累计',
      };
    }
    if (node.kind === 'summary') {
      explanation.reasons.push(node.mapping?.applicable
        ? `网关映射${node.mapping.partial ? '部分' : ''}适用：用于 ${node.zone} 的区域为 ${node.areas?.join('、')}`
        : `没有可用映射，${node.zone} 的位置不能细化`);
      explanation.reasons.push(`累计 ${node.count} 是该区尚保持的观测数，只说明数量，不点名是哪一个物理点位`);
      if (node.resets.length) {
        explanation.resetEffect = {
          applies: true,
          by: node.resets.map((item) => item.id),
          text: `该盘同代次分区累计已复位，只清掉盘内累计；不能推出具体点位恢复`,
        };
        explanation.state = node.state;
      } else {
        explanation.resetEffect = { applies: false, text: '没有同盘同区同代次的复位' };
      }
    }
    if (node.kind === 'reset') {
      explanation.reasons.push('只约束同盘、同区、同代次的累计；跨盘或跨代次不生效');
      explanation.reasons.push('分区累计清零不证明点位已经恢复');
    }
    if (node.kind === 'mapping') {
      explanation.reasons.push(`effective=${node.effective}，来自网关 boot=${node.gatewayBoot}`);
      explanation.reasons.push('同网关 boot 不等同于盘 gen；不可拿 boot 去解释面板代次');
    }
    if (node.kind === 'sample') {
      explanation.reasons.push(`现场取样只报 ${JSON.stringify(node.sample)}；null 段不能当作已排除`);
    }
    return explanation;
  }

  relation(first, second) {
    const a = typeof first === 'string' ? this.nodeById.get(first) : first;
    const b = typeof second === 'string' ? this.nodeById.get(second) : second;
    if (!a || !b) throw new DrillError('关系比较缺少来件');
    if (a.id === b.id) return { id: `${a.id}~${b.id}`, verdict: 'same', text: '同一条来件' };
    const time = overlap(a.time, b.time);
    const base = {
      id: `${a.id}~${b.id}`,
      time: a.time,
      otherTime: b.time,
      overlap: time,
      areasA: a.areas ?? [],
      areasB: b.areas ?? [],
      sharedAreas: (a.areas ?? []).filter((area) => (b.areas ?? []).includes(area)),
      reasons: [],
    };
    if (!time) {
      return { ...base, verdict: 'unrelated', text: '设备时间区间不重叠，不能视为同一次起落' };
    }

    if (a.kind === 'point' && b.kind === 'point') {
      // 探头序列任一缺失，就没有独立的身份证据。
      const probesKnown = Boolean(a.probe && b.probe);
      const conflict = probesKnown && a.probe !== b.probe;
      if (conflict) {
        return {
          ...base, verdict: 'unrelated', basis: 'probe-conflict',
          text: `探头序列不同（${a.probe} / ${b.probe}），即使同名同键也不是同一次物理起落`,
          reasons: ['探头序列冲突'],
        };
      }
      const sameKey = a.pointKey === b.pointKey && a.panel === b.panel && a.gen === b.gen;
      if (probesKnown) {
        return {
          ...base, verdict: 'mergeable',
          basis: sameKey ? 'same-probe-same-point' : 'same-probe-serial',
          text: `同一探头序列 ${a.probe} 且时间重叠，可归并为同一次物理起落`,
          reasons: ['两条均为点位来件', `探头序列一致：${a.probe}`, `时间重叠 ${describeInterval(time)}`],
        };
      }
      if (sameKey) {
        return {
          ...base, verdict: 'possible',
          basis: 'same-key-incomplete-probe',
          text: '同盘、同点、同代次、时间重叠，但只有一侧带探头序列；'
            + '可能是同一次起落，也可能其中一个对象没有独立身份证据',
          reasons: ['键名、盘、代次一致', '探头序列证据不完整（仅一侧提供）',
            `时间重叠 ${describeInterval(time)}`],
        };
      }
      if (a.pointKey === b.pointKey) {
        return {
          ...base, verdict: 'possible',
          basis: 'same-key-different-panel',
          text: '同名点位来自不同盘/代次，可能是同一物理探头，也可能同名不同点',
          reasons: ['键名相同但盘或代次不同', `时间重叠 ${describeInterval(time)}`],
        };
      }
      if (base.sharedAreas.length) {
        return {
          ...base, verdict: 'possible', basis: 'shared-area',
          text: '时间重叠且区域相交，但点位身份不同，不能仅凭区域归并',
          reasons: [`相交区域 ${base.sharedAreas.join('、')}`],
        };
      }
      return { ...base, verdict: 'unrelated', text: '点位与区域都不相交' };
    }

    if ((a.kind === 'point' && b.kind === 'summary') || (a.kind === 'summary' && b.kind === 'point')) {
      const point = a.kind === 'point' ? a : b;
      const summary = a.kind === 'summary' ? a : b;
      if (!summary.mapping?.applicable) {
        return {
          ...base, verdict: 'possible', basis: 'unmapped-zone',
          text: '分区累计没有可信映射，无法判定位置；不能归并',
          reasons: ['网关映射缺失或跨代次失效'],
        };
      }
      if (!base.sharedAreas.length) {
        return { ...base, verdict: 'unrelated', text: '点位区域与分区覆盖不相交' };
      }
      const identity = (point.probe && summary.probe && point.probe === summary.probe)
        ? 'same-probe-serial' : null;
      if (identity) {
        return {
          ...base, verdict: 'mergeable', basis: identity,
          text: '分区累计与点位共享探头序列，且时间、区域重叠，可归并',
          reasons: [`共享区域 ${base.sharedAreas.join('、')}`, `探头序列 ${point.probe}`],
        };
      }
      return {
        ...base, verdict: 'possible', basis: 'count-may-cover-point',
        text: `分区累计 ${summary.count} 条与点位时间重叠、区域相交，`
          + `可能是同一次起落，也可能这条累计来自 ${(summary.areas ?? []).filter(
            (area) => !(point.areas ?? []).includes(area)).join('、') || '另一个区域'}`,
        reasons: [
          `共享区域 ${base.sharedAreas.join('、')}`,
          `时间重叠 ${describeInterval(time)}`,
          `累计只是数量（${summary.count}），不点名具体物理点位`,
          `分区覆盖 ${(summary.areas ?? []).join('、')}，点位只落在 ${(point.areas ?? []).join('、')}`,
        ],
      };
    }

    if (a.kind === 'summary' && b.kind === 'summary') {
      if (a.panel === b.panel && a.zone === b.zone && a.generation === b.generation) {
        return {
          ...base, verdict: 'mergeable', basis: 'same-zone-generation',
          text: '同盘同区同代次的累计周期重叠，归为同一区段累计',
          reasons: ['盘、区、代次一致'],
        };
      }
      if (a.zone === b.zone) {
        return {
          ...base, verdict: 'possible', basis: 'same-zone-different-generation',
          text: '同区但盘或代次不同；不能把不同代次的累计当作同一条',
          reasons: ['同 zone，盘/代次不同'],
        };
      }
    }
    if (a.probe && b.probe) {
      if (a.probe === b.probe) {
        return {
          ...base, verdict: 'mergeable', basis: 'same-probe-serial',
          text: `共享探头序列 ${a.probe} 且时间重叠，可归并`,
          reasons: [`探头序列 ${a.probe}`],
        };
      }
      return {
        ...base, verdict: 'unrelated', basis: 'probe-conflict',
        text: `探头序列冲突（${a.probe} / ${b.probe}），不能归并为同一次物理起落`,
        reasons: ['探头序列冲突'],
      };
    }
    return { ...base, verdict: 'unrelated', text: '现有字段不足以建立关系' };
  }

  // ---------------------------------------------------------------- 案件

  openCase({ evidence = [], title, segments, cause, meta = {} } = {}) {
    const nodes = evidence.map((id) => this.nodeById.get(id)).filter(Boolean);
    if (!nodes.length && !segments?.length) throw new DrillError('案件至少需要一条证据或显式分段');
    const guesses = segments ?? this.#defaultSegments(nodes);
    const openedAt = this.now();
    const caseId = next('case');
    const record = {
      id: caseId,
      title: title ?? causeOf(nodes) ?? '演练核查',
      cause: cause ?? causeOf(nodes),
      status: 'open',
      openedAt,
      createdAt: openedAt,
      segments: guesses,
      evidence: nodes.map((node) => node.id),
      evidenceSnapshot: nodes.map((node) => ({ ...this.explain(node), raw: node.raw })),
      taskIds: [],
      deliveryIds: [],
      mergedFrom: [],
      splitInto: [],
      mergedInto: null,
      preservedAttendance: [],
      meta,
      priority: meta.priority ?? 'normal',
      anomaly: meta.anomaly === true,
    };
    this.cases.set(caseId, record);
    this.emit('case', record);
    return record;
  }

  #defaultSegments(nodes) {
    const segments = [];
    for (const node of nodes) {
      if (node.kind === 'point' && node.areas?.length) {
        const status = node.areas.length === 1 ? 'confirmed' : 'possible';
        for (const area of node.areas) {
          segments.push({
            area,
            status,
            basis: [node.id],
            note: status === 'confirmed' ? '盘端点位证据可直接落在该区' : '点表登记多个区域，尚不可区分',
          });
        }
      }
      if (node.kind === 'summary' && node.areas?.length) {
        for (const area of node.areas) {
          segments.push({
            area,
            status: 'possible',
            basis: [node.id],
            note: `分区累计覆盖该区；累计 ${node.count} 不点名具体物理点位`,
          });
        }
      }
      if (node.kind === 'sample') {
        for (const area of node.areas ?? []) {
          const side = area.includes('east') ? node.sample?.east : node.sample?.west;
          if (side === true) {
            segments.push({ area, status: 'confirmed', basis: [node.id], note: '现场取样在该段为真' });
          } else if (side === null || side === undefined) {
            segments.push({ area, status: 'possible', basis: [node.id], note: '取样为 null，不能当作已排除' });
          }
        }
      }
    }
    return mergeSegments(segments);
  }

  addEvidence(caseId, evidence) {
    const record = this.#case(caseId);
    for (const id of evidence) {
      const node = this.nodeById.get(id);
      if (!node) throw new DrillError(`没有来件 ${id}`);
      if (!record.evidence.includes(id)) record.evidence.push(id);
      const defaults = this.#defaultSegments([node]);
      record.segments = mergeSegments([...record.segments, ...defaults]);
      record.evidenceSnapshot.push({ ...this.explain(node), raw: node.raw });
    }
    this.emit('case-update', record);
    return record;
  }

  #case(caseId) {
    const record = this.cases.get(caseId);
    if (!record) throw new DrillError(`没有案件 ${caseId}`);
    return record;
  }

  setSegment(caseId, area, status, { basis = [], note = null } = {}) {
    const record = this.#case(caseId);
    const segment = record.segments.find((item) => item.area === area);
    if (!segment) throw new DrillError(`案件没有 ${area} 分段`);
    segment.status = status;
    if (basis?.length) segment.basis = [...new Set([...segment.basis, ...basis])];
    if (note) segment.note = note;
    this.emit('case-update', record);
    return record;
  }

  closeCase(caseId, note = '') {
    const record = this.#case(caseId);
    const missing = this.outstanding(caseId);
    if (missing.length) throw new DrillError('仍有未完成的检查，不能结案');
    record.status = 'closed';
    record.closedAt = this.now();
    if (note) record.closeNote = note;
    this.emit('case-update', record);
    return record;
  }

  // 同一物理起落才可合并；否则保留双解释。
  mergeCases(caseIds, { reason = '', requestId = null } = {}) {
    const records = caseIds.map((id) => this.#case(id));
    if (records.length < 2) throw new DrillError('合并至少需要两笔案件');
    let supported = false;
    for (let i = 0; i < records.length && !supported; i += 1) {
      for (let j = i + 1; j < records.length && !supported; j += 1) {
        for (const left of records[i].evidence) {
          for (const right of records[j].evidence) {
            if (this.relation(left, right).verdict === 'mergeable') supported = true;
            if (supported) break;
          }
          if (supported) break;
        }
      }
    }
    if (!supported) {
      throw new DrillError('没有证据支持同一物理起落，不能归并；请保留两笔解释');
    }
    const id = next('merge');
    const evidence = [...new Set(records.flatMap((record) => record.evidence))];
    const attendance = records.flatMap((record) => this.attendanceFor(record.id));
    const preserved = attendance.map((item) => ({
      ...item,
      originalCase: item.caseId,
      preserved: true,
      cause: item.cause ?? this.cases.get(item.caseId)?.cause ?? null,
    }));
    const merged = {
      id,
      title: reason || records.map((record) => record.title).join(' / '),
      cause: records.map((record) => `[${record.id}] ${record.cause}`).join('；'),
      status: 'open',
      openedAt: this.now(),
      createdAt: this.now(),
      segments: mergeSegments(records.flatMap((record) => record.segments)),
      evidence,
      evidenceSnapshot: records.flatMap((record) => record.evidenceSnapshot),
      taskIds: [],
      deliveryIds: [],
      mergedFrom: records.map((record) => record.id),
      splitInto: [],
      mergedInto: null,
      preservedAttendance: preserved,
      mergeReason: reason,
      requestId,
      meta: { merged: true },
      anomaly: records.some((record) => record.anomaly),
    };
    this.cases.set(id, merged);
    for (const record of records) {
      record.status = 'merged';
      record.mergedInto = id;
      // 未完成的任务随案件并入合并后的管理；已发生的出勤留在原案件快照里。
      for (const taskId of record.taskIds) {
        const task = this.tasks.get(taskId);
        if (!task) continue;
        if (task.status !== 'done') {
          task.caseId = id;
          merged.taskIds.push(taskId);
        } else {
          // 已完成的现场任务仍留在原现场；合并后保留引用，但不改写归属。
          task.preservedCaseId = record.id;
        }
      }
      for (const deliveryId of record.deliveryIds) {
        const delivery = this.deliveries.get(deliveryId);
        if (delivery) {
          delivery.caseId = id;
          merged.deliveryIds.push(deliveryId);
        }
      }
    }
    this.emit('merge', merged);
    return merged;
  }

  // 案件实际分属两处时，拆出各自现场，并为缺口发起现场检查。
  splitCase(caseId, { targets, reason = '' } = {}) {
    const record = this.#case(caseId);
    if (!Array.isArray(targets) || targets.length < 2) {
      throw new DrillError('拆分至少需要两个目标现场');
    }
    const children = [];
    for (const target of targets) {
      const child = this.openCase({
        evidence: target.evidence ?? [],
        title: target.title ?? `${record.title} / ${target.area}`,
        cause: target.cause ?? `${record.cause}（现场 ${target.area}）`,
        segments: target.segments ?? [{ area: target.area, status: target.status ?? 'possible', basis: target.evidence ?? [], note: target.note }],
        meta: { ...record.meta, splitFrom: record.id, area: target.area },
      });
      child.splitFrom = record.id;
      children.push(child);
    }
    // 已发生的出勤仍挂在各自现场与起因。
    for (const item of this.attendanceFor(record.id)) {
      const match = children.find((child) => child.meta.area === item.area)
        ?? children.find((child) => child.segments.some((segment) => segment.area === item.area));
      if (match) {
        item.caseId = match.id;
        item.reassignedFrom = record.id;
        item.cause = item.cause ?? record.cause;
        this.attendance.push({ ...item, mirrored: false });
      }
    }
    // 缺口现场：没有任何可执行检查的目标必须有现场检查任务。
    const missing = [];
    for (const child of children) {
      const area = child.meta.area;
      const hasCoverage = child.evidence.length > 0
        || this.attendance.some((item) => item.caseId === child.id && item.action !== 'notified');
      if (!hasCoverage) {
        const task = this.addTask({
          caseId: child.id,
          station: child.meta.station ?? stationForArea(child.meta.area),
          area,
          kind: 'missing-check',
          emphasis: '此前只当一处，现确认另有现场；先到缺口现场核对',
          description: `${area} 还缺现场核查`,
          dueBy: this.parameters.shift?.bridgeRequiredBy ?? null,
        });
        missing.push(task);
        child.taskIds.push(task.id);
      }
    }
    record.status = 'split';
    record.splitInto = children.map((child) => child.id);
    record.splitReason = reason;
    this.emit('split', { record, children, missing });
    return { original: record, children, missing };
  }

  // ---------------------------------------------------------------- 出勤与通知

  issueDelivery({ caseId, station, area, job = null, kind = 'notification', emphasis = '' }) {
    const record = this.#case(caseId);
    const deliveryId = next('delivery');
    const delivery = {
      id: deliveryId,
      caseId,
      station,
      area,
      job: job ?? record.id,
      kind,
      emphasis,
      issuedAt: this.now(),
      signed: null,
      received: false,
      queued: true,
    };
    this.deliveries.set(deliveryId, delivery);
    record.deliveryIds.push(deliveryId);
    const task = this.addTask({
      caseId,
      station,
      area,
      kind: 'field-check',
      emphasis: emphasis || '核对中心通知所指区域，并回报现场结论',
      description: `${record.title}：${area} 现场核查`,
      deliveryId,
      meta: { deliveryId, station },
    });
    record.taskIds.push(task.id);
    this.emit('delivery', delivery);
    return { delivery, task };
  }

  // 兼容旧名。
  notify(caseId, options) {
    return this.issueDelivery({ caseId, ...options });
  }

  markDelivered(deliveryId) {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery) throw new DrillError(`没有通知 ${deliveryId}`);
    delivery.received = true;
    delivery.queued = false;
    delivery.deliveredAt = this.now();
    return delivery;
  }

  // 值守台只签认自己手里的通知。
  sign(deliveryId, { station, signature, at = this.now() }) {    const delivery = this.deliveries.get(deliveryId);
    if (!delivery) throw new DrillError(`没有通知 ${deliveryId}`);
    if (delivery.station !== station) throw new DrillError('只能签认发给自己值守台的通知');
    if (delivery.signed) throw new DrillError('该通知已经签认');
    delivery.signed = { by: station, at, signature: signature ?? `${station}:${deliveryId}` };
    delivery.signedAt = at;
    delivery.queued = false;
    this.emit('signed', delivery);
    return delivery;
  }

  recordAction({ caseId, station, action, area, job = null, at = null, note = '',
    recordId = null, source = 'station', cause = null, raw = null }) {
    if (!FIELD_ACTIONS.has(action) && action !== 'acknowledged') {
      throw new DrillError(`未知动作 ${action}`);
    }
    if (action === 'acknowledged') {
      throw new DrillError('签认通知请使用 sign()，不记作人员出勤');
    }
    const record = caseId ? this.cases.get(caseId) : null;
    if (caseId && !record) throw new DrillError(`没有案件 ${caseId}`);
    const target = record ?? this.#caseForJob(job);
    const actualCase = target?.id ?? caseId ?? null;
    // 断联/补交动作沿用值守台本地 id，避免重复计入。
    const id = recordId ? `watch:${recordId}` : next('watch');
    if (recordId && this.attendance.some((item) => item.id === id)) {
      return this.attendance.find((item) => item.id === id);
    }
    const item = {
      id,
      caseId: actualCase,
      job: job ?? target?.id ?? null,
      station,
      area,
      action,
      at: at ?? this.now(),
      receivedAt: this.now(),
      note,
      source,
      cause: cause ?? target?.cause ?? null,
      raw,
      queued: source === 'station-queued',
      signature: null,
    };
    this.attendance.push(item);
    if (action === 'observed' && note) {
      const task = target ? this.taskFor(actualCase, station, area) : null;
      if (task) {
        task.status = 'done';
        task.result = note;
        task.doneAt = this.now();
      }
    }
    this.emit('attendance', item);
    return item;
  }

  #caseForJob(job) {
    if (!job) return null;
    return [...this.cases.values()].find((record) => record.id === job && record.status !== 'merged')
      ?? [...this.cases.values()].find((record) => record.deliveryIds.some(
        (id) => this.deliveries.get(id)?.job === job))
      ?? null;
  }

  attendanceFor(caseId) {
    const record = this.cases.get(caseId);
    const own = this.attendance.filter((item) => item.caseId === caseId);
    if (!record) return own;
    const children = record.mergedFrom ?? [];
    const childAttendance = children.flatMap((childId) => this.attendanceFor(childId));
    const preserved = record.preservedAttendance ?? [];
    const union = [...preserved, ...own, ...childAttendance];
    const seen = new Set();
    return union.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }

  // ---------------------------------------------------------------- 任务

  addTask({ caseId, station, area, kind, emphasis, description = '', dueBy = null,
    mode = 'action', planId = null, reason = null, requestId = null, meta = {} }) {
    const task = {
      id: next('task'),
      caseId,
      station,
      area,
      kind,
      emphasis,
      description: description || emphasis,
      status: 'pending',
      priority: this.cases.get(caseId)?.priority ?? 'normal',
      mode,
      dueBy,
      planId,
      reason,
      requestId,
      meta,
      createdAt: this.now(),
      result: null,
    };
    this.tasks.set(task.id, task);
    this.emit('task', task);
    return task;
  }

  taskFor(caseId, station, area) {
    return [...this.tasks.values()].find((task) => task.caseId === caseId
      && task.station === station && task.area === area && task.status === 'pending')
      ?? [...this.tasks.values()].find((task) => task.caseId === caseId
        && task.station === station && task.status === 'pending');
  }

  tasksForStation(station) {
    return [...this.tasks.values()].filter((task) => task.station === station
      && task.status !== 'done');
  }

  outstanding(caseId) {
    const record = this.cases.get(caseId);
    const ids = new Set(record ? record.taskIds : []);
    return [...this.tasks.values()].filter((task) => task.caseId === caseId
      && task.status !== 'done' && (ids.has(task.id) || task.planId));
  }

  missingChecks(caseId) {
    const record = this.cases.get(caseId);
    if (!record) return [];
    const childIds = new Set([caseId, ...(record.mergedFrom ?? []), ...(record.splitInto ?? [])]);
    return [...this.tasks.values()].filter((task) => task.kind === 'missing-check'
      && task.status !== 'done'
      && (childIds.has(task.caseId) || (record.mergedFrom ?? []).some((id) => id === task.caseId)));
  }

  // ---------------------------------------------------------------- 重复识别

  analyzePair(caseA, caseB) {
    const first = this.#case(caseA);
    const second = this.#case(caseB);
    const relations = [];
    for (const left of first.evidence) {
      for (const right of second.evidence) {
        const relation = this.relation(left, right);
        if (relation.verdict !== 'unrelated') relations.push(relation);
      }
    }
    const mergeable = relations.filter((relation) => relation.verdict === 'mergeable');
    const possible = relations.filter((relation) => relation.verdict === 'possible');
    return {
      cases: [first.id, second.id],
      verdict: mergeable.length ? 'mergeable' : possible.length ? 'possible' : 'unrelated',
      mergeable,
      possible,
      summary: mergeable.length
        ? '证据支持同一次物理起落'
        : possible.length
          ? '只有可能解释，必须保留两种可能'
          : '没有可建立的关系',
    };
  }

  // 询问一份核查还是两份核查。
  askDuplicate({ cases, requestId = null, id = null, question, window = null } = {}) {
    if (!cases?.length) throw new DrillError('重复询问需要至少两笔案件');
    const decisionId = id ?? next('ask');
    const pairs = [];
    for (let i = 0; i < cases.length; i += 1) {
      for (let j = i + 1; j < cases.length; j += 1) {
        pairs.push(this.analyzePair(cases[i], cases[j]));
      }
    }
    const decision = {
      id: decisionId,
      requestId: requestId ?? decisionId,
      kind: 'duplicate-question',
      cases: cases.slice(),
      pairs,
      question: question ?? '这是一份带两个现场观测的核查，还是两份独立的现场核查？',
      window,
      createdAt: this.now(),
      status: 'open',
    };
    this.decisions.set(decisionId, decision);
    this.emit('decision', decision);
    return decision;
  }

  optionsFor(decisionId) {
    const decision = this.decisions.get(decisionId);
    if (!decision) throw new DrillError(`没有派单询问 ${decisionId}`);
    const open = decision.cases.map((id) => this.#case(id));
    const confirmed = open.filter((record) => record.segments.some(
      (segment) => segment.status === 'confirmed'))
      .flatMap((record) => record.segments.filter((segment) => segment.status === 'confirmed')
        .map((segment) => ({ caseId: record.id, area: segment.area })));
    const uncertain = open.filter((record) => record.segments.some(
      (segment) => segment.status === 'possible'))
      .flatMap((record) => record.segments.filter((segment) => segment.status === 'possible')
        .map((segment) => ({ caseId: record.id, area: segment.area })));
    return { confirmed, uncertain };
  }

  // ---------------------------------------------------------------- 两种派单策略

  buildPlans(decisionId) {
    const decision = this.decisions.get(decisionId);
    if (!decision) throw new DrillError(`没有派单询问 ${decisionId}`);
    const { confirmed, uncertain } = this.optionsFor(decisionId);
    const window = decision.window?.window ?? decision.window
      ?? this.parameters.shift?.verifyWindow ?? null;
    const requiredBy = decision.window?.requiredBy
      ?? this.parameters.shift?.bridgeRequiredBy ?? null;
    if (!confirmed.length && !uncertain.length) {
      throw new DrillError('没有可派单的确认或待核分段');
    }
    const sharedArea = confirmed[0]?.area ?? uncertain[0]?.area;
    const sharedStation = stationForArea(sharedArea);
    const stations = [...new Set([...confirmed, ...uncertain].map((segment) => stationForArea(segment.area)))];

    // 策略一：先按范围派共享现场核查，早一步处理已确认的那块。
    const sharedTasks = [{
      key: 'shared-check',
      station: sharedStation,
      area: sharedArea,
      kind: 'shared-check',
      description: `${sharedArea} 共享区域演练核查（范围限于两楼共用段）`,
      emphasis: `先处理已确认的 ${sharedArea} 块；共享核查不是任何一侧的完成单`,
      dueBy: requiredBy,
      mode: 'shared',
    }];
    for (const station of stations) {
      const area = [...confirmed, ...uncertain].map((segment) => segment.area)
        .find((candidate) => stationForArea(candidate) === station && candidate !== sharedArea)
        ?? [...confirmed, ...uncertain].map((segment) => segment.area)
          .find((candidate) => stationForArea(candidate) === station);
      if (!area) continue;
      sharedTasks.push({
        key: `${station}-continuation`,
        station,
        area,
        kind: 'continuation',
        description: `${station === 'east' ? '东楼' : '西楼'}接续：${area} 共享核查后继续自己段的处置`,
        emphasis: station === 'west'
          ? '共享单不能永久替代西段；西段身份若变，重新划分受理与未覆盖项'
          : '共享核查只覆盖共用段；本段后续仍要自己接续',
        dueBy: requiredBy,
        mode: 'continuation',
      });
    }
    const shared = {
      id: `plan:${decisionId}:shared`,
      decisionId,
      requestId: decision.requestId,
      strategy: 'shared-first',
      name: '先按范围派共享现场核查',
      tasks: sharedTasks,
      partition: {
        accepted: confirmed.map((segment) => ({ ...segment, mode: 'shared' })),
        uncovered: uncertain.map((segment) => ({ ...segment, mode: 'continuation' })),
        pendingRepartition: true,
      },
      notes: [
        `先处理已确认的 ${sharedArea} 可早一步到场，但共享单只是范围核查`,
        '身份改变时必须重新划分受理与未覆盖项，不能把共享核查当永久替代',
      ],
      window,
      requiredBy,
    };

    // 策略二：保留有效已确认单，把不确定部分分成两个待核目标。
    const targetAreas = [];
    for (const segment of uncertain) {
      if (!targetAreas.some((item) => item.area === segment.area)) {
        targetAreas.push({ area: segment.area, station: stationForArea(segment.area), source: segment });
      }
    }
    if (targetAreas.length < 2) {
      // 不确定面太窄时至少保留两个责任目标，避免把未定段并回确认单。
      for (const area of new Set(stations.map((station) => confirmed.find(
        (segment) => stationForArea(segment.area) === station)?.area).filter(Boolean))) {
        if (!targetAreas.some((item) => item.area === area)) {
          targetAreas.push({ area, station: stationForArea(area), source: null });
        }
      }
    }
    const preserveTasks = targetAreas.map((target) => ({
      key: `${target.station}-target`,
      station: target.station,
      area: target.area,
      kind: 'verify-target',
      description: `${target.area} 待核目标：用本条盘端证据与时间继续核对第二来源`,
      emphasis: target.station === 'west'
        ? '西段责任归西楼；分段确认前不并入东段'
        : '东段责任归东楼；有效已确认单保留，不以新区段目标替代',
      dueBy: requiredBy,
      mode: 'verify',
    }));
    const preserve = {
      id: `plan:${decisionId}:preserve`,
      decisionId,
      requestId: decision.requestId,
      strategy: 'preserve-confirmed',
      name: '先保有效已确认单，不确定部分分成两个待核目标',
      tasks: preserveTasks,
      partition: {
        accepted: confirmed.map((segment) => ({ ...segment, mode: 'retained' })),
        uncovered: uncertain.map((segment) => ({ ...segment, mode: 'verify-target' })),
        pendingRepartition: true,
      },
      notes: [
        '在分段查验各自确认前保持不同现场责任',
        '两段各自确认后才考虑实际合并，可能需要更晚的实际合并',
        '保留已确认单不等于把不确定段归并',
      ],
      window,
      requiredBy,
    };

    this.plans.set(shared.id, shared);
    this.plans.set(preserve.id, preserve);
    return { decision, plans: [shared, preserve] };
  }

  // 班长在同一个派单请求下实际领到任务和查验重点。
  dispatch(planId, { assign = true } = {}) {
    const plan = this.plans.get(planId);
    if (!plan) throw new DrillError(`没有派单方案 ${planId}`);
    if (plan.dispatched) throw new DrillError('该方案已经派过');
    const option = this.optionsFor(plan.decisionId);
    const created = [];
    for (const item of plan.tasks) {
      let caseId = null;
      if (item.kind === 'shared-check') {
        const record = this.openCase({
          title: `${item.area} 共享区域演练核查（范围核查）`,
          cause: plan.notes.join('；'),
          segments: [{ area: item.area, status: 'possible', basis: [], note: '共享段范围核查，不是完成单' }],
          meta: { planId: plan.id, requestId: plan.requestId, strategy: plan.strategy, shared: true, station: item.station },
        });
        caseId = record.id;
      } else {
        const source = option.confirmed.find((segment) => segment.area === item.area)
          ?? option.uncertain.find((segment) => segment.area === item.area);
        // 每个站的实际现场责任单独立案；即使源自同一案件，也不把两处现场压成一笔。
        const owner = source?.caseId ? this.#case(source.caseId) : null;
        const segment = owner?.segments.find((candidate) => candidate.area === item.area) ?? null;
        const record = this.openCase({
          evidence: owner?.evidence ?? [],
          title: `${item.area} 现场（${item.station === 'west' ? '西楼' : '东楼'}责任单）`,
          cause: owner?.cause ?? plan.notes.join('；'),
          segments: [{
            area: item.area,
            status: segment?.status ?? 'possible',
            basis: segment?.basis ?? [],
            note: `${item.station} 独立受理；与另一楼保持不同现场责任`,
          }],
          meta: {
            planId: plan.id,
            requestId: plan.requestId,
            strategy: plan.strategy,
            station: item.station,
            derivedFrom: owner?.id ?? null,
          },
        });
        caseId = record.id;
      }
      if (!caseId) {
        const record = this.openCase({
          title: `${item.area} 待核目标`,
          cause: plan.notes.join('；'),
          segments: [{ area: item.area, status: 'possible', basis: [], note: '待第二来源核对' }],
          meta: { planId: plan.id, requestId: plan.requestId, strategy: plan.strategy, station: item.station },
        });
        caseId = record.id;
      }
      const task = this.addTask({
        caseId,
        station: item.station,
        area: item.area,
        kind: item.kind,
        emphasis: item.emphasis,
        description: item.description,
        dueBy: item.dueBy,
        planId: plan.id,
        requestId: plan.requestId,
        mode: item.kind === 'shared-check' ? 'shared' : 'verify',
      });
      const record = this.#case(caseId);
      record.taskIds.push(task.id);
      created.push(task);
    }
    if (assign) {
      for (const item of plan.tasks) {
        const deliveryId = next('delivery');
        const delivery = {
          id: deliveryId,
          caseId: null,
          station: item.station,
          area: item.area,
          job: plan.requestId,
          kind: item.kind,
          emphasis: item.emphasis,
          issuedAt: this.now(),
          signed: null,
          received: false,
          queued: true,
          requestId: plan.requestId,
        };
        const task = created.find((candidate) => candidate.station === item.station
          && candidate.area === item.area && candidate.kind === item.kind);
        if (task) {
          delivery.caseId = task.caseId;
          this.deliveries.set(deliveryId, delivery);
          this.#case(task.caseId).deliveryIds.push(deliveryId);
          task.deliveryId = deliveryId;
        }
        this.emit('delivery', delivery);
      }
    }
    plan.dispatched = true;
    plan.dispatchedAt = this.now();
    plan.taskIds = created.map((task) => task.id);
    plan.deliveryIds = [...this.deliveries.values()]
      .filter((delivery) => delivery.requestId === plan.requestId).map((delivery) => delivery.id);
    const byStation = {};
    for (const task of created) {
      (byStation[task.station] ??= []).push({
        ...task,
        delivery: task.deliveryId ? this.deliveries.get(task.deliveryId) : null,
      });
    }
    plan.stationCases = created.map((task) => task.caseId);
    this.emit('dispatch', { plan, tasks: created, byStation });
    return {
      plan,
      requestId: plan.requestId,
      byStation,
      tasks: created,
      stationCases: plan.stationCases,
      partition: plan.partition,
    };
  }

  // 共享方案身份改变后的重新划分：受理项与未覆盖项重排。
  repartition(planId, { evidence = [], reason = '身份改变，共享核查不能再当任何一侧的完成单' } = {}) {
    const plan = this.plans.get(planId);
    if (!plan) throw new DrillError(`没有派单方案 ${planId}`);
    if (!plan.dispatched) throw new DrillError('未派发的方案无法重新划分');
    const result = [];
    for (const task of plan.tasks) {
      const located = evidence.map((id) => this.nodeById.get(id)).filter(Boolean)
        .filter((node) => node.areas?.includes(task.area));
      if (!located.length) continue;
      const caseId = task.caseId ?? null;
      if (caseId) {
        const record = this.cases.get(caseId);
        for (const node of located) {
          if (!record.evidence.includes(node.id)) record.evidence.push(node.id);
          record.segments = mergeSegments([...record.segments, ...this.#defaultSegments([node])]);
        }
      }
      result.push({ taskId: task.id, area: task.area, evidence: located.map((node) => node.id) });
    }
    plan.partition.accepted = plan.partition.accepted.map((segment) => ({
      ...segment, mode: 'repartitioned', reason,
    }));
    plan.partition.pendingRepartition = false;
    plan.repartitionedAt = this.now();
    this.emit('repartition', { plan, result, reason });
    return { plan, result, reason };
  }

  // 恢复后重新识别重复案件：支持才合并，已发生的出勤保留在原现场与起因。
  reconcile({ merge = true } = {}) {
    const open = [...this.cases.values()].filter((record) => record.status === 'open'
      && !record.mergedInto);
    const pairs = [];
    for (let i = 0; i < open.length; i += 1) {
      for (let j = i + 1; j < open.length; j += 1) {
        const analysis = this.analyzePair(open[i].id, open[j].id);
        if (analysis.verdict !== 'unrelated') pairs.push(analysis);
        if (analysis.verdict === 'mergeable' && merge) {
          const merged = this.mergeCases([open[i].id, open[j].id], {
            reason: '恢复后重新识别：证据支持同一次物理起落',
            requestId: 'reconcile',
          });
          pairs.push({ ...analysis, merged: merged.id });
          return { pairs, merged };
        }
      }
    }
    return { pairs, merged: null };
  }

  // ---------------------------------------------------------------- 读回

  cacheLineage(record, node) {
    record.updates ??= [];
    record.updates.push({ at: this.now(), text: `映射 ${node.id} 生效后重新解释分区`, evidence: node.id });
  }

  // 一笔核查在拆分、合并、另立案后仍是一条可追溯的家族。
  family(caseId) {
    const ids = new Set([caseId]);
    const queue = [caseId];
    while (queue.length) {
      const current = this.cases.get(queue.shift());
      if (!current) continue;
      const next = [
        ...(current.splitInto ?? []),
        ...(current.mergedFrom ?? []),
        ...(current.mergedInto ? [current.mergedInto] : []),
        ...(current.splitFrom ? [current.splitFrom] : []),
        ...(current.siblingOf ? [current.siblingOf] : []),
        ...(current.meta?.derivedFrom ? [current.meta.derivedFrom] : []),
      ];
      for (const id of next) {
        if (id && !ids.has(id)) { ids.add(id); queue.push(id); }
      }
      // 反向：谁以当前案件为 derivedFrom / siblingOf / mergedInto。
      for (const candidate of this.cases.values()) {
        if (candidate.meta?.derivedFrom === current.id && !ids.has(candidate.id)) {
          ids.add(candidate.id);
          queue.push(candidate.id);
        }
        if (candidate.siblingOf === current.id && !ids.has(candidate.id)) {
          ids.add(candidate.id);
          queue.push(candidate.id);
        }
        if (candidate.mergedInto === current.id && !ids.has(candidate.id)) {
          ids.add(candidate.id);
          queue.push(candidate.id);
        }
      }
    }
    return [...ids].map((id) => this.cases.get(id)).filter(Boolean);
  }

  familyView(caseId) {
    const family = this.family(caseId);
    const primary = this.#case(caseId);
    const ids = family.map((record) => record.id);
    const deliveries = family.flatMap((record) => record.deliveryIds
      .map((id) => this.deliveries.get(id)).filter(Boolean));
    const attendance = [];
    for (const record of family) {
      for (const item of this.attendanceFor(record.id)) {
        if (!attendance.some((other) => other.id === item.id)) attendance.push(item);
      }
    }
    const taskSeen = new Set();
    const tasks = [];
    for (const record of family) {
      for (const task of this.tasks.values()) {
        if (taskSeen.has(task.id)) continue;
        if (task.caseId === record.id || task.preservedCaseId === record.id) {
          taskSeen.add(task.id);
          tasks.push(task);
        }
      }
    }
    return {
      root: caseId,
      primary: this.caseView(caseId),
      cases: family.map((record) => ({
        id: record.id,
        title: record.title,
        status: record.status,
        mergedInto: record.mergedInto,
        splitInto: record.splitInto,
        splitFrom: record.splitFrom ?? null,
        meta: { station: record.meta?.station ?? null, derivedFrom: record.meta?.derivedFrom ?? null },
        segments: record.segments,
      })),
      deliveries: deliveries
        .filter((delivery, index, all) => all.findIndex((other) => other.id === delivery.id) === index)
        .map((delivery) => ({
          id: delivery.id, caseId: delivery.caseId, station: delivery.station,
          area: delivery.area, kind: delivery.kind, job: delivery.job,
          emphasis: delivery.emphasis, issuedAt: delivery.issuedAt,
          signed: delivery.signed ? { ...delivery.signed } : null,
          received: delivery.received === true, drill: true,
        })),
      attendance: attendance.map((item) => ({
        ...item,
        reaches: item.action === 'notified'
          ? '收到通知后由值守台登记已通知'
          : item.action === 'arrived' ? '人员实际到场' : '现场观测',
        preservedFrom: item.originalCase ?? item.reassignedFrom ?? null,
      })),
      missingChecks: tasks.filter((task) => task.kind === 'missing-check' && task.status !== 'done'),
      outstanding: tasks.filter((task) => task.status !== 'done'),
    };
  }

  caseView(caseId, { asOf = null } = {}) {
    const record = this.#case(caseId);
    const attendance = this.attendanceFor(caseId);
    const children = (record.mergedFrom ?? []).map((id) => this.cases.get(id)).filter(Boolean);
    const splits = (record.splitInto ?? []).map((id) => this.cases.get(id)).filter(Boolean);
    const deliveries = (record.deliveryIds ?? []).map((id) => this.deliveries.get(id)).filter(Boolean);
    const childDeliveries = children.flatMap((child) => child.deliveryIds
      .map((id) => this.deliveries.get(id)).filter(Boolean));
    return {
      id: record.id,
      title: record.title,
      cause: record.cause,
      status: record.status,
      mergedInto: record.mergedInto,
      mergedFrom: record.mergedFrom,
      splitFrom: record.splitFrom ?? null,
      splitInto: record.splitInto,
      openedAt: record.openedAt,
      closedAt: record.closedAt ?? null,
      segments: record.segments.map((segment) => ({ ...segment })),
      evidence: record.evidenceSnapshot.map((item) => ({
        id: item.id,
        kind: item.kind,
        at: asOf === null || item.at <= asOf ? item.at : null,
        raw: item.raw,
        interpretation: {
          text: item.text,
          time: item.time,
          reasons: item.reasons,
          resetEffect: item.resetEffect,
        },
        visibleAtOpening: item.at <= record.openedAt,
      })),
      liveEvidence: record.evidence.map((id) => {
        const node = this.nodeById.get(id);
        return { id, state: node?.state ?? null, resets: node?.resets ?? [] };
      }),
      deliveries: [...deliveries, ...childDeliveries].map((delivery) => ({
        ...delivery,
        received: delivery.received === true,
        signed: delivery.signed ? { ...delivery.signed } : null,
      })),
      attendance: attendance.map((item) => ({
        ...item,
        // 收到中心通知与实际到场明确分开。
        reaches: item.action === 'notified'
          ? '收到通知后由值守台登记已通知'
          : item.action === 'arrived' ? '人员实际到场' : '现场观测',
        preservedFrom: item.originalCase ?? item.reassignedFrom ?? null,
      })),
      tasks: [...this.tasks.values()].filter((task) => {
        const recordIds = new Set([caseId, ...(record.mergedFrom ?? [])]);
        return recordIds.has(task.caseId) && (task.caseId === caseId || record.mergedFrom?.includes(task.caseId));
      }).map((task) => ({ ...task })),
      outstanding: this.outstanding(caseId),
      missingChecks: this.missingChecks(caseId),
      children,
      splits,
      preservedAttendance: (record.preservedAttendance ?? []).map((item) => ({ ...item })),
    };
  }
}

export function mergeSegments(segments) {
  const byArea = new Map();
  const rank = { possible: 0, unknown: 1, cleared: 2, confirmed: 3 };
  for (const segment of segments) {
    if (!segment?.area) continue;
    const current = byArea.get(segment.area);
    if (!current) {
      byArea.set(segment.area, { ...segment, basis: [...(segment.basis ?? [])] });
      continue;
    }
    current.status = rank[segment.status] >= rank[current.status] ? segment.status : current.status;
    current.basis = [...new Set([...current.basis, ...(segment.basis ?? [])])];
    if (segment.note && !current.note) current.note = segment.note;
  }
  return [...byArea.values()];
}

export function stationForArea(area) {
  const name = text(area);
  if (name.includes('west')) return 'west';
  if (name.includes('east')) return 'east';
  return name.includes('annex') ? 'west' : 'east';
}
