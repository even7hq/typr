import { Worker } from "worker_threads";

import { SQLITE_WORKER_SOURCE } from "./SqliteWorkerSource";

/**
 * Bind payload accepted by a statement: positional values or one named record.
 */
export type SqliteWorkerParams = unknown[] | Record<string, unknown> | undefined;

/**
 * Options for {@link SqliteWorkerConnection.open}.
 */
export interface SqliteWorkerOpenOptions {
    /**
     * Opens the file read-only.
     */
    readonly?: boolean;

    /**
     * Fails instead of creating the file when it does not exist.
     */
    fileMustExist?: boolean;

    /**
     * Returns INTEGER columns as `bigint` (better-sqlite3 `defaultSafeIntegers(true)`).
     */
    safeIntegers?: boolean;

    /**
     * PRAGMA statements run right after opening, in order (e.g. `"journal_mode = WAL"`).
     */
    pragmas?: string[];
}

/**
 * One statement of {@link SqliteWorkerConnection.transaction}.
 */
export interface SqliteWorkerStatement {
    sql: string;
    params?: SqliteWorkerParams;
}

/**
 * Metadata returned by a write statement.
 */
export interface SqliteWorkerRunResult {
    changes: number;
    lastInsertRowid: number | bigint;
}

/**
 * Error raised by a statement inside the worker, with the SQLite code preserved.
 */
export class SqliteWorkerError extends Error {
    /**
     * SQLite or Node error code (e.g. `SQLITE_BUSY`), when the worker reported one.
     */
    public readonly code?: string;

    /**
     * Rebuilds a worker error on the main thread.
     *
     * @param payload Flattened error posted by the worker.
     */
    constructor(payload: SqliteWorkerErrorPayload) {
        super(payload.message);

        this.name = payload.name || "SqliteWorkerError";
        this.code = payload.code;

        // Keep the worker stack: it points at the statement that failed inside better-sqlite3
        if (payload.stack) {
            this.stack = `${this.stack}\nCaused in sqlite worker: ${payload.stack}`;
        }
    }
}

/**
 * Flattened error posted by the worker (structured clone drops `code` from real errors).
 */
interface SqliteWorkerErrorPayload {
    name: string;
    message: string;
    code?: string;
    stack?: string;
}

/**
 * Answer posted by the worker for one request.
 */
interface SqliteWorkerResponse {
    id: number;
    ok: boolean;

    /**
     * Statement result, set when `ok` is true.
     */
    result?: unknown;

    /**
     * Flattened failure, set when `ok` is false.
     */
    error?: SqliteWorkerErrorPayload;
}

/**
 * A request waiting for its answer from the worker.
 */
interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

/**
 * Checks the shape of a message posted by the worker.
 *
 * @param value Raw message.
 * @returns True when the message is a worker response.
 */
function isWorkerResponse(value: unknown): value is SqliteWorkerResponse {
    return typeof value === "object" && value !== null && "id" in value && "ok" in value;
}

/**
 * One better-sqlite3 connection that lives in its own worker thread.
 *
 * Every call posts one message and resolves when the worker answers, so the main thread
 * never waits on SQLite I/O. The worker handles messages one at a time in arrival order,
 * which gives the same ordering guarantee as a single synchronous connection.
 *
 * The worker is referenced only while requests are in flight, so an idle connection does
 * not keep the process alive, and a pending query is not cut short by process exit.
 */
export class SqliteWorkerConnection {
    private readonly worker: Worker;
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 1;
    private closed = false;

    /**
     * The file path of the SQLite database.
     */
    public readonly filename: string;

    /**
     * Starts the worker. Use {@link SqliteWorkerConnection.open} to also open the database.
     *
     * @param filename Path to the SQLite file (or `":memory:"`).
     */
    private constructor(filename: string) {
        this.filename = filename;

        this.worker = new Worker(SQLITE_WORKER_SOURCE, {
            eval: true
        });

        this.worker.unref();

        this.worker.on("message", (message: unknown) => {
            this.handleMessage(message);
        });

        // A crash in the native addon kills the worker; fail every caller instead of hanging them.
        // No log here: this package is the logger, and its own WAL is what just failed.
        this.worker.on("error", (err) => {
            this.failAll(err);
        });

        this.worker.on("exit", (exitCode) => {
            this.closed = true;

            // Ignore a clean exit after close(): nothing is waiting anymore
            if (this.pending.size === 0) {
                return;
            }

            this.failAll(new Error(`sqlite worker for ${this.filename} exited with code ${exitCode}`));
        });
    }

