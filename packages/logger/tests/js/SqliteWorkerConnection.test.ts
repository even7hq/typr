import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SqliteWorkerConnection, SqliteWorkerError } from "../../src/js/otel/wal/SqliteWorkerConnection";

describe("SqliteWorkerConnection", () => {
    let tempDir: string;
    let connection: SqliteWorkerConnection | null = null;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "typr-sqlite-worker-"));
    });

    afterEach(async () => {
        await connection?.close();
        connection = null;
        fs.rmSync(tempDir, {
            recursive: true,
            force: true
        });
    });

    it("runs writes and reads on a real database in the worker thread", async () => {
        connection = await SqliteWorkerConnection.open(path.join(tempDir, "wal.db"), {
            pragmas: ["journal_mode = WAL"]
        });

        await connection.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");

        const insert = await connection.run("INSERT INTO items (name) VALUES (?)", ["first"]);
        const rows = await connection.all<{ name: string }>("SELECT name FROM items");
        const journal = await connection.all<{ journal_mode: string }>("PRAGMA journal_mode");

        expect(insert).toEqual({
            changes: 1,
            lastInsertRowid: 1
        });

        expect(rows).toEqual([{ name: "first" }]);
        expect(journal[0].journal_mode).toBe("wal");
    });

    it("commits every statement of a transaction together", async () => {
        connection = await SqliteWorkerConnection.open(":memory:");

        await connection.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
        await connection.transaction([
            {
                sql: "INSERT INTO t (id) VALUES (@id)",
                params: { id: "a" }
            },
            {
                sql: "INSERT INTO t (id) VALUES (?)",
                params: ["b"]
            }
        ]);

        await expect(connection.all("SELECT id FROM t ORDER BY id")).resolves.toEqual([{ id: "a" }, { id: "b" }]);
    });

    it("rolls back the whole transaction when one statement fails", async () => {
        connection = await SqliteWorkerConnection.open(":memory:");

        await connection.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");

        const failing = connection.transaction([
            {
                sql: "INSERT INTO t (id) VALUES (?)",
                params: ["a"]
            },
            {
                sql: "INSERT INTO t (id) VALUES (?)",
                params: ["a"]
            }
        ]);

        await expect(failing).rejects.toBeInstanceOf(SqliteWorkerError);
        await expect(failing).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
        await expect(connection.all("SELECT COUNT(*) AS total FROM t")).resolves.toEqual([{ total: 0 }]);
    });

    it("rejects calls after close and tolerates a second close", async () => {
        const closing = await SqliteWorkerConnection.open(":memory:");

        await closing.close();
        await closing.close();

        await expect(closing.all("SELECT 1")).rejects.toThrow(/is closed/);
    });

    it("rejects a bind that cannot cross to the worker and keeps the connection usable", async () => {
        connection = await SqliteWorkerConnection.open(":memory:");

        // Functions cannot be structured-cloned, so postMessage throws before the worker sees the request
        await expect(connection.all("SELECT ? AS value", [() => 1])).rejects.toThrow(/could not be cloned/);

        expect(connection["pending"].size).toBe(0);
        await expect(connection.all("SELECT ? AS value", [7])).resolves.toEqual([{ value: 7 }]);
    });

    it("reports closed after the worker dies", async () => {
        connection = await SqliteWorkerConnection.open(":memory:");

        expect(connection.isClosed()).toBe(false);

        await connection["worker"].terminate();

        // The exit event lands on the next turns of the event loop
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });

        expect(connection.isClosed()).toBe(true);
    });

    it("fails pending calls when the worker dies", async () => {
        connection = await SqliteWorkerConnection.open(":memory:");

        // Recursive CTE keeps the worker busy long enough for the terminate to land first
        const pending = connection.all(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 50000000) SELECT COUNT(*) FROM c"
        );

        // Simulates a native crash: stop the worker thread from outside the connection
        await connection["worker"].terminate();

        await expect(pending).rejects.toThrow(/exited with code/);
    });
});
