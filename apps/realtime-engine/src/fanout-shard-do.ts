/**
 * Golden Path GP-3 (Tier 2) — `FanOutShardDO` (WebSocket Hibernation API).
 * - `$0` en reposo gracias a `ctx.acceptWebSocket` + `serializeAttachment` / `deserializeAttachment`.
 * - Cero estado mutable exclusivo en RAM: sobrevive hibernación y reinicios al 100%.
 * - Valida frames entrantes con `realtimeClientFrameSchema` de `@eventos/ticketing-domain`.
 */

import { DurableObject } from "cloudflare:workers";
import {
  isValidUuid,
  realtimeClientFrameSchema,
  type RealtimeServerFrame,
} from "@eventos/ticketing-domain";

export type { RealtimeServerFrame };

const CLIENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_WS_CLOSE_REASON_BYTES = 123;
const TEXT_ENCODER = new TextEncoder();

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (TEXT_ENCODER.encode(input).byteLength <= maxBytes) {
    return input;
  }
  let out = "";
  let used = 0;
  for (const ch of input) {
    const len = TEXT_ENCODER.encode(ch).byteLength;
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

function sanitizeWsCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1000;
}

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
    const eventId = url.searchParams.get("eventId") ?? "";
    if (!isValidUuid(eventId)) {
      return Response.json(
        { error: { code: "VALIDATION_ERROR", message: "Parámetro eventId UUID inválido o ausente." } },
        { status: 400 },
      );
    }
    const rawClientId = url.searchParams.get("clientId");
    const clientId = rawClientId !== null ? rawClientId : crypto.randomUUID();
    if (!CLIENT_ID_RE.test(clientId)) {
      return Response.json(
        { error: { code: "VALIDATION_ERROR", message: "Parámetro clientId inválido." } },
        { status: 400 },
      );
    }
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

    this.ctx.acceptWebSocket(server, [
      `channel:${channel}`,
      `event:${eventId}`,
      `channel:${channel}:client:${clientId}`,
    ]);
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
    const safeCode = sanitizeWsCloseCode(code);
    const safeReason = truncateUtf8Bytes(typeof reason === "string" ? reason : "", MAX_WS_CLOSE_REASON_BYTES);
    try {
      ws.close(safeCode, safeReason);
    } catch {
      // Socket ya cerrado o en estado terminal
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Socket ya cerrado
    }
  }

  /**
   * Emite un frame compacto a los clientes del canal correspondiente en este shard (post-hibernación).
   * Prohibido emitir `queue_pass` en broadcast global: usar `sendToClient(clientId, frame)`.
   */
  async broadcastFrame(frame: RealtimeServerFrame): Promise<{ readonly delivered: number }> {
    if (frame.t === "queue_pass") {
      throw new RangeError(
        "queue_pass contiene token de admisión privado y no puede emitirse por broadcastFrame; usa sendToClient.",
      );
    }
    if ("seq" in frame && typeof frame.seq === "number") {
      this.setLastSeqSync(frame.seq);
    }
    const serialized = JSON.stringify(frame);
    let sockets: WebSocket[];
    if (frame.t === "seat_delta" || frame.t === "release_delta" || frame.t === "resync_required") {
      sockets = this.ctx.getWebSockets("channel:seat_map");
    } else if (frame.t === "queue_state") {
      sockets = this.ctx.getWebSockets("channel:waiting_room");
    } else {
      sockets = this.ctx.getWebSockets();
    }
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
   * Envía un frame dirigido exclusivamente a un `clientId` específico dentro del canal autorizado
   * (por defecto `waiting_room` para `queue_pass`, aislando sockets `seat_map` no autenticados).
   */
  async sendToClient(
    clientId: string,
    frame: RealtimeServerFrame,
    channel: WsClientAttachment["channel"] = "waiting_room",
  ): Promise<{ readonly delivered: number }> {
    if (!CLIENT_ID_RE.test(clientId)) {
      throw new RangeError("clientId inválido en sendToClient.");
    }
    if (frame.t === "queue_pass" && channel !== "waiting_room") {
      throw new RangeError("queue_pass solo puede entregarse por el canal autenticado waiting_room.");
    }
    const serialized = JSON.stringify(frame);
    const sockets = this.ctx.getWebSockets(`channel:${channel}:client:${clientId}`);
    let delivered = 0;
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsClientAttachment | null;
      if (!att || att.channel !== channel) {
        continue;
      }
      try {
        ws.send(serialized);
        delivered += 1;
      } catch {
        // Ignorar socket cerrado durante entrega unicast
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
