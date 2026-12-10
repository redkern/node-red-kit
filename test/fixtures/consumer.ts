import kit = require('@redkern/node-red-kit');
import redis = require('@redkern/node-red-kit/redis');
import testing = require('@redkern/node-red-kit/testing');

const names = kit.names('redis');
const result = kit.parseConfig({ port: '9551' }, { port: { type: 'int' } });
const tag: string = redis.hashTag('stream', 'group');
const enabled: boolean = kit.init({} as never, { domain: 'redis' }).enabled;
const plugin = kit.init({} as never, { domain: 'redis' }).plugin({ id: 'cluster-debug' });
// @ts-expect-error A plugin may not have a configured metrics source.
plugin.metrics.acquire();
const pluginMetrics: { acquire: () => () => void } | undefined = plugin.metrics;
if (pluginMetrics) {
  const release: () => void = pluginMetrics.acquire();
  release();
}
const breaker = kit.createBreaker({ name: 'api', store: kit.createMemoryBreakerStore(), isFailure: () => true });
const clock = testing.createVirtualClock(0);
const coord = testing.createFakeCoord({ clock });
const real: typeof coord.gcra = redis.createCoord({} as never).gcra;

function registerInput(node: object): void {
  const k = kit.init({} as never, { domain: 'redis' }).bind(node);
  const message: kit.TraceMessage = {};
  const carrier: kit.TraceCarrier = {};
  const extracted: boolean = k.trace.extract(message, carrier);
  const injected: boolean = k.trace.inject(message, carrier);
  void extracted;
  void injected;
  k.onInput(async () => {}, {
    concurrency: 1,
    onError(error, { stage, code }) {
      const rejected: boolean = code === 'INPUT_QUEUE_FULL' && (stage === 'queue' || stage === 'startup_queue');
      void error.message;
      void rejected;
    }
  });
}

async function use(): Promise<number> {
  const permit = await breaker.acquire();
  const limit = await coord.gcra('k:{t}', { rate: 1, periodMs: 1000 });
  const jobs = await coord.delayedQueue('q:{t}', { visibilityMs: 1000 }).claim(1);
  return (permit.allowed ? 1 : 0) + limit.retryAfterMs + jobs.length;
}

void names;
void result;
void tag;
void enabled;
void real;
void use;
void registerInput;
