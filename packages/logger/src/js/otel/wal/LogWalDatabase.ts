import fs from "fs";
import path from "path";

import type { LogWalStream } from "./LogWalStream";
import { SqliteWorkerConnection } from "./SqliteWorkerConnection";

/**
 * One row in `wal_entries`.
 */
export interface LogWalEntryRow {
    id: string;
    stream: string;
    kind: string;
    at: string;
    nodeId: string | null;
    payload: string;
    attempts: number | null;
    maxAttempts: number | null;
    nextRetryAt: string | null;
}

/**
 * Input for inserting a WAL row.
 */
export interface LogWalInsertRow {
    /**
     * Row id chosen by the caller, so a retried insert of the same batch is idempotent.
     */
    id: string;
    stream: LogWalStream;
    kind: string;
    at: string;
    nodeId: string | null;
    payload: string;
    attempts: number;
    maxAttempts: number;
    nextRetryAt: string;
}

/**
 * SQLite-backed store for OTLP log WAL rows (one file per path).
 *
 * The better-sqlite3 connection lives in a worker thread ({@link SqliteWorkerConnection}),
 * so every method is asynchronous and the logging path never blocks the event loop on
 * SQLite I/O.
 */
export class LogWalDatabase {
    private static readonly instances = new Map<string, Promise<LogWalDatabase>>();

    private readonly db: SqliteWorkerConnection;

    /**
     * Wraps an open connection; use {@link LogWalDatabase.open}.
     *
     * @param db Open worker connection.
     */
    private constructor(db: SqliteWorkerConnection) {
        this.db = db;
    }

    /**
     * Opens or reuses a database for the given absolute path.
     * Concurrent callers for the same path share one open in flight. A store whose worker
     * died is dropped and opened again, so the WAL recovers without restarting the process.
     *
     * @param dbPath Absolute SQLite file path.
     * @returns Shared instance for that path.
     */
    static open(dbPath: string): Promise<LogWalDatabase> {
        const resolved = path.resolve(dbPath);
        const existing = LogWalDatabase.instances.get(resolved);

        if (existing) {
            return existing.then((store) => {
                if (!store.db.isClosed()) {
                    return store;
                }

                // Only the first caller that notices the dead store evicts it; the rest reuse its new open
                if (LogWalDatabase.instances.get(resolved) === existing) {
                    LogWalDatabase.instances.delete(resolved);
                }

                return LogWalDatabase.open(resolved);
            });
        }

        const created = LogWalDatabase.create(resolved);

        LogWalDatabase.instances.set(resolved, created);

        // A failed open is not cached, so the next caller tries again
        created.catch(() => {
            LogWalDatabase.instances.delete(resolved);
        });

        return created;
    }

    /**
     * Closes every open WAL database (tests).
     *
     * @returns Nothing.
     */
    static async closeAllForTests(): Promise<void> {
        const opened = await Promise.allSettled(LogWalDatabase.instances.values());

        LogWalDatabase.instances.clear();

        for (const result of opened) {
            if (result.status === "fulfilled") {
                await result.value.db.close();
            }
        }
    }

    /**
     * Opens the file in a worker thread and creates the schema when missing.
     *
     * @param dbPath Absolute SQLite file path.
     * @returns The ready store.
     */
    private static async create(dbPath: string): Promise<LogWalDatabase> {
        const dir = path.dirname(dbPath);

        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const connection = await SqliteWorkerConnection.open(dbPath, {
            pragmas: ["journal_mode = WAL"]
        });

        const store = new LogWalDatabase(connection);

        try {
            await store.ensureSchema();
        } catch (err) {
            await connection.close();
            throw err;
        }

        return store;
    }

    /**
     * Tells whether the worker behind this store closed or died; every call then rejects.
     *
     * @returns True when the store can no longer run statements.
     */
    isClosed(): boolean {
        return this.db.isClosed();
    }

