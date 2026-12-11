/**
 * Entrypoint `apps/realtime-engine` (`WorkerEntrypoint<Env>` + 4 SQLite Durable Objects).
 * Implementa `RealtimeServiceRpc` (api-contracts.md §4) y terminación WSS `/ws` en shards
 * con enrutamiento HMAC-SHA256 server-side (`AUD2-09`) y `WaitingRoomDO` durable (`AUD2-07`).
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { isValidUuid } from "@eventos/ticketing-domain";
import {
  CashlessEventDO,
  type CashlessCloseoutRefundResult,
  type CashlessCloseoutSnapshot,
  type CashlessDebitInput,
  type CashlessDebitResult,
  type CashlessEventFreezeResult,
  type CashlessInvariantM4Report,
  type CashlessOfflineDebitInput,
  type CashlessOfflineReconcileResult,
  type CashlessPosDeviceRegistrationResult,
  type CashlessPosDeviceRevocationResult,
  type CashlessWalletLedger,
} from "./cashless-event-do";
import { FanOutShardDO, type RealtimeServerFrame } from "./fanout-shard-do";
import {
  InventoryCoordinatorDO,
  type CreateHoldInput,
  type CreateHoldResult,
  type EventInventorySnapshot,
  type ExtendHoldResult,
  type SeedReleaseInput,
  type SeedUnitInput,
} from "./inventory-coordinator-do";
import {
  WAITING_ROOM_SHARD_COUNT,
  computeKeyedShard,
  resolveShardRoutingSecret,
  signWaitingRoomWsTicket,
  verifyQueuePassToken,
  verifyWaitingRoomWsTicket,
  type AdmitWaitingRoomBatchRpcInput,
  type AdmitWaitingRoomBatchRpcResult,
  type JoinWaitingRoomRpcInput,
  type VerifyQueuePassResult,
  type VerifyQueuePassRpcInput,
  type WaitingRoomConfig,
  type WaitingRoomJoinOutcome,
  type WaitingRoomMetrics,
} from "./waiting-room";
import { WaitingRoomDO, type WaitingRoomStatusSnapshot } from "./waiting-room-do";

export { CashlessEventDO, FanOutShardDO, InventoryCoordinatorDO, WaitingRoomDO };

const CLIENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function readOptionalEnvString(env: Env, key: string): string | undefined {
  const val: unknown = Reflect.get(env, key);
  return typeof val === "string" ? val : undefined;
}

function assertValidEventId(eventId: string): void {
  if (typeof eventId !== "string" || !isValidUuid(eventId)) {
    throw new RangeError(`eventId UUID inválido: "${String(eventId)}"`);
  }
}

export default class RealtimeEngineEntrypoint extends WorkerEntrypoint<Env> {
  private resolveShardSecret(): Uint8Array | null {
    return resolveShardRoutingSecret(
      readOptionalEnvString(this.env, "SHARD_ROUTING_SECRET"),
      readOptionalEnvString(this.env, "ENVIRONMENT"),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "eventos-realtime-engine",
        defaultShards: Number(this.env.DEFAULT_FANOUT_SHARDS ?? "8"),
        dropShards: Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)),
      });
    }

    if (url.pathname === "/ws") {
      const eventId = url.searchParams.get("eventId");
      if (!eventId || !isValidUuid(eventId)) {
        return Response.json(
          { error: { code: "VALIDATION_ERROR", message: "Parámetro eventId UUID inválido o ausente." } },
          { status: 400 },
        );
      }

      const shardSecretBytes = this.resolveShardSecret();
      if (!shardSecretBytes) {
        return Response.json(
          {
            error: {
              code: "SHARD_ROUTING_UNAVAILABLE",
              message: "SHARD_ROUTING_SECRET no configurado en producción.",
            },
          },
          { status: 503, headers: { "Cache-Control": "private, no-store" } },
        );
      }

      const channel = url.searchParams.get("channel");
      const isWaitingRoom = channel === "waiting_room";
      const shardCount = isWaitingRoom
        ? Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)) ||
          WAITING_ROOM_SHARD_COUNT
        : Number(this.env.DEFAULT_FANOUT_SHARDS ?? "8") || 8;

      const rawClientId = url.searchParams.get("clientId");
      if (rawClientId !== null && !CLIENT_ID_RE.test(rawClientId)) {
        return Response.json(
          { error: { code: "VALIDATION_ERROR", message: "Parámetro clientId inválido." } },
          { status: 400 },
        );
      }

      if (isWaitingRoom) {
        const wsTicket = url.searchParams.get("wsTicket");
        if (!wsTicket || wsTicket.trim().length === 0) {
          return Response.json(
            {
              error: {
                code: "WS_TICKET_REQUIRED",
                message: "Se requiere wsTicket firmado para conectarse a waiting_room.",
              },
            },
            { status: 401, headers: { "Cache-Control": "private, no-store" } },
          );
        }
        if (!rawClientId) {
          return Response.json(
            {
              error: {
                code: "WS_TICKET_MISMATCH",
                message: "Parámetro clientId obligatorio para validar wsTicket de waiting_room.",
              },
            },
            { status: 403, headers: { "Cache-Control": "private, no-store" } },
          );
        }

        const expectedShard = await computeKeyedShard({
          secretBytes: shardSecretBytes,
          channel: "waiting_room",
          eventId,
          clientId: rawClientId,
          shardCount,
        });
        const ticketCheck = await verifyWaitingRoomWsTicket({
          ticket: wsTicket,
          secretBytes: shardSecretBytes,
          expectedEventId: eventId,
          expectedClientId: rawClientId,
          expectedShard,
          shardCount,
        });
        if (!ticketCheck.ok) {
          return Response.json(
            {
              error: {
                code: ticketCheck.code,
                message: "Ticket WebSocket de fila virtual inválido, expirado o no corresponde a la sesión.",
              },
            },
            { status: ticketCheck.status, headers: { "Cache-Control": "private, no-store" } },
          );
        }

        const shardStub = this.env.FANOUT_SHARD.getByName(`shard:${eventId}:${expectedShard}`);
        const forwardedUrl = new URL(request.url);
        forwardedUrl.searchParams.delete("wsTicket");
        forwardedUrl.searchParams.set("shard", String(expectedShard));
        forwardedUrl.searchParams.set("clientId", rawClientId);
        return shardStub.fetch(new Request(forwardedUrl.toString(), request));
      }

      // seat_map (o canal default): JAMÁS aceptar ?shard=N ni derivar deterministamente desde ?clientId=
      // (RE-AUD-02: evita que un atacante pruebe `hello.shard` para clavar tráfico en un solo shard).
      const seatMapClientId = rawClientId ?? crypto.randomUUID();
      const seatMapShardNonce = crypto.randomUUID();
      const shardIndex = await computeKeyedShard({
        secretBytes: shardSecretBytes,
        channel: "seat_map",
        eventId,
        clientId: seatMapShardNonce,
        shardCount,
      });

      const shardStub = this.env.FANOUT_SHARD.getByName(`shard:${eventId}:${shardIndex}`);
      const forwardedUrl = new URL(request.url);
      forwardedUrl.searchParams.delete("wsTicket");
      forwardedUrl.searchParams.set("shard", String(shardIndex));
      forwardedUrl.searchParams.set("clientId", seatMapClientId);
      return shardStub.fetch(new Request(forwardedUrl.toString(), request));
    }

    return Response.json(
      { error: { code: "NOT_FOUND", message: "Ruta no encontrada en realtime-engine." } },
      { status: 404 },
    );
  }

  async seedEventInventory(input: {
    readonly eventId: string;
    readonly releases: readonly SeedReleaseInput[];
    readonly units?: readonly SeedUnitInput[];
  }): Promise<{ readonly seq: number }> {
    assertValidEventId(input.eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${input.eventId}`);
    return stub.seedInventory(input);
  }

  async createHold(input: CreateHoldInput & { readonly eventId: string }): Promise<CreateHoldResult> {
    assertValidEventId(input.eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${input.eventId}`);
    return stub.createHold(input);
  }

  async extendInventoryHold(
    eventId: string,
    holdToken: string,
    newTtlSeconds: number,
  ): Promise<ExtendHoldResult> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    return stub.extendHold(holdToken, newTtlSeconds);
  }

  async releaseHold(eventId: string, holdToken: string): Promise<{ readonly released: boolean; readonly seq: number }> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    return stub.releaseHold(holdToken);
  }

  async markHoldSold(
    eventId: string,
    holdToken: string,
    orderId: string,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    return stub.markHoldSold(holdToken, orderId);
  }

  async syncReleaseCapacity(eventId: string, releaseId: string, capacity: number): Promise<void> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    await stub.syncReleaseCapacity(releaseId, capacity);
  }

  async restoreSoldUnits(
    eventId: string,
    items: readonly { readonly releaseId: string; readonly qty: number }[],
  ): Promise<{ readonly restored: boolean; readonly seq: number }> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    return stub.restoreSoldUnits(items);
  }

  async getEventSnapshot(eventId: string): Promise<EventInventorySnapshot> {
    assertValidEventId(eventId);
    const stub = this.env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    return stub.getSnapshot();
  }

  async broadcastToShard(
    eventId: string,
    shardIndex: number,
    frame: RealtimeServerFrame,
  ): Promise<{ readonly delivered: number }> {
    assertValidEventId(eventId);
    const shardCount = Number(this.env.DEFAULT_FANOUT_SHARDS ?? "8") || 8;
    if (!Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount) {
      throw new RangeError(`shardIndex fuera de rango [0..${shardCount - 1}]: ${shardIndex}`);
    }
    const stub = this.env.FANOUT_SHARD.getByName(`shard:${eventId}:${shardIndex}`);
    return stub.broadcastFrame(frame);
  }

  async cashlessTopUp(
    eventId: string,
    ticketId: string,
    amountCents: number,
    idempotencyKey: string,
  ): Promise<{ readonly balanceCents: number; readonly seq: number; readonly replayed: boolean }> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.topUp(ticketId, amountCents, idempotencyKey);
  }

  async cashlessDebit(
    input: CashlessDebitInput & { readonly eventId: string },
  ): Promise<CashlessDebitResult> {
    assertValidEventId(input.eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${input.eventId}`);
    return stub.debit(input);
  }

  async cashlessFreeze(eventId: string, ticketId: string): Promise<void> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    await stub.freezeWallet(ticketId);
  }

  async cashlessGetBalance(
    eventId: string,
    ticketId: string,
  ): Promise<{ readonly balanceCents: number; readonly revoked: boolean }> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.getBalance(ticketId);
  }

  async cashlessRegisterPosDevice(
    eventId: string,
    deviceId: string,
    publicKeySpkiB64Url: string,
  ): Promise<CashlessPosDeviceRegistrationResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.registerPosDevice(deviceId, publicKeySpkiB64Url, eventId);
  }

  async cashlessRevokePosDevice(
    eventId: string,
    deviceId: string,
  ): Promise<CashlessPosDeviceRevocationResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.revokePosDevice(deviceId);
  }

  async cashlessReconcileOfflineDebits(
    eventId: string,
    debits: readonly CashlessOfflineDebitInput[],
  ): Promise<CashlessOfflineReconcileResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.reconcileOfflineDebits(debits, eventId);
  }

  async cashlessVerifyInvariantM4(eventId: string): Promise<CashlessInvariantM4Report> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.verifyInvariantM4();
  }

  async cashlessFreezeEventForCloseout(eventId: string): Promise<CashlessEventFreezeResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.freezeEventForCloseout();
  }

  async cashlessExportCloseoutSnapshot(eventId: string): Promise<CashlessCloseoutSnapshot> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.exportCloseoutSnapshot();
  }

  async cashlessSettleCloseoutRefund(
    eventId: string,
    ticketId: string,
    refundCents: number,
    idempotencyKey: string,
  ): Promise<CashlessCloseoutRefundResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.settleCloseoutRefund(ticketId, refundCents, idempotencyKey);
  }

  async cashlessGetWalletLedger(eventId: string, ticketId: string): Promise<CashlessWalletLedger> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.getWalletLedger(ticketId);
  }

  async configureWaitingRoom(config: WaitingRoomConfig): Promise<WaitingRoomMetrics> {
    assertValidEventId(config.eventId);
    const defaultShardCount =
      Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)) ||
      WAITING_ROOM_SHARD_COUNT;
    const stub = this.env.WAITING_ROOM.getByName(`waiting-room:${config.eventId}`);
    return stub.configure({
      ...config,
      shardCount: config.shardCount ?? defaultShardCount,
    });
  }

  async joinWaitingRoom(input: JoinWaitingRoomRpcInput): Promise<WaitingRoomJoinOutcome> {
    assertValidEventId(input.eventId);
    if (!CLIENT_ID_RE.test(input.sessionId)) {
      return { ok: false, code: "INVALID_SESSION_ID" };
    }
    const shardSecretBytes = this.resolveShardSecret();
    if (!shardSecretBytes) {
      throw new Error("SHARD_ROUTING_UNAVAILABLE: SHARD_ROUTING_SECRET no configurado en producción.");
    }
    const shardCount =
      input.shardCount ??
      (Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)) ||
        WAITING_ROOM_SHARD_COUNT);
    const resolvedShard = await computeKeyedShard({
      secretBytes: shardSecretBytes,
      channel: "waiting_room",
      eventId: input.eventId,
      clientId: input.sessionId,
      shardCount,
    });

    const stub = this.env.WAITING_ROOM.getByName(`waiting-room:${input.eventId}`);
    const outcome = await stub.join({
      ...input,
      shardCount,
      resolvedShard,
    });
    if (!outcome.ok) {
      return outcome;
    }

    const wsTicket = await signWaitingRoomWsTicket({
      secretBytes: shardSecretBytes,
      eventId: outcome.eventId,
      clientId: outcome.sessionId,
      shard: outcome.shard,
      nowMs: input.nowMs ?? Date.now(),
    });
    return {
      ...outcome,
      wsTicket,
    };
  }

  async admitWaitingRoomBatch(
    input: Omit<AdmitWaitingRoomBatchRpcInput, "secret"> & { readonly secret?: string | undefined },
  ): Promise<AdmitWaitingRoomBatchRpcResult> {
    assertValidEventId(input.eventId);
    const stub = this.env.WAITING_ROOM.getByName(`waiting-room:${input.eventId}`);
    return stub.admitNextBatch({
      ...input,
      secret: input.secret ?? readOptionalEnvString(this.env, "QUEUE_PASS_HMAC_SECRET"),
      environment: input.environment ?? readOptionalEnvString(this.env, "ENVIRONMENT"),
    });
  }

  async promoteWaitingRoomBatch(
    input: Omit<AdmitWaitingRoomBatchRpcInput, "secret"> & { readonly secret?: string | undefined },
  ): Promise<AdmitWaitingRoomBatchRpcResult> {
    return this.admitWaitingRoomBatch(input);
  }

  async getWaitingRoomStatus(
    eventId: string,
    sessionId?: string,
    nowMs?: number,
  ): Promise<WaitingRoomStatusSnapshot> {
    assertValidEventId(eventId);
    const stub = this.env.WAITING_ROOM.getByName(`waiting-room:${eventId}`);
    return stub.getStatus(sessionId, nowMs);
  }

  async verifyQueuePass(
    input: Omit<VerifyQueuePassRpcInput, "secret"> & { readonly secret?: string | undefined },
  ): Promise<VerifyQueuePassResult> {
    const secret = input.secret ?? readOptionalEnvString(this.env, "QUEUE_PASS_HMAC_SECRET");
    const environment = input.environment ?? readOptionalEnvString(this.env, "ENVIRONMENT");
    if (typeof input.expectedEventId !== "string" || !isValidUuid(input.expectedEventId)) {
      return verifyQueuePassToken({
        token: input.token,
        expectedEventId: input.expectedEventId,
        expectedSessionId: input.expectedSessionId,
        secret,
        environment,
        nowMs: input.nowMs,
      });
    }
    const stub = this.env.WAITING_ROOM.getByName(`waiting-room:${input.expectedEventId}`);
    return stub.verifyQueuePass({
      ...input,
      secret,
      environment,
    });
  }
}
