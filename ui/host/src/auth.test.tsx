import { within } from "@testing-library/dom";
import { MantineProvider } from "@mantine/core";
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AuthGate, { useViewer } from "./auth";

declare global {
  interface Window { happyDOM: { setURL(url: string): void } }
}

const fetchMock = vi.fn<typeof fetch>();
const returnTo = "/api/auth/oauth/authorize?client_id=test-client&state=test-state";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function authResponse(input: RequestInfo | URL, user: unknown, userStatus = 200) {
  const path = String(input);
  if (path === "/api/auth/status") {
    return json({ setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: false });
  }
  if (path === "/api/auth/me") return json(user, userStatus);
  throw new Error(`unexpected request: ${path}`);
}

describe("AuthGate OAuth return", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    window.happyDOM.setURL(`https://pitot.example.com/?return_to=${encodeURIComponent(returnTo)}`);
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    window.happyDOM.setURL("https://pitot.example.com/");
  });

  async function mountSignIn() {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const app = createRootRoute({ component: () => <AuthGate><div>Pitot application</div></AuthGate> });
    const index = createRoute({ getParentRoute: () => app, path: "/", component: () => null });
    const router = createRouter({ routeTree: app.addChildren([index]) });
    await act(async () => root.render(<MantineProvider><RouterProvider router={router} /></MantineProvider>));
    return { root, ui: within(container) };
  }

  it("offers SSO recovery for an expired OIDC sign-in link", async () => {
    window.happyDOM.setURL("https://pitot.example.com/?login_token=expired-link");
    fetchMock.mockImplementation(async input => {
      if (String(input) === "/api/auth/status") return json({ setup_required: false, auth_mode: "oidc", smtp_configured: false });
      if (String(input) === "/api/auth/link/verify") return json({ message: "invalid or expired login link" }, 401);
      return authResponse(input, { message: "not authenticated" }, 401);
    });
    const { root, ui } = await mountSignIn();
    try {
      expect(await ui.findByRole("link", { name: "Continue with SSO" })).toBeTruthy();
      const alert = await ui.findByRole("alert");
      expect(alert.textContent).toContain("Sign in with SSO");
      expect(alert.textContent).not.toContain("sign in by email");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    [false, "Ask your operator for a new link."],
    [true, "Request a new link or sign in by email."],
  ])("uses available recovery for an expired local link with SMTP configured=%s", async (smtpConfigured, recovery) => {
    window.happyDOM.setURL("https://pitot.example.com/?login_token=expired-link");
    fetchMock.mockImplementation(async input => {
      if (String(input) === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", smtp_configured: smtpConfigured });
      if (String(input) === "/api/auth/link/verify") return json({ message: "invalid or expired login link" }, 401);
      return authResponse(input, { message: "not authenticated" }, 401);
    });
    const { root, ui } = await mountSignIn();
    try {
      const alert = await ui.findByRole("alert");
      expect(alert.textContent).toContain(`That sign-in link has expired or is invalid. ${recovery}`);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["local", "oidc"])("reports account access when a sign-in link is rejected in %s mode", async authMode => {
    window.happyDOM.setURL("https://pitot.example.com/?login_token=account-link");
    fetchMock.mockImplementation(async input => {
      if (String(input) === "/api/auth/status") return json({ setup_required: false, auth_mode: authMode, smtp_configured: false });
      if (String(input) === "/api/auth/link/verify") return json({ message: "user not found or suspended" }, 401);
      return authResponse(input, { message: "not authenticated" }, 401);
    });
    const { root, ui } = await mountSignIn();
    try {
      const alert = await ui.findByRole("alert");
      expect(alert.textContent).toContain("This account cannot sign in. Contact your administrator.");
      expect(alert.textContent).not.toContain("expired or is invalid");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    [503, "email delivery unavailable", "Email delivery is unavailable. Contact your Pitot administrator."],
    [400, "invalid email address", "Check the email address and try again."],
  ])("gives the appropriate recovery after email-code send returns %s", async (status, message, recovery) => {
    fetchMock.mockImplementation(async input => String(input) === "/api/auth/code/send"
      ? json({ message }, status)
      : authResponse(input, { message: "not authenticated" }, 401));
    const { root, ui } = await mountSignIn();
    try {
      const email = await ui.findByRole<HTMLInputElement>("textbox", { name: "Email" });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(email, "v@example.com");
        email.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      });
      await act(async () => ui.getByRole("button", { name: "Continue with email" }).click());
      const alert = await ui.findByRole("alert");
      expect(alert.textContent).toContain(recovery);
      if (status === 503) expect(alert.textContent).not.toContain("Check the email address");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["failed to create session", 500, "The admin account was created. Reload the page and sign in."],
    ["failed to issue ingest token", 500, "The admin account was created. Reload the page and sign in."],
    ["setup already complete", 403, "Setup was completed in another request. Ask the existing administrator for access."],
  ])("gives the appropriate recovery after setup returns %s", async (message, status, recovery) => {
    fetchMock.mockImplementation(async input => {
      if (String(input) === "/api/auth/status") return json({ setup_required: true, auth_mode: "local", smtp_configured: true });
      if (String(input) === "/api/auth/setup") return json({ message }, status);
      return authResponse(input, { message: "not authenticated" }, 401);
    });
    const { root, ui } = await mountSignIn();
    try {
      const submit = await ui.findByRole("button", { name: "Create admin" });
      await act(async () => submit.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      const alert = await ui.findByRole("alert");
      expect(alert.textContent).toContain(recovery);
      expect(alert.textContent).not.toContain("try again");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows login instead of redirecting without an account session", async () => {
    fetchMock.mockImplementation(async (input) => authResponse(input, { message: "not authenticated" }, 401));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><div>Pitot application</div></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in"));
    expect(document.body.textContent).not.toContain("Sign in to investigate");
    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toContain("return_to=");
    expect(document.body.textContent).not.toContain("Pitot application");

    await act(async () => root.unmount());
  });

  it("tells new visitors that email sign-in creates an account when self-signup is enabled", async () => {
    window.happyDOM.setURL("https://pitot.example.com/");
    fetchMock.mockImplementation(async (input) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: true });
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      throw new Error(`unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><div>Pitot application</div></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in to Pitot"));
    expect(document.body.textContent).toContain("New here? This creates your account.");
    await act(async () => root.unmount());
  });

  it("redirects a persisted user to OAuth authorization", async () => {
    fetchMock.mockImplementation(async (input) => authResponse(input, {
      id: "user-123",
      role: "admin",
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><div>Pitot application</div></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(window.location.pathname).toBe("/api/auth/oauth/authorize"));
    expect(window.location.search).toBe("?client_id=test-client&state=test-state");

    await act(async () => root.unmount());
  });

  it("renders the app for a persisted viewer outside the OAuth flow", async () => {
    window.happyDOM.setURL("https://pitot.example.com/");
    fetchMock.mockImplementation(async (input) => authResponse(input, {
      id: "viewer-123",
      role: "viewer",
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><div>Pitot application</div></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Pitot application"));
    expect(document.body.textContent).not.toContain("Sign in");

    await act(async () => root.unmount());
  });

  it("shows a recoverable error when runtime status cannot be loaded", async () => {
    window.happyDOM.setURL("https://pitot.example.com/");
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === "/api/auth/status") return json({ message: "status unavailable" }, 500);
      if (String(input) === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      throw new Error(`unexpected request: ${String(input)}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><div>Pitot application</div></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Pitot is unavailable"));
    expect(document.body.textContent).toContain("Authentication status could not be loaded.");
    await act(async () => root.unmount());
  });

  it("redeems a login link once and removes the credential from the URL", async () => {
    window.happyDOM.setURL("https://pitot.example.com/login?login_token=one-time-secret");
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", agent_available: false, smtp_configured: false, self_signup: false });
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      if (path === "/api/auth/link/verify" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ token: "one-time-secret" });
        return json({ status: "authenticated" });
      }
      throw new Error(`unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const rootRoute = createRootRoute({
      component: () => <AuthGate><div>Pitot application</div></AuthGate>,
    });
    const loginRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/login",
      component: () => null,
    });
    const testRouter = createRouter({ routeTree: rootRoute.addChildren([loginRoute]) });

    await act(async () => root.render(
      <MantineProvider>
        <RouterProvider router={testRouter} />
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Pitot application"));
    expect(window.location.search).toBe("");
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/auth/link/verify")).toHaveLength(1);

    await act(async () => root.unmount());
  });

  it("exposes the signed-in account through useViewer", async () => {
    window.happyDOM.setURL("https://pitot.example.com/");
    fetchMock.mockImplementation(async (input) => authResponse(input, {
      id: "viewer-123",
      email: "v@example.com",
      display_name: "Vee",
      status: "active",
      role: "viewer",
    }));
    function Probe() {
      const viewer = useViewer();
      return <div>Signed in as {viewer.display_name}: {viewer.email} ({viewer.role}, {viewer.status})</div>;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MantineProvider>
        <AuthGate><Probe /></AuthGate>
      </MantineProvider>,
    ));

    await vi.waitFor(() => expect(document.body.textContent).toContain("Signed in as Vee: v@example.com (viewer, active)"));
    await act(async () => root.unmount());
  });

  it("sets up the first administrator and offers both token copy formats", async () => {
    window.happyDOM.setURL("https://pitot.example.com/");
    let setupBody: unknown;
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: true, auth_mode: "local", agent_available: true, smtp_configured: false, self_signup: false });
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      if (path === "/api/auth/setup") {
        setupBody = JSON.parse(String(init?.body));
        return json({ status: "authenticated", ingest_token: "fixture-ingest-token" });
      }
      throw new Error(`unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<MantineProvider><AuthGate><div>Pitot application</div></AuthGate></MantineProvider>));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Create the first admin"));
    const inputs = document.querySelectorAll<HTMLInputElement>('form input');
    expect(inputs).toHaveLength(3);
    await act(async () => {
      for (const [index, value] of ["admin@example.com", "First Admin", "setup-credential"].entries()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(inputs[index], value);
        inputs[index].dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(setupBody).toEqual({ email: "admin@example.com", display_name: "First Admin", setup_token: "setup-credential" }));
    const view = within(container);
    const copyHeader = await view.findByRole("button", { name: "Copy header" });
    const copyToken = view.getByRole("button", { name: "Copy token only" });
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      await act(async () => copyHeader.click());
      expect(write).toHaveBeenLastCalledWith("Authorization: Bearer fixture-ingest-token");
      await act(async () => copyToken.click());
      expect(write).toHaveBeenLastCalledWith("fixture-ingest-token");
    } finally {
      write.mockRestore();
    }
    await act(async () => root.unmount());
  });

  it("verifies automatically after six digits and offers resend and change email", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    window.happyDOM.setURL("https://pitot.example.com/");
    const posts: Array<{ path: string; body: unknown }> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: false });
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        if (path === "/api/auth/code/send") return json({ code_sent: true });
        if (path === "/api/auth/code/verify") return json({ status: "authenticated" });
      }
      throw new Error(`unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<MantineProvider><AuthGate><div>Pitot application</div></AuthGate></MantineProvider>));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in"));
    expect(document.body.textContent).not.toContain("Sign in to investigate");

    const email = document.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(email, "v@example.com");
      email.dispatchEvent(new InputEvent("input", { bubbles: true, data: "v@example.com", inputType: "insertText" }));
    });
    const send = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Continue with email"));
    await act(async () => send?.click());
    await vi.waitFor(() => expect(posts.map((post) => post.path)).toEqual(["/api/auth/code/send"]));
    expect(document.body.textContent).toContain("Check your email");
    expect(document.body.textContent).toContain("Enter the code sent to v@example.com");
    expect(document.body.textContent).toContain("Codes expire in 5 minutes");

    expect(document.body.textContent).toContain("Resend in 0:30");
    expect(Array.from(document.querySelectorAll<HTMLButtonElement>("button")).some(button => button.textContent === "Resend code")).toBe(false);
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await vi.waitFor(() => expect(Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Resend code")?.disabled).toBe(false));
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(vi.getTimerCount()).toBe(0);

    const change = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Change email"));
    await act(async () => change?.click());
    expect((document.querySelector('input[type="email"]') as HTMLInputElement).disabled).toBe(false);
    expect(document.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);

    const resend2 = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Continue with email"));
    await act(async () => resend2?.click());
    await vi.waitFor(() => expect(posts.map((post) => post.path)).toEqual(["/api/auth/code/send", "/api/auth/code/send"]));

    const cells = Array.from(document.querySelectorAll<HTMLInputElement>('[data-pin-input] input, input[inputmode="numeric"]'));
    expect(cells).toHaveLength(6);
    for (const [index, digit] of ["1", "2", "3", "4", "5", "6"].entries()) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(cells[index], digit);
        cells[index].dispatchEvent(new InputEvent("input", { bubbles: true, data: digit, inputType: "insertText" }));
      });
    }
    await vi.waitFor(() => expect(posts.at(-1)).toEqual({ path: "/api/auth/code/verify", body: { email: "v@example.com", code: "123456" } }));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Pitot application"));

    const settled = posts.length;
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(posts).toHaveLength(settled);
    expect(posts.filter((post) => post.path === "/api/auth/code/send")).toHaveLength(2);
    expect(posts.filter((post) => post.path === "/api/auth/code/verify")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    vi.useRealTimers();
    await act(async () => root.unmount());
  });

  it.each([
    ["invalid or expired code", "That code is wrong or has expired."],
    ["user not found or suspended", "This account cannot sign in. Contact your administrator."],
  ])("explains a rejected code request (%s) and returns focus to the first digit", async (message, recovery) => {
    window.happyDOM.setURL("https://pitot.example.com/");
    const posts: Array<{ path: string; body: unknown }> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: false });
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        if (path === "/api/auth/code/send") return json({ code_sent: true });
        if (path === "/api/auth/code/verify") return json({ message }, 401);
      }
      throw new Error(`unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<MantineProvider><AuthGate><div>Pitot application</div></AuthGate></MantineProvider>));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in"));

    const email = document.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(email, "v@example.com");
      email.dispatchEvent(new InputEvent("input", { bubbles: true, data: "v@example.com", inputType: "insertText" }));
    });
    const send = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Continue with email"));
    await act(async () => send?.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Check your email"));

    const verify = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Verify code"));
    expect(verify()).toBeDefined();
    await act(async () => verify()?.click());
    expect(posts.filter(post => post.path === "/api/auth/code/verify")).toHaveLength(0);

    const cells = Array.from(document.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]'));
    expect(cells).toHaveLength(6);
    for (const [index, digit] of ["1", "2", "3", "4", "5", "6"].entries()) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(cells[index], digit);
        cells[index].dispatchEvent(new InputEvent("input", { bubbles: true, data: digit, inputType: "insertText" }));
      });
    }

    await vi.waitFor(() => expect(document.body.textContent).toContain(recovery));
    const cleared = Array.from(document.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]'));
    expect(cleared.map((cell) => cell.value)).toEqual(["", "", "", "", "", ""]);
    await vi.waitFor(() => expect(document.activeElement).toBe(cleared[0]));
    expect(posts.filter((post) => post.path === "/api/auth/code/verify")).toHaveLength(1);

    await act(async () => root.unmount());
  });

  it("restores the pending verification-code step across a reload until it expires or is cleared", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    window.happyDOM.setURL("https://pitot.example.com/");
    const posts: Array<{ path: string; body: unknown }> = [];
    let authenticated = false;
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json({ setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: false });
      if (path === "/api/auth/me") return authenticated ? json({ id: "user-1", email: "v@example.com", display_name: "Vee", status: "active", role: "admin" }) : json({ message: "not authenticated" }, 401);
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        if (path === "/api/auth/code/send") return json({ code_sent: true });
        if (path === "/api/auth/code/verify") {
          authenticated = true;
          return json({ status: "authenticated" });
        }
      }
      throw new Error(`unexpected request: ${path}`);
    });

    const mountGate = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<MantineProvider><AuthGate><div>Pitot application</div></AuthGate></MantineProvider>));
      return root;
    };

    let root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in"));
    const email = document.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(email, "v@example.com");
      email.dispatchEvent(new InputEvent("input", { bubbles: true, data: "v@example.com", inputType: "insertText" }));
    });
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Continue with email"))?.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Check your email"));

    // Simulate reload 10s later while the user was in their mail client.
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    await act(async () => { vi.advanceTimersByTime(10_000); });

    root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Enter the code sent to v@example.com"));
    expect(document.body.textContent).toContain("Resend in 0:20");

    // Simulate another reload at t+45s (past resend cooldown, within 5m code TTL).
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    await act(async () => { vi.advanceTimersByTime(35_000); });

    root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Enter the code sent to v@example.com"));
    expect(Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Resend code")?.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const cells = Array.from(document.querySelectorAll<HTMLInputElement>('[data-pin-input] input, input[inputmode="numeric"]'));
    expect(cells).toHaveLength(6);
    for (const [index, digit] of ["6", "5", "4", "3", "2", "1"].entries()) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(cells[index], digit);
        cells[index].dispatchEvent(new InputEvent("input", { bubbles: true, data: digit, inputType: "insertText" }));
      });
    }
    await vi.waitFor(() => expect(posts.at(-1)).toEqual({ path: "/api/auth/code/verify", body: { email: "v@example.com", code: "654321" } }));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Pitot application"));
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();

    await act(async () => root.unmount());
  });

  it("drops an expired pending code on reload and clears stale state for setup, OIDC, or login links", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    window.happyDOM.setURL("https://pitot.example.com/");
    let statusPayload = { setup_required: false, auth_mode: "local", agent_available: true, smtp_configured: true, self_signup: false };
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status") return json(statusPayload);
      if (path === "/api/auth/me") return json({ message: "not authenticated" }, 401);
      if (init?.method === "POST" && path === "/api/auth/code/send") return json({ code_sent: true });
      if (init?.method === "POST" && path === "/api/auth/link/verify") return json({ message: "invalid or expired login link" }, 401);
      throw new Error(`unexpected request: ${path}`);
    });

    const mountGate = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<StrictMode><MantineProvider><AuthGate><div>Pitot application</div></AuthGate></MantineProvider></StrictMode>));
      return root;
    };

    let root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in"));
    const email = document.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(email, "stale@example.com");
      email.dispatchEvent(new InputEvent("input", { bubbles: true, data: "stale@example.com", inputType: "insertText" }));
    });
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Continue with email"))?.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Check your email"));

    // Reloading at or after the 5-minute code lifetime drops back to the email step cleanly.
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(vi.getTimerCount()).toBe(0);

    root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Continue with email"));
    expect(document.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();
    await act(async () => root.unmount());
    document.body.innerHTML = "";

    // Reloading when resendAt has just passed unlocks Resend code immediately under StrictMode,
    // and returning focus after expiresAt clears the expired code step.
    sessionStorage.setItem("pitot:pending-email-code", JSON.stringify({
      email: "stale@example.com",
      expiresAt: Date.now() + 120_000,
      resendAt: Date.now(),
    }));
    root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Enter the code sent to stale@example.com"));
    expect(Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Resend code")?.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(120_000);
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Continue with email"));
    expect(document.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();
    await act(async () => root.unmount());
    document.body.innerHTML = "";

    // Navigating with a failed login_token clears any pending email-code step so link errors render on the email step.
    sessionStorage.setItem("pitot:pending-email-code", JSON.stringify({
      email: "stale@example.com",
      expiresAt: Date.now() + 120_000,
      resendAt: Date.now() + 10_000,
    }));
    window.happyDOM.setURL("https://pitot.example.com/?login_token=expired-link");
    const rootRoute = createRootRoute({ component: () => <AuthGate><div>Pitot application</div></AuthGate> });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null });
    const testRouter = createRouter({ routeTree: rootRoute.addChildren([indexRoute]) });
    const routerContainer = document.createElement("div");
    document.body.append(routerContainer);
    const routerRoot = createRoot(routerContainer);
    await act(async () => routerRoot.render(<MantineProvider><RouterProvider router={testRouter} /></MantineProvider>));
    await vi.waitFor(() => expect(document.body.textContent).toContain("That sign-in link has expired or is invalid."));
    expect(document.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();
    await act(async () => routerRoot.unmount());
    document.body.innerHTML = "";
    window.happyDOM.setURL("https://pitot.example.com/");

    // Seed a live pending entry and verify setup mode clears it without pre-filling the setup email field.
    sessionStorage.setItem("pitot:pending-email-code", JSON.stringify({
      email: "stale@example.com",
      expiresAt: Date.now() + 120_000,
      resendAt: Date.now() + 10_000,
    }));
    statusPayload = { setup_required: true, auth_mode: "local", agent_available: true, smtp_configured: false, self_signup: false };

    root = await mountGate();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Create the first admin"));
    expect((document.querySelector('input[type="email"]') as HTMLInputElement).value).toBe("");
    expect(sessionStorage.getItem("pitot:pending-email-code")).toBeNull();

    await act(async () => root.unmount());
  });
});
