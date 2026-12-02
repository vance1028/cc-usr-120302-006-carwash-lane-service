import { readCapture } from './read-capture.mjs';

const capture = process.argv[2] ?? new URL('../fixtures/capture.ndjson', import.meta.url);
const envelopes = readCapture(capture);
const types = new Map();
for (const { frame } of envelopes) {
  types.set(frame.kind, (types.get(frame.kind) ?? 0) + 1);
}
process.stdout.write(JSON.stringify({ 投递数: envelopes.length, 消息类型: Object.fromEntries(types) }, null, 2) + '\n');
