export type TraceContext = {
    traceparent: string;
};
export type TraceMessage = {
    redkern?: {
        trace?: TraceContext;
        [key: string]: unknown;
    };
    [key: string]: unknown;
};
export type TraceCarrier = Record<string, unknown>;
/** @param {{ warn: (message: string, options: { key: string }) => void }} log */
export function createTrace(log: {
    warn: (message: string, options: {
        key: string;
    }) => void;
}): {
    /** @param {import('./trace.js').TraceMessage} msg @param {import('./trace.js').TraceCarrier} carrier */
    extract(msg: import("./trace.js").TraceMessage, carrier: import("./trace.js").TraceCarrier): boolean;
    /** @param {import('./trace.js').TraceMessage} msg @param {import('./trace.js').TraceCarrier} carrier */
    inject(msg: import("./trace.js").TraceMessage, carrier: import("./trace.js").TraceCarrier): boolean;
};
