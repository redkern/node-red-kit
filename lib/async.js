'use strict';

const { randomUUID } = require('node:crypto');
const { createLimiter } = require('./resilience.js');

const NO_SNAPSHOT = Object.freeze({ redactValue: (value) => value, release() {} });

/**
 * Where an input message was rejected.
 * - `config`: invalid palette or node configuration.
 * - `startup`: startup failed or the message's startup deadline expired.
 * - `startup_queue`: the startup queue was full when the message arrived.
 * - `queue`: the input limiter queue was full when the message arrived.
 * - `handler`: the input handler threw or rejected.
 * - `close`: the node was closing or closed before the message completed.
 * @typedef {'config' | 'startup' | 'startup_queue' | 'queue' | 'handler' | 'close'} InputErrorStage
 */
/** @typedef {{ stage: InputErrorStage, code: string }} InputErrorInfo */
/** @typedef {(error: Error, info: InputErrorInfo) => unknown} InputErrorCallback */
/** @typedef {(msg: any, send: (...args: any[]) => void) => unknown} InputHandler */
/**
 * @typedef {object} InputOptions
 * @property {number} concurrency
 * @property {number} [maxQueue]
 * @property {number} [startQueueTimeoutMs]
 * @property {number} [closeTimeoutMs]
 * @property {boolean} [errorOutput]
 * @property {number} [outputCount]
 * @property {InputErrorCallback} [onError] Called once per rejected or failed message, independent of errorOutput.
 * @property {string} [queueFullCode] Code reported when an input or startup queue is full.
 */

