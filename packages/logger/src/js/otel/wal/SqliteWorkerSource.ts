/**
 * Source of the worker thread that owns one better-sqlite3 connection.
 *
 * better-sqlite3 runs every statement synchronously on the calling thread, so running it on
 * the main thread stalls the event loop for the whole duration of each query (and of every
 * fsync in WAL mode). This worker keeps the native connection off the main thread and answers
 * one message per statement, in the order the messages arrive, which preserves the statement
 * ordering the WAL code relies on.
 *
 * The code is a plain CommonJS string started with `new Worker(source, { eval: true })`
 * instead of a separate file: apps that bundle this package (esbuild, vite) have no stable path
 * to a worker file, and `Function.prototype.toString()` on a bundled function would carry
 * helper references that do not exist inside the worker.
 *
 * Protocol (main thread -> worker): `{ id, op, ... }` with `op` one of:
 * - `open`: `{ modulePath, filename, options, safeIntegers, pragmas }`
 * - `run`: `{ sql, params }` - answers `{ changes, lastInsertRowid }`
 * - `all`: `{ sql, params }` - answers the row array
 * - `exec`: `{ sql }`
 * - `transaction`: `{ statements: [{ sql, params }] }` - runs every statement with `.run()`
 *   inside one SQLite transaction, rolled back as a whole when one fails
 * - `close`
 *
 * Answers (worker -> main thread): `{ id, ok: true, result }` or
 * `{ id, ok: false, error: { name, message, code, stack } }`. Errors are flattened by hand
 * because structured clone drops the `code` property (`SQLITE_BUSY`, ...) callers check.
 */
export const SQLITE_WORKER_SOURCE = `
"use strict";

const { parentPort } = require("worker_threads");

let db = null;

// Structured clone turns Buffer into Uint8Array; better-sqlite3 binds BLOBs from Buffer
function toBindValue(value) {
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }

    return value;
}

// Positional binds are spread, named binds are passed as one object
function invoke(stmt, method, params) {
    if (Array.isArray(params)) {
        return stmt[method](...params.map(toBindValue));
    }

    if (params !== null && typeof params === "object") {
        const named = {};

        for (const key of Object.keys(params)) {
            named[key] = toBindValue(params[key]);
        }

        return stmt[method](named);
    }

    return stmt[method]();
}

function requireOpen() {
    if (!db) {
        throw new Error("sqlite worker connection is not open");
    }

    return db;
}

function handle(message) {
    switch (message.op) {
        case "open": {
            // Required here so a missing or ABI-mismatched addon answers the open request with its error
            const BetterSqlite3 = require(message.modulePath);

            db = new BetterSqlite3(message.filename, message.options);

            if (message.safeIntegers) {
                db.defaultSafeIntegers(true);
            }

            for (const pragma of message.pragmas) {
                db.pragma(pragma);
            }

            return null;
        }

        case "run": {
            const info = invoke(requireOpen().prepare(message.sql), "run", message.params);

            return {
                changes: info.changes,
                lastInsertRowid: info.lastInsertRowid
            };
        }

        case "all": {
            return invoke(requireOpen().prepare(message.sql), "all", message.params);
        }

        case "exec": {
            requireOpen().exec(message.sql);

            return null;
        }

        case "transaction": {
            const database = requireOpen();
            const runAll = database.transaction((statements) => {
                for (const statement of statements) {
                    invoke(database.prepare(statement.sql), "run", statement.params);
                }
            });

            runAll(message.statements);

            return null;
        }

        case "close": {
            if (db) {
                db.close();
                db = null;
            }

            return null;
        }

        default: {
            throw new Error("unknown sqlite worker op: " + message.op);
        }
    }
}

parentPort.on("message", (message) => {
    try {
        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: handle(message)
        });
    } catch (err) {
        const error = err !== null && typeof err === "object" ? err : new Error(String(err));

        parentPort.postMessage({
            id: message.id,
            ok: false,
            error: {
                name: error.name,
                message: error.message,
                code: typeof error.code === "string" ? error.code : undefined,
                stack: error.stack
            }
        });
    }
});
`;
