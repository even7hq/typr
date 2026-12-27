import { describe, expect, it } from "vitest";

import { SecretRedaction } from "../../src/js/formats/SecretRedaction";

describe("SecretRedaction", () => {
    it("redacts bearer tokens in strings", () => {
        const input = "Authorization Bearer abcdefghijklmnopqrstuvwxyz";

        const output = SecretRedaction.redactString(input);

        expect(output).toContain("***REDACTED***");
        expect(output).not.toContain("abcdefghijklmnopqrstuvwxyz");
    });

    it("does not alter plain strings when disabled", () => {
        SecretRedaction.setEnabled(false);

        const input = "Bearer abcdefghijklmnopqrstuvwxyz";
        const output = SecretRedaction.redactString(input);

        expect(output).toBe(input);

        SecretRedaction.setEnabled(true);
    });

    it("redacts sensitive object fields", () => {
        const output = SecretRedaction.redact({
            password: "secret-value",
            name: "ok"
        }) as Record<string, unknown>;

        expect(output.password).toBe("[REDACTED]");
        expect(output.name).toBe("ok");
    });

    it("keeps city, state, CEP and the Accept header", () => {
        const fields = {
            Accept: "application/json",
            cep: "01001-000",
            zipCode: "01001-000",
            postal_code: "01001-000",
            cidade: "São Paulo",
            city: "São Paulo",
            estado: "SP",
            state: "SP",
            capacity: "10",
            statement: "ok"
        };

        expect(SecretRedaction.redact(fields)).toEqual(fields);
    });

    it("redacts street and mobile fields, not words that only contain them", () => {
        const output = SecretRedaction.redact({
            rua: "Rua A, 10",
            nomeRua: "Rua A",
            userMobile: "+55 11 91234-5678",
            february: "2",
            automobile: "car"
        }) as Record<string, unknown>;

        expect(output.rua).toBe("[REDACTED]");
        expect(output.nomeRua).toBe("[REDACTED]");
        expect(output.userMobile).toBe("[REDACTED]");
        expect(output.february).toBe("2");
        expect(output.automobile).toBe("car");
    });

    it("honors per-logger disabled redaction without mutating global state", () => {
        SecretRedaction.setEnabled(true);

        const output = SecretRedaction.redactString("Bearer abcdefghijklmnopqrstuvwxyz", {
            enabled: false
        });

        expect(output).toContain("Bearer");
        expect(SecretRedaction.isEnabled()).toBe(true);
    });

    it("redacts a bearer token in text longer than the scan limit", () => {
        // An HTTP client error dump is about 11 KB, with the header on its own line
        const padding = "      'X-Filler': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\n".repeat(200);
        const input = `${padding}      Authorization: 'Bearer sk-abcdefghijklmnopqrstuvwxyz',\n${padding}`;

        const output = SecretRedaction.redactString(input);

        expect(input.length).toBeGreaterThan(8 * 1024);
        expect(output).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
        expect(output).toContain("Bearer sk-a***REDACTED***");
        expect(output).toContain("'X-Filler': 'aaaa");
    });

    it("redacts a token on a single line longer than the scan limit", () => {
        const input = `${"{\"k\":\"v\"},".repeat(1500)}"Authorization":"Bearer sk-abcdefghijklmnopqrstuvwxyz"`;

        const output = SecretRedaction.redactString(input);

        expect(input).not.toContain("\n");
        expect(output).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
        expect(output.startsWith("{\"k\":\"v\"},")).toBe(true);
    });

    it("keeps an unbroken run over the scan limit and redacts the token beside it", () => {
        const blob = "a".repeat(9 * 1024);
        const input = `${blob},Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz`;

        const output = SecretRedaction.redactString(input);

        expect(output.startsWith(`${blob},`)).toBe(true);
        expect(output).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
        expect(SecretRedaction.containsSensitiveData(input)).toBe(true);
        expect(SecretRedaction.containsSensitiveData(blob)).toBe(false);
    });

    it("keeps the class name and stack of a redacted error", () => {
        class HttpError extends Error {
            config = { headers: { Authorization: "Bearer sk-abcdefghijklmnopqrstuvwxyz", "Content-Type": "application/json" } };

            constructor(message: string) {
                super(message);
                this.name = "HttpError";
            }
        }

        const error = new HttpError("Request failed with status code 429");
        const output = SecretRedaction.redact(error) as Error & { config: { headers: Record<string, string> } };

        expect(output).toBeInstanceOf(Error);
        expect(output.name).toBe("HttpError");
        expect(output.message).toBe("Request failed with status code 429");
        expect(output.stack).toContain("HttpError: Request failed with status code 429");
        expect(output.config.headers.Authorization).toBe("[REDACTED]");
        expect(output.config.headers["Content-Type"]).toBe("application/json");
        expect(error.config.headers.Authorization).toContain("sk-abcdefghijklmnopqrstuvwxyz");
    });
});
