// Folkfork game kit 1.0.1. A copy: change it in multiverse_games/shared/game-kit.
export interface BugKind { slug: string; emoji: string; label: string }
export const BUG_KINDS: BugKind[];
export const MIN_TEXT: number;
export const MAX_TEXT: number;
export function folkforkMode(win?: unknown): string;
export function feedbackHost(hostname?: string): string;
export interface BugReportBody { game: string; category: string; text: string; page?: string; version?: string }
export type SendResult = { ok: true } | { ok: false; message: string };
export function sendReport(body: BugReportBody, o?: { fetchImpl?: typeof fetch; host?: string }): Promise<SendResult>;
export interface BugReport { available(): boolean; open(): boolean; close(): void; isOpen(): boolean; remove(): void }
export function mountBugReport(o: {
  game: string; version?: string; screen?: () => string; allowed?: () => boolean; note?: string;
  onOpen?: () => void; onClose?: () => void; onSent?: (kind: string) => void;
  doc?: Document; send?: (body: BugReportBody) => Promise<SendResult>;
}): BugReport;
