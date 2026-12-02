import { readFileSync } from 'node:fs';

export function readCapture(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim() !== '')
    .map((line, index) => {
      try {
        const envelope = JSON.parse(line);
        const { deliveryId, receivedAtMs, frame } = envelope;
        if (typeof deliveryId !== 'string' || !Number.isSafeInteger(receivedAtMs)
            || !frame || !Number.isSafeInteger(frame.observedAtMs)
            || !Number.isSafeInteger(frame.seq)
            || ![frame.source, frame.boot, frame.kind].every(value => typeof value === 'string' && value.length)
            || !frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) {
          throw new Error('封装字段或设备帧字段无效');
        }
        return envelope;
      } catch (error) {
        throw new Error(`第 ${index + 1} 行采集资料无效：${error.message}`, { cause: error });
      }
    });
}
