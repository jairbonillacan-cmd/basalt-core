import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attemptImmediateQuickSignIn,
  getPasskeyClientCapabilities,
  listenForWebOtp,
  parsePasskeyRequestOptions,
  runConditionalPasskeyAutofill,
  runExplicitModalPasskeySignIn,
  sanitizeClientRedirectPath,
  serializePasskeyAssertion,
  signalUnknownPasskeyIfSupported,
  type PasskeyClientCapabilities,
  type SerializedPasskeyAssertion,
  type ServerPasskeyRequestOptionsJson,
} from "./webauthn-client";

class FakePublicKeyCredential implements PublicKeyCredential {
  readonly id: string;
  readonly rawId: ArrayBuffer;
  readonly type = "public-key";
  readonly authenticatorAttachment: string | null = "platform";
  readonly response: AuthenticatorAssertionResponse;
  private readonly jsonPayload: SerializedPasskeyAssertion;

  constructor(payload: SerializedPasskeyAssertion) {
    this.id = payload.id;
    this.rawId = new Uint8Array([1, 2, 3, 4]).buffer;
    this.response = {} as AuthenticatorAssertionResponse;
    this.jsonPayload = payload;
  }

  getClientExtensionResults(): AuthenticationExtensionsClientOutputs {
    return {};
  }

  toJSON(): SerializedPasskeyAssertion {
    return this.jsonPayload;
  }

  static getClientCapabilities: () => Promise<Record<string, boolean>> = async () => ({
    conditionalGet: true,
    immediateGet: true,
  });

