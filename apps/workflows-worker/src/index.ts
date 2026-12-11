/**
 * Golden Path GP-4 — `apps/workflows-worker` (Cloudflare Workflows + Crons).
 * Cumple ADR-009 y Rules of Workflows (pasos idempotentes con salidas JSON serializables).
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { handleCapiAttributionBatch } from "./capi/capi-consumer";
import { handleSearchIndexBatch } from "./consumers/search";
import { handleWaitlistQueueBatch } from "./consumers/waitlist";
import {
  handleWebhooksQueueBatch,
  isWorkflowAlreadyExistsError,
} from "./consumers/webhooks";
import {
  notifyWalletTicketRevoked,
  type RevokeWalletTicketInput,
  type RevokedWalletTicketUpdateResult,
} from "./wallets/apns-push";
import {
  CashlessCloseoutWorkflow,
  validateCashlessCloseoutParams,
  type CashlessCloseoutParams,
} from "./workflows/cashless-closeout";
import {
  OrderFulfillmentWorkflow,
  validateAndNormalizeParams,
  type OrderFulfillmentParams,
} from "./workflows/order-fulfillment";
import {
  RefundAndRevokeWorkflow,
  validateRefundParams,
  type RefundRevokeParams,
} from "./workflows/refund-revoke";
import { ExportContainerDO, type ExportJobMetadata } from "../containers/export/export-container.do";
import type { ExportOrderCsvRow } from "../containers/export/export-csv";

export {
  CashlessCloseoutWorkflow,
  ExportContainerDO,
  OrderFulfillmentWorkflow,
  RefundAndRevokeWorkflow,
  type CashlessCloseoutParams,
  type OrderFulfillmentParams,
  type RefundRevokeParams,
};

export default class WorkflowsWorkerEntrypoint extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "eventos-workflows-worker",
        environment: this.env.ENVIRONMENT,
        workflows: [
          "order-fulfillment-workflow",
          "refund-revoke-workflow",
          "cashless-closeout-workflow",
        ],
      });
    }
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Ruta no encontrada en workflows-worker." } },
      { status: 404 },
    );
  }

  override async scheduled(controller: ScheduledController): Promise<void> {
    const scheduledTimeIso = new Date(controller.scheduledTime).toISOString();
    if (controller.cron === "*/5 * * * *") {
      // Expiración periódica de órdenes SPEI vencidas (cada 5 min)
      console.info(
        JSON.stringify({
          service: "eventos-workflows-worker",
          domain: "cron.spei_expiration",
          event: "cron.spei_expiration.executed",
          cron: controller.cron,
          scheduledTimeIso,
          environment: this.env.ENVIRONMENT,
        }),
      );
      return;
    }
    if (controller.cron === "0 10 * * *") {
      // Reconciliación nocturna (04:00 AM CDMX / 10:00 UTC)
      console.info(
        JSON.stringify({
          service: "eventos-workflows-worker",
          domain: "cron.nightly_reconciliation",
          event: "cron.nightly_reconciliation.executed",
          cron: controller.cron,
          scheduledTimeIso,
          environment: this.env.ENVIRONMENT,
        }),
      );
      return;
    }
    console.warn(
      JSON.stringify({
        service: "eventos-workflows-worker",
        domain: "cron.dispatch",
        event: "cron.unknown_expression",
        cron: controller.cron,
        scheduledTimeIso,
      }),
    );
  }

  override async queue(batch: MessageBatch): Promise<void> {
    const q = batch.queue;
    if (
      q === "search-index-queue" ||
      q === "eventos-search-index" ||
      q === "eventos-search-index-staging" ||
      q === "eventos-search-index-prod"
    ) {
      await handleSearchIndexBatch(batch, this.env);
    } else if (
      q === "webhooks-queue" ||
      q === "eventos-payment-webhooks" ||
      q === "eventos-webhooks-staging" ||
      q === "eventos-webhooks-prod"
    ) {
      await handleWebhooksQueueBatch(batch, this.env);
    } else if (
      q === "capi-attribution-queue" ||
      q === "eventos-capi-attribution" ||
      q === "eventos-capi-attribution-staging" ||
      q === "eventos-capi-attribution-prod"
    ) {
      await handleCapiAttributionBatch(batch, this.env);
    } else if (
      q === "waitlist-queue" ||
      q === "eventos-waitlist" ||
      q === "eventos-waitlist-staging" ||
      q === "eventos-waitlist-prod"
    ) {
      await handleWaitlistQueueBatch(batch, this.env);
    } else {
      console.warn(
        JSON.stringify({
          service: "eventos-workflows-worker",
          domain: "queue.dispatch",
          event: "queue.unknown_name",
          queue: batch.queue,
          messageCount: batch.messages.length,
        }),
      );
      batch.retryAll();
    }
  }

  async triggerOrderFulfillment(
    input: OrderFulfillmentParams,
  ): Promise<{ readonly workflowId: string }> {
    // Pre-validación estricta ANTES de reservar el ID determinista `fulfill-${orderId}` (evita poisoning permanente)
    validateAndNormalizeParams(input);
    const id = `fulfill-${input.orderId}`;
    try {
      const instance = await this.env.ORDER_FULFILLMENT_WF.create({ id, params: input });
      return { workflowId: instance.id };
    } catch (err) {
      if (isWorkflowAlreadyExistsError(err)) {
        return { workflowId: id };
      }
      throw err;
    }
  }

  async triggerRefundAndRevoke(
    input: RefundRevokeParams,
  ): Promise<{ readonly workflowId: string }> {
    // Pre-validación estricta ANTES de reservar el ID determinista `refund-${orderId}` (evita poisoning permanente)
    validateRefundParams(input);
    const id = `refund-${input.orderId}`;
    try {
      const instance = await this.env.REFUND_REVOKE_WF.create({ id, params: input });
      return { workflowId: instance.id };
    } catch (err) {
      if (isWorkflowAlreadyExistsError(err)) {
        return { workflowId: id };
      }
      throw err;
    }
  }

  async triggerCashlessCloseout(
    input: CashlessCloseoutParams,
  ): Promise<{ readonly workflowId: string }> {
    // Pre-validación estricta ANTES de reservar el ID determinista `closeout-${eventId}` (evita poisoning permanente)
    validateCashlessCloseoutParams(input, { environment: this.env.ENVIRONMENT });
    const id = `closeout-${input.eventId}`;
    try {
      const instance = await this.env.CASHLESS_CLOSEOUT_WF.create({ id, params: input });
      return { workflowId: instance.id };
    } catch (err) {
      if (isWorkflowAlreadyExistsError(err)) {
        return { workflowId: id };
      }
      throw err;
    }
  }

  async notifyWalletTicketRevoked(
    input: RevokeWalletTicketInput,
  ): Promise<RevokedWalletTicketUpdateResult> {
    return notifyWalletTicketRevoked({
      ...input,
      env: input.env ?? this.env,
    });
  }

  /**
   * RPC directa de exportaciones masivas (>10,000 filas) delegada a `ExportContainerDO` por organización.
   */
  async runMassiveExport(input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly eventId: string | null;
    readonly kind: "orders_csv" | "attendees_csv" | "fiscal_summary";
    readonly rows: readonly ExportOrderCsvRow[];
    readonly ttlMs?: number | undefined;
    readonly baseUrl?: string | undefined;
  }): Promise<Omit<ExportJobMetadata, "orgId"> & { readonly organizationId: string }> {
    const stub = this.env.EXPORT_CONTAINER.getByName(`export:${input.orgId}`);
    const metadata = await stub.runExportJob({
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      eventId: input.eventId,
      kind: input.kind,
      rows: input.rows,
      ttlMs: input.ttlMs,
      baseUrl: input.baseUrl,
    });
    return {
      jobId: metadata.jobId,
      organizationId: metadata.orgId,
      eventId: metadata.eventId,
      actorUserId: metadata.actorUserId,
      kind: metadata.kind,
      status: metadata.status,
      engine: metadata.engine,
      rowCount: metadata.rowCount,
      byteLength: metadata.byteLength,
      sha256Hex: metadata.sha256Hex,
      downloadUrl: metadata.downloadUrl,
      expiresAtIso: metadata.expiresAtIso,
      createdAtIso: metadata.createdAtIso,
      completedAtIso: metadata.completedAtIso,
    };
  }
}
