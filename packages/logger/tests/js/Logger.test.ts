import { describe, expect, it } from "vitest";

import { Logger } from "../../src/js/Logger";
import { CustomSink } from "../../src/js/sinks/CustomSink";

describe("Logger", () => {
    it("creates a logger and writes through a custom sink", () => {
        const lines: string[] = [];
        const sink = new CustomSink({
            log: (record) => {
                lines.push(record.message);
            }
        });

        const logger = Logger.create(`test-${Date.now()}`, {
            sinks: [sink],
            level: "info"
        });

        logger.info("hello %s", "world");

        expect(lines.some((line) => line.includes("hello world"))).toBe(true);
    });

    it("supports mute and unmute", () => {
        const lines: string[] = [];
        const label = `mute-test-${Date.now()}`;
        const sink = new CustomSink({
            log: (record) => {
                lines.push(record.message);
            }
        });

        const logger = Logger.create(label, { sinks: [sink] });

        Logger.mute(label);
        logger.info("hidden");

        expect(lines.length).toBe(0);

        Logger.unmute(label);
        logger.info("visible");

        expect(lines.length).toBeGreaterThan(0);
    });

    it("applies per-label level overrides", () => {
        const label = `level-test-${Date.now()}`;
        const logger = Logger.create(label, { level: "info" });

        Logger.changeLevelForLabel(label, "error");
        expect(logger.level).toBe("error");

        Logger.clearLevelOverrideForLabel(label);
        expect(logger.level).toBe("info");
    });

    it("does not leak a bearer token from a large error passed to %O", async () => {
        // Shape of the AxiosError that leaked an API key to Loki: request headers
        // inside `config`, and enough other fields to pass the 8 KB scan limit
        const error = Object.assign(new Error("Request failed with status code 429"), {
            config: {
                headers: { Authorization: "Bearer sk-abcdefghijklmnopqrstuvwxyz" },
                data: "x".repeat(9000)
            },
            request: { _header: "POST /v1/chat/completions HTTP/1.1\r\nAuthorization: Bearer sk-abcdefghijklmnopqrstuvwxyz\r\n" }
        });

        const records: Array<{ message: string; meta: Record<string | symbol, unknown> }> = [];
        const sink = new CustomSink({
            log: (record) => {
                records.push({ message: record.message, meta: record.meta as Record<string | symbol, unknown> });
            }
        });

        const logger = Logger.create(`leak-${Date.now()}`, { sinks: [sink], level: "info" });

        logger.error("kevin failed on %s: %O", "tenant:pix-do-milhao", error);
        await new Promise((resolve) => setTimeout(resolve, 20));

        const [record] = records;

        expect(record.message).toContain("kevin failed on tenant:pix-do-milhao");
        expect(record.message).toContain("Error: Request failed with status code 429");
        expect(record.message).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");

        // The OTel sink rebuilds the body from the message and what is left in the splat
        const splat = (record.meta[Symbol.for("splat")] as unknown[] | undefined) ?? [];

        expect(JSON.stringify(splat)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    });

    it("exposes registry introspection", () => {
        const label = `describe-${Date.now()}`;

        Logger.create(label);

        const snapshot = Logger.describeAll();

        expect(snapshot.loggers.some((entry) => entry.label === label)).toBe(true);
    });
});
