import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { openSecret, secretLast4, sealSecret } from "../src/crypto.ts";

describe("token encryption", () => {
  const key = randomBytes(32);

  test("round-trips a token", () => {
    const token = "abcdefghijklmnopqrstuvwxyz0123456789";
    const sealed = sealSecret(key, token);
    expect(openSecret(key, sealed)).toBe(token);
  });

  test("uses a fresh nonce per seal", () => {
    const a = sealSecret(key, "same");
    const b = sealSecret(key, "same");
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  test("fails to open with the wrong key", () => {
    const sealed = sealSecret(key, "secret");
    expect(() => openSecret(randomBytes(32), sealed)).toThrow();
  });

  test("fails to open if the ciphertext is tampered", () => {
    const sealed = sealSecret(key, "secret");
    sealed.ciphertext.fill(0); // corrupt → GCM tag check fails
    expect(() => openSecret(key, sealed)).toThrow();
  });

  test("secretLast4 returns the tail", () => {
    expect(secretLast4("xxxxabcd")).toBe("abcd");
  });
});
