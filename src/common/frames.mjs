import { randomUUID } from 'node:crypto';

// 帧与传输封装遵循 docs/capture.md 的约定：
// 帧由 (source, boot, seq) 标识；重传更换 deliveryId、保留原帧。
export const newDeliveryId = () => `d_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

export function makeEnvelope(frame, receivedAtMs, deliveryId = newDeliveryId()) {
  return { deliveryId, receivedAtMs, frame };
}

export const frameKey = (frame) => `${frame.source}|${frame.boot}|${frame.seq}`;

export function validateEnvelope(envelope) {
  const { deliveryId, receivedAtMs, frame } = envelope ?? {};
  if (typeof deliveryId !== 'string' || !Number.isSafeInteger(receivedAtMs)
    || !frame || !Number.isSafeInteger(frame.observedAtMs) || !Number.isSafeInteger(frame.seq)
    || ![frame.source, frame.boot, frame.kind].every((value) => typeof value === 'string' && value.length)
    || !frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) {
    throw new Error('封装字段或设备帧字段无效');
  }
  return envelope;
}
