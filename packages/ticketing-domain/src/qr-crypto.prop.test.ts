import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { generateUuidV7 } from "./ids";
import {
  decodeBase64UrlStrict,
  deriveEventShortId,
  encodeBase64Url,
  formatTicketQrPayload,
  generateEventSigningKeyPair,
  generateQrNonce,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  parseTicketQrPayload,
  signTicketQr,
  verifyTicketQr,
} from "./qr-crypto";

describe("qr-crypto.ts — Ed25519 v1 Offline Ticket Verification (<3ms)", () => {
  it("signs, exports/imports keys, and verifies Ed25519 v1 QR payloads in <3ms average", async () => {
    const kp = await generateEventSigningKeyPair();
    const pub = await importEd25519PublicKey(kp.publicKeySpkiB64Url);
    const priv = await importEd25519PrivateKey(kp.privateKeyPkcs8Bytes);
    const eventId = generateUuidV7();
    const ticketId = generateUuidV7();

    const signed = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: priv,
    });

    // ~136 chars compact QR (security-and-compliance.md §2.1)
    expect(signed.payload.length).toBeGreaterThanOrEqual(134);
    expect(signed.payload.length).toBeLessThanOrEqual(142);
    expect(signed.payload.startsWith("v1.")).toBe(true);

    const keysMap = new Map<number, CryptoKey>([[1, pub]]);
    const iterations = 100;
    const t0 = globalThis.performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const res = await verifyTicketQr({
        payload: signed.payload,
        expectedEventId: eventId,
        publicKeysByVersion: keysMap,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.ticketId).toBe(ticketId);
        expect(res.keyVersion).toBe(1);
        expect(res.eventShortId).toBe(deriveEventShortId(eventId));
        expect(res.nonceB64Url).toBe(signed.nonceB64Url);
      }
    }
    const avgMs = (globalThis.performance.now() - t0) / iterations;
    expect(avgMs).toBeLessThan(3);
  });

  it("rejects wrong event, unknown key version, key rotation, and malformed/non-canonical payloads", async () => {
    const kp1 = await generateEventSigningKeyPair();
    const kp2 = await generateEventSigningKeyPair();
    const eventA = generateUuidV7();
    const eventB = generateUuidV7();
    const ticketId = generateUuidV7();
    const fixedNonce = generateQrNonce();

    const signedV1 = await signTicketQr({
      ticketId,
      eventId: eventA,
      keyVersion: 1,
      nonceBytes: fixedNonce,
      privateKey: kp1.privateKey,
    });
    // Regression (Tier Rojo Audit #5): mutating caller nonceBytes must not mutate signed output
    const originalFirstByte = signedV1.nonceBytes[0];
    fixedNonce[0] = (fixedNonce[0]! ^ 0xff) & 0xff;
    expect(signedV1.nonceBytes[0]).toBe(originalFirstByte);
    const signedV2 = await signTicketQr({
      ticketId,
      eventId: eventA,
      keyVersion: 2,
      privateKey: kp2.privateKey,
    });

    const rotatedKeys = new Map<number, CryptoKey>([
      [1, kp1.publicKey],
      [2, kp2.publicKey],
    ]);

    // Both key versions validate during rotation
    expect((await verifyTicketQr({ payload: signedV1.payload, expectedEventId: eventA, publicKeysByVersion: rotatedKeys })).ok).toBe(true);
    expect((await verifyTicketQr({ payload: signedV2.payload, expectedEventId: eventA, publicKeysByVersion: rotatedKeys })).ok).toBe(true);

    // Cross-event replay rejected immediately as wrong_event
    expect(
      await verifyTicketQr({ payload: signedV1.payload, expectedEventId: eventB, publicKeysByVersion: rotatedKeys }),
    ).toEqual({ ok: false, reason: "wrong_event" });

    // Missing key version rejected as unknown_key_version
    expect(
      await verifyTicketQr({
        payload: signedV2.payload,
        expectedEventId: eventA,
        publicKeysByVersion: new Map([[1, kp1.publicKey]]),
      }),
    ).toEqual({ ok: false, reason: "unknown_key_version" });

    // Malformed payloads rejected cleanly
    expect(await verifyTicketQr({ payload: "short", expectedEventId: eventA, publicKeysByVersion: rotatedKeys })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseTicketQrPayload("v2." + signedV1.payload.slice(3))).toBeNull();
    expect(parseTicketQrPayload(signedV1.payload + ".extra")).toBeNull();
    expect(parseTicketQrPayload(signedV1.payload.replace(".1.", ".0."))).toBeNull();
    expect(parseTicketQrPayload(signedV1.payload.replace(".1.", ".99999."))).toBeNull();
    expect(parseTicketQrPayload(`v1..${signedV1.eventShortId}.1.${signedV1.nonceB64Url}.${"A".repeat(86)}`)).toBeNull();
    const signedMaxVer = await signTicketQr({
      ticketId,
      eventId: eventA,
      keyVersion: 32767,
      privateKey: kp2.privateKey,
    });
    expect(signedMaxVer.payload.length).toBe(142);
    expect(
      (
        await verifyTicketQr({
          payload: signedMaxVer.payload,
          expectedEventId: eventA,
          publicKeysByVersion: new Map([[32767, kp2.publicKey]]),
        })
      ).ok,
    ).toBe(true);

    // Exact length boundaries (138..142) reject oversized/undersized strings
    expect(parseTicketQrPayload(signedV1.payload + "A".repeat(5))).toBeNull();

    // Wrong decoded byte lengths (valid base64url chars, total len 137..141, wrong segment byte lengths)
    const parts = signedV1.payload.split(".");
    expect(parseTicketQrPayload(`v1.${"A".repeat(20)}.${parts[2]}.100.${parts[4]}.${parts[5]}`)).toBeNull();
    expect(parseTicketQrPayload(`v1.${parts[1]}.${"A".repeat(12)}.1.${parts[4]}.${parts[5]}`)).toBeNull();
    expect(parseTicketQrPayload(`v1.${parts[1]}.${parts[2]}.1.${"A".repeat(12)}.${parts[5]}`)).toBeNull();
    expect(parseTicketQrPayload(`v1.${parts[1]}.${parts[2]}.100.${parts[4]}.${"A".repeat(84)}`)).toBeNull();
    // Empty segment inside valid total length (137..141)
    expect(parseTicketQrPayload(`v1..${"A".repeat(33)}.1.${parts[4]}.${parts[5]}`)).toBeNull();

    // Base64URL strict canonical decoder edge cases
    expect(decodeBase64UrlStrict("")).toBeNull();
    expect(decodeBase64UrlStrict("A")).toBeNull(); // len % 4 === 1
    expect(decodeBase64UrlStrict("AB==")).toBeNull(); // padding forbidden
    expect(decodeBase64UrlStrict("A\u0100")).toBeNull(); // non-ASCII (>= 128)
    expect(decodeBase64UrlStrict("A!")).toBeNull(); // invalid ASCII char
    expect(decodeBase64UrlStrict("AB")).toBeNull(); // non-zero trailing 4 bits
    expect(decodeBase64UrlStrict("AAB")).toBeNull(); // non-zero trailing 2 bits
    expect(encodeBase64Url(new Uint8Array([0xff]))).toBe("_w");
    expect(decodeBase64UrlStrict("_w")).toEqual(new Uint8Array([0xff]));
    expect(encodeBase64Url(new Uint8Array([0xff, 0xee]))).toBe("_-4");
    expect(decodeBase64UrlStrict("_-4")).toEqual(new Uint8Array([0xff, 0xee]));
    expect(encodeBase64Url(new Uint8Array([0x01, 0x02, 0x03]))).toBe("AQID");
    expect(decodeBase64UrlStrict("AQID")).toEqual(new Uint8Array([0x01, 0x02, 0x03]));

    // Argument guards
    expect(
      formatTicketQrPayload({
        ticketId,
        eventId: eventA,
        keyVersion: 1,
        nonceBytes: signedV1.nonceBytes,
        signatureBytes: signedV1.signatureBytes,
      }),
    ).toBe(signedV1.payload);
    expect(() =>
      formatTicketQrPayload({
        ticketId,
        eventId: eventA,
        keyVersion: 0,
        nonceBytes: signedV1.nonceBytes,
        signatureBytes: signedV1.signatureBytes,
      }),
    ).toThrow(RangeError);
    expect(() =>
      formatTicketQrPayload({
        ticketId,
        eventId: eventA,
        keyVersion: 1,
        nonceBytes: new Uint8Array(4),
        signatureBytes: signedV1.signatureBytes,
      }),
    ).toThrow(RangeError);
    expect(() =>
      formatTicketQrPayload({
        ticketId,
        eventId: eventA,
        keyVersion: 1,
        nonceBytes: signedV1.nonceBytes,
        signatureBytes: new Uint8Array(32),
      }),
    ).toThrow(RangeError);
    await expect(importEd25519PublicKey("!!!")).rejects.toThrow(RangeError);
    await expect(
      signTicketQr({ ticketId, eventId: eventA, keyVersion: 0, privateKey: kp1.privateKey }),
    ).rejects.toThrow(RangeError);
    await expect(
      signTicketQr({
        ticketId,
        eventId: eventA,
        keyVersion: 1,
        nonceBytes: new Uint8Array(4),
        privateKey: kp1.privateKey,
      }),
    ).rejects.toThrow(RangeError);
  });

  it("rejects 100% of single-character / single-bit tampered payloads via fast-check", async () => {
    const kp = await generateEventSigningKeyPair();
    const eventId = generateUuidV7();
    const ticketId = generateUuidV7();
    const signed = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    const keysMap = new Map<number, CryptoKey>([[1, kp.publicKey]]);
    const payload = signed.payload;

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: payload.length - 1 }),
        fc.integer({ min: 1, max: 63 }),
        async (pos, shift) => {
          const orig = payload[pos]!;
          const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
          const idx = alphabet.indexOf(orig);
          const mutatedChar = idx >= 0 ? alphabet[(idx + shift) % alphabet.length]! : "x";
          const tampered = payload.slice(0, pos) + mutatedChar + payload.slice(pos + 1);
          if (tampered === payload) return;

          const res = await verifyTicketQr({
            payload: tampered,
            expectedEventId: eventId,
            publicKeysByVersion: keysMap,
          });
          expect(res.ok).toBe(false);
        },
      ),
      { numRuns: 250 },
    );
  });
});