function createAsync({
  node, signal, log, status, enabled, lifecycle, isClosing = () => false, configIssues = () => [],
  sanitizeError = (error) => error, snapshot = () => NO_SNAPSHOT, errorStatus = (text) => status('error', text)
}) {
  function lateOperation(operationId, failed) {
    const key = failed ? 'LATE_OPERATION_FAILED' : 'LATE_OPERATION_COMPLETED';
    log.warn(`Late operation ${operationId} ${failed ? 'failed' : 'completed'}`, { key, late: true });
  }

  /** @param {unknown} promise @param {{ label?: string, key?: string }} [options] */
  function track(promise, { label = 'background task', key } = {}) {
    const tracked = Promise.resolve(promise);
    if (isClosing()) {
      const operationId = randomUUID();
      return tracked.then(() => {
        lateOperation(operationId, false);
        return false;
      }, () => {
        lateOperation(operationId, true);
        return false;
      });
    }
    const redactor = snapshot();
    return tracked.then(() => true, function handleTrackedRejection(error) {
      if (error?.name !== 'AbortError') {
        const code = typeof error?.code === 'string' ? error.code : undefined;
        status('error', code || label);
        log.error(error instanceof Error ? redactor.redactValue(error) : 'Tracked operation failed', { key: key || code || label });
      }
      return false;
    }).finally(() => redactor.release());
  }

  /** @param {InputHandler} handler @param {InputOptions} [options] */
  function onInput(handler, options = /** @type {InputOptions} */ ({})) {
    if (typeof handler !== 'function') throw new TypeError('onInput handler must be a function');
    const { concurrency, errorOutput = false, outputCount, onError, queueFullCode = 'INPUT_QUEUE_FULL' } = options;
    const maxQueue = options.maxQueue === undefined ? concurrency * 100 : options.maxQueue;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new TypeError('onInput requires a positive concurrency');
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 0) throw new TypeError('maxQueue must be a non-negative integer');
    if (lifecycle.startPromise && (!Number.isSafeInteger(options.startQueueTimeoutMs) || options.startQueueTimeoutMs < 1)) {
      throw new TypeError('onInput with onStart requires a positive startQueueTimeoutMs');
    }
    if (errorOutput && (!Number.isSafeInteger(outputCount) || outputCount < 1)) {
      throw new TypeError('errorOutput requires outputCount of at least 1');
    }
    if (onError !== undefined && typeof onError !== 'function') throw new TypeError('onError must be a function');
    if (typeof queueFullCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(queueFullCode)) {
      throw new TypeError('queueFullCode must be an uppercase error code');
    }

    const limiter = createLimiter({ concurrency, maxQueue });
    const startupQueue = [];
    const runningItems = new Set();
    const activeTasks = new Set();
    let errorCount = 0;
    let inputClosed = false;

    function completeOnce(done) {
      let completed = false;
      return (error) => {
        if (completed) {
          log.warn('Input completed more than once', { key: 'INPUT_ALREADY_COMPLETED' });
          return false;
        }
        completed = true;
        if (typeof done === 'function') done(error);
        return true;
      };
    }

    function toErrorMessage(item, error) {
      const safe = error;
      const message = safe.message;
      const code = typeof safe.code === 'string' ? safe.code : 'INPUT_ERROR';
      const msg = item.msg && typeof item.msg === 'object' ? item.msg : { payload: item.msg };
      const errorValue = { message, code, source: { id: node.id, type: node.type, name: node.name, count: 1 } };
      if (msg.error !== undefined) errorValue.previous = item.redactor.redactValue(msg.error);
      msg.error = errorValue;
      const outputs = Array(outputCount).fill(null);
      outputs[outputCount - 1] = msg;
      item.send(outputs);
      errorCount += 1;
      errorStatus(`errors ${errorCount}`);
    }

    function toSafeError(item, error) {
      if (error instanceof Error) return sanitizeError(item.redactor.redactValue(error));
      const safe = new Error(error === undefined || error === null ? 'Operation failed' : String(sanitizeError(item.redactor.redactValue(String(error)))));
      safe.name = 'Error';
      return safe;
    }

    function onErrorFailed() {
      log.warn('Input onError callback failed', { key: 'INPUT_ON_ERROR_FAILED' });
    }

    function notifyError(safeError, stage) {
      if (!onError) return;
      const code = typeof safeError.code === 'string' ? safeError.code : 'INPUT_ERROR';
      try {
        const result = onError(safeError, { stage, code });
        if (result && typeof (/** @type {any} */ (result)).then === 'function') Promise.resolve(result).catch(onErrorFailed);
      } catch {
        onErrorFailed();
      }
    }

    /** @param {any} item @param {unknown} error @param {InputErrorStage} stage @param {boolean} [forceNative] */
    function fail(item, error, stage, forceNative = false) {
      if (item.finished) return false;
      item.finished = true;
      clearTimeout(item.timer);
      clearTimeout(item.closeTimer);
      runningItems.delete(item);
      const safeError = toSafeError(item, error);
      try {
        if (errorOutput && !forceNative) {
          try {
            toErrorMessage(item, safeError);
            item.complete();
          } catch (sendError) {
            item.complete(toSafeError(item, sendError));
          }
        } else {
          item.complete(safeError);
        }
      } finally {
        item.redactor.release();
        notifyError(safeError, stage);
      }
      return true;
    }

    function execute(item) {
      if (signal.aborted || inputClosed) {
        fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
        return;
      }
      const operation = limiter.run(async () => {
        runningItems.add(item);
        if (signal.aborted || inputClosed) {
          fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
          return;
        }
        let active = true;
        const guardedSend = (...args) => {
          if (!active || signal.aborted || inputClosed) {
            log.warn('Input send ignored after completion', { key: 'INPUT_ALREADY_COMPLETED' });
            return;
          }
          item.send(...args);
        };
        try {
          await handler(item.msg, guardedSend);
          active = false;
          runningItems.delete(item);
          clearTimeout(item.closeTimer);
          if (!item.finished) {
            item.finished = true;
            clearTimeout(item.timer);
            item.complete();
            item.redactor.release();
          } else lateOperation(item.operationId, false);
        } catch (error) {
          active = false;
          runningItems.delete(item);
          clearTimeout(item.closeTimer);
          if (!fail(item, error, 'handler')) lateOperation(item.operationId, true);
        }
      }, { signal }).catch((error) => {
        const mapped = error?.code === 'LIMITER_QUEUE_FULL'
          ? Object.assign(new Error('Input queue is full'), { code: queueFullCode })
          : error;
        const closingError = error?.name === 'AbortError' && (signal.aborted || inputClosed)
          ? Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' })
          : mapped;
        const aborted = error?.name === 'AbortError';
        const stage = mapped !== error ? 'queue' : aborted ? 'close' : 'handler';
        fail(item, closingError, stage, aborted);
      });
      activeTasks.add(operation);
      operation.then(() => activeTasks.delete(operation), () => activeTasks.delete(operation));
    }

    function flushStartup() {
      if (lifecycle.startState === 'ready') {
        for (const item of startupQueue.splice(0)) {
          if (Date.now() >= item.startDeadline) {
            fail(item, Object.assign(new Error('Node is not ready'), { code: 'NODE_NOT_READY' }), 'startup', true);
            continue;
          }
          clearTimeout(item.timer);
          execute(item);
        }
      } else if (lifecycle.startState === 'failed') {
        for (const item of startupQueue.splice(0)) {
          fail(item, Object.assign(new Error('Node startup failed'), { code: 'NODE_START_FAILED', cause: lifecycle.startError }), 'startup', true);
        }
      }
    }

    if (lifecycle.startPromise) lifecycle.startPromise.then(flushStartup, flushStartup);
    signal.addEventListener('abort', () => {
      inputClosed = true;
      limiter.close();
      for (const item of startupQueue.splice(0)) fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
      for (const item of runningItems) {
        item.closeTimer = setTimeout(() => fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true), options.closeTimeoutMs || 10000);
      }
    }, { once: true });

    lifecycle.onDrain(async ({ deadline }) => {
      inputClosed = true;
      limiter.close();
      for (const item of startupQueue.splice(0)) fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
      if (activeTasks.size) {
        await Promise.all([...activeTasks]);
      }
      if (Date.now() > deadline) throw Object.assign(new Error('Input drain exceeded close deadline'), { code: 'CLOSE_DRAIN_TIMEOUT' });
    }, {
      force() {
        for (const item of runningItems) fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
      }
    });

    node.on('input', (msg, send, done) => {
      const complete = completeOnce(done);
      const item = {
        msg,
        send: typeof send === 'function' ? send : (...args) => node.send?.(...args),
        complete,
        timer: undefined,
        finished: false,
        operationId: randomUUID(),
        redactor: snapshot()
      };
      if (inputClosed || signal.aborted) {
        fail(item, Object.assign(new Error('Node is closing'), { code: 'NODE_CLOSING' }), 'close', true);
        return;
      }
      if (!enabled()) {
        const reason = enabled.disabledReason;
        if (reason?.code === 'PALETTE_DISABLED_INVALID') {
          fail(item, Object.assign(new Error(reason.message), { code: 'PALETTE_DISABLED_INVALID' }), 'config', true);
        } else if (reason?.code === 'PALETTE_CONFIG_INVALID') {
          fail(item, Object.assign(new Error(reason.message), { code: 'PALETTE_CONFIG_INVALID' }), 'config', true);
        } else {
          item.finished = true;
          item.complete();
          item.redactor.release();
        }
        return;
      }
      if (configIssues().length) {
        fail(item, Object.assign(new Error('Node configuration is invalid'), { code: 'NODE_START_FAILED' }), 'config', true);
        return;
      }
      if (lifecycle.startPromise && lifecycle.startState !== 'ready') {
        if (lifecycle.startState === 'failed') {
          fail(item, Object.assign(new Error('Node startup failed'), { code: 'NODE_START_FAILED', cause: lifecycle.startError }), 'startup', true);
          return;
        }
        if (startupQueue.length >= maxQueue) {
          fail(item, Object.assign(new Error('Input queue is full'), { code: queueFullCode }), 'startup_queue');
          return;
        }
        item.startDeadline = Date.now() + options.startQueueTimeoutMs;
        startupQueue.push(item);
        item.timer = setTimeout(() => {
          const index = startupQueue.indexOf(item);
          if (index !== -1) startupQueue.splice(index, 1);
          fail(item, Object.assign(new Error('Node is not ready'), { code: 'NODE_NOT_READY' }), 'startup', true);
        }, options.startQueueTimeoutMs);
        return;
      }
      execute(item);
    });

    return { close: () => { inputClosed = true; limiter.close(); }, stats: () => ({ ...limiter.stats(), starting: startupQueue.length, errors: errorCount }) };
  }

  return { track, onInput };
}

module.exports = { createAsync };