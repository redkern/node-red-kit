'use strict';

/**
 * @typedef {{ traceparent: string }} TraceContext
 * @typedef {{ redkern?: { trace?: TraceContext, [key: string]: unknown }, [key: string]: unknown }} TraceMessage
 * @typedef {Record<string, unknown>} TraceCarrier
 */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);
}

/** @param {unknown} value @returns {value is string} */
function isTraceparent(value) {
  if (typeof value !== 'string' || !/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value)) return false;
  const [, traceId, parentId] = value.split('-');
  return !/^0+$/.test(traceId) && !/^0+$/.test(parentId);
}

/** @param {{ warn: (message: string, options: { key: string }) => void }} log */
function createTrace(log) {
  function invalid(reason) {
    log.warn(`TRACE_CONTEXT_INVALID: ${reason}`, { key: 'TRACE_CONTEXT_INVALID' });
    return false;
  }

  function checkArguments(msg, carrier) {
    if (!isObject(msg) || !isObject(carrier)) throw new TypeError('trace message and carrier must be objects');
  }

  return {
    /** @param {import('./trace.js').TraceMessage} msg @param {import('./trace.js').TraceCarrier} carrier */
    extract(msg, carrier) {
      checkArguments(msg, carrier);
      if (msg.redkern !== undefined && !isObject(msg.redkern)) return invalid('invalid message metadata');
      if (msg.redkern) delete msg.redkern.trace;
      const names = Object.keys(carrier).filter((name) => name.toLowerCase() === 'traceparent');
      if (names.length === 0) return false;
      if (names.length !== 1) return invalid('ambiguous traceparent');
      const raw = carrier[names[0]];
      const value = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
      if (!isTraceparent(value)) return invalid('invalid or unsupported traceparent');
      msg.redkern ||= {};
      msg.redkern.trace = { traceparent: value };
      return true;
    },
    /** @param {import('./trace.js').TraceMessage} msg @param {import('./trace.js').TraceCarrier} carrier */
    inject(msg, carrier) {
      checkArguments(msg, carrier);
      if (Object.keys(carrier).some((name) => name.toLowerCase() === 'traceparent')) return false;
      if (msg.redkern === undefined || (isObject(msg.redkern) && msg.redkern.trace === undefined)) return false;
      if (!isObject(msg.redkern) || !isObject(msg.redkern.trace) || !isTraceparent(msg.redkern.trace.traceparent)) {
        return invalid('invalid message trace');
      }
      carrier.traceparent = msg.redkern.trace.traceparent;
      return true;
    }
  };
}

module.exports = { createTrace };
