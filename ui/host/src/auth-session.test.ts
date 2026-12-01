import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizedFetch,
  browserViewerFromMe,
  clearPendingEmailCode,
  logout,
  oauthReturnTo,
  oidcReturnTo,
  readPendingEmailCode,
  unauthorizedEvent,
  writePendingEmailCode,
} from "./auth-session";
import { ApiError } from "./dashboards/api";

declare global {
  interface Window { happyDOM: { setURL(url: string): void } }
}

const tokenKey = "pitot.access-token";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("oidcReturnTo", () => {
  afterEach(() => window.happyDOM.setURL("http://localhost:3000/"));

  it("returns to the ingest token page when that is where sign-in started", () => {
    window.happyDOM.setURL("http://localhost:3000/settings/ingest");
    expect(oidcReturnTo()).toBe("/settings/ingest");
  });

  it("honors an explicit return path", () => {
    window.happyDOM.setURL(`http://localhost:3000/?return_to=${encodeURIComponent("/settings/ingest")}`);
    expect(oidcReturnTo()).toBe("/settings/ingest");
  });

  it("ignores unrelated pages and off-origin return paths", () => {
    window.happyDOM.setURL("http://localhost:3000/settings");
    expect(oidcReturnTo()).toBe("");
    window.happyDOM.setURL(`http://localhost:3000/?return_to=${encodeURIComponent("https://evil.example/settings/ingest")}`);
    expect(oidcReturnTo()).toBe("");
  });
});

describe("oauthReturnTo", () => {
  function withReturnTo(value: string | null) {
    const url = value === null ? "http://localhost:3000/" : `http://localhost:3000/?return_to=${encodeURIComponent(value)}`;
    window.happyDOM.setURL(url);
  }

  it("accepts the ingest token page as a sign-in return path", () => {
    withReturnTo("/settings/ingest");
    expect(oauthReturnTo()).toBe("/settings/ingest");
  });

  it("returns empty without a return_to parameter", () => {
    withReturnTo(null);
    expect(oauthReturnTo()).toBe("");
  });

  it("accepts the same-origin authorize path", () => {
    withReturnTo("/api/auth/oauth/authorize?client_id=abc&state=xyz");
    expect(oauthReturnTo()).toBe("/api/auth/oauth/authorize?client_id=abc&state=xyz");
  });

  it("rejects an external origin", () => {
    withReturnTo("https://evil.example/api/auth/oauth/authorize");
    expect(oauthReturnTo()).toBe("");
  });

  it("rejects a protocol-relative URL", () => {
    withReturnTo("//evil.example/api/auth/oauth/authorize");
    expect(oauthReturnTo()).toBe("");
  });

  it("rejects other same-origin paths", () => {
    withReturnTo("/dashboards");
    expect(oauthReturnTo()).toBe("");
    withReturnTo("/api/auth/oauth/authorize/../../../admin");
    expect(oauthReturnTo()).toBe("");
  });
});

describe("browserViewerFromMe", () => {
  it("classifies a persisted user session", () => {
    expect(browserViewerFromMe({ id: "user-123" })).toBe("user");
  });

  it("fails closed for malformed responses", () => {
    expect(browserViewerFromMe(null)).toBe("none");
    expect(browserViewerFromMe({})).toBe("none");
    expect(browserViewerFromMe({ id: "" })).toBe("none");
    expect(browserViewerFromMe({ id: 123 })).toBe("none");
  });
});

