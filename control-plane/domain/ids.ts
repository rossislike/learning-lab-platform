import { randomBytes } from "node:crypto";

const BASE36_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * Generates a 26-character lowercase alphanumeric ID that sorts
 * lexicographically by creation time (millisecond precision) and matches
 * `gateway.mjs`'s `/^[a-z0-9]{10,64}$/` session ID constraint as well as
 * Kubernetes pod naming rules (no uppercase, no dashes).
 */
export function generateSortableId(nowMs = Date.now()): string {
  const safeMs = Math.max(0, Math.floor(nowMs));
  const timePart = safeMs.toString(36).padStart(10, "0");
  // Rejection-free unbiased mapping using 16 bytes -> 16 base36 chars (~82 bits entropy)
  const bytes = randomBytes(24);
  let randPart = "";
  let i = 0;
  while (randPart.length < 16) {
    const byte = i < bytes.length ? bytes[i++] : randomBytes(1)[0];
    // 252 = 7 * 36, avoids modulo bias
    if (byte < 252) {
      randPart += BASE36_ALPHABET[byte % 36];
    }
  }
  return `${timePart}${randPart}`;
}

/** 64 lowercase hex characters (256 bits) matching `CODE_PATTERN` in accessPolicy.ts. */
export function generateHexSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Zero-pad a non-negative integer for lexicographical sort keys. */
export function zeroPad(value: number, width: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  return String(safe).padStart(width, "0");
}
