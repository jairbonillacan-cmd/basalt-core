import { customType } from "drizzle-orm/pg-core";

/**
 * Tipo PostgreSQL `CITEXT` para unicidad case-insensitive (emails, slugs, códigos promo/RP, hostnames).
 */
export const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return "citext";
  },
});

/**
 * Tipo PostgreSQL `BYTEA` mapeado limpiamente a `Uint8Array` (portable entre Node y Cloudflare workerd).
 */
export const bytea = customType<{ data: Uint8Array; driverData: Buffer | Uint8Array }>({
  dataType() {
    return "bytea";
  },
  toDriver(value: Uint8Array): Buffer {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  },
  fromDriver(value: Buffer | Uint8Array): Uint8Array {
    return value instanceof Uint8Array
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
  },
});
