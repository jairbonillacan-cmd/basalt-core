import { createExecutionContext, env } from "cloudflare:test";
import { MoneyDomainError, generateUuidV7, type Cents } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import WorkflowsWorkerEntrypoint from "../index";
import {
  ExportContainerDO,
  ExportContainerEngine,
  ExportContainerError,
  MAX_EXPORT_URL_TTL_MS,
} from "../../containers/export/export-container.do";
import {
  ORDERS_EXPORT_CSV_HEADERS,
  computeStreamSha256Hex,
  createOrdersExportCsvStream,
  formatCentsAsDecimal,
  formatCsvField,
  neutralizeCsvFormulaCell,
  type ExportOrderCsvRow,
} from "../../containers/export/export-csv";

function* generateMassiveOrderRows(
  totalRows: number,
  eventId: string,
): Generator<ExportOrderCsvRow> {
  const injectionSamples: readonly string[] = [
    "=CMD|'/C calc'!A0",
    "+1+1",
    "-1+1",
    "@SUM(A1:A10)",
    "\n=1+1",
    "\uFEFF=1+1",
    "\u00A0=HYPERLINK(\"https://evil.example\")",
    "\t=2+2",
    "   +2+3",
    "Camila, \"VIP\" Mendoza",
  ];

  for (let i = 0; i < totalRows; i += 1) {
    const isAttackRow = i < injectionSamples.length;
    const buyerName = isAttackRow ? injectionSamples[i]! : `Asistente ${i + 1}`;
    yield {
      orderId: `019b04a2-8c1e-7a21-b410-${String(i + 1).padStart(12, "0")}`,
      orderCode: `EV-2026-${String(10_000 + i)}`,
      eventId,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      buyerName,
      buyerEmailMasked: `u${i % 10}***@correo.mx`,
      status: i % 50 === 0 ? "refunded" : "paid",
      paymentMethod: i % 2 === 0 ? "spei" : "card",
      ticketsCount: (i % 4) + 1,
      grossCents: 95_000 + (i % 7) * 50,
      organizerNetCents: 90_000 + (i % 7) * 50,
      platformFeeCents: 5_000,
      rpCode: i % 3 === 0 ? "valeria-qro" : null,
      createdAtIso: "2026-12-10T18:00:00.000Z",
    };
  }
}