describe("authorizedFetch", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem(tokenKey, "stale-token");
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("uses same-origin credentials and the browser-mutation header", async () => {
    fetchMock.mockResolvedValueOnce(json({ ok: true }));
    const response = await authorizedFetch("/api/dashboards");
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("Pitot-Request")).toBe("1");
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe("same-origin");
  });

  it("announces a rejected session without retrying", async () => {
    const unauthorized = vi.fn();
    window.addEventListener(unauthorizedEvent, unauthorized);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
    const response = await authorizedFetch("/api/data");
    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(tokenKey)).toBe("stale-token");
    expect(unauthorized).toHaveBeenCalledTimes(1);
    window.removeEventListener(unauthorizedEvent, unauthorized);
  });

  it("surfaces authorization errors without announcing logout", async () => {
    const unauthorized = vi.fn();
    window.addEventListener(unauthorizedEvent, unauthorized);
    fetchMock.mockResolvedValueOnce(json({ code: "forbidden", message: "insufficient permissions" }, 403));
    await expect(authorizedFetch("/api/data")).rejects.toThrow("insufficient permissions");
    fetchMock.mockResolvedValueOnce(json({ code: "forbidden", message: "insufficient permissions" }, 403));
    await expect(authorizedFetch("/api/queries/run")).rejects.toEqual(new ApiError("insufficient permissions", 403, [], "forbidden"));
    fetchMock.mockResolvedValueOnce(new Response("", { status: 503 }));
    expect((await authorizedFetch("/api/data")).status).toBe(503);
    expect(unauthorized).not.toHaveBeenCalled();
    window.removeEventListener(unauthorizedEvent, unauthorized);
  });

  it("treats an already-missing server session as a successful logout", async () => {
    const unauthorized = vi.fn();
    window.addEventListener(unauthorizedEvent, unauthorized);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
    await expect(logout()).resolves.toBeUndefined();
    expect(localStorage.getItem(tokenKey)).toBe("stale-token");
    expect(unauthorized).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/");
    window.removeEventListener(unauthorizedEvent, unauthorized);
  });

  it("keeps local state when server-side logout fails", async () => {
    const unauthorized = vi.fn();
    window.addEventListener(unauthorizedEvent, unauthorized);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(logout()).rejects.toThrow("Sign-out failed — your session is still active.");
    expect(localStorage.getItem(tokenKey)).toBe("stale-token");
    expect(unauthorized).not.toHaveBeenCalled();
    window.removeEventListener(unauthorizedEvent, unauthorized);
  });

  it("clears pending email-code state on unauthorized response and logout", async () => {
    writePendingEmailCode("v@example.com", 1_000);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
    await authorizedFetch("/api/data");
    expect(readPendingEmailCode(2_000)).toBeNull();

    writePendingEmailCode("v@example.com", 1_000);
    fetchMock.mockResolvedValueOnce(json({ ok: true }));
    await logout();
    expect(readPendingEmailCode(2_000)).toBeNull();
  });
});

describe("pending email-code storage", () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => sessionStorage.clear());

  it("persists trimmed email and deadlines within the five-minute code lifetime", () => {
    const written = writePendingEmailCode("  v@example.com  ", 10_000);
    expect(written).toEqual({
      email: "v@example.com",
      expiresAt: 310_000,
      resendAt: 40_000,
    });
    expect(readPendingEmailCode(309_999)).toEqual(written);
  });

  it("expires and removes entries at or past the five-minute code lifetime", () => {
    writePendingEmailCode("v@example.com", 10_000);
    expect(readPendingEmailCode(310_000)).toBeNull();
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();
  });

  it("fails closed and cleans up malformed or incomplete entries", () => {
    for (const bad of [
      "{not-json",
      JSON.stringify(null),
      JSON.stringify({ email: "   ", expiresAt: 999_999, resendAt: 30_000 }),
      JSON.stringify({ email: "v@example.com", expiresAt: "soon", resendAt: 30_000 }),
      JSON.stringify({ email: "v@example.com", expiresAt: 999_999, resendAt: null }),
    ]) {
      sessionStorage.setItem("pitot:pending-email-code", bad);
      expect(readPendingEmailCode(1_000)).toBeNull();
      expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();
    }

    writePendingEmailCode("v@example.com", 1_000);
    clearPendingEmailCode();
    expect(readPendingEmailCode(1_500)).toBeNull();
  });

  it("clamps far-future deadlines against backward clock skew, persists normalized deadlines, and tolerates blocked storage", () => {
    sessionStorage.setItem("pitot:pending-email-code", JSON.stringify({
      email: "  v@example.com  ",
      expiresAt: 99_999_999,
      resendAt: 99_999_999,
    }));
    expect(readPendingEmailCode(1_000)).toEqual({
      email: "v@example.com",
      expiresAt: 301_000,
      resendAt: 31_000,
    });
    expect(readPendingEmailCode(50_000)).toEqual({
      email: "v@example.com",
      expiresAt: 301_000,
      resendAt: 31_000,
    });

    const spy = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("Access is denied", "SecurityError");
    });
    expect(() => writePendingEmailCode("v@example.com", 1_000)).not.toThrow();
    expect(readPendingEmailCode(1_500)).toBeNull();
    expect(() => clearPendingEmailCode()).not.toThrow();
    spy.mockRestore();
  });
});
