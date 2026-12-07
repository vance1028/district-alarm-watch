// 值守台：可以是带本机授权签认的路由端，也可以只是一个文本值守口。
// 关键行为是断联期间仍能：登记已通知、实际到岗、核对区域、写现场结论，
// 并把这些动作在队列里保留，重连后按本地记录顺序补交。
import { EventEmitter } from 'node:events';
import { connectLines, nextRequestId } from './wire.mjs';

export async function startStation({ station, port, onEvent = () => {} }) {
  let peer = null;
  let connected = false;
  const pending = [];
  const local = [];
  const delivered = [];
  const signedLocal = new Set();
  const stationName = station;
  let requestSequence = 0;
  const localId = () => `${stationName}-local-${++requestSequence}`;

  const emit = (type, detail) => onEvent({ type, station: stationName, ...detail });

  function attach(current) {
    peer = current;
    connected = true;
    peer.on('message', async (message) => {
      if (message.type === 'welcome' || message.type === 'state') {
        emit('state', { state: message.state ?? message });
        return;
      }
      if (message.type === 'delivery') {
        delivered.push(message.delivery);
        emit('delivery', { delivery: message.delivery });
        return;
      }
      if (message.type === 'task') {
        emit('task', { task: message.task });
        return;
      }
      if (message.type === 'ack' || message.type === 'error') {
        emit(message.type, message);
        const index = pending.findIndex((item) => item.requestId === message.id);
        if (index >= 0) {
          const [item] = pending.splice(index, 1);
          if (message.type === 'ack') emit('flushed', { item, reply: message });
          else emit('flush-failed', { item, reply: message });
        }
        return;
      }
      emit('message', message);
    });
    peer.on('close', () => {
      connected = false;
      peer = null;
      emit('offline', {});
    });
    peer.send({ type: 'identify', station: stationName });
    flush();
    return peer;
  }

  function send(message) {
    const requestId = nextRequestId(`${stationName}-req`);
    const entry = { ...message, id: message.id ?? requestId, requestId };
    if (connected && peer) {
      peer.send(entry);
    } else {
      pending.push(entry);
      emit('queued', { item: entry });
    }
    return requestId;
  }

  function flush() {
    if (!connected || !peer) return;
    const queue = pending.splice(0);
    for (const item of queue) {
      peer.send(item);
      emit('flushing', { item });
    }
  }

  async function connect() {
    if (peer && connected) return peer;
    try {
      const current = await connectLines(port);
      return attach(current);
    } catch (error) {
      connected = false;
      emit('connect-failed', { error: error.message });
      return null;
    }
  }

  function disconnect() {
    connected = false;
    peer?.close();
    peer = null;
    emit('offline', {});
  }

  // ---- 演练动作；断联时不拒绝，先登记本地，再排队。----

  function sign(deliveryId, { at = null, signature = null } = {}) {
    if (signedLocal.has(deliveryId)) throw new Error('本台已签认该通知');
    signedLocal.add(deliveryId);
    const record = {
      localId: localId(),
      deliveryId,
      station: stationName,
      signature: signature ?? `${stationName}:${deliveryId}`,
      at,
    };
    local.push({ kind: 'sign', ...record });
    emit('local-sign', record);
    send({ type: 'sign', deliveryId, signature: record.signature, at });
    return record;
  }

  function action({ caseId = null, deliveryId = null, action: act, area, note = '', at = null }) {
    const record = {
      localId: localId(),
      caseId,
      deliveryId,
      action: act,
      area,
      note,
      at,
      station: stationName,
      recordedOffline: !connected,
    };
    local.push({ kind: 'action', ...record });
    emit('local-action', record);
    // 断联时 localOnly 只表示“本地已登记”，重连后仍然补交，不丢动作。
    send({
      type: 'action',
      localId: record.localId,
      caseId: caseId ?? undefined,
      job: deliveryId ?? undefined,
      action: act,
      area,
      note,
      at,
      localOnly: !connected,
    });
    return record;
  }

  function notified({ caseId, area, note = '', at = null, deliveryId = null }) {
    return action({ caseId, deliveryId, action: 'notified', area, note, at });
  }

  function arrived({ caseId, area, note = '', at = null, deliveryId = null }) {
    return action({ caseId, deliveryId, action: 'arrived', area, note, at });
  }

  function observed({ caseId, area, note, at = null, deliveryId = null }) {
    // 现场结论优先本地落账，中心受理后才算完成。
    return action({ caseId, deliveryId, action: 'observed', area, note, at });
  }

  return {
    station: stationName,
    connect,
    disconnect,
    send,
    flush,
    sign,
    notified,
    arrived,
    observed,
    action,
    get pending() { return pending.slice(); },
    get local() { return local.slice(); },
    get delivered() { return delivered.slice(); },
    get connected() { return connected; },
    close() { disconnect(); },
  };
}
