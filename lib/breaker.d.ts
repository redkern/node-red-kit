export type BreakerRecord = {
    state: "closed" | "open" | "halfOpen";
    generation: number;
    openUntil: number;
    openMs: number;
};
export type BreakerStore = {
    read(): Promise<BreakerRecord | null>;
    transition(expectGeneration: number, next: BreakerRecord): Promise<{
        won: boolean;
        record: BreakerRecord | null;
    }>;
    acquireProbe(generation: number, max: number, ttlMs: number, now: number): Promise<string | null>;
    settleProbe(generation: number, slot: string, outcome: "success" | "failure" | "ignore"): Promise<number>;
};
export type BreakerChange = {
    name: string;
    from: string;
    to: string;
    reason: string;
    openUntil: number;
    generation: number;
};
export type BreakerPermit = {
    allowed: true;
    state: "closed" | "halfOpen";
    success(): Promise<void>;
    failure(error?: unknown): Promise<void>;
    ignore(): Promise<void>;
};
export type BreakerDenied = {
    allowed: false;
    state: "open" | "halfOpen";
    retryAfterMs: number;
    openUntil: number;
};
/**
 * @param {{ name: string, store: BreakerStore, isFailure: (error: unknown) => boolean, failureRate?: number, minRequests?: number,
 *   windowMs?: number, consecutiveFailures?: number, openMs?: number, maxOpenMs?: number, halfOpenProbes?: number,
 *   closeAfterSuccesses?: number, probeTimeoutMs?: number, stateCacheMs?: number, onStateChange?: (change: BreakerChange) => void,
 *   logger?: { warn: Function }, now?: () => number }} options
 */
export function createBreaker(options: {
    name: string;
    store: BreakerStore;
    isFailure: (error: unknown) => boolean;
    failureRate?: number;
    minRequests?: number;
    windowMs?: number;
    consecutiveFailures?: number;
    openMs?: number;
    maxOpenMs?: number;
    halfOpenProbes?: number;
    closeAfterSuccesses?: number;
    probeTimeoutMs?: number;
    stateCacheMs?: number;
    onStateChange?: (change: BreakerChange) => void;
    logger?: {
        warn: Function;
    };
    now?: () => number;
}): Readonly<{
    name: string;
    /** @returns {Promise<BreakerPermit|BreakerDenied>} */
    acquire(): Promise<BreakerPermit | BreakerDenied>;
    /** @param {{ retryAfterMs: number }} result */
    openError(result: {
        retryAfterMs: number;
    }): Error & {
        code: string;
        retryable: boolean;
        retryAfterMs: number;
        breaker: string;
    };
    /** @param {{ ms?: number }} [forceOptions] */
    forceOpen(forceOptions?: {
        ms?: number;
    }): Promise<void>;
    reset(): Promise<void>;
    snapshot(): {
        name: string;
        state: "closed" | "open" | "halfOpen";
        openUntil: number;
        generation: number;
        window: {
            requests: number;
            failures: number;
        };
        consecutive: number;
    };
    close(): void;
}>;
/** @returns {BreakerStore} */
export function createMemoryBreakerStore(): BreakerStore;
