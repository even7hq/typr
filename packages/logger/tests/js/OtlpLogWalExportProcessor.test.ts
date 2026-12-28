import { context } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { Resource } from "@opentelemetry/resources";
import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveDefaultLogWalDbPath, resolveLogWalOptions } from "../../src/js/otel/wal/LogWalConfig";
import { LogWalDatabase } from "../../src/js/otel/wal/LogWalDatabase";
import { LogWalStream } from "../../src/js/otel/wal/LogWalStream";
import { OtlpLogWalExportProcessor } from "../../src/js/otel/wal/OtlpLogWalExportProcessor";
import { resolveLogWalFromEnv } from "../../src/js/otel/TelemetryConfig";

/**
 * Builds a minimal readable log record for WAL tests.
 *
 * @returns OTLP-readable log record.
 */
function createTestLogRecord(): ReadableLogRecord {
    return {
        hrTime: [1, 0],
        hrTimeObserved: [1, 0],
        body: "wal-test",
        resource: new Resource({ "service.name": "test" }),
        instrumentationScope: { name: "test" },
        attributes: {},
        droppedAttributesCount: 0
    };
}

/**
 * Creates a temp SQLite path for an isolated WAL test.
 *
 * @returns Absolute db path under the OS temp directory.
 */
function createTempDbPath(): string {
    return path.join(os.tmpdir(), `typr-logger-wal-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

describe("LogWalConfig", () => {
    it("defaults db path to cwd/typr.db", () => {
        const cwd = "/tmp/work";
        const resolved = resolveDefaultLogWalDbPath(cwd);

        expect(resolved).toBe(path.resolve(cwd, "typr.db"));
    });

    it("disables WAL when resolveLogWalOptions receives false", () => {
        expect(resolveLogWalOptions(false)).toBeNull();
    });

    it("reads OTEL_WAL_* from env", () => {
        expect(resolveLogWalFromEnv({ OTEL_WAL_ENABLED: "false" })).toBe(false);
        expect(resolveLogWalFromEnv({ OTEL_WAL_DB: "/data/logs.db" })).toEqual({ dbPath: "/data/logs.db" });
        expect(resolveLogWalFromEnv({})).toEqual({});
    });
});

describe("OtlpLogWalExportProcessor", () => {
    const dbPaths: string[] = [];

    afterEach(async () => {
        await LogWalDatabase.closeAllForTests();

        for (const dbPath of dbPaths) {
            if (fs.existsSync(dbPath)) {
                fs.unlinkSync(dbPath);
            }
        }

        dbPaths.length = 0;
    });

    it("persists failed exports to SQLite and clears backlog on retry success", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        let shouldFail = true;

        const exporter: LogRecordExporter = {
            export: (_records, resultCallback) => {
                resultCallback({
                    code: shouldFail ? ExportResultCode.FAILED : ExportResultCode.SUCCESS
                });
            },
            shutdown: () => Promise.resolve()
        };

        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, { wal });

        processor.onEmit(createTestLogRecord(), context.active());
        await processor.flushPendingForTests();

        expect(await processor.getBacklogCountForTests()).toBe(1);

        shouldFail = false;
        await processor.flushBacklogForTests();

        expect(await processor.getBacklogCountForTests()).toBe(0);

        await processor.shutdown();
    });

    it("persists to SQLite when the export circuit is open", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const exporter = createExporter(() => ExportResultCode.FAILED);
        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, {
            wal,
            circuitBreaker: { failureThreshold: 1, openDurationMs: 60_000 }
        });

        processor.onEmit(createTestLogRecord(), context.active());
        await processor.flushPendingForTests();

        expect(await processor.getBacklogCountForTests()).toBe(1);
        expect(processor.isCircuitOpenForTests()).toBe(true);

        await processor.shutdown();
    });

    it("keeps every row of a batch persisted in one transaction", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const exporter = createExporter(() => ExportResultCode.FAILED);
        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, { wal });

        for (let i = 0; i < 5; i++) {
            processor.onEmit(createTestLogRecord(), context.active());
        }

        await processor.flushPendingForTests();

        expect(await processor.getBacklogCountForTests()).toBe(5);

        await processor.shutdown();
    });

    it("shares one store per path across processors opened at the same time", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const [first, second] = await Promise.all([
            LogWalDatabase.open(dbPath),
            LogWalDatabase.open(dbPath)
        ]);

        expect(first).toBe(second);
    });

    it("opens the store again after its worker dies", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const first = await LogWalDatabase.open(dbPath);

        await first["db"]["worker"].terminate();

        // The exit event lands on the next turns of the event loop
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });

        const second = await LogWalDatabase.open(dbPath);

        expect(second).not.toBe(first);
        expect(await second.countPending(LogWalStream.OTLP_LOGS)).toBe(0);
    });

    it("recovers persistence after the WAL could not be opened, warning once", async () => {
        const parent = createTempDbPath();
        dbPaths.push(parent);
        fs.writeFileSync(parent, "");

        const dbPath = path.join(parent, "wal.db");
        const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
        const exporter = createExporter(() => ExportResultCode.FAILED);
        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, { wal });

        // A regular file where the WAL directory should be: every open fails
        processor.onEmit(createTestLogRecord(), context.active());
        await expect(processor.flushPendingForTests()).rejects.toThrow();
        processor.onEmit(createTestLogRecord(), context.active());
        await expect(processor.flushPendingForTests()).rejects.toThrow();

        expect(warning).toHaveBeenCalledTimes(1);

        // Once the directory exists and the reopen backoff passed, the same processor persists again
        fs.unlinkSync(parent);
        fs.mkdirSync(parent);

        const realNow = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 6000);

        processor.onEmit(createTestLogRecord(), context.active());
        await processor.flushPendingForTests();
        clock.mockRestore();

        expect(await processor.getBacklogCountForTests()).toBe(1);

        warning.mockRestore();
        await processor.shutdown();
        await LogWalDatabase.closeAllForTests();
        fs.rmSync(parent, {
            recursive: true,
            force: true
        });
    });

    it("does not reopen the WAL on every batch while it cannot be opened", async () => {
        const parent = createTempDbPath();
        dbPaths.push(parent);
        fs.writeFileSync(parent, "");

        vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
        const openSpy = vi.spyOn(LogWalDatabase, "open");
        const wal = resolveLogWalOptions({ dbPath: path.join(parent, "wal.db") });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(createExporter(() => ExportResultCode.FAILED), { wal });

        for (let i = 0; i < 3; i++) {
            processor.onEmit(createTestLogRecord(), context.active());
            await expect(processor.flushPendingForTests()).rejects.toThrow();
        }

        // One attempt for the first failure; the next batches reuse that error inside the backoff
        expect(openSpy).toHaveBeenCalledTimes(1);

        vi.restoreAllMocks();
    });

    it("shuts the exporter down even when the WAL cannot be opened", async () => {
        const parent = createTempDbPath();
        dbPaths.push(parent);
        fs.writeFileSync(parent, "");

        vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
        const exporterShutdown = vi.fn(() => Promise.resolve());
        const exporter: LogRecordExporter = {
            export: (_records, resultCallback) => {
                resultCallback({ code: ExportResultCode.FAILED });
            },
            shutdown: exporterShutdown
        };

        const wal = resolveLogWalOptions({ dbPath: path.join(parent, "wal.db") });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, { wal });

        processor.onEmit(createTestLogRecord(), context.active());

        // The first failure (the WAL open) is the one reported
        await expect(processor.shutdown()).rejects.toThrow();
        expect(exporterShutdown).toHaveBeenCalledTimes(1);

        vi.restoreAllMocks();
    });

    it("keeps a batch exactly once when the worker dies after committing it", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const store = await LogWalDatabase.open(dbPath);
        const realInsert = store.insertBatch.bind(store);

        // Commit, then kill the worker and report failure: the processor cannot know it committed
        vi.spyOn(store, "insertBatch").mockImplementationOnce(async (rows) => {
            await realInsert(rows);
            await store["db"]["worker"].terminate();
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });

            throw new Error("sqlite worker exited with code 1");
        });

        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(createExporter(() => ExportResultCode.FAILED), { wal });

        for (let i = 0; i < 3; i++) {
            processor.onEmit(createTestLogRecord(), context.active());
        }

        await processor.flushPendingForTests();

        expect(await processor.getBacklogCountForTests()).toBe(3);

        vi.restoreAllMocks();
        await processor.shutdown();
    });

    it("keeps a batch when the worker dies before committing it", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        const store = await LogWalDatabase.open(dbPath);

        vi.spyOn(store, "insertBatch").mockImplementationOnce(async () => {
            await store["db"]["worker"].terminate();
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });

            throw new Error("sqlite worker exited with code 1");
        });

        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(createExporter(() => ExportResultCode.FAILED), { wal });

        for (let i = 0; i < 3; i++) {
            processor.onEmit(createTestLogRecord(), context.active());
        }

        await processor.flushPendingForTests();

        expect(await processor.getBacklogCountForTests()).toBe(3);

        vi.restoreAllMocks();
        await processor.shutdown();
    });

    it("does not count a WAL cleanup failure after a successful retry as an export failure", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        let shouldFail = true;
        const exporter = createExporter(() => (shouldFail ? ExportResultCode.FAILED : ExportResultCode.SUCCESS));
        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        // One counted failure opens the circuit, so a miscounted cleanup failure would show up
        const processor = new OtlpLogWalExportProcessor(exporter, {
            wal,
            circuitBreaker: {
                failureThreshold: 2,
                openDurationMs: 60_000
            }
        });

        processor.onEmit(createTestLogRecord(), context.active());
        await processor.flushPendingForTests();

        shouldFail = false;

        const store = await LogWalDatabase.open(dbPath);

        vi.spyOn(store, "deleteByIds").mockRejectedValueOnce(new Error("disk I/O error"));

        await expect(processor.flushBacklogForTests()).rejects.toThrow("disk I/O error");
        expect(processor.isCircuitOpenForTests()).toBe(false);

        // The row was not marked as another failed attempt
        const [row] = await store.findDue(LogWalStream.OTLP_LOGS, new Date(Date.now() + 60_000).toISOString(), 10);

        expect(row.attempts).toBe(0);

        vi.restoreAllMocks();
        await processor.shutdown();
    });

    it("exports every queued record on forceFlush, one batch at a time", async () => {
        const dbPath = createTempDbPath();
        dbPaths.push(dbPath);

        let exported = 0;
        const exporter: LogRecordExporter = {
            export: (records, resultCallback) => {
                exported += records.length;
                resultCallback({ code: ExportResultCode.SUCCESS });
            },
            shutdown: () => Promise.resolve()
        };

        const wal = resolveLogWalOptions({ dbPath });

        if (!wal) {
            throw new Error("expected WAL options");
        }

        const processor = new OtlpLogWalExportProcessor(exporter, {
            wal,
            batchSize: 2
        });

        for (let i = 0; i < 5; i++) {
            processor.onEmit(createTestLogRecord(), context.active());
        }

        await processor.forceFlush();

        expect(exported).toBe(5);

        await processor.shutdown();
    });

    it("rejects the open when the WAL path cannot be created", async () => {
        const blocker = createTempDbPath();
        dbPaths.push(blocker);
        fs.writeFileSync(blocker, "");

        // A regular file where the parent directory should be makes mkdir fail
        await expect(LogWalDatabase.open(path.join(blocker, "nested", "wal.db"))).rejects.toThrow();
    });
});

/**
 * Builds a stub OTLP exporter.
 *
 * @param onExport Result code factory.
 * @returns Log record exporter.
 */
function createExporter(onExport: () => ExportResultCode): LogRecordExporter {
    return {
        export: (_records, resultCallback) => {
            resultCallback({ code: onExport() });
        },
        shutdown: () => Promise.resolve()
    };
}
