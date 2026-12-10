/**
 * Golden Path GP-3 (Tier 2) — `FanOutShardDO` (WebSocket Hibernation API).
 * - `$0` en reposo gracias a `ctx.acceptWebSocket` + `serializeAttachment` / `deserializeAttachment`.
 * - Cero estado mutable exclusivo en RAM: sobrevive hibernación y reinicios al 100%.
 * - Valida frames entrantes con `realtimeClientFrameSchema` de `@eventos/ticketing-domain`.
 */

import { DurableObject } from "cloudflare:workers";
import { realtimeClientFrameSchema, type RealtimeServerFrame } from "@eventos/ticketing-domain";

export type { RealtimeServerFrame };

export interface WsClientAttachment {
  readonly channel: "seat_map" | "waiting_room";
  readonly eventId: string;
  readonly clientId: string;
  readonly shard: number;
  readonly lastSeq: number;
}

export class FanOutShardDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS shard_meta (
          k TEXT PRIMARY KEY,
          v INTEGER NOT NULL
        );
      `);
    });
  }

  private getLastSeqSync(): number {
    const rows = this.ctx.storage.sql
      .exec<{ v: number }>("SELECT v FROM shard_meta WHERE k = 'last_seq'")
      .toArray();
    return rows.length === 0 ? 0 : Number(rows[0]!.v);
  }

  private setLastSeqSync(seq: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO shard_meta (k, v) VALUES ('last_seq', ?)
       ON CONFLICT(k) DO UPDATE SET v = MAX(shard_meta.v, excluded.v)`,
      seq,
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return Response.json(
        { error: { code: "UPGRADE_REQUIRED", message: "Se requiere Upgrade: websocket." } },
        { status: 426 },
      );
    }

    const url = new URL(request.url);
    const channelRaw = url.searchParams.get("channel") ?? "seat_map";
    const channel: "seat_map" | "waiting_room" =
      channelRaw === "waiting_room" ? "waiting_room" : "seat_map";
    const eventId = url.searchParams.get("eventId") ?? "unknown";
    const clientId = url.searchParams.get("clientId") ?? crypto.randomUUID();
    const shard = Math.max(0, Number.parseInt(url.searchParams.get("shard") ?? "0", 10) || 0);
    const since = Math.max(0, Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const attachment: WsClientAttachment = {
      channel,
      eventId,
      clientId,
      shard,
      lastSeq: since,
    };

    this.ctx.acceptWebSocket(server, [`channel:${channel}`, `event:${eventId}`]);
    server.serializeAttachment(attachment);

    const currentSeq = this.getLastSeqSync();
    const hello: RealtimeServerFrame = {
      t: "hello",
      shard,
      seq: currentSeq,
      serverTimeMs: Date.now(),
    };
    server.send(JSON.stringify(hello));

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > 4096) {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(message);
    } catch {
      return;
    }

    const parsed = realtimeClientFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    if (parsed.data.t === "ping") {
      const pong: RealtimeServerFrame = { t: "pong", ts: parsed.data.ts };
      ws.send(JSON.stringify(pong));
      return;
    }

    // Actualizar lastSeq en el attachment serializado (sobrevive hibernación)
    const prev = ws.deserializeAttachment() as WsClientAttachment | null;
    if (prev) {
      const nextAttachment: WsClientAttachment = {
        ...prev,
        lastSeq: Math.max(prev.lastSeq, parsed.data.seq),
      };
      ws.serializeAttachment(nextAttachment);
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    ws.close(code, reason);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Socket ya cerrado
    }
  }

  /**
   * Emite un frame compacto a todos los clientes conectados a este shard (post-hibernación).
   */
  async broadcastFrame(frame: RealtimeServerFrame): Promise<{ readonly delivered: number }> {
    if ("seq" in frame && typeof frame.seq === "number") {
      this.setLastSeqSync(frame.seq);
    }
    const serialized = JSON.stringify(frame);
    const sockets = this.ctx.getWebSockets();
    let delivered = 0;
    for (const ws of sockets) {
      try {
        ws.send(serialized);
        delivered += 1;
      } catch {
        // Ignorar socket cerrado durante fan-out
      }
    }
    return { delivered };
  }

  /**
   * Reconstruye la lista de clientes activos 100% desde `deserializeAttachment()` (cero RAM).
   */
  async getConnectedClients(): Promise<readonly WsClientAttachment[]> {
    const out: WsClientAttachment[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsClientAttachment | null;
      if (att) out.push(att);
    }
    return out;
  }
}