    /**
     * Creates tables and indexes when missing.
     *
     * @returns Nothing.
     */
    private async ensureSchema(): Promise<void> {
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS wal_entries (
                id TEXT PRIMARY KEY NOT NULL,
                stream TEXT NOT NULL,
                kind TEXT NOT NULL,
                at TEXT NOT NULL,
                nodeId TEXT,
                payload TEXT NOT NULL,
                attempts INTEGER,
                maxAttempts INTEGER,
                nextRetryAt TEXT
            );
            CREATE INDEX IF NOT EXISTS we_stream_at ON wal_entries(stream, at);
            CREATE INDEX IF NOT EXISTS we_next_retry_at ON wal_entries(nextRetryAt);
            CREATE INDEX IF NOT EXISTS we_stream_nextRetryAt ON wal_entries(stream, nextRetryAt);
        `);
    }

    /**
     * Counts backlog rows with a pending retry for a stream.
     *
     * @param stream WAL stream id.
     * @returns Row count.
     */
    async countPending(stream: LogWalStream): Promise<number> {
        const rows = await this.db.all<{ total: number }>(
            "SELECT COUNT(*) AS total FROM wal_entries WHERE stream = ? AND nextRetryAt IS NOT NULL",
            [stream]
        );

        return rows[0].total;
    }

    /**
     * Inserts many rows in one transaction. Rows whose id already exists are skipped, so the
     * same batch can be sent again when it is unknown whether the first attempt committed.
     *
     * @param rows Rows to insert.
     * @returns Nothing.
     */
    async insertBatch(rows: LogWalInsertRow[]): Promise<void> {
        if (rows.length === 0) {
            return;
        }

        const insertSql = `
            INSERT OR IGNORE INTO wal_entries (
                id, stream, kind, at, nodeId, payload, attempts, maxAttempts, nextRetryAt
            ) VALUES (
                @id, @stream, @kind, @at, @nodeId, @payload, @attempts, @maxAttempts, @nextRetryAt
            )
        `;

        // One worker round trip and one SQLite transaction for the whole batch
        await this.db.transaction(rows.map((entry) => {
            return {
                sql: insertSql,

                params: {
                    id: entry.id,
                    stream: entry.stream,
                    kind: entry.kind,
                    at: entry.at,
                    nodeId: entry.nodeId,
                    payload: entry.payload,
                    attempts: entry.attempts,
                    maxAttempts: entry.maxAttempts,
                    nextRetryAt: entry.nextRetryAt
                }
            };
        }));
    }

    /**
     * Loads due backlog rows ordered by `at`.
     *
     * @param stream WAL stream id.
     * @param nowIso Current ISO timestamp.
     * @param limit Maximum rows.
     * @returns Due entries.
     */
    findDue(stream: LogWalStream, nowIso: string, limit: number): Promise<LogWalEntryRow[]> {
        return this.db.all<LogWalEntryRow>(`
            SELECT id, stream, kind, at, nodeId, payload, attempts, maxAttempts, nextRetryAt
            FROM wal_entries
            WHERE stream = ? AND nextRetryAt IS NOT NULL AND nextRetryAt <= ?
            ORDER BY at ASC
            LIMIT ?
        `, [stream, nowIso, limit]);
    }

    /**
     * Deletes rows by primary key.
     *
     * @param ids Row ids.
     * @returns Nothing.
     */
    async deleteByIds(ids: string[]): Promise<void> {
        if (ids.length === 0) {
            return;
        }

        const placeholders = ids.map(() => "?").join(", ");

        await this.db.run(`DELETE FROM wal_entries WHERE id IN (${placeholders})`, ids);
    }

    /**
     * Deletes a single row.
     *
     * @param id Row id.
     * @returns Nothing.
     */
    async deleteById(id: string): Promise<void> {
        await this.db.run("DELETE FROM wal_entries WHERE id = ?", [id]);
    }

    /**
     * Updates retry metadata after a failed export.
     *
     * @param id Row id.
     * @param attempts New attempt count.
     * @param nextRetryAt Next retry ISO timestamp.
     * @returns Nothing.
     */
    async updateRetry(id: string, attempts: number, nextRetryAt: string): Promise<void> {
        await this.db.run(
            "UPDATE wal_entries SET attempts = ?, nextRetryAt = ? WHERE id = ?",
            [attempts, nextRetryAt, id]
        );
    }
}
