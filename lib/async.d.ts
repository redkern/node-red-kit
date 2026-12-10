/**
 * Where an input message was rejected.
 * - `config`: invalid palette or node configuration.
 * - `startup`: startup failed or the message's startup deadline expired.
 * - `startup_queue`: the startup queue was full when the message arrived.
 * - `queue`: the input limiter queue was full when the message arrived.
 * - `handler`: the input handler threw or rejected.
 * - `close`: the node was closing or closed before the message completed.
 */
export type InputErrorStage = "config" | "startup" | "startup_queue" | "queue" | "handler" | "close";
export type InputErrorInfo = {
    stage: InputErrorStage;
    code: string;
};
export type InputErrorCallback = (error: Error, info: InputErrorInfo) => unknown;
export type InputHandler = (msg: any, send: (...args: any[]) => void) => unknown;
export type InputOptions = {
    concurrency: number;
    maxQueue?: number;
    startQueueTimeoutMs?: number;
    closeTimeoutMs?: number;
    errorOutput?: boolean;
    outputCount?: number;
    /**
     * Called once per rejected or failed message, independent of errorOutput.
     */
    onError?: InputErrorCallback;
    /**
     * Code reported when an input or startup queue is full.
     */
    queueFullCode?: string;
};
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
export function createAsync({ node, signal, log, status, enabled, lifecycle, isClosing, configIssues, sanitizeError, snapshot, errorStatus }: {
    node: any;
    signal: any;
    log: any;
    status: any;
    enabled: any;
    lifecycle: any;
    isClosing?: () => boolean;
    configIssues?: () => any[];
    sanitizeError?: (error: any) => any;
    snapshot?: () => Readonly<{
        redactValue: (value: any) => any;
        release(): void;
    }>;
    errorStatus?: (text: any) => any;
}): {
    track: (promise: unknown, { label, key }?: {
        label?: string;
        key?: string;
    }) => Promise<boolean>;
    onInput: (handler: InputHandler, options?: InputOptions) => {
        close: () => void;
        stats: () => {
            starting: number;
            errors: number;
            active: number;
            queued: number;
            closed: boolean;
        };
    };
};
