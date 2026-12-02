import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readCapture } from '../tools/read-capture.mjs';

const fixtures = new URL('../fixtures/', import.meta.url);
const capture = readCapture(new URL('capture.ndjson', fixtures));

test('接收原件保留原始帧，复传仅改变传输封装', () => {
  assert.equal(new Set(capture.map(event => event.deliveryId)).size, capture.length);
  const retry = capture.find(event => event.deliveryId.startsWith('retry-'));
  const original = capture.find(event => event.deliveryId !== retry.deliveryId
    && event.frame.source === retry.frame.source && event.frame.boot === retry.frame.boot
    && event.frame.seq === retry.frame.seq);
  assert.deepEqual(retry.frame, original?.frame);
  assert.ok(retry.receivedAtMs > original.receivedAtMs);
});

test('接收顺序与观测顺序有真实差异', () => {
  assert.ok(capture.every((event, i) => i === 0 || capture[i - 1].receivedAtMs <= event.receivedAtMs));
  assert.ok(capture.some((event, i) => i > 0 && capture[i - 1].frame.observedAtMs > event.frame.observedAtMs));
  const profiles = JSON.parse(readFileSync(new URL('profiles.json', fixtures), 'utf8'));
  assert.ok(Object.keys(profiles).length >= 3);
});

const manifestFile = new URL('package-manifest.json', fixtures);
if (existsSync(manifestFile)) {
  test('合成固件目录的包块长度和摘要匹配原文件', () => {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    for (const parts of Object.values(manifest)) {
      for (const { file, bytes, sha256 } of Object.values(parts)) {
        const data = readFileSync(new URL('../' + file, fixtures));
        assert.equal(data.length, bytes);
        assert.equal(createHash('sha256').update(data).digest('hex'), sha256);
      }
    }
  });
}
