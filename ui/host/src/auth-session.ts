import { ApiError } from "./api-error";

export const unauthorizedEvent = "pitot:unauthorized";

const ingestTokensPath = "/settings/ingest";
const pendingEmailCodeKey = "pitot:pending-email-code";
const emailCodeTTL = 5 * 60_000;
const emailCodeResendCooldown = 30_000;

interface PendingEmailCode {
  email: string;
  expiresAt: number;
  resendAt: number;
}

function persistPendingEmailCode(entry: PendingEmailCode): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(pendingEmailCodeKey, JSON.stringify(entry));
  } catch {
    // Storage restrictions fall back to in-memory state.
  }
}

export function readPendingEmailCode(now = Date.now()): PendingEmailCode | null {
  if (typeof window === "undefined") return null;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(pendingEmailCodeKey);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingEmailCode>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.email !== "string" ||
      parsed.email.trim() === "" ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      typeof parsed.resendAt !== "number" ||
      !Number.isFinite(parsed.resendAt) ||
      parsed.expiresAt <= now
    ) {
      clearPendingEmailCode();
      return null;
    }
    const normalized: PendingEmailCode = {
      email: parsed.email.trim(),
      expiresAt: Math.min(parsed.expiresAt, now + emailCodeTTL),
      resendAt: Math.min(parsed.resendAt, now + emailCodeResendCooldown),
    };
    if (
      normalized.email !== parsed.email ||
      normalized.expiresAt !== parsed.expiresAt ||
      normalized.resendAt !== parsed.resendAt
    ) {
      persistPendingEmailCode(normalized);
    }
    return normalized;
  } catch {
    clearPendingEmailCode();
    return null;
  }
}

export function writePendingEmailCode(email: string, sentAt = Date.now()): PendingEmailCode {
  const entry: PendingEmailCode = {
    email: email.trim(),
    expiresAt: sentAt + emailCodeTTL,
    resendAt: sentAt + emailCodeResendCooldown,
  };
  persistPendingEmailCode(entry);
  return entry;
}

export function clearPendingEmailCode(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(pendingEmailCodeKey);
  } catch {
    // Ignore storage restrictions.
  }
}

export function oauthReturnTo(): string {
  const value = new URLSearchParams(window.location.search).get("return_to");
  if (!value) return "";
  const target = new URL(value, window.location.origin);
  if (target.origin !== window.location.origin) return "";
  if (target.pathname !== "/api/auth/oauth/authorize" && target.pathname !== ingestTokensPath) return "";
  return `${target.pathname}${target.search}`;
}

/** The path an OIDC sign-in should return to: an explicit return_to, or the
 *  ingest token page when that is where the visitor arrived signed out. */
export function oidcReturnTo(): string {
  return oauthReturnTo() || (window.location.pathname === ingestTokensPath ? ingestTokensPath : "");
}

export type BrowserViewer = "none" | "user";

export function browserViewerFromMe(user: unknown): BrowserViewer {
  if (!user || typeof user !== "object" || !("id" in user)) return "none";
  if (typeof user.id !== "string" || user.id === "") return "none";
  return "user";
}

function clearSession() {
  clearPendingEmailCode();
  window.dispatchEvent(new Event(unauthorizedEvent));
}

export async function authorizedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Pitot-Request", "1");
  const response = await fetch(input, { ...init, headers, credentials: "same-origin" });
  if (response.status === 401) clearSession();
  if (response.status === 403) {
    const payload = await response.clone().json().catch(() => ({})) as { code?: string; message?: string };
    throw new ApiError(payload.message ?? "You do not have permission to perform this action.", response.status, [], payload.code ?? "");
  }
  return response;
}

export async function logout() {
  const response = await authorizedFetch("/api/auth/logout", { method: "POST" });
  if (!response.ok && response.status !== 401) {
    throw new Error("Sign-out failed — your session is still active.");
  }
  if (response.status !== 401) clearSession();
  window.location.assign("/");
}
