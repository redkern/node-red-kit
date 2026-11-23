/** @param {number} [start] */
export function createVirtualClock(start?: number): Readonly<{
    now: () => number;
    /** @param {number} ms */
    advance(ms: number): number;
    /** @param {number} ms */
    set(ms: number): number;
}>;
/**
 * In-memory coord with the same API and results as `createCoord`, driven by a virtual clock.
 * @param {{ clock: { now(): number } }} options
 */
export function createFakeCoord(options: {
    clock: {
        now(): number;
    };
}): Readonly<{
    /** @param {string} key @param {{ rate: number, periodMs: number, burst?: number, cost?: number }} options @returns {Promise<{ allowed: boolean, remaining: number, retryAfterMs: number, resetAfterMs: number }>} */
    gcra(key: string, options: {
        rate: number;
        periodMs: number;
        burst?: number;
        cost?: number;
    }): Promise<{
        allowed: boolean;
        remaining: number;
        retryAfterMs: number;
        resetAfterMs: number;
    }>;
    /** @param {string} key @param {{ windows: Array<{ limit: number, periodMs: number }>, cost?: number, consume?: boolean }} options @returns {Promise<{ allowed: boolean, retryAfterMs: number, windows: Array<{ limit: number, periodMs: number, used: number }> }>} */
    windowLimit(key: string, options: {
        windows: Array<{
            limit: number;
            periodMs: number;
        }>;
        cost?: number;
        consume?: boolean;
    }): Promise<{
        allowed: boolean;
        retryAfterMs: number;
        windows: Array<{
            limit: number;
            periodMs: number;
            used: number;
        }>;
    }>;
    /** @param {string} key @param {{ token: string, pendingTtlMs: number }} options @returns {Promise<{ state: 'new'|'inFlight'|'done' }>} */
    claim(key: string, options: {
        token: string;
        pendingTtlMs: number;
    }): Promise<{
        state: "new" | "inFlight" | "done";
    }>;
    /** @param {string} key @param {{ token: string, doneTtlMs: number }} options @returns {Promise<boolean>} */
    commit(key: string, options: {
        token: string;
        doneTtlMs: number;
    }): Promise<boolean>;
    /** @param {string} key @param {{ token: string }} options @returns {Promise<boolean>} */
    release(key: string, options: {
        token: string;
    }): Promise<boolean>;
    /** @param {string} key @param {{ max: number, leaseMs: number }} options */
    semaphore(key: string, options: {
        max: number;
        leaseMs: number;
    }): Readonly<{
        /** @param {string} holder @returns {Promise<{ acquired: boolean, fence: number|null, holders: number }>} */
        acquire(holder: string): Promise<{
            acquired: boolean;
            fence: number | null;
            holders: number;
        }>;
        /** @param {string} holder @returns {Promise<boolean>} */
        renew(holder: string): Promise<boolean>;
        /** @param {string} holder @returns {Promise<boolean>} */
        release(holder: string): Promise<boolean>;
        /** @returns {Promise<number>} */
        count(): Promise<number>;
    }>;
    /** @param {string} key @param {{ visibilityMs: number }} options */
    delayedQueue(key: string, options: {
        visibilityMs: number;
    }): Readonly<{
        /**
         * @param {string} id @param {number} dueAt @param {string} data
         * @param {{ onExists?: 'keep'|'replace', tags?: string[], expiresAt?: number }} [addOptions]
         * @returns {Promise<'added'|'replaced'|'exists'>}
         */
        add(id: string, dueAt: number, data: string, addOptions?: {
            onExists?: "keep" | "replace";
            tags?: string[];
            expiresAt?: number;
        }): Promise<"added" | "replaced" | "exists">;
        /** @param {string} id @returns {Promise<boolean>} */
        cancel(id: string): Promise<boolean>;
        /** @param {string} tag @param {{ batch?: number }} [cancelOptions] @returns {Promise<{ removed: number, more: boolean }>} */
        cancelByTag(tag: string, cancelOptions?: {
            batch?: number;
        }): Promise<{
            removed: number;
            more: boolean;
        }>;
        /** @param {number} n @returns {Promise<Array<{ id: string, data: string, token: string, attempts: number, dueAt: number }>>} */
        claim(n: number): Promise<Array<{
            id: string;
            data: string;
            token: string;
            attempts: number;
            dueAt: number;
        }>>;
        /** @param {string} id @param {string} token @returns {Promise<boolean>} */
        ack(id: string, token: string): Promise<boolean>;
        /** @param {string} id @param {string} token @param {number} retryAt @returns {Promise<boolean>} */
        nack(id: string, token: string, retryAt: number): Promise<boolean>;
        /** @param {string} id @param {string} token @param {number} ms @returns {Promise<boolean>} */
        extend(id: string, token: string, ms: number): Promise<boolean>;
        /** @returns {Promise<{ scheduled: number, ready: number, processing: number }>} */
        stats(): Promise<{
            scheduled: number;
            ready: number;
            processing: number;
        }>;
    }>;
    /** @param {string} key @param {{ scheduledAt: number, ttlMs: number, token: string }} options @returns {Promise<boolean>} */
    tickLock(key: string, options: {
        scheduledAt: number;
        ttlMs: number;
        token: string;
    }): Promise<boolean>;
    /** @param {string} key @returns {Promise<{ rev: number, fields: Record<string, string> }>} */
    readHash(key: string): Promise<{
        rev: number;
        fields: Record<string, string>;
    }>;
    /**
     * @param {string} key
     * @param {{ expectRev: number, set?: Record<string, string>, unset?: string[], queue?: { key: string, add?: Array<{ id: string, dueAt: number, data: string, onExists?: 'keep'|'replace', tags?: string[], expiresAt?: number }>, cancel?: string[], cancelTags?: string[] } }} options
     * @returns {Promise<{ ok: boolean, rev: number }>}
     */
    casHash(key: string, options: {
        expectRev: number;
        set?: Record<string, string>;
        unset?: string[];
        queue?: {
            key: string;
            add?: Array<{
                id: string;
                dueAt: number;
                data: string;
                onExists?: "keep" | "replace";
                tags?: string[];
                expiresAt?: number;
            }>;
            cancel?: string[];
            cancelTags?: string[];
        };
    }): Promise<{
        ok: boolean;
        rev: number;
    }>;
}>;
