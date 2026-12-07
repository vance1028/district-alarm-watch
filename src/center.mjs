// 演练中心：连接本机合成盘、纪律化解释来件、生成演练案件并接两处值守台。
// 这里没有真实平台调用；所有通知都是演练通知。
import { EventEmitter } from 'node:events';
import { DeviceLink, listenLines, HOST } from './wire.mjs';
import { DrillStore, DrillError } from './store.mjs';

const WATCH_DEVICES = new Set(['east', 'west']);

export async function createCenter({ fixture, store = null, quiet = true } = {}) {
  const drill = store ?? new DrillStore(fixture?.parameters ?? {});
  const center = new EventEmitter();
  center.store = drill;
  center.fixture = fixture;
  center.clients = new Map();
  center.inbox = new Map();
  center.outbox = new Map();
  center.log = [];
  center.quiet = quiet;

  const record = (kind, detail) => {
    center.log.push({ at: drill.now(), kind, detail });
    if (!quiet) center.emit('log', { kind, detail });
  };

  const ports = {};
  for (const device of fixture?.devices ?? []) ports[device.id] = device.port ?? null;

  // 独立合成盘：本机台架在 fixture 中给出端口。没有端口的设备只作为配置。
  const links = new Map();
  center.links = links;
  const attach = (id, port, mode) => {
    if (!port) return;
    const link = new DeviceLink({ id, mode, port });
    links.set(id, link);
    link.on('event', (event) => {
      try {
        if (WATCH_DEVICES.has(id)) {
          drill.ingestWatchLog(event);
          record('watch-log', `值守端日志 ${event.body?.action ?? '?'} ${event.body?.job ?? ''}`);
        } else {
          const node = drill.ingest(event);
          record('evidence', `${node.id} ${node.kind}`);
        }
      } catch (error) {
        record('reject', error.message);
        center.emit('error-ingest', error);
      }
    });
    link.on('hello', (message) => {
      record('device-hello', `${id} boot ${message.boot}`);
      drill.deviceBoots.set(id, message.boot);
      center.emit('device', { id, boot: message.boot, state: 'hello' });
    });
    link.on('gap', (message) => {
      record('gap', `${id} 历史读回 gap=${message.gap}`);
      center.emit('device-gap', { id, message });
    });
    link.on('down', () => {
      record('device-down', id);
      center.emit('device', { id, boot: link.lastBoot, state: 'down' });
    });
  };
  for (const [id, mode] of [['point', 'line'], ['zone', 'binary'], ['map', 'udp']]) {
    attach(id, ports[id], mode);
  }
  for (const id of ['east', 'west']) {
    const profile = fixture?.devices?.find((device) => device.id === id);
    attach(id, ports[id], profile?.mode ?? 'line');
  }

  // 中心 <-> 值守台 的本机线路。
  const server = await listenLines((peer) => {
    peer.on('message', (message) => handleStationMessage(peer, message));
    peer.on('close', () => {
      for (const [name, entry] of center.clients) {
        if (entry.peer === peer) {
          entry.online = false;
          center.emit('station-offline', { station: name });
        }
      }
    });
  });
  center.port = server.port;

  function handleStationMessage(peer, message) {
    if (message.type === 'identify') {
      const station = String(message.station);
      const entry = center.clients.get(station) ?? { queue: [], online: false };
      entry.peer = peer;
      entry.online = true;
      center.clients.set(station, entry);
      peer.station = station;
      record('station-join', station);
      peer.send({ type: 'welcome', station, state: stationState(station) });
      for (const pending of entry.queue.splice(0)) peer.send(pending);
      center.emit('station-online', { station });
      return;
    }
    if (peer.station === undefined) {
      peer.send({ type: 'error', id: message.id, message: '值守台尚未标识' });
      return;
    }
    const station = peer.station;
    try {
      if (message.type === 'sign') {
        const delivery = drill.sign(message.deliveryId, {
          station,
          signature: message.signature,
          at: message.at ?? drill.now(),
        });
        record('signed', `${station} ${delivery.id}`);
        peer.send({ type: 'ack', id: message.id, ok: true, delivery: deliveryView(delivery) });
        center.emit('signed', delivery);
        return;
      }
      if (message.type === 'action') {
        const item = drill.recordAction({
          caseId: message.caseId ?? null,
          station,
          action: message.action,
          area: message.area,
          job: message.job ?? null,
          note: message.note ?? '',
          at: message.at ?? drill.now(),
          source: message.localOnly ? 'station-queued' : 'station',
          recordId: message.localId ?? null,
        });
        record('station-action', `${station} ${item.action} ${item.area}`);
        peer.send({ type: 'ack', id: message.id, ok: true, attendance: item });
        center.emit('attendance', item);
        return;
      }
      if (message.type === 'sync') {
        peer.send({ type: 'state', state: stationState(station), tasks: taskView(station) });
        return;
      }
      peer.send({ type: 'error', id: message.id, message: `未知操作 ${message.type}` });
    } catch (error) {
      record('station-error', error.message);
      peer.send({ type: 'error', id: message.id, message: error.message });
    }
  }

  function stationState(station) {
    const tasks = drill.tasksForStation(station);
    const deliveries = [...drill.deliveries.values()].filter((delivery) => delivery.station === station);
    return {
      station,
      at: drill.now(),
      online: center.clients.get(station)?.online ?? false,
      tasks: tasks.map((task) => taskView(station, task)),
      deliveries: deliveries.map(deliveryView),
      pendingSign: deliveries.filter((delivery) => !delivery.signed).map((delivery) => delivery.id),
      window: windowState(),
    };
  }

  function taskView(station, task = null) {
    const items = task ? [task] : drill.tasksForStation(station);
    return items.map((item) => {
      const record = drill.cases.get(item.caseId);
      return {
        ...item,
        caseTitle: record?.title ?? null,
        caseCause: record?.cause ?? null,
        delivery: item.deliveryId ? deliveryView(drill.deliveries.get(item.deliveryId)) : null,
      };
    });
  }

  function deliveryView(delivery) {
    if (!delivery) return null;
    const record = drill.cases.get(delivery.caseId);
    return {
      ...delivery,
      caseTitle: record?.title ?? null,
      caseCause: record?.cause ?? null,
    };
  }

  function windowState() {
    const shift = drill.parameters.shift ?? {};
    const window = shift.verifyWindow ?? null;
    const now = drill.now();
    return {
      now,
      verifyWindow: window,
      usable: window ? now >= window[0] && now <= window[1] : null,
      slots: shift.verifySlots ?? null,
      secondSourceBy: window ? window[1] : null,
      requiredBy: shift.bridgeRequiredBy ?? null,
      slate: shift.nominalRoute ?? null,
    };
  }

  center.stationState = stationState;
  center.windowState = windowState;

  function send(station, message) {
    const entry = center.clients.get(station);
    if (entry?.online && entry.peer) {
      entry.peer.send(message);
      return 'sent';
    }
    const queue = center.clients.get(station) ?? { queue: [], online: false };
    center.clients.set(station, queue);
    queue.queue.push(message);
    return 'queued';
  }
  center.sendToStation = send;

  // 所有新通知只发给对应值守台，并且标记为演练。
  drill.on('delivery', (delivery) => {
    const message = {
      type: 'delivery',
      id: delivery.id,
      delivery: {
        ...deliveryView(delivery),
        drill: true,
      },
    };
    const outcome = send(delivery.station, message);
    record('delivery', `${delivery.id} -> ${delivery.station} (${outcome})`);
  });

  drill.on('task', (task) => {
    send(task.station, {
      type: 'task',
      task: { ...taskView(task.station, task)[0], drill: true },
    });
  });

  drill.on('case-update', (record) => {
    center.emit('case-update', record);
  });

  // 从真实收到的事件开始一笔新核查。
  center.startCaseFromLive = ({ evidence, ...options } = {}) => {
    const ids = evidence ?? drill.nodes
      .filter((node) => !['mapping', 'sample', 'informational'].includes(node.kind))
      .filter((node) => ![...drill.cases.values()].some((record) => record.evidence.includes(node.id)))
      .map((node) => node.id);
    if (!ids.length) throw new DrillError('没有可用于新建核查的原始来件');
    const created = drill.openCase({ evidence: ids, ...options });
    record('case-open', `${created.id} ${created.title}`);
    return created;
  };

  center.caseView = (caseId, options) => drill.caseView(caseId, options);
  center.address = { stations: HOST + ':' + server.port, port: server.port };

  center.close = async () => {
    for (const link of links.values()) link.close();
    await server.close();
  };

  return center;
}

export function watchDeviceModes(fixture) {
  return fixture.devices.filter((device) => WATCH_DEVICES.has(device.id))
    .map((device) => ({ id: device.id, mode: device.mode }));
}
