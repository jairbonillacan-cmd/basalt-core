/**
 * F2-003 (🟡 Tier Amarillo) — Suite workerd para Wallets Nativos (`apps/workflows-worker/src/wallets/`):
 * 1. `signed .pkpass manifest/signature verification pass` (+ rechazo ante cualquier bit alterado).
 * 2. `Google Wallet JWT schema validation` (`EventTicketClass`/`EventTicketObject`, ES256 & RS256).
 * 3. `revoked ticket push update test` (`voided: true`, Google `INACTIVE`, APNs `ES256` `{}` sin fugas en logs).
 */

import {
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import {
  APNS_PRODUCTION_ORIGIN,
  APNS_SANDBOX_ORIGIN,
  DEFAULT_APNS_TIMEOUT_MS,
  createApnsProviderJwt,
  notifyWalletTicketRevoked,
  sendApnsPassUpdates,
  verifyApnsProviderJwt,
} from "./apns-push";
import {
  APPLE_PASS_BACKGROUND_COLOR,
  APPLE_PASS_FOREGROUND_COLOR,
  APPLE_PASS_LABEL_COLOR,
  APPLE_PASS_ORGANIZATION_NAME,
  APPLE_PKPASS_MIME_TYPE,
  DEFAULT_APPLE_PASS_TYPE_ID,
  DEFAULT_APPLE_WEB_SERVICE_URL,
  buildApplePassJson,
  buildSignedApplePkpass,
  computeCrc32,
  createPkzipStore,
  extractPkzipStore,
  generatePassAuthenticationToken,
  generatePkpassSigningKeyPair,
  importPkpassPrivateKey,
  importPkpassPublicKey,
  verifySignedPkpass,
} from "./apple-pkpass";
import {
  GOOGLE_WALLET_HEX_BACKGROUND,
  GOOGLE_WALLET_ISSUER_NAME,
  GOOGLE_WALLET_SAVE_URL_PREFIX,
  buildGoogleWalletEventTicketClass,
  buildGoogleWalletEventTicketObject,
  createGoogleWalletSaveJwt,
  generateGoogleWalletKeyPair,
  importGoogleWalletPrivateKey,
  importGoogleWalletPublicKey,
  validateGoogleWalletObjectSchema,
  verifyGoogleWalletJwt,
} from "./google-wallet";

const TEAM_ID = "EVNT928374";
const APNS_KEY_ID = "APNS482910";
const GOOGLE_ISSUER_ID = "3388000000022299999";
const GOOGLE_SERVICE_EMAIL = "wallets@eventos-now.iam.gserviceaccount.com";

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createRealEd25519TicketQr(): Promise<{
  readonly ticketId: string;
  readonly eventId: string;
  readonly qrPayload: string;
}> {
  const ticketId = generateUuidV7();
  const eventId = generateUuidV7();
  const edPair = await generateEventSigningKeyPair();
  const signed = await signTicketQr({
    ticketId,
    eventId,
    keyVersion: 1,
    privateKey: edPair.privateKey,
  });
  const verified = await verifyTicketQr({
    payload: signed.payload,
    expectedEventId: eventId,
    publicKeysByVersion: new Map([[1, edPair.publicKey]]),
  });
  expect(verified.ok).toBe(true);
  return { ticketId, eventId, qrPayload: signed.payload };
}

describe("F2-003 - Wallets Nativos (Apple .pkpass + APNs ES256 + Google Wallet JWT)", () => {
  it("signed .pkpass manifest/signature verification pass and rejects any 1-bit tamper", async () => {
    const { ticketId, qrPayload } = await createRealEd25519TicketQr();
    const rawKeyPair = await generatePkpassSigningKeyPair();
    const importedPrivate = await importPkpassPrivateKey(rawKeyPair.privateKeyPkcs8B64Url);
    const importedPublic = await importPkpassPublicKey(rawKeyPair.publicKeySpkiB64Url);
    const authToken = generatePassAuthenticationToken();

    expect(APPLE_PKPASS_MIME_TYPE).toBe("application/vnd.apple.pkpass");
    expect(authToken.length).toBeGreaterThanOrEqual(40);

    const passInput = {
      serialNumber: ticketId,
      passTypeIdentifier: DEFAULT_APPLE_PASS_TYPE_ID,
      teamIdentifier: TEAM_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués, Querétaro",
      eventDateLabel: "SÁB 18 ABR · 18:00",
      relevantDateIso: "2027-04-19T00:00:00.000Z",
      holderName: "Camila Mendoza",
      tierName: "VIP Mesa 04",
      seatLabel: "Mesa VIP-04 · Silla 2",
      orderCode: "EV-9A4B2C",
      qrPayload,
      authenticationToken: authToken,
      webServiceURL: DEFAULT_APPLE_WEB_SERVICE_URL,
    } as const;

    const previewPass = buildApplePassJson(passInput);
    expect(previewPass.voided).toBeUndefined();

    const bundle = await buildSignedApplePkpass(passInput, importedPrivate);

    // 1. Validar cabecera PKZIP real (PK\x03\x04) y CRC-32 determinista
    expect(bundle.pkpassBytes[0]).toBe(0x50);
    expect(bundle.pkpassBytes[1]).toBe(0x4b);
    expect(bundle.pkpassBytes[2]).toBe(0x03);
    expect(bundle.pkpassBytes[3]).toBe(0x04);
    expect(computeCrc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);

    // 2. Verificación completa del .pkpass
    const verified = await verifySignedPkpass(bundle.pkpassBytes, importedPublic);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    expect(verified.voided).toBe(false);
    expect(verified.passJson.formatVersion).toBe(1);
    expect(verified.passJson.organizationName).toBe(APPLE_PASS_ORGANIZATION_NAME);
    expect(verified.passJson.backgroundColor).toBe(APPLE_PASS_BACKGROUND_COLOR);
    expect(verified.passJson.foregroundColor).toBe(APPLE_PASS_FOREGROUND_COLOR);
    expect(verified.passJson.labelColor).toBe(APPLE_PASS_LABEL_COLOR);
    expect(verified.passJson.passTypeIdentifier).toBe(DEFAULT_APPLE_PASS_TYPE_ID);
    expect(verified.passJson.teamIdentifier).toBe(TEAM_ID);
    expect(verified.passJson.authenticationToken).toBe(authToken);
    expect(verified.passJson.webServiceURL).toBe(DEFAULT_APPLE_WEB_SERVICE_URL);
    expect(verified.passJson.barcodes[0]?.format).toBe("PKBarcodeFormatQR");
    expect(verified.passJson.barcodes[0]?.message).toBe(qrPayload);
    expect(verified.passJson.barcode.message).toBe(qrPayload);

    // 3. Confirmar digests SHA-1 y SHA-256 reales en manifest.json
    const passBytes = verified.files.get("pass.json")!;
    const iconBytes = verified.files.get("icon.png")!;
    const expectedPassSha1 = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", passBytes)));
    const expectedPassSha256 = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", passBytes)));
    const expectedIconSha1 = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", iconBytes)));
    const expectedIconSha256 = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", iconBytes)));

    expect(verified.manifest["pass.json"]).toEqual({
      sha1: expectedPassSha1,
      sha256: expectedPassSha256,
    });
    expect(verified.manifest["icon.png"]).toEqual({
      sha1: expectedIconSha1,
      sha256: expectedIconSha256,
    });

    // 4. Alterar 1 bit directo en bytes del ZIP -> rechazado (CRC-32 mismatch)
    const bitFlippedZip = new Uint8Array(bundle.pkpassBytes);
    bitFlippedZip[80] = (bitFlippedZip[80] ?? 0) ^ 0x01;
    const resBitFlip = await verifySignedPkpass(bitFlippedZip, importedPublic);
    expect(resBitFlip.ok).toBe(false);
    if (!resBitFlip.ok) {
      expect(["crc_mismatch", "invalid_zip", "hash_mismatch", "invalid_signature"]).toContain(
        resBitFlip.reason,
      );
    }

    // 5. Re-empaquetar ZIP válido con 1 bit alterado en pass.json -> rechazado por hash_mismatch
    const extracted = extractPkzipStore(bundle.pkpassBytes);
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;

    const tamperedPass = new Uint8Array(extracted.files.get("pass.json")!);
    tamperedPass[10] = (tamperedPass[10] ?? 0) ^ 0x01;
    const repackagedPassTamper = createPkzipStore([
      { name: "icon.png", data: extracted.files.get("icon.png")! },
      { name: "pass.json", data: tamperedPass },
      { name: "manifest.json", data: extracted.files.get("manifest.json")! },
      { name: "signature", data: extracted.files.get("signature")! },
    ]);
    const resPassTamper = await verifySignedPkpass(repackagedPassTamper, importedPublic);
    expect(resPassTamper.ok).toBe(false);
    if (!resPassTamper.ok) {
      expect(resPassTamper.reason).toBe("hash_mismatch");
    }

    // 6. Alterar 1 bit en manifest.json dentro de ZIP re-empaquetado -> rechazado por invalid_signature
    const tamperedManifest = new Uint8Array(extracted.files.get("manifest.json")!);
    tamperedManifest[12] = (tamperedManifest[12] ?? 0) ^ 0x01;
    const repackagedManifestTamper = createPkzipStore([
      { name: "icon.png", data: extracted.files.get("icon.png")! },
      { name: "pass.json", data: extracted.files.get("pass.json")! },
      { name: "manifest.json", data: tamperedManifest },
      { name: "signature", data: extracted.files.get("signature")! },
    ]);
    const resManifestTamper = await verifySignedPkpass(repackagedManifestTamper, importedPublic);
    expect(resManifestTamper.ok).toBe(false);
    if (!resManifestTamper.ok) {
      expect(resManifestTamper.reason).toBe("invalid_signature");
    }

    // 7. Alterar 1 bit en signature -> rechazado por invalid_signature
    const tamperedSig = new Uint8Array(extracted.files.get("signature")!);
    tamperedSig[0] = (tamperedSig[0] ?? 0) ^ 0x80;
    const repackagedSigTamper = createPkzipStore([
      { name: "icon.png", data: extracted.files.get("icon.png")! },
      { name: "pass.json", data: extracted.files.get("pass.json")! },
      { name: "manifest.json", data: extracted.files.get("manifest.json")! },
      { name: "signature", data: tamperedSig },
    ]);
    const resSigTamper = await verifySignedPkpass(repackagedSigTamper, importedPublic);
    expect(resSigTamper.ok).toBe(false);
    if (!resSigTamper.ok) {
      expect(resSigTamper.reason).toBe("invalid_signature");
    }

    // 8. Archivo extra inyectado sin listar en manifest.json -> rechazado por unlisted_file
    const smuggledZip = createPkzipStore([
      { name: "icon.png", data: extracted.files.get("icon.png")! },
      { name: "pass.json", data: extracted.files.get("pass.json")! },
      { name: "evil.txt", data: new TextEncoder().encode("injected") },
      { name: "manifest.json", data: extracted.files.get("manifest.json")! },
      { name: "signature", data: extracted.files.get("signature")! },
    ]);
    const resSmuggled = await verifySignedPkpass(smuggledZip, importedPublic);
    expect(resSmuggled.ok).toBe(false);
    if (!resSmuggled.ok) {
      expect(resSmuggled.reason).toBe("unlisted_file");
    }

    // 8b. Regresión P1: smuggling con nombres de Object.prototype ("toString", "constructor", "__proto__", "valueOf") -> unlisted_file
    for (const protoName of ["toString", "constructor", "__proto__", "valueOf"] as const) {
      const protoSmuggledZip = createPkzipStore([
        { name: "icon.png", data: extracted.files.get("icon.png")! },
        { name: "pass.json", data: extracted.files.get("pass.json")! },
        { name: protoName, data: new TextEncoder().encode("unsigned-prototype-smuggle") },
        { name: "manifest.json", data: extracted.files.get("manifest.json")! },
        { name: "signature", data: extracted.files.get("signature")! },
      ]);
      const resProtoSmuggle = await verifySignedPkpass(protoSmuggledZip, importedPublic);
      expect(resProtoSmuggle.ok).toBe(false);
      if (!resProtoSmuggle.ok) {
        expect(resProtoSmuggle.reason).toBe("unlisted_file");
      }
    }

    // 9. Llave pública distinta -> rechazado por invalid_signature
    const otherPair = await generatePkpassSigningKeyPair();
    const resWrongKey = await verifySignedPkpass(bundle.pkpassBytes, otherPair.publicKey);
    expect(resWrongKey.ok).toBe(false);
    if (!resWrongKey.ok) {
      expect(resWrongKey.reason).toBe("invalid_signature");
    }
  });

  it("Google Wallet JWT schema validation passes for ES256/RS256 and rejects invalid fields or tampering", async () => {
    const { ticketId, eventId, qrPayload } = await createRealEd25519TicketQr();
    const esPair = await generateGoogleWalletKeyPair("ES256");
    const rsPair = await generateGoogleWalletKeyPair("RS256");
    const importedEsPriv = await importGoogleWalletPrivateKey(esPair.privateKeyPkcs8B64Url, "ES256");
    const importedEsPub = await importGoogleWalletPublicKey(esPair.publicKeySpkiB64Url, "ES256");
    const importedRsPriv = await importGoogleWalletPrivateKey(rsPair.privateKeyPkcs8B64Url, "RS256");
    const importedRsPub = await importGoogleWalletPublicKey(rsPair.publicKeySpkiB64Url, "RS256");

    const classSuffix = `evt_${eventId.replace(/-/g, "").slice(0, 16)}`;
    const objectSuffix = `tkt_${ticketId.replace(/-/g, "").slice(0, 20)}`;

    const ticketClass = buildGoogleWalletEventTicketClass({
      issuerId: GOOGLE_ISSUER_ID,
      classSuffix,
      eventTitle: "Festival Solaris 2027",
      venueName: "Vinícola El Marqués",
      venueAddress: "Carretera Estatal 200 Km 12, Querétaro",
      startsAtIso: "2027-04-19T00:00:00.000Z",
      endsAtIso: "2027-04-19T07:00:00.000Z",
    });
    expect(ticketClass.issuerName).toBe(GOOGLE_WALLET_ISSUER_NAME);
    expect(ticketClass.hexBackgroundColor).toBe(GOOGLE_WALLET_HEX_BACKGROUND);

    const ticketObject = buildGoogleWalletEventTicketObject({
      issuerId: GOOGLE_ISSUER_ID,
      classSuffix,
      objectSuffix,
      state: "ACTIVE",
      qrPayload,
      ticketHolderName: "Sofía Hernández",
      ticketNumber: "TKT-20270001",
      tierName: "Preferente",
      orderCode: "EV-771122",
      section: "A",
      row: "3",
      seat: "12",
      gate: "Puerta Norte",
    });

    const schemaOk = validateGoogleWalletObjectSchema(ticketObject);
    expect(schemaOk.valid).toBe(true);
    expect(ticketObject.id).toBe(`${GOOGLE_ISSUER_ID}.${objectSuffix}`);
    expect(ticketObject.classId).toBe(`${GOOGLE_ISSUER_ID}.${classSuffix}`);
    expect(ticketObject.hexBackgroundColor).toBe("#070708");
    expect(ticketObject.barcode).toEqual({
      type: "QR_CODE",
      value: qrPayload,
      alternateText: "TKT-20270001",
    });

    // Firmar y verificar ES256
    const esSigned = await createGoogleWalletSaveJwt({
      issuerEmail: GOOGLE_SERVICE_EMAIL,
      origins: ["https://eventos.now"],
      eventTicketClass: ticketClass,
      eventTicketObject: ticketObject,
      privateKey: importedEsPriv,
      nowMs: Date.parse("2026-12-10T15:00:00.000Z"),
    });
    expect(esSigned.saveUrl.startsWith(GOOGLE_WALLET_SAVE_URL_PREFIX)).toBe(true);
    expect(esSigned.algorithm).toBe("ES256");

    const esVerified = await verifyGoogleWalletJwt(esSigned.saveUrl, importedEsPub, {
      expectedIssuer: GOOGLE_SERVICE_EMAIL,
      requiredOrigin: "https://eventos.now",
      maxAgeSeconds: 300,
      nowMs: Date.parse("2026-12-10T15:02:00.000Z"),
    });
    expect(esVerified.ok).toBe(true);
    if (esVerified.ok) {
      expect(esVerified.claims.typ).toBe("savetowallet");
      expect(esVerified.claims.aud).toBe("google");
      expect(esVerified.claims.payload.eventTicketObjects[0]?.barcode.value).toBe(qrPayload);
    }

    // Firmar y verificar RS256
    const rsSigned = await createGoogleWalletSaveJwt({
      issuerEmail: GOOGLE_SERVICE_EMAIL,
      origins: ["https://eventos.now"],
      eventTicketClass: ticketClass,
      eventTicketObject: ticketObject,
      privateKey: importedRsPriv,
      keyId: "gw-key-2026",
    });
    expect(rsSigned.algorithm).toBe("RS256");
    const rsVerified = await verifyGoogleWalletJwt(rsSigned.jwt, importedRsPub, {
      expectedIssuer: GOOGLE_SERVICE_EMAIL,
      requiredOrigin: "https://eventos.now",
    });
    expect(rsVerified.ok).toBe(true);

    // Anti algorithm-confusion: llave RS256 rechaza JWT ES256
    const algConfusion = await verifyGoogleWalletJwt(esSigned.jwt, importedRsPub);
    expect(algConfusion.ok).toBe(false);
    if (!algConfusion.ok) {
      expect(algConfusion.reason).toBe("algorithm_mismatch");
    }

    // Payload alterado en JWT -> firma rechazada
    const jwtParts = esSigned.jwt.split(".");
    const tamperedJwt = `${jwtParts[0]}.${jwtParts[1]?.slice(0, -2)}AA.${jwtParts[2]}`;
    const tamperedCheck = await verifyGoogleWalletJwt(tamperedJwt, importedEsPub);
    expect(tamperedCheck.ok).toBe(false);

    // Rechazo de campos faltantes o inválidos en EventTicketObject
    const invalidObj = validateGoogleWalletObjectSchema({
      id: "not-numeric.obj1",
      classId: "9999999999999999999.cls1",
      state: "DELETED",
      barcode: { type: "PDF_417", value: "" },
      ticketHolderName: "",
      ticketNumber: "",
      hexBackgroundColor: "black",
      seatInfo: { seat: "invalid-not-localized" },
    });
    expect(invalidObj.valid).toBe(false);
    if (!invalidObj.valid) {
      expect(invalidObj.errors.length).toBeGreaterThanOrEqual(6);
    }

    // Rechazo de issuerId desalineado entre id y classId
    const crossIssuer = validateGoogleWalletObjectSchema({
      ...ticketObject,
      classId: `9999999999999999999.${classSuffix}`,
    });
    expect(crossIssuer.valid).toBe(false);
  });

  it("revoked ticket push update test emits voided .pkpass, INACTIVE Google object, and verified APNs ES256 push without logging secrets", async () => {
    const { ticketId, eventId, qrPayload } = await createRealEd25519TicketQr();
    const applePair = await generatePkpassSigningKeyPair();
    const apnsPair = await generatePkpassSigningKeyPair();
    const googlePair = await generateGoogleWalletKeyPair("ES256");

    const deviceToken1 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const deviceToken2 = "ff00ee11dd22cc33bb44aa5599668877ff00ee11dd22cc33bb44aa5599668877";
    const authToken = generatePassAuthenticationToken();

    const capturedRequests: {
      readonly url: string;
      readonly method: string;
      readonly headers: Record<string, string>;
      readonly body: string;
    }[] = [];

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
      const result = await notifyWalletTicketRevoked({
        ticketId,
        reason: "refund",
        applePassInput: {
          serialNumber: ticketId,
          passTypeIdentifier: DEFAULT_APPLE_PASS_TYPE_ID,
          teamIdentifier: TEAM_ID,
          eventTitle: "Solaris Sessions",
          venueName: "Vinícola El Marqués",
          eventDateLabel: "SÁB 18 ABR · 18:00",
          holderName: "Camila Mendoza",
          tierName: "General",
          orderCode: "EV-REV001",
          qrPayload,
          authenticationToken: authToken,
        },
        appleSigningPrivateKey: applePair.privateKey,
        googleIssuerId: GOOGLE_ISSUER_ID,
        googleClassSuffix: `evt_${eventId.replace(/-/g, "").slice(0, 12)}`,
        googleObjectSuffix: `tkt_${ticketId.replace(/-/g, "").slice(0, 12)}`,
        googleIssuerEmail: GOOGLE_SERVICE_EMAIL,
        googleSigningPrivateKey: googlePair.privateKey,
        googleEventClassInput: {
          eventTitle: "Solaris Sessions",
          venueName: "Vinícola El Marqués",
          venueAddress: "Querétaro, MX",
          startsAtIso: "2027-04-19T00:00:00.000Z",
        },
        devicePushTokens: [deviceToken1, deviceToken2],
        apnsCredentials: {
          keyId: APNS_KEY_ID,
          teamId: TEAM_ID,
          passTypeIdentifier: DEFAULT_APPLE_PASS_TYPE_ID,
          privateKey: apnsPair.privateKey,
        },
        now: () => nowMs,
        timeoutMs: DEFAULT_APNS_TIMEOUT_MS,
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          const hdrs: Record<string, string> = {};
          const rawHeaders = new Headers(init?.headers);
          rawHeaders.forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
          capturedRequests.push({
            url,
            method: init?.method ?? "GET",
            headers: hdrs,
            body: typeof init?.body === "string" ? init.body : "",
          });
          return new Response(null, {
            status: 200,
            headers: { "apns-id": generateUuidV7() },
          });
        },
      });

      // 1. Apple Wallet .pkpass revocado con `voided: true` y firma válida
      const verifiedPass = await verifySignedPkpass(
        result.applePkpass.pkpassBytes,
        applePair.publicKey,
      );
      expect(verifiedPass.ok).toBe(true);
      if (verifiedPass.ok) {
        expect(verifiedPass.voided).toBe(true);
        expect(verifiedPass.passJson.voided).toBe(true);
      }

      // 2. Google Wallet EventTicketObject en estado `INACTIVE` + JWT válido
      expect(result.googleObject.state).toBe("INACTIVE");
      const verifiedGoogle = await verifyGoogleWalletJwt(
        result.googleSaveLink.saveUrl,
        googlePair.publicKey,
        { expectedIssuer: GOOGLE_SERVICE_EMAIL, nowMs },
      );
      expect(verifiedGoogle.ok).toBe(true);
      if (verifiedGoogle.ok) {
        expect(verifiedGoogle.claims.payload.eventTicketObjects[0]?.state).toBe("INACTIVE");
      }

      // 3. APNs push `{}` con JWT ES256 verificado para cada dispositivo registrado
      expect(result.apnsSummary.ok).toBe(true);
      expect(result.apnsSummary.sentCount).toBe(2);
      expect(capturedRequests).toHaveLength(2);
      expect(capturedRequests[0]?.url).toBe(`${APNS_PRODUCTION_ORIGIN}/3/device/${deviceToken1}`);
      expect(capturedRequests[1]?.url).toBe(`${APNS_PRODUCTION_ORIGIN}/3/device/${deviceToken2}`);

      for (const req of capturedRequests) {
        expect(req.method).toBe("POST");
        expect(req.body).toBe("{}");
        expect(req.headers["apns-push-type"]).toBe("background");
        expect(req.headers["apns-topic"]).toBe(DEFAULT_APPLE_PASS_TYPE_ID);
        expect(req.headers["apns-priority"]).toBe("5");
        const authHeader = req.headers["authorization"] ?? "";
        expect(authHeader.startsWith("bearer ")).toBe(true);
        const jwt = authHeader.slice("bearer ".length);
        const jwtCheck = await verifyApnsProviderJwt(jwt, apnsPair.publicKey, {
          expectedKeyId: APNS_KEY_ID,
          expectedTeamId: TEAM_ID,
          nowMs,
        });
        expect(jwtCheck.ok).toBe(true);
      }

      // 4. Auditoría anti-fuga de secretos/tokens en logs
      const allLogs = [
        ...infoSpy.mock.calls.flatMap((args) => args.map(String)),
        ...warnSpy.mock.calls.flatMap((args) => args.map(String)),
      ].join("\n");
      expect(allLogs).not.toContain(deviceToken1);
      expect(allLogs).not.toContain(deviceToken2);
      expect(allLogs).not.toContain(authToken);
      expect(allLogs).not.toContain("bearer ");
      expect(allLogs).not.toContain(apnsPair.privateKeyPkcs8B64Url);
      expect(allLogs).not.toContain("Camila Mendoza");
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("enforces fail-closed APNs in production, retries transient 503, and flags 410 devices for pruning", async () => {
    const apnsPair = await generatePkpassSigningKeyPair();
    const deviceToken = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
    const deadToken = "deadbeef00112233445566778899aabbdeadbeef00112233445566778899aabb";

    // Fail-closed en producción sin credenciales
    const prodFailClosed = await sendApnsPassUpdates({
      serialNumber: generateUuidV7(),
      devicePushTokens: [deviceToken],
      env: { ENVIRONMENT: "production" },
    });
    expect(prodFailClosed.ok).toBe(false);
    expect(prodFailClosed.failClosed).toBe(true);
    expect(prodFailClosed.status).toBe("fail_closed_unconfigured");

    // Degradación controlada en development sin credenciales
    const devSkip = await sendApnsPassUpdates({
      serialNumber: generateUuidV7(),
      devicePushTokens: [deviceToken],
      env: { ENVIRONMENT: "development" },
    });
    expect(devSkip.ok).toBe(true);
    expect(devSkip.failClosed).toBe(false);
    expect(devSkip.status).toBe("skipped_unconfigured");

    // Retry en 503 -> 200 y prune en 410 Unregistered (en sandbox)
    let firstTokenAttempts = 0;
    const batch = await sendApnsPassUpdates({
      serialNumber: generateUuidV7(),
      devicePushTokens: [deviceToken, deadToken],
      credentials: {
        keyId: APNS_KEY_ID,
        teamId: TEAM_ID,
        passTypeIdentifier: DEFAULT_APPLE_PASS_TYPE_ID,
        privateKey: apnsPair.privateKey,
        useSandbox: true,
      },
      retryDelayMs: 0,
      maxRetries: 2,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        expect(url.startsWith(`${APNS_SANDBOX_ORIGIN}/3/device/`)).toBe(true);
        if (url.endsWith(deviceToken)) {
          firstTokenAttempts += 1;
          if (firstTokenAttempts === 1) {
            return new Response(JSON.stringify({ reason: "ServiceUnavailable" }), { status: 503 });
          }
          return new Response(null, { status: 200, headers: { "apns-id": generateUuidV7() } });
        }
        return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
      },
    });

    expect(batch.status).toBe("partial");
    expect(batch.sentCount).toBe(1);
    expect(batch.failedCount).toBe(1);
    expect(batch.pruneIndices).toEqual([1]);
    expect(batch.results[0]?.attempts).toBe(2);
    expect(batch.results[1]?.shouldPruneDevice).toBe(true);

    // Direct helper smoke check: createApnsProviderJwt rejects tampered sig
    const jwt = await createApnsProviderJwt({
      keyId: APNS_KEY_ID,
      teamId: TEAM_ID,
      privateKey: apnsPair.privateKey,
    });
    const otherPair = await generatePkpassSigningKeyPair();
    const invalid = await verifyApnsProviderJwt(jwt, otherPair.publicKey);
    expect(invalid.ok).toBe(false);
  });
});
