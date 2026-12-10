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
import { handleSearchIndexBatch } from "./consumers/search";

export interface OrderFulfillmentParams {
  readonly orderId: string;
  readonly provider: string;
  readonly externalTxId: string;
}

export interface RefundRevokeParams {
  readonly orderId: string;
  readonly reason: string;
  readonly actorUserId: string;
}

export interface CashlessCloseoutParams {
  readonly eventId: string;
  readonly initiatedBy: string;
}

export class OrderFulfillmentWorkflow extends WorkflowEntrypoint<Env, OrderFulfillmentParams> {
  override async run(
    event: WorkflowEvent<OrderFulfillmentParams>,
    step: WorkflowStep,
  ): Promise<{ readonly orderId: string; readonly status: "fulfilled_skeleton" }> {
    const validated = await step.do("validate-order-payload", async () => {
      if (!isValidUuid(event.payload.orderId)) {
        throw new Error(`orderId UUID inválido: ${event.payload.orderId}`);
      }
      return {
        orderId: event.payload.orderId,
        provider: event.payload.provider,
        externalTxId: event.payload.externalTxId,
      };
    });

    await step.do("record-fulfillment-checkpoint", async () => ({
      orderId: validated.orderId,
      completedAtIso: new Date().toISOString(),
    }));

    return { orderId: validated.orderId, status: "fulfilled_skeleton" };
  }
}

export class RefundAndRevokeWorkflow extends WorkflowEntrypoint<Env, RefundRevokeParams> {
  override async run(
    event: WorkflowEvent<RefundRevokeParams>,
    step: WorkflowStep,
  ): Promise<{ readonly orderId: string; readonly status: "revoked_skeleton" }> {
    const validated = await step.do("validate-refund-payload", async () => {
      if (!isValidUuid(event.payload.orderId) || !isValidUuid(event.payload.actorUserId)) {
        throw new Error("Parámetros UUID inválidos en RefundAndRevokeWorkflow.");
      }
      return { orderId: event.payload.orderId };
    });

    return { orderId: validated.orderId, status: "revoked_skeleton" };
  }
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

  override async scheduled(_controller: ScheduledController): Promise<void> {
    // Fase 1+: expiración de órdenes SPEI cada 5 min + reconciliación nocturna 04:00 AM CDMX
  }

  override async queue(batch: MessageBatch): Promise<void> {
    if (batch.queue === "search-index-queue") {
      await handleSearchIndexBatch(batch, this.env);
    }
  }

  async triggerOrderFulfillment(
    input: OrderFulfillmentParams,
  ): Promise<{ readonly workflowId: string }> {
    if (!isValidUuid(input.orderId)) {
      throw new RangeError(`orderId UUID inválido: ${input.orderId}`);
    }
    const id = `fulfill-${input.orderId}`;
    const instance = await this.env.ORDER_FULFILLMENT_WF.create({ id, params: input });
    return { workflowId: instance.id };
  }

  async triggerRefundAndRevoke(
    input: RefundRevokeParams,
  ): Promise<{ readonly workflowId: string }> {
    if (!isValidUuid(input.orderId) || !isValidUuid(input.actorUserId)) {
      throw new RangeError("orderId o actorUserId UUID inválido.");
    }
    const id = `refund-${input.orderId}`;
    const instance = await this.env.REFUND_REVOKE_WF.create({ id, params: input });
    return { workflowId: instance.id };
  }
}