    /**
     * Starts a worker thread and opens the database inside it.
     *
     * @param filename Path to the SQLite file (or `":memory:"`).
     * @param options Open options (read-only, safe integers, pragmas).
     * @returns The open connection.
     * @throws {@link SqliteWorkerError} If better-sqlite3 cannot be loaded or the file cannot be opened.
     */
    public static async open(filename: string, options: SqliteWorkerOpenOptions = {}): Promise<SqliteWorkerConnection> {
        // Resolved here, from this package, because the eval'd worker has no module anchor of its own.
        // Resolved before the worker starts, so a missing addon throws without leaving a thread behind.
        const modulePath = require.resolve("better-sqlite3");
        const connection = new SqliteWorkerConnection(filename);

        try {
            await connection.request("open", {
                modulePath,
                filename,

                options: {
                    readonly: Boolean(options.readonly),
                    fileMustExist: Boolean(options.fileMustExist)
                },

                safeIntegers: Boolean(options.safeIntegers),
                pragmas: options.pragmas ?? []
            });
        } catch (err) {
            // The worker has no open database to keep; stop it so the thread does not leak
            await connection.worker.terminate();
            throw err;
        }

        return connection;
    }

    /**
     * Runs a write statement.
     *
     * @param sql The SQL statement.
     * @param params Positional or named bind values.
     * @returns Changed row count and last inserted rowid.
     */
    public run(sql: string, params?: SqliteWorkerParams): Promise<SqliteWorkerRunResult> {
        return this.request("run", {
            sql,
            params
        }) as Promise<SqliteWorkerRunResult>;
    }

    /**
     * Runs a statement that returns rows.
     *
     * @param sql The SQL statement.
     * @param params Positional or named bind values.
     * @returns The rows. BLOB columns arrive as `Uint8Array` (structured clone of `Buffer`).
     */
    public all<T = Record<string, unknown>>(sql: string, params?: SqliteWorkerParams): Promise<T[]> {
        return this.request("all", {
            sql,
            params
        }) as Promise<T[]>;
    }

    /**
     * Runs one or more SQL statements without binds or results.
     *
     * @param sql The SQL text.
     * @returns Nothing.
     */
    public async exec(sql: string): Promise<void> {
        await this.request("exec", { sql });
    }

    /**
     * Runs write statements inside one SQLite transaction; all of them roll back if one fails.
     *
     * @param statements Statements run in order with `.run()`.
     * @returns Nothing.
     */
    public async transaction(statements: SqliteWorkerStatement[]): Promise<void> {
        await this.request("transaction", { statements });
    }

    /**
     * Tells whether the connection was closed or its worker died; every call then rejects.
     *
     * @returns True when no more statements can run on this connection.
     */
    public isClosed(): boolean {
        return this.closed;
    }

    /**
     * Closes the database and stops the worker. Safe to call more than once.
     *
     * @returns Nothing.
     */
    public async close(): Promise<void> {
        if (this.closed) {
            return;
        }

        await this.request("close", {});

        this.closed = true;

        await this.worker.terminate();
    }

    /**
     * Posts one request to the worker and waits for its answer.
     *
     * @param op Worker operation name.
     * @param payload Operation fields.
     * @returns The worker result.
     * @throws {@link Error} If the connection is closed or the worker died.
     */
    private request(op: string, payload: Record<string, unknown>): Promise<unknown> {
        if (this.closed) {
            return Promise.reject(new Error(`sqlite worker connection for ${this.filename} is closed`));
        }

        const id = this.nextId++;

        return new Promise((resolve, reject) => {
            this.pending.set(id, {
                resolve,
                reject
            });

            // Keep the process alive only while a query is in flight
            if (this.pending.size === 1) {
                this.worker.ref();
            }

            try {
                this.worker.postMessage({
                    ...payload,
                    id,
                    op
                });
            } catch (err) {
                // A bind that cannot be cloned (DataCloneError) never reaches the worker: forget the
                // request so the worker goes back to unref() and does not keep the process alive
                this.pending.delete(id);

                if (this.pending.size === 0) {
                    this.worker.unref();
                }

                reject(err);
            }
        });
    }

    /**
     * Settles the pending request a worker answer belongs to.
     *
     * @param message Raw message posted by the worker.
     * @returns Nothing.
     */
    private handleMessage(message: unknown): void {
        // Ignore anything that is not an answer to a request
        if (!isWorkerResponse(message)) {
            return;
        }

        const request = this.pending.get(message.id);

        // Ignore answers for requests already failed by a crash
        if (!request) {
            return;
        }

        this.pending.delete(message.id);

        if (this.pending.size === 0) {
            this.worker.unref();
        }

        if (message.ok || !message.error) {
            request.resolve(message.result);
            return;
        }

        request.reject(new SqliteWorkerError(message.error));
    }

    /**
     * Rejects every pending request after the worker crashed or exited.
     *
     * @param reason The crash or exit error.
     * @returns Nothing.
     */
    private failAll(reason: Error): void {
        this.closed = true;

        for (const request of this.pending.values()) {
            request.reject(reason);
        }

        this.pending.clear();
    }
}
