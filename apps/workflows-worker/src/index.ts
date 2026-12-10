/**
 * Golden Path GP-4 — `apps/workflows-worker` (Cloudflare Workflows + Crons).
 * Cumple ADR-009 y Rules of Workflows (pasos idempotentes con salidas JSON serializables).
 */

import {
  WorkerEntrypoint,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { isValidUuid } from "@eventos/ticketing-domain";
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
  OrderFulfillmentWorkflow,
  validateAndNormalizeParams,
  type OrderFulfillmentParams,
} from "./workflows/order-fulfillment";
import {
  RefundAndRevokeWorkflow,
  validateRefundParams,
  type RefundRevokeParams,
} from "./workflows/refund-revoke";
import { ExportContainerDO } from "../containers/export/export-container.do";

export {
  ExportContainerDO,
  OrderFulfillmentWorkflow,
  RefundAndRevokeWorkflow,
  type OrderFulfillmentParams,
  type RefundRevokeParams,
};

export interface CashlessCloseoutParams {
  readonly eventId: string;
  readonly initiatedBy: string;
}

export class CashlessCloseoutWorkflow extends WorkflowEntrypoint<Env, CashlessCloseoutParams> {
  override async run(
    event: WorkflowEvent<CashlessCloseoutParams>,
    step: WorkflowStep,
  ): Promise<{ readonly eventId: string; readonly status: "closed_skeleton" }> {
    const validated = await step.do("validate-closeout-payload", async () => {
      if (!isValidUuid(event.payload.eventId)) {
        throw new Error("eventId UUID inválido en CashlessCloseoutWorkflow.");
      }
      return { eventId: event.payload.eventId };
    });

    return { eventId: validated.eventId, status: "closed_skeleton" };
  }
}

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
    if (batch.queue === "search-index-queue" || batch.queue === "eventos-search-index") {
      await handleSearchIndexBatch(batch, this.env);
    } else if (batch.queue === "webhooks-queue" || batch.queue === "eventos-payment-webhooks") {
      await handleWebhooksQueueBatch(batch, this.env);
    } else if (batch.queue === "capi-attribution-queue" || batch.queue === "eventos-capi-attribution") {
      await handleCapiAttributionBatch(batch, this.env);
    } else if (batch.queue === "waitlist-queue" || batch.queue === "eventos-waitlist") {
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

  async notifyWalletTicketRevoked(
    input: RevokeWalletTicketInput,
  ): Promise<RevokedWalletTicketUpdateResult> {
    return notifyWalletTicketRevoked({
      ...input,
      env: input.env ?? this.env,
    });
  }
}
