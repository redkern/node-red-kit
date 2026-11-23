/**
 * Circuit-breaker store in one Redis hash with Lua compare-and-set and expiring probe slots.
 * @param {{ client: any }} handle Redis handle from createRedisClient (role shared)
 * @param {{ key: string, ttlMs?: number }} options
 * @returns {import('./breaker.js').BreakerStore}
 */
export function createRedisBreakerStore(handle: {
    client: any;
}, options: {
    key: string;
    ttlMs?: number;
}): import("./breaker.js").BreakerStore;
