// 本机现场控制端：推进时钟、注入点/分区状态、断/复、重启、查收到请求。
import { connectLines } from './wire.mjs';

export async function startController(port) {
  const peer = await connectLines(port);
  const waiting = [];
  peer.on('message', (message) => {
    const index = waiting.findIndex((item) => item.predicate(message));
    if (index >= 0) {
      const [item] = waiting.splice(index, 1);
      item.resolve(message);
    }
  });
  const request = (object) => peer.send(object);
  const await_ = (predicate, timeout = 1500) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = waiting.findIndex((item) => item.predicate === predicate);
      if (index >= 0) waiting.splice(index, 1);
      reject(new Error('控制端等待超时'));
    }, timeout);
    waiting.push({ predicate, resolve: (message) => { clearTimeout(timer); resolve(message); } });
  });
  return {
    peer,
    advance(to) {
      const promise = await_((message) => message.type === 'advance');
      request({ op: 'advance', to });
      return promise;
    },
    inject(device, kind, body) {
      const promise = await_((message) => message.type === 'control' && message.op === 'inject');
      request({ op: 'inject', device, kind, body });
      return promise;
    },
    isolate(device, op = 'isolate') {
      const promise = await_((message) => message.type === 'control');
      request({ op, device });
      return promise;
    },
    resume(device) { return this.isolate(device, 'resume'); },
    restart(device) {
      const promise = await_((message) => message.type === 'control');
      request({ op: 'restart', device });
      return promise;
    },
    dropReply(device) {
      const promise = await_((message) => message.type === 'control');
      request({ op: 'drop-reply', device });
      return promise;
    },
    commands() {
      const promise = await_((message) => message.type === 'commands');
      request({ op: 'commands' });
      return promise;
    },
    close() { peer.close(); },
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
