/**
 * Entrypoint `apps/realtime-engine` (`WorkerEntrypoint<Env>` + 3 SQLite Durable Objects).
 * Implementa `RealtimeServiceRpc` (api-contracts.md §4) y terminación WSS `/ws` en shards.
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
  type CashlessWalletLedger,
} from "./cashless-event-do";
import { FanOutShardDO, type RealtimeServerFrame } from "./fanout-shard-do";
import {
  InventoryCoordinatorDO,
  type CreateHoldInput,
  type CreateHoldResult,
  type EventInventorySnapshot,
  type SeedReleaseInput,
  type SeedUnitInput,
} from "./inventory-coordinator-do";
import {
  WAITING_ROOM_SHARD_COUNT,
  WaitingRoomService,
  resolveWaitingRoomShard,
  type AdmitWaitingRoomBatchRpcInput,
  type AdmitWaitingRoomBatchRpcResult,
  type JoinWaitingRoomRpcInput,
  type VerifyQueuePassRpcInput,
  type VerifyQueuePassResult,
  type WaitingRoomJoinOutcome,
} from "./waiting-room";

export { CashlessEventDO, FanOutShardDO, InventoryCoordinatorDO };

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

function computeDeterministicShard(eventId: string, clientId: string, shardCount: number): number {
  const input = `${eventId}:${clientId}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, shardCount);
}

export default class RealtimeEngineEntrypoint extends WorkerEntrypoint<Env> {
  private waitingRoomService: WaitingRoomService | null = null;

  private getWaitingRoomService(): WaitingRoomService {
    if (!this.waitingRoomService) {
      this.waitingRoomService = new WaitingRoomService({
        fanoutShardNamespace: this.env.FANOUT_SHARD,
      });
    }
    return this.waitingRoomService;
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
      const channel = url.searchParams.get("channel");
      const isWaitingRoom = channel === "waiting_room";
      const shardCount = isWaitingRoom
        ? Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)) ||
          WAITING_ROOM_SHARD_COUNT
        : Number(this.env.DEFAULT_FANOUT_SHARDS ?? "8") || 8;
      const explicitShard = isWaitingRoom ? null : url.searchParams.get("shard");
      const rawClientId = url.searchParams.get("clientId");
      if (rawClientId !== null && !CLIENT_ID_RE.test(rawClientId)) {
        return Response.json(
          { error: { code: "VALIDATION_ERROR", message: "Parámetro clientId inválido." } },
          { status: 400 },
        );
      }
      const clientId = rawClientId ?? crypto.randomUUID();
      const shardIndex = isWaitingRoom
        ? resolveWaitingRoomShard(eventId, clientId, shardCount)
        : explicitShard !== null
          ? Math.max(0, Number.parseInt(explicitShard, 10) || 0) % shardCount
          : computeDeterministicShard(eventId, clientId, shardCount);

      const shardStub = this.env.FANOUT_SHARD.getByName(`shard:${eventId}:${shardIndex}`);
      const forwardedUrl = new URL(request.url);
      forwardedUrl.searchParams.set("shard", String(shardIndex));
      forwardedUrl.searchParams.set("clientId", clientId);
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

  async cashlessReconcileOfflineDebits(
    eventId: string,
    debits: readonly CashlessOfflineDebitInput[],
  ): Promise<CashlessOfflineReconcileResult> {
    assertValidEventId(eventId);
    const stub = this.env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    return stub.reconcileOfflineDebits(debits);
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

  async joinWaitingRoom(input: JoinWaitingRoomRpcInput): Promise<WaitingRoomJoinOutcome> {
    const defaultShardCount =
      Number(this.env.DROP_FANOUT_SHARDS ?? String(WAITING_ROOM_SHARD_COUNT)) ||
      WAITING_ROOM_SHARD_COUNT;
    return this.getWaitingRoomService().joinWaitingRoom({
      ...input,
      shardCount: input.shardCount ?? defaultShardCount,
    });
  }

  async admitWaitingRoomBatch(
    input: Omit<AdmitWaitingRoomBatchRpcInput, "secret"> & { readonly secret?: string | undefined },
  ): Promise<AdmitWaitingRoomBatchRpcResult> {
    return this.getWaitingRoomService().admitWaitingRoomBatch({
      ...input,
      secret: input.secret ?? readOptionalEnvString(this.env, "QUEUE_PASS_HMAC_SECRET"),
      environment: input.environment ?? readOptionalEnvString(this.env, "ENVIRONMENT"),
    });
  }

  async verifyQueuePass(
    input: Omit<VerifyQueuePassRpcInput, "secret"> & { readonly secret?: string | undefined },
  ): Promise<VerifyQueuePassResult> {
    return this.getWaitingRoomService().verifyQueuePass({
      ...input,
      secret: input.secret ?? readOptionalEnvString(this.env, "QUEUE_PASS_HMAC_SECRET"),
      environment: input.environment ?? readOptionalEnvString(this.env, "ENVIRONMENT"),
    });
  }
}
