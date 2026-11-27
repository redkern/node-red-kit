export function bind(context: any, node: any): {
    configure: (config: any, schema: any) => {
        ok: true;
        value: Record<string, unknown>;
    } | {
        ok: false;
        errors: Array<{
            field: string;
            code: string;
            message: string;
        }>;
    };
    readSecret: (field: string, { legacyConfig }?: {
        legacyConfig?: Record<string, unknown>;
    }) => string;
    requireSecret: (value: any, label: any) => boolean;
    secret: (value: any) => () => void;
    log: {
        error: (message: any, options: any) => void;
        warn: (message: any, options: any) => void;
        info: (message: any, options: any) => void;
        debug: (message: any, options: any) => void;
        dispose(): void;
    };
    trace: {
        extract(msg: import("./trace.js").TraceMessage, carrier: import("./trace.js").TraceCarrier): boolean;
        inject(msg: import("./trace.js").TraceMessage, carrier: import("./trace.js").TraceCarrier): boolean;
    };
    status: {
        (state: any, text: any): void;
        dispose: () => void;
    };
    track: (promise: unknown, { label, key }?: {
        label?: string;
        key?: string;
    }) => Promise<boolean>;
    onInput: (handler: import("./async.js").InputHandler, options: import("./async.js").InputOptions) => {
        close: () => void;
        stats: () => {
            starting: number;
            errors: number;
            active: number;
            queued: number;
            closed: boolean;
        };
    };
    onStart: (handler: any, options: any) => Promise<void> | Promise<boolean>;
    onClose: (fn: any, options?: {}) => void;
    signal: AbortSignal;
    metrics: {
        acquire(): () => void;
    };
    internalServer: {
        acquire(id: any, value: any): {
            ready: any;
            release: () => Promise<any>;
        };
        release(id: any): any;
        onStatus(listener: any): any;
    };
};
