import winston from "winston";

import type { LoggerRedactionProfile, RedactionOptions } from "../LoggerTypes";
import { RecommendedRedactorPack } from "./redaction/packs/RecommendedRedactorPack";
import { RedactionProfile } from "./redaction/RedactionProfile";
import type { SecretRedactor } from "./redaction/SecretRedactor";

/**
 * Maximum recursion depth when redacting objects.
 */
const MAX_DEPTH = 10;

/**
 * Longest string the redactors scan in one pass. Longer text is cut into
 * pieces of at most this size first (see `redactLongText`), never skipped.
 */
const MAX_VALUE_SCAN_CHARS = 8 * 1024;

/**
 * Characters a long line is cut on before scanning. None of them appears inside
 * a value a built-in redactor matches (bearer tokens, JWTs, keys, emails, card
 * and document numbers), and the capture group keeps them in the output. `=`
 * only ends a bearer token as padding, which stays visible and is not secret.
 * Parentheses, `:` and spaces are left out because phone numbers, card numbers,
 * `x-access-token:` and `Bearer <token>` use them.
 */
const LONG_LINE_DELIMITERS = /(['"`,;{}[\]<>&?|=])/;

/**
 * Redaction placeholder for sensitive object fields.
 */
const REDACTED_TEXT = "[REDACTED]";

let redactionEnabled = true;

/**
 * Secret redaction helpers for log messages and splat args.
 */
export namespace SecretRedaction {
    /**
     * Enables or disables redaction globally.
     *
     * @param value Whether redaction runs.
     * @returns Nothing.
     */
    export function setEnabled(value: boolean): void {
        redactionEnabled = value;
    }

    /**
     * Reports whether redaction is enabled.
     *
     * @returns True when redaction runs.
     */
    export function isEnabled(): boolean {
        return redactionEnabled;
    }

    /**
     * Lists ids from the recommended redactor pack.
     *
     * @returns Stable redactor ids.
     */
    export function listRedactorIds(): string[] {
        return [...RecommendedRedactorPack.ORDERED_IDS];
    }

    /**
     * Resolves whether redaction runs for a logger profile.
     *
     * @param profile Per-logger redaction profile.
     * @returns True when redaction should run.
     */
    function isActive(profile: LoggerRedactionProfile): boolean {
        if (!profile.enabled) {
            return false;
        }

        return redactionEnabled;
    }

    /**
     * Checks if a field name matches any sensitive pattern (lowercase key).
     *
     * @param lowerKey Lowercased object key.
     * @param profile Per-logger redaction profile.
     * @returns True when the field should be fully redacted.
     */
    function isSensitiveFieldName(lowerKey: string, profile: LoggerRedactionProfile): boolean {
        return profile.fieldPatterns.some((pattern) => pattern.test(lowerKey));
    }

    /**
     * Applies the logger's value redactors in order.
     *
     * @param text Input string (already within scan limit).
     * @param profile Per-logger redaction profile.
     * @returns Redacted string.
     */
    function applyValueRedactors(text: string, profile: LoggerRedactionProfile): string {
        let result = text;

        for (const redactor of profile.redactors) {
            result = redactor.redactString(result);
        }

        return result;
    }

    /**
     * Redacts secrets in a plain string.
     *
     * @param text Raw log line.
     * @param input Resolved profile or {@link RedactionOptions} (resolved on the fly).
     * @returns Sanitized string.
     */
    export function redactString(text: string, input?: RedactionOptions | LoggerRedactionProfile): string {
        const profile = RedactionProfile.normalize(input);

        if (!isActive(profile)) {
            return text;
        }

        if (text.length > MAX_VALUE_SCAN_CHARS) {
            return redactLongText(text, profile);
        }

        return applyValueRedactors(text, profile);
    }

    /**
     * Redacts a string longer than {@link MAX_VALUE_SCAN_CHARS} piece by piece.
     *
     * Returning a long string unscanned leaked a bearer token to Loki: the dump
     * of an HTTP client error is about 11 KB. The scan limit exists because a
     * redactor such as the email one gets quadratic on a long run with no `@`,
     * so the text is cut into pieces that fit the limit instead: whole lines
     * grouped up to the limit, and a longer line cut on characters no built-in
     * redactor matches across. A run still over the limit, with none of those
     * characters (a pasted blob, base64), is left as is, as before: scanning it
     * is what hung the logger on a 90 KB FAQ paste.
     *
     * @param text String longer than the scan limit.
     * @param profile Per-logger redaction profile.
     * @returns Redacted string.
     */
    function redactLongText(text: string, profile: LoggerRedactionProfile): string {
        const output: string[] = [];
        let chunk = "";

        for (const line of text.split(/(?<=\n)/)) {
            if (line.length > MAX_VALUE_SCAN_CHARS) {
                if (chunk !== "") {
                    output.push(applyValueRedactors(chunk, profile));
                    chunk = "";
                }

                output.push(redactLongLine(line, profile));
                continue;
            }

            if (chunk.length + line.length > MAX_VALUE_SCAN_CHARS) {
                output.push(applyValueRedactors(chunk, profile));
                chunk = "";
            }

            chunk += line;
        }

        if (chunk !== "") {
            output.push(applyValueRedactors(chunk, profile));
        }

        return output.join("");
    }

    /**
     * Redacts one line longer than {@link MAX_VALUE_SCAN_CHARS}.
     *
     * @param line Line longer than the scan limit.
     * @param profile Per-logger redaction profile.
     * @returns Redacted line.
     */
    function redactLongLine(line: string, profile: LoggerRedactionProfile): string {
        return line
            .split(LONG_LINE_DELIMITERS)
            .map((piece) => {
                if (piece.length > MAX_VALUE_SCAN_CHARS) {
                    return piece;
                }

                return applyValueRedactors(piece, profile);
            })
            .join("");
    }

    /**
     * Runs a single value redactor by id from the logger profile.
     *
     * @param text Raw log line.
     * @param redactorId Stable redactor id.
     * @param input Resolved profile or create options.
     * @returns Sanitized string.
     */
    export function redactStringWithRedactor(
        text: string,
        redactorId: string,
        input?: RedactionOptions | LoggerRedactionProfile
    ): string {
        const profile = RedactionProfile.normalize(input);

        if (!isActive(profile)) {
            return text;
        }

        const redactor = profile.redactors.find((entry) => entry.id === redactorId);

        if (!redactor) {
            throw new Error(`Unknown secret redactor id: ${redactorId}`);
        }

        if (text.length > MAX_VALUE_SCAN_CHARS) {
            return redactLongText(text, { ...profile, redactors: [redactor] });
        }

        return redactor.redactString(text);
    }

    /**
     * Deep-redacts sensitive fields in an arbitrary value.
     *
     * @param value Value to sanitize.
     * @param depth Current recursion depth.
     * @param visited Cycle detection set.
     * @param input Resolved profile or create options.
     * @returns Redacted copy or primitive.
     */
    export function redact(
        value: unknown,
        depth = 0,
        visited: WeakSet<object> = new WeakSet(),
        input?: RedactionOptions | LoggerRedactionProfile
    ): unknown {
        const profile = RedactionProfile.normalize(input);

        if (!isActive(profile)) {
            return value;
        }

        if (depth > MAX_DEPTH) {
            return "[MAX_DEPTH_EXCEEDED]";
        }

        if (value === null || value === undefined) {
            return value;
        }

        if (typeof value === "string") {
            return redactString(value, profile);
        }

        if (typeof value === "number" || typeof value === "boolean") {
            return value;
        }

        if (value instanceof Date) {
            return value;
        }

        if (value instanceof Error) {
            if (visited.has(value)) {
                return "[CIRCULAR_REFERENCE]";
            }

            visited.add(value);

            return redactError(value, depth, visited, profile);
        }

        if (Array.isArray(value)) {
            if (visited.has(value)) {
                return "[CIRCULAR_REFERENCE]";
            }

            visited.add(value);

            return value.map((entry) => redact(entry, depth + 1, visited, profile));
        }

        if (typeof value === "object") {
            if (visited.has(value)) {
                return "[CIRCULAR_REFERENCE]";
            }

            visited.add(value);

            const output: Record<string, unknown> = {};

            for (const [key, entry] of Object.entries(value)) {
                const lowerKey = key.toLowerCase();

                if (isSensitiveFieldName(lowerKey, profile)) {
                    output[key] = REDACTED_TEXT;
                } else {
                    output[key] = redact(entry, depth + 1, visited, profile);
                }
            }

            return output;
        }

        return value;
    }

    /**
     * Copies an error with its message, stack and own fields redacted.
     *
     * The copy is still an `Error`, so `%O` and `%s` print the class name and
     * the stack as before. A plain object copy would drop them, because
     * `message` and `stack` are not enumerable.
     *
     * @param error Error to copy.
     * @param depth Current recursion depth.
     * @param visited Cycle detection set.
     * @param profile Per-logger redaction profile.
     * @returns Redacted error copy.
     */
    function redactError(
        error: Error,
        depth: number,
        visited: WeakSet<object>,
        profile: LoggerRedactionProfile
    ): Error {
        const copy = new Error(redactString(error.message, profile));
        const hidden: PropertyDescriptor = { writable: true, configurable: true, enumerable: false };

        Object.defineProperty(copy, "name", { ...hidden, value: error.name });
        Object.defineProperty(copy, "stack", {
            ...hidden,
            value: error.stack === undefined ? undefined : redactString(error.stack, profile)
        });

        if (error.cause !== undefined) {
            Object.defineProperty(copy, "cause", { ...hidden, value: redact(error.cause, depth + 1, visited, profile) });
        }

        for (const [key, entry] of Object.entries(error)) {
            const value = isSensitiveFieldName(key.toLowerCase(), profile)
                ? REDACTED_TEXT
                : redact(entry, depth + 1, visited, profile);

            // Own enumerable field, like on the original, so `%O` prints it
            Object.defineProperty(copy, key, { value, writable: true, configurable: true, enumerable: true });
        }

        return copy;
    }

    /**
     * Checks if a value contains sensitive data without redacting.
     *
     * @param value The value to inspect.
     * @param visited Cycle detection set.
     * @param input Resolved profile or create options.
     * @returns True when sensitive data is detected.
     */
    export function containsSensitiveData(
        value: unknown,
        visited: WeakSet<object> = new WeakSet(),
        input?: RedactionOptions | LoggerRedactionProfile
    ): boolean {
        if (!redactionEnabled) {
            return false;
        }

        const profile = RedactionProfile.normalize(input);

        if (!profile.enabled) {
            return false;
        }

        if (value === null || value === undefined) {
            return false;
        }

        if (typeof value === "string") {
            // Same answer redactString would give, instead of "clean" for anything long
            if (value.length > MAX_VALUE_SCAN_CHARS) {
                return redactLongText(value, profile) !== value;
            }

            return profile.redactors.some((redactor) => redactor.mayContainSensitive(value));
        }

        if (Array.isArray(value)) {
            if (visited.has(value)) {
                return false;
            }

            visited.add(value);

            return value.some((item) => containsSensitiveData(item, visited, profile));
        }

        if (typeof value === "object") {
            if (visited.has(value)) {
                return false;
            }

            visited.add(value);

            for (const [key, entry] of Object.entries(value)) {
                const lowerKey = key.toLowerCase();

                if (isSensitiveFieldName(lowerKey, profile)) {
                    return true;
                }

                if (containsSensitiveData(entry, visited, profile)) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * Winston format that redacts the final message string.
     *
     * @param profile Per-logger redaction profile from {@link Logger.create}.
     * @returns Winston format instance.
     */
    export function redactMessageFormat(profile: LoggerRedactionProfile): winston.Logform.Format {
        return winston.format((info) => {
            if (typeof info.message === "string") {
                info.message = redactString(info.message, profile);
            }

            return info;
        })();
    }

    /**
     * Winston format that redacts splat interpolation args.
     *
     * @param profile Per-logger redaction profile from {@link Logger.create}.
     * @returns Winston format instance.
     */
    export function redactSplatArgsFormat(profile: LoggerRedactionProfile): winston.Logform.Format {
        return winston.format((info) => {
            const splatSymbol = Symbol.for("splat");
            const record = info as Record<PropertyKey, unknown>;
            const splat = record[splatSymbol];

            if (!Array.isArray(splat)) {
                return info;
            }

            record[splatSymbol] = splat.map((arg) => redact(arg, 0, new WeakSet(), profile));

            return info;
        })();
    }
}

export type { SecretRedactor } from "./redaction/SecretRedactor";
export { RegexSecretRedactor } from "./redaction/SecretRedactor";
export { RedactionProfile } from "./redaction/RedactionProfile";
export { RedactorPackSelection } from "./redaction/packs/RedactorPackSelection";
export { RecommendedRedactorPack } from "./redaction/packs/RecommendedRedactorPack";
export { BearerRedactor } from "./redaction/redactors/BearerRedactor";
export { GithubTokenRedactor } from "./redaction/redactors/GithubTokenRedactor";
export { AwsAccessKeyRedactor } from "./redaction/redactors/AwsAccessKeyRedactor";
export { SlackTokenRedactor } from "./redaction/redactors/SlackTokenRedactor";
export { JwtRedactor } from "./redaction/redactors/JwtRedactor";
export { CpfRedactor } from "./redaction/redactors/CpfRedactor";
export { CnpjRedactor } from "./redaction/redactors/CnpjRedactor";
export { CreditCardRedactor } from "./redaction/redactors/CreditCardRedactor";
export { AmexRedactor } from "./redaction/redactors/AmexRedactor";
export { EmailRedactor } from "./redaction/redactors/EmailRedactor";
export { PhoneIntlRedactor } from "./redaction/redactors/PhoneIntlRedactor";
export { HexSecretRedactor } from "./redaction/redactors/HexSecretRedactor";
export { XAccessTokenRedactor } from "./redaction/redactors/XAccessTokenRedactor";
