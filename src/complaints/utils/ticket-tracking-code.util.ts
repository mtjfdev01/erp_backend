import { randomBytes } from "crypto";

const CODE_LENGTH = 10;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateTicketTrackingCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  const suffix = Array.from(
    bytes,
    (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length],
  ).join("");
  return `TKT-${suffix}`;
}
