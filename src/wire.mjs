// 设备的三种本地传输：换行 JSON(line)、两字节大端长度(binary)、单报文 JSON(udp)。
// 台架不从数据块推消息边界，所以这里只按文档定义做流式解码。
import { createConnection, createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';

export const LIMIT = 16384;
export const HOST = '127.0.0.1';

export function pack(mode, object) {
  const payload = Buffer.from(JSON.stringify(object));
  if (payload.length > LIMIT) throw new Error('报文超过本机合成台架上限');
  if (mode === 'udp') return payload;
  if (mode === 'line') return Buffer.concat([payload, Buffer.from('\n')]);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(payload.length);
  return Buffer.concat([size, payload]);
}

export function unpack(mode, deliver) {
  if (mode === 'udp') return (packet) => deliver(JSON.parse(packet.toString('utf8')));
  let buffered = Buffer.alloc(0);
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      const prefix = mode === 'binary' ? 2 : 0;
      if (buffered.length < prefix) return;
      const end = prefix ? prefix + buffered.readUInt16BE() : buffered.indexOf(10);
      if (end > LIMIT + prefix || (end < 0 && buffered.length > LIMIT)) throw new Error('报文过长');
      if (end < 0) return;
      const next = end + (prefix ? 0 : 1);
      if (buffered.length < next) return;
      const block = buffered.subarray(prefix, end);
      buffered = buffered.subarray(next);
      if (block.length) deliver(JSON.parse(block.toString('utf8')));
    }
  };
}

let requestSequence = 0;
export function nextRequestId(prefix = 'req') {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

// 设备连接：只面向本机台架。hello/listen -> read -> 持续推送。
export class DeviceLink extends EventEmitter {
  constructor({ id, mode, port, connect = true }) {
    super();
    this.id = id;
    this.mode = mode;
    this.port = port;
    this.socket = null;
    this.udp = null;
    this.closed = true;
    this.ready = false;
    this.lastBoot = null;
    this.cursor = 0;
    this.hello = null;
    this.reconnectTimer = null;
    this.shouldRun = false;
    if (connect) this.start();
  }

  start() {
    this.shouldRun = true;
    this._connect();
  }

  _connect() {
    if (!this.shouldRun) return;
    if (this.mode === 'udp') return this._connectUdp();
    const socket = createConnection({ port: this.port, host: HOST });
    this.socket = socket;
    socket.setNoDelay?.(true);
    socket.on('connect', () => {
      this.closed = false;
      this.ready = false;
      this.emit('open');
      const handshake = this.id === 'map'
        ? { op: 'listen', id: nextRequestId('listen') }
        : { op: 'hello', id: nextRequestId('hello') };
      this.send(handshake);
    });
    socket.on('data', unpack(this.mode, (message) => this._message(message)));
    socket.on('error', (error) => this.emit('link-error', error));
    socket.on('close', () => {
      this.closed = true;
      this.ready = false;
      this.emit('down');
      this._scheduleReconnect();
    });
  }

  _connectUdp() {
    const socket = createSocket('udp4');
    this.udp = socket;
    socket.on('message', (data) => {
      try {
        this._message(JSON.parse(data.toString('utf8')));
      } catch {
        // 无法解码的本地数据报不进入领域层。
      }
    });
    socket.on('error', (error) => this.emit('link-error', error));
    socket.bind(0, HOST, () => {
      this.closed = false;
      this.ready = false;
      this.emit('open');
      this.send({ op: 'listen', id: nextRequestId('listen') });
    });
  }

  send(object) {
    if (this.mode === 'udp') {
      if (!this.udp) return;
      this.udp.send(pack('udp', object), this.port, HOST);
      return;
    }
    if (!this.socket || this.closed) return;
    this.socket.write(pack(this.mode, object));
  }

  read({ boot = this.lastBoot, after = this.cursor } = {}) {
    const id = nextRequestId('read');
    this.send({ op: 'read', id, boot, after });
    return id;
  }

  _message(message) {
    if (message.type === 'hello') {
      this.ready = true;
      this.hello = message;
      this.lastBoot = message.boot;
      this.emit('hello', message);
      this.read({ boot: message.boot, after: this.cursor });
      return;
    }
    if (message.type === 'history') {
      if (message.gap) {
        // 跨代次的历史不能沿用旧 cursor 解释。
        this.cursor = 0;
        this.emit('gap', message);
      }
      for (const event of message.events ?? []) this._event(event);
      for (const receipt of message.receipts ?? []) this.emit('receipt', receipt);
      this.emit('history', message);
      return;
    }
    if (message.type === 'received') {
      this.emit('receipt', message);
      return;
    }
    if (message.type === 'unsupported' || message.type === 'unknown-device' ||
        message.type === 'invalid-operation') {
      this.emit('rejected', message);
      return;
    }
    if (message.device && message.kind) {
      this._event(message);
      return;
    }
    this.emit('message', message);
  }

  _event(event) {
    if (event.boot === this.lastBoot) this.cursor = Math.max(this.cursor, event.index);
    this.emit('event', event);
    this.emit('message', event);
  }

  _scheduleReconnect() {
    if (!this.shouldRun || this.mode === 'udp' || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, 100);
  }

  close() {
    this.shouldRun = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.mode === 'udp') {
      this.closed = true;
      this.udp?.close();
      this.udp = null;
    } else {
      this.socket?.destroy();
      this.socket = null;
      this.closed = true;
    }
  }
}

export function packLine(object) {
  return pack('line', object);
}

// 值守台 <-> 中心 的本机协议：同样是换行 JSON，但加 application 层 id 与回执。
export class LinePeer extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    socket.setNoDelay?.(true);
    socket.on('data', unpack('line', (message) => this.emit('message', message)));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.closed = true;
      this.emit('close');
    });
  }

  send(object) {
    if (this.closed) return false;
    this.socket.write(packLine(object));
    return true;
  }

  close() {
    this.socket.destroy();
  }
}

export async function listenLines(onPeer) {
  const server = createServer((socket) => {
    const peer = new LinePeer(socket);
    onPeer(peer);
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  return {
    port: server.address().port,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function connectLines(port) {
  const socket = createConnection({ port, host: HOST });
  await once(socket, 'connect');
  return new LinePeer(socket);
}

export { once };
