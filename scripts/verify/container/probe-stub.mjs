// In-container probe: proves the local deterministic model stub answers both
// streaming and non-streaming chat completions identically on repeated calls.
import { STUB_MODEL_ID, STUB_REPLY } from './stub-model.mjs';

const base = process.env.MIRA_STUB_URL ?? 'http://127.0.0.1:4010';
const checks = {};
function assert(condition, message) {
  if (!condition) throw new Error(message);
  checks[message] = 'ok';
}
async function call(pathname, init) {
  const response = await fetch(base + pathname, init);
  const text = await response.text();
  return { status: response.status, contentType: response.headers.get('content-type'), text };
}
try {
  const health = await call('/healthz');
  assert(health.status === 200, 'healthz returns 200');
  assert(JSON.parse(health.text).model === STUB_MODEL_ID, 'healthz names the deterministic model');
  const models = await call('/v1/models');
  assert(models.status === 200 && JSON.parse(models.text).data.some((m) => m.id === STUB_MODEL_ID), 'models lists the deterministic model');

  const request = { model: STUB_MODEL_ID, messages: [{ role: 'user', content: 'Say the stub marker.' }], stream: false };
  const first = await call('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer local-stub-key' }, body: JSON.stringify(request) });
  const second = await call('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer local-stub-key' }, body: JSON.stringify(request) });
  assert(first.status === 200, 'non-streaming completion returns 200');
  assert(JSON.parse(first.text).choices?.[0]?.message?.content === STUB_REPLY, 'non-streaming completion returns the deterministic reply');
  assert(first.text === second.text, 'repeated non-streaming completions are byte-identical');

  const streamed = await call('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer local-stub-key' }, body: JSON.stringify({ ...request, stream: true, stream_options: { include_usage: true } }) });
  assert(streamed.status === 200 && /text\/event-stream/.test(streamed.contentType ?? ''), 'streaming completion is an event stream');
  const frames = streamed.text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
  assert(frames.includes('[DONE]'), 'streaming completion terminates with [DONE]');
  const chunks = frames.filter((frame) => frame !== '[DONE]').map((frame) => JSON.parse(frame));
  assert(chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join('') === STUB_REPLY, 'streamed deltas assemble the deterministic reply');

  process.stdout.write(JSON.stringify({ ok: true, at: new Date().toISOString(), base, model: STUB_MODEL_ID, deterministicReply: STUB_REPLY, checks, samples: { completion: JSON.parse(first.text), stream: streamed.text } }, null, 2) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, base, model: STUB_MODEL_ID, checks, error: String(error?.stack ?? error) }, null, 2) + '\n');
  process.exitCode = 1;
}
