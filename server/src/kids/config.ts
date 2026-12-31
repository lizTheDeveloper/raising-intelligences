import { readPaymentConfig } from "../payments/config.js";

/**
 * Kid accounts: a player under 18 needs a parent's confirmed email. Off unless
 * RI_KID_ACCOUNTS is exactly "on"; off, the game behaves as it did before.
 * Read at call time, so a test can flip a variable without a new server.
 */
export interface KidConfig {
  on: boolean;
  /** Plunk secret key (sk_…). Without it no parent can be written to, so no kid can start. */
  mailKey: string | null;
  mailFrom: string;
  /** HMAC key for the addresses in kid_mail_limits. */
  hashKey: string | null;
  publicBaseUrl: string;
}

export function readKidConfig(env: NodeJS.ProcessEnv = process.env): KidConfig {
  const hashKey = env.RI_KID_HASH_KEY?.trim() || null;
  return {
    on: env.RI_KID_ACCOUNTS === "on",
    mailKey: env.RI_PARENT_MAIL_KEY?.trim() || null,
    mailFrom: env.RI_PARENT_MAIL_FROM?.trim() || "news@multiversegames.ai",
    hashKey: hashKey && Buffer.byteLength(hashKey) >= 32 ? hashKey : null,
    publicBaseUrl: readPaymentConfig(env).publicBaseUrl,
  };
}
