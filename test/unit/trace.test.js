'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { init } = require('../..');

const first = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const second = '00-11111111111111111111111111111111-2222222222222222-00';

function setup() {
  const warnings = [];
  const node = new EventEmitter();
  node.id = 'trace';
  node.status = () => {};
  node.warn = (line) => warnings.push(line);
  const trace = init({ settings: {}, log: {}, events: new EventEmitter() }, { domain: 'trace' }).bind(node).trace;
  return { trace, warnings, node };
}

test('bound trace extracts string or Buffer, injects unchanged, and isolates messages', () => {
  const { trace } = setup();
  const one = { payload: 1, redkern: { kafka: { topic: 't' } } };
  const two = { payload: 2 };
  assert.equal(trace.extract(one, { TraceParent: Buffer.from(first) }), true);
  assert.equal(trace.extract(two, { traceparent: second }), true);
  assert.deepEqual(one.redkern, { kafka: { topic: 't' }, trace: { traceparent: first } });
  assert.deepEqual(two.redkern.trace, { traceparent: second });
  const carrier = { other: 'keep' };
  assert.equal(trace.inject(one, carrier), true);
  assert.deepEqual(carrier, { other: 'keep', traceparent: first });
  assert.equal(one.payload, 1);
  assert.equal(trace.inject(two, carrier), false);
  assert.equal(carrier.traceparent, first);
  assert.equal(trace.inject(one, { TraceParent: second }), false);
});

test('trace clears stale contexts, rejects malformed or ambiguous values without leaking them', async () => {
  const { trace, warnings, node } = setup();
  const msg = { redkern: { kafka: 1, trace: { traceparent: first } } };
  assert.equal(trace.extract(msg, {}), false);
  assert.deepEqual(msg.redkern, { kafka: 1 });
  for (const header of [
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    first.toUpperCase(), `${first}-extra`, ` ${first}`, first.replace(/^00/, '01'),
    [first], null
  ]) {
    msg.redkern.trace = { traceparent: first };
    assert.equal(trace.extract(msg, { traceparent: header }), false);
    assert.equal(msg.redkern.trace, undefined);
  }
  assert.equal(trace.extract(msg, { TraceParent: first, traceparent: second }), false);
  assert.equal(trace.inject({ redkern: { trace: { traceparent: 'secret-invalid' } } }, {}), false);
  assert.equal(trace.inject({ redkern: {} }, {}), false);
  assert.equal(trace.extract({ redkern: 'invalid' }, { traceparent: first }), false);
  assert.throws(() => trace.extract(null, {}), TypeError);
  assert.throws(() => trace.inject({}, []), TypeError);
  await new Promise((resolve) => node.emit('close', false, resolve));
  assert.ok(warnings.length > 0);
  assert.ok(warnings.every((message) => message.includes('TRACE_CONTEXT_INVALID')));
  assert.ok(warnings.every((message) => !message.includes(first) && !message.includes('secret-invalid')));
});
