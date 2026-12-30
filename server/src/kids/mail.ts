import { appendFile } from "node:fs/promises";
import { logger } from "../logger.js";
import { readKidConfig } from "./config.js";

export interface ParentMail {
  to: string;
  subject: string;
  body: string;
}

export interface ParentMailer {
  send(mail: ParentMail): Promise<void>;
  /** Drops the copy of an address that the mail service made when we wrote to it. */
  forget(address: string): Promise<void>;
}

/**
 * The email a parent gets. It says nothing about the kid, because we hold
 * nothing about the kid. `link` is built by us (no player text in here).
 */
export function parentMail(to: string, link: string): ParentMail {
  return {
    to,
    subject: "A kid wants to play Raising Intelligences and gave us your email",
    body: [
      `<p>Hi,</p>`,
      `<p>Someone under 18 wants to play Raising Intelligences and told us you're their parent or guardian. They can't play until you say yes.</p>`,
      `<p>In the game, the player raises an AI child from small to grown up by typing to them. The child is an AI, and some scenes are hard: arguments, trouble at school, secrets.</p>`,
      `<p><a href="${link}">Read what we keep, then say yes or no</a></p>`,
      `<p>That link stays yours. Open it again any time to change your answer or delete their games. Please don't forward it.</p>`,
      `<p>If you don't know who this is, press no, or do nothing. We delete your email if you say no, or after 7 days with no answer. We won't put it on a mailing list.</p>`,
      `<p>Folkfork Studios</p>`,
    ].join("\n"),
  };
}

const PLUNK = "https://next-api.useplunk.com";

/** Plunk, the service the studio's newsletter already uses. Never logs an address or the key. */
export class PlunkParentMailer implements ParentMailer {
  constructor(private readonly fetchFn: typeof fetch = (i, init) => fetch(i, init)) {}

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const { mailKey } = readKidConfig();
    if (!mailKey) throw new Error("parent mail is not configured");
    const res = await this.fetchFn(PLUNK + path, {
      method,
      headers: { Authorization: `Bearer ${mailKey}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`plunk ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  async send(mail: ParentMail): Promise<void> {
    // No `subscribed`: Plunk adds a new address as not subscribed, and leaves an existing one as it is.
    // No tracking: it would rewrite the parent's private link.
    await this.call("POST", "/v1/send", {
      to: mail.to, subject: mail.subject, body: mail.body, tracking: false,
      from: { name: "Raising Intelligences", email: readKidConfig().mailFrom },
    });
  }

  async forget(address: string): Promise<void> {
    const wanted = address.toLowerCase();
    const found = (await this.call("GET", `/contacts?limit=10&search=${encodeURIComponent(address)}`)) as {
      data?: Array<{ id: string; email?: string; subscribed?: boolean; data?: Record<string, unknown> | null }>;
    };
    const contact = found.data?.find((c) => c.email?.toLowerCase() === wanted);
    // Someone who has a newsletter record of their own keeps it.
    if (!contact || contact.subscribed !== false || Object.keys(contact.data ?? {}).length > 0) return;
    await this.call("DELETE", `/contacts/${encodeURIComponent(contact.id)}`);
  }
}

/** RI_DEV_PARENT_MAIL_FILE=<path>: mails are written to a file and nobody is emailed. Never in production. */
export class FileParentMailer implements ParentMailer {
  constructor(private readonly file: string) {}
  async send(mail: ParentMail): Promise<void> { await appendFile(this.file, JSON.stringify(mail) + "\n"); }
  async forget(): Promise<void> { /* nothing kept */ }
}

export function parentMailerFromEnv(env: NodeJS.ProcessEnv = process.env): ParentMailer {
  const file = env.RI_DEV_PARENT_MAIL_FILE?.trim();
  if (file && env.NODE_ENV !== "production") {
    logger.warn("dev_parent_mail_file_on", { file });
    return new FileParentMailer(file);
  }
  return new PlunkParentMailer();
}