  static signalUnknownCredential: (input: {
    readonly rpId: string;
    readonly credentialId: string;
  }) => Promise<void> = async () => {};
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("apps/web-storefront - F1-003 WebAuthn (Immediate UI, Conditional UI, Signal API) & WebOTP client", () => {
  it("sanitizes redirect paths strictly against open redirects", () => {
    expect(sanitizeClientRedirectPath("/tickets?scope=upcoming")).toBe("/tickets?scope=upcoming");
    expect(sanitizeClientRedirectPath("https://evil.example/steal")).toBe("/tickets");
    expect(sanitizeClientRedirectPath("//evil.example/steal")).toBe("/tickets");
    expect(sanitizeClientRedirectPath("/\\evil")).toBe("/tickets");
    expect(sanitizeClientRedirectPath(null)).toBe("/tickets");
  });

  it("detects passkey capabilities, parses options fallback, serializes assertion, and calls Signal API with serverRpId", async () => {
    const signalSpy = vi.fn(async () => {});
    FakePublicKeyCredential.getClientCapabilities = async () => ({
      conditionalGet: true,
      immediateGet: true,
    });
    FakePublicKeyCredential.signalUnknownCredential = signalSpy;

    vi.stubGlobal("window", { PublicKeyCredential: FakePublicKeyCredential });
    vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
    vi.stubGlobal("navigator", { credentials: { get: vi.fn() } });

    const caps: PasskeyClientCapabilities = await getPasskeyClientCapabilities();
    expect(caps).toEqual({ supported: true, conditionalGet: true, immediateGet: true });

    const serverJson: ServerPasskeyRequestOptionsJson = {
      challenge: "AQIDBA",
      rpId: "eventos.now",
      timeout: 60_000,
      userVerification: "preferred",
      allowCredentials: [{ id: "BQYHCA", type: "public-key", transports: ["internal"] }],
    };
    const parsed = parsePasskeyRequestOptions(serverJson);
    expect(parsed.rpId).toBe("eventos.now");
    expect(parsed.timeout).toBe(60_000);
    expect(parsed.allowCredentials).toHaveLength(1);

    const assertionPayload: SerializedPasskeyAssertion = {
      id: "cred-b64url-001",
      rawId: "cred-b64url-001",
      type: "public-key",
      response: {
        clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
        authenticatorData: "AQIDBA",
        signature: "BQYHCA",
        userHandle: null,
      },
    };
    const fakeCred = new FakePublicKeyCredential(assertionPayload);
    const serialized = serializePasskeyAssertion(fakeCred);
    expect(serialized).toEqual(assertionPayload);

    await signalUnknownPasskeyIfSupported("eventos.now", "cred-b64url-001");
    expect(signalSpy).toHaveBeenCalledWith({
      rpId: "eventos.now",
      credentialId: "cred-b64url-001",
    });
  });

  it("executes contextual Immediate UI (`uiMode: 'immediate'`) without signal/allowCredentials and invokes Signal API on HTTP 404", async () => {
    const signalSpy = vi.fn(async () => {});
    FakePublicKeyCredential.getClientCapabilities = async () => ({
      conditionalGet: true,
      immediateGet: true,
    });
    FakePublicKeyCredential.signalUnknownCredential = signalSpy;

    const assertionPayload: SerializedPasskeyAssertion = {
      id: "stale-cred-id-404",
      rawId: "stale-cred-id-404",
      type: "public-key",
      response: {
        clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
        authenticatorData: "AQIDBA",
        signature: "BQYHCA",
        userHandle: null,
      },
    };
    const getSpy = vi.fn(async (_opts: Record<string, unknown>) => new FakePublicKeyCredential(assertionPayload));
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith("/passkey/login/options")) {
        return new Response(
          JSON.stringify({
            challenge: "AQIDBA",
            rpId: "eventos.now",
            timeout: 60_000,
            userVerification: "preferred",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "PASSKEY_CREDENTIAL_NOT_FOUND" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    });

    vi.stubGlobal("window", { PublicKeyCredential: FakePublicKeyCredential });
    vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
    vi.stubGlobal("navigator", { credentials: { get: getSpy } });
    vi.stubGlobal("fetch", fetchSpy);

    const res = await attemptImmediateQuickSignIn({ apiBaseUrl: "/api/v1/auth" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("unknown_credential");

    // Verificar contrato `quick-sign-ins`: uiMode='immediate', SIN signal y SIN allowCredentials
    expect(getSpy).toHaveBeenCalledTimes(1);
    const getArg = getSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(getArg.uiMode).toBe("immediate");
    expect("signal" in getArg).toBe(false);
    const pkArg = getArg.publicKey as Record<string, unknown>;
    expect("allowCredentials" in pkArg).toBe(false);

    // HTTP 404 dispara Signal API con el rpId provisto por el servidor
    expect(signalSpy).toHaveBeenCalledWith({
      rpId: "eventos.now",
      credentialId: "stale-cred-id-404",
    });

    // Si `immediateGet` es false, nunca llama a navigator.credentials.get (evita abrir diálogo QR bloqueante)
    FakePublicKeyCredential.getClientCapabilities = async () => ({
      conditionalGet: false,
      immediateGet: false,
    });
    getSpy.mockClear();
    const unsupported = await attemptImmediateQuickSignIn({ apiBaseUrl: "/api/v1/auth" });
    expect(unsupported).toEqual({ ok: false, reason: "unsupported" });
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("handles Conditional UI, explicit modal Passkey aborting Conditional first, and WebOTP extraction", async () => {
    FakePublicKeyCredential.getClientCapabilities = async () => ({
      conditionalGet: true,
      immediateGet: false,
    });

    const okAssertion: SerializedPasskeyAssertion = {
      id: "valid-cred-01",
      rawId: "valid-cred-01",
      type: "public-key",
      response: {
        clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
        authenticatorData: "AQIDBA",
        signature: "BQYHCA",
        userHandle: null,
      },
    };
    const getSpy = vi.fn(async (opts: Record<string, unknown>) => {
      if ("otp" in opts) return { code: "482910" };
      return new FakePublicKeyCredential(okAssertion);
    });
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith("/passkey/login/options")) {
        return new Response(
          JSON.stringify({
            challenge: "AQIDBA",
            rpId: "eventos.now",
            timeout: 60_000,
            userVerification: "preferred",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          authenticated: true,
          user: {
            id: "019b04a2-8c1e-7a21-b410-9f4a20260999",
            fullName: "Sofía",
            email: "sofia@eventos.mx",
            emailVerified: true,
            avatarUrl: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    vi.stubGlobal("window", {
      PublicKeyCredential: FakePublicKeyCredential,
      OTPCredential: function OTPCredential() {},
    });
    vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
    vi.stubGlobal("navigator", { credentials: { get: getSpy } });
    vi.stubGlobal("fetch", fetchSpy);

    const condAc = new AbortController();
    const condRes = await runConditionalPasskeyAutofill({
      apiBaseUrl: "/api/v1/auth",
      signal: condAc.signal,
    });
    expect(condRes.ok).toBe(true);

    const abortSpy = vi.fn();
    const modalRes = await runExplicitModalPasskeySignIn({
      apiBaseUrl: "/api/v1/auth",
      abortConditional: abortSpy,
    });
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(modalRes.ok).toBe(true);

    const receivedCodes: string[] = [];
    const otpAc = new AbortController();
    await listenForWebOtp({
      signal: otpAc.signal,
      onCode: (code) => receivedCodes.push(code),
    });
    expect(receivedCodes).toEqual(["482910"]);
  });
});
