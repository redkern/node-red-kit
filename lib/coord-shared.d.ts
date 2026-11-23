/** @param {unknown} key @returns {string} */
export function checkKey(key: unknown): string;
/** @param {string} name @param {unknown} value @param {number} [max] @returns {number} */
export function positive(name: string, value: unknown, max?: number): number;
/** @param {string} name @param {unknown} value @returns {number} */
export function timestamp(name: string, value: unknown): number;
/** @param {string} name @param {unknown} value @returns {string} */
export function token(name: string, value: unknown): string;
/** @param {unknown} options */
export function gcraOptions(options: unknown): {
    rate: number;
    periodMs: number;
    burst: number;
    cost: number;
};
/** @param {unknown} options */
export function windowOptions(options: unknown): {
    windows: {
        limit: number;
        periodMs: number;
    }[];
    cost: number;
    consume: boolean;
};
/** @param {unknown} options @param {'pendingTtlMs'|'doneTtlMs'|undefined} ttlName */
export function claimOptions(options: unknown, ttlName: "pendingTtlMs" | "doneTtlMs" | undefined): {
    token: string;
    ttlMs: number;
};
/** @param {unknown} options */
export function semaphoreOptions(options: unknown): {
    max: number;
    leaseMs: number;
};
/** @param {unknown} options */
export function queueOptions(options: unknown): {
    visibilityMs: number;
};
/** @param {unknown} id @param {unknown} dueAt @param {unknown} data @param {unknown} options */
export function queueItem(id: unknown, dueAt: unknown, data: unknown, options: unknown): {
    id: string;
    dueAt: number;
    data: string;
    onExists: any;
    tags: string[];
    expiresAt: number;
};
/** @param {unknown} tags @returns {string[]} */
export function tagList(tags: unknown): string[];
/** @param {unknown} options */
export function tickOptions(options: unknown): {
    scheduledAt: number;
    ttlMs: number;
    token: string;
};
/** @param {string} key @param {unknown} options */
export function casOptions(key: string, options: unknown): {
    expectRev: any;
    set: any;
    unset: any[];
    queue: {
        key: string;
        add: {
            id: string;
            dueAt: number;
            data: string;
            onExists: any;
            tags: string[];
            expiresAt: number;
        }[];
        cancel: string[];
        cancelTags: string[];
    };
};