describe("@rf05-refund — ExportContainerDO & Streaming RFC-4180 CSV (>10,000 rows, anti CSV-Injection, SHA-256 & tenant isolation)", () => {
  it("@rf05-refund neutralizes all CSV-Injection vectors (=CMD, +1, -1, @SUM, \\n=1+1, \\uFEFF=1+1, \\u00A0, \\t, spaces) and formats Cents with zero float drift", () => {
    const vectors: readonly string[] = [
      "=CMD|'/C calc'!A0",
      "+1",
      "-1",
      "@SUM(1+1)",
      "\n=1+1",
      "\r=1+1",
      "\t=1+1",
      "\uFEFF=1+1",
      "\u00A0=1+1",
      "   =1+1",
      " \t\uFEFF\u00A0+cmd",
      " \r\n@SUM(A1)",
    ];

    for (const vector of vectors) {
      const neutralized = neutralizeCsvFormulaCell(vector);
      expect(neutralized.startsWith("'")).toBe(true);
    }

    // Valores normales permanecen intactos y RFC-4180 escapa comas y comillas dobles
    expect(neutralizeCsvFormulaCell("Camila Mendoza")).toBe("Camila Mendoza");
    expect(formatCsvField('Camila, "VIP" Mendoza')).toBe('"Camila, ""VIP"" Mendoza"');

    // Aritmética pura BigInt sin deriva IEEE-754
    expect(formatCentsAsDecimal(0)).toBe("0.00");
    expect(formatCentsAsDecimal(5)).toBe("0.05");
    expect(formatCentsAsDecimal(10_440)).toBe("104.40");
    expect(formatCentsAsDecimal(999_999_999_999)).toBe("9999999999.99");
  });

  it("@rf05-refund generates 12,000 real CSV rows via ExportContainerDO with valid SHA-256, RFC-4180 headers, <=15m signed URL & neutralized cells", async () => {
    const orgId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const eventId = generateUuidV7();
    let nowMs = Date.parse("2026-12-10T20:00:00.000Z");

    const engine = new ExportContainerEngine({
      signingSecretOverride: "test-export-hmac-signing-secret-32chars",
      now: () => nowMs,
    });

    const job = await engine.runExportJob({
      orgId,
      actorUserId,
      eventId,
      kind: "orders_csv",
      rows: generateMassiveOrderRows(12_000, eventId),
      // Intentar pedir 60 min -> debe clampearse estrictamente a <= 15 min
      ttlMs: 60 * 60 * 1_000,
    });

    expect(job.status).toBe("completed");
    expect(job.engine).toBe("export_container_do");
    expect(job.rowCount).toBe(12_000);
    expect(job.byteLength).toBeGreaterThan(1_000_000);
    expect(job.sha256Hex).toMatch(/^[0-9a-f]{64}$/);

    // Expiración estrictamente <= 15 minutos
    const expiresDeltaMs = Date.parse(job.expiresAtIso) - nowMs;
    expect(expiresDeltaMs).toBeGreaterThan(0);
    expect(expiresDeltaMs).toBeLessThanOrEqual(MAX_EXPORT_URL_TTL_MS);

    // Descargar vía HTTP autenticado con X-Org-Id y verificar SHA-256 real del stream
    const downloadRes = await engine.handleFetch(
      new Request(job.downloadUrl, {
        method: "GET",
        headers: { "X-Org-Id": orgId },
      }),
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("Content-Type")).toContain("text/csv");
    expect(downloadRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(downloadRes.headers.get("X-Export-Sha256")).toBe(job.sha256Hex);
    expect(downloadRes.body).not.toBeNull();

    const [streamForHash, streamForText] = downloadRes.body!.tee();
    const [actualSha256, csvText] = await Promise.all([
      computeStreamSha256Hex(streamForHash),
      new Response(streamForText).text(),
    ]);

    expect(actualSha256).toBe(job.sha256Hex);
    expect(new TextEncoder().encode(csvText).byteLength).toBe(job.byteLength);

    // Verificar encabezado RFC-4180 y neutralización de inyecciones en las primeras filas
    const firstBreak = csvText.indexOf("\r\n");
    expect(firstBreak).toBeGreaterThan(0);
    expect(csvText.slice(0, firstBreak)).toBe(ORDERS_EXPORT_CSV_HEADERS.join(","));

    const headChunk = csvText.slice(0, 4_000);
    expect(headChunk).toContain("'=CMD|'/C calc'!A0");
    expect(headChunk).toContain("'+1+1");
    expect(headChunk).toContain("'-1+1");
    expect(headChunk).toContain("'@SUM(A1:A10)");
    expect(headChunk).toContain("\"'\\n".replace("\\n", "\n") + "=1+1\"");
    expect(headChunk).toContain("'\uFEFF=1+1");
    expect(headChunk).toContain('"Camila, ""VIP"" Mendoza"');

    // URL firmada expira tras >15 minutos (HTTP 410)
    nowMs += MAX_EXPORT_URL_TTL_MS + 1_000;
    const expiredRes = await engine.handleFetch(
      new Request(job.downloadUrl, {
        method: "GET",
        headers: { "X-Org-Id": orgId },
      }),
    );
    expect(expiredRes.status).toBe(410);
    expect(typeof ExportContainerDO).toBe("function");
  });

  it("@rf05-refund enforces strict cross-org tenant isolation (403 TENANT_FORBIDDEN) and rejects tampered download signatures", async () => {
    const orgA = generateUuidV7();
    const orgB = generateUuidV7();
    const actorUserId = generateUuidV7();
    const eventId = generateUuidV7();

    const engine = new ExportContainerEngine({
      signingSecretOverride: "test-export-hmac-tenant-secret-32chars",
    });

    const job = await engine.runExportJob({
      orgId: orgA,
      actorUserId,
      eventId,
      rows: generateMassiveOrderRows(5, eventId),
    });

    // Consulta directa cross-tenant rechazada con 403 TENANT_FORBIDDEN
    expect(() => engine.getExportJob(orgB, job.jobId)).toThrowError(ExportContainerError);
    try {
      engine.getExportJob(orgB, job.jobId);
    } catch (err) {
      expect(err).toBeInstanceOf(ExportContainerError);
      expect((err as ExportContainerError).status).toBe(403);
      expect((err as ExportContainerError).code).toBe("TENANT_FORBIDDEN");
    }

    // Consulta HTTP status cross-tenant -> 403
    const crossStatusRes = await engine.handleFetch(
      new Request(`https://exports.eventos.now/internal/exports/${job.jobId}`, {
        method: "GET",
        headers: { "X-Org-Id": orgB },
      }),
    );
    expect(crossStatusRes.status).toBe(403);

    // Descarga HTTP cross-tenant incluso con URL firmada válida -> 403
    const crossDownloadRes = await engine.handleFetch(
      new Request(job.downloadUrl, {
        method: "GET",
        headers: { "X-Org-Id": orgB },
      }),
    );
    expect(crossDownloadRes.status).toBe(403);

    // Firma manipulada -> 403 EXPORT_SIGNATURE_INVALID
    const tamperedUrl = new URL(job.downloadUrl);
    tamperedUrl.searchParams.set("sig", "tampered_signature_value");
    const tamperedRes = await engine.handleFetch(
      new Request(tamperedUrl.toString(), {
        method: "GET",
        headers: { "X-Org-Id": orgA },
      }),
    );
    expect(tamperedRes.status).toBe(403);

    // Verificar también streaming directo con createOrdersExportCsvStream
    const stream = createOrdersExportCsvStream(generateMassiveOrderRows(120, eventId), {
      chunkSizeRows: 40,
    });
    const streamDigest = await computeStreamSha256Hex(stream);
    expect(streamDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("@rf05-refund fails closed when ENVIRONMENT is omitted/preview or EXPORT_SIGNING_SECRET < 32B, handles malformed percent-encoding as 400, and rejects X-Org-Id vs body.orgId mismatch as 403", async () => {
    const orgA = generateUuidV7();
    const orgB = generateUuidV7();
    const actorUserId = generateUuidV7();
    const eventId = generateUuidV7();
    const sampleRows = [...generateMassiveOrderRows(2, eventId)];

    // 1. Fail-closed: ENVIRONMENT omitido sin secreto -> 500 EXPORT_SECRET_MISSING
    const engineNoEnv = new ExportContainerEngine({ env: {} });
    await expect(
      engineNoEnv.runExportJob({ orgId: orgA, actorUserId, eventId, rows: sampleRows }),
    ).rejects.toMatchObject({ code: "EXPORT_SECRET_MISSING", status: 500 });

    // 2. Fail-closed: ENVIRONMENT="preview" sin secreto -> 500 EXPORT_SECRET_MISSING
    const enginePreview = new ExportContainerEngine({ env: { ENVIRONMENT: "preview" } });
    await expect(
      enginePreview.runExportJob({ orgId: orgA, actorUserId, eventId, rows: sampleRows }),
    ).rejects.toMatchObject({ code: "EXPORT_SECRET_MISSING", status: 500 });

    // 3. Fail-closed: EXPORT_SIGNING_SECRET < 32 bytes -> 500 EXPORT_SECRET_MISSING
    const engineShortSecret = new ExportContainerEngine({
      env: { ENVIRONMENT: "production", EXPORT_SIGNING_SECRET: "short-16-byte-key" },
    });
    await expect(
      engineShortSecret.runExportJob({ orgId: orgA, actorUserId, eventId, rows: sampleRows }),
    ).rejects.toMatchObject({ code: "EXPORT_SECRET_MISSING", status: 500 });

    // 4. Malformed percent-encoding en URL -> 400 VALIDATION_ERROR (jamás URIError 500)
    const engineOk = new ExportContainerEngine({
      signingSecretOverride: "test-export-hmac-valid-secret-32-bytes-min",
    });
    const badStatusRes = await engineOk.handleFetch(
      new Request("https://exports.eventos.now/internal/exports/%E0%A4%A", {
        method: "GET",
        headers: { "X-Org-Id": orgA },
      }),
    );
    expect(badStatusRes.status).toBe(400);

    const badDownloadRes = await engineOk.handleFetch(
      new Request("https://exports.eventos.now/internal/exports/%E0%A4%A/download?exp=1&sig=x", {
        method: "GET",
        headers: { "X-Org-Id": orgA },
      }),
    );
    expect(badDownloadRes.status).toBe(400);

    // 5. Mismatch entre X-Org-Id y body.orgId en POST /internal/exports -> 403 TENANT_FORBIDDEN
    const mismatchRes = await engineOk.handleFetch(
      new Request("https://exports.eventos.now/internal/exports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Org-Id": orgA,
          "X-Actor-User-Id": actorUserId,
        },
        body: JSON.stringify({
          orgId: orgB,
          actorUserId,
          eventId,
          rows: sampleRows,
        }),
      }),
    );
    expect(mismatchRes.status).toBe(403);
    const mismatchBody = (await mismatchRes.json()) as { error: { code: string } };
    expect(mismatchBody.error.code).toBe("TENANT_FORBIDDEN");
  });

  it("rejects negative BigInt cents, closes iterator on stream cancel, and rejects invalid kind/eventId on POST /internal/exports", async () => {
    expect(() => formatCentsAsDecimal((-500n) as Cents)).toThrow(MoneyDomainError);

    let iteratorClosed = false;
    const asyncSource: AsyncIterable<ExportOrderCsvRow> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next() {
            count += 1;
            return {
              done: false,
              value: {
                orderId: generateUuidV7(),
                orderCode: `EV-${count}`,
                eventId: generateUuidV7(),
                eventTitle: "Stream Cancel Test",
                buyerName: "Ana",
                buyerEmailMasked: "a***@eventos.now",
                status: "paid",
                paymentMethod: "spei",
                ticketsCount: 1,
                grossCents: 10_000,
                organizerNetCents: 9_000,
                platformFeeCents: 1_000,
                rpCode: null,
                createdAtIso: "2026-12-10T00:00:00.000Z",
              },
            };
          },
          async return() {
            iteratorClosed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };

    const stream = createOrdersExportCsvStream(asyncSource, { chunkSizeRows: 1 });
    const reader = stream.getReader();
    await reader.read(); // Header
    await reader.cancel("client_aborted");
    expect(iteratorClosed).toBe(true);

    const engine = new ExportContainerEngine({
      env: { ENVIRONMENT: "test" },
      signingSecretOverride: "unit_test_secret_32_bytes_minimum_key!!",
    });
    const orgId = generateUuidV7();
    const actorUserId = generateUuidV7();

    const badKindRes = await engine.handleFetch(
      new Request("https://exports.eventos.now/internal/exports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Org-Id": orgId,
          "X-Actor-User-Id": actorUserId,
        },
        body: JSON.stringify({ kind: "invalid_export_kind", rows: [] }),
      }),
    );
    expect(badKindRes.status).toBe(400);

    const badEventIdRes = await engine.handleFetch(
      new Request("https://exports.eventos.now/internal/exports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Org-Id": orgId,
          "X-Actor-User-Id": actorUserId,
        },
        body: JSON.stringify({ eventId: 12345, rows: [] }),
      }),
    );
    expect(badEventIdRes.status).toBe(400);
  });

  it("@rf05-refund AUD2-10: returns 413 EXPORT_PAYLOAD_TOO_LARGE on oversized exports/rows/JSON body WITHOUT evicting existing cached tenant jobs", async () => {
    const orgTenantA = generateUuidV7();
    const orgTenantB = generateUuidV7();
    const actorA = generateUuidV7();
    const actorB = generateUuidV7();
    const eventId = generateUuidV7();

    const engine = new ExportContainerEngine({
      signingSecretOverride: "aud2-10-export-bounded-secret-32-bytes-ok",
      maxExportRows: 10,
      maxTotalCacheBytes: 2_048,
      maxRequestBodyBytes: 4_096,
    });

    // 1. Tenant A crea una exportación válida que entra en caché
    const tenantAJob = await engine.runExportJob({
      orgId: orgTenantA,
      actorUserId: actorA,
      eventId,
      rows: generateMassiveOrderRows(2, eventId),
    });
    expect(tenantAJob.rowCount).toBe(2);

    // 2. Tenant B intenta exportar más bytes que maxTotalCacheBytes -> 413 EXPORT_PAYLOAD_TOO_LARGE
    const hugeRow: ExportOrderCsvRow = {
      orderId: generateUuidV7(),
      orderCode: "EV-HUGE-01",
      eventId,
      eventTitle: "X".repeat(2_500),
      buyerName: "Attacker",
      buyerEmailMasked: "a***@evil.mx",
      status: "paid",
      paymentMethod: "card",
      ticketsCount: 1,
      grossCents: 10_000,
      organizerNetCents: 9_000,
      platformFeeCents: 1_000,
      rpCode: null,
      createdAtIso: "2026-12-10T00:00:00.000Z",
    };
    await expect(
      engine.runExportJob({
        orgId: orgTenantB,
        actorUserId: actorB,
        eventId,
        rows: [hugeRow],
      }),
    ).rejects.toMatchObject({
      code: "EXPORT_PAYLOAD_TOO_LARGE",
      status: 413,
    });

    // 3. Tenant B intenta exportar más filas que maxExportRows -> 413 EXPORT_PAYLOAD_TOO_LARGE
    await expect(
      engine.runExportJob({
        orgId: orgTenantB,
        actorUserId: actorB,
        eventId,
        rows: generateMassiveOrderRows(11, eventId),
      }),
    ).rejects.toMatchObject({
      code: "EXPORT_PAYLOAD_TOO_LARGE",
      status: 413,
    });

    // 4. POST HTTP con cuerpo JSON sobredimensionado -> 413 ANTES de JSON.parse
    const oversizedJsonRes = await engine.handleFetch(
      new Request("https://exports.eventos.now/internal/exports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Org-Id": orgTenantB,
          "X-Actor-User-Id": actorB,
        },
        body: JSON.stringify({ rows: [], padding: "Z".repeat(5_000) }),
      }),
    );
    expect(oversizedJsonRes.status).toBe(413);
    const oversizedJsonBody = (await oversizedJsonRes.json()) as { error: { code: string } };
    expect(oversizedJsonBody.error.code).toBe("EXPORT_PAYLOAD_TOO_LARGE");

    // 5. POST HTTP con > maxExportRows -> 413 EXPORT_PAYLOAD_TOO_LARGE
    const tooManyRowsRes = await engine.handleFetch(
      new Request("https://exports.eventos.now/internal/exports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Org-Id": orgTenantB,
          "X-Actor-User-Id": actorB,
        },
        body: JSON.stringify({ rows: Array.from({ length: 11 }, () => ({})) }),
      }),
    );
    expect(tooManyRowsRes.status).toBe(413);

    // 6. INVARIANTE AUD2-10: El trabajo en caché de Tenant A sigue 100% intacto y descargable (CERO evicción!)
    const stillThere = engine.getExportJob(orgTenantA, tenantAJob.jobId);
    expect(stillThere.jobId).toBe(tenantAJob.jobId);
    const downloadA = await engine.handleFetch(
      new Request(tenantAJob.downloadUrl, {
        method: "GET",
        headers: { "X-Org-Id": orgTenantA },
      }),
    );
    expect(downloadA.status).toBe(200);
    const csvTextA = await downloadA.text();
    expect(csvTextA).toContain("EV-2026-10000");
  });

  it("Finding #1 Ratchet: WorkflowsWorkerEntrypoint.runMassiveExport delegates to ExportContainerDO per org and returns StudioExportJobDto shape", async () => {
    const orgId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const eventId = generateUuidV7();
    const entrypoint = new WorkflowsWorkerEntrypoint(createExecutionContext(), env);
    const job = await entrypoint.runMassiveExport({
      orgId,
      actorUserId,
      eventId,
      kind: "orders_csv",
      rows: Array.from(generateMassiveOrderRows(12, eventId)),
    });

    expect(job.organizationId).toBe(orgId);
    expect(job.eventId).toBe(eventId);
    expect(job.actorUserId).toBe(actorUserId);
    expect(job.status).toBe("completed");
    expect(job.rowCount).toBe(12);
    expect(job.sha256Hex).toMatch(/^[a-f0-9]{64}$/);
    expect(job.downloadUrl).toContain(`/internal/exports/${job.jobId}/download`);
  });
});
