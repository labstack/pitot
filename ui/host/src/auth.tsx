import { AuthFrame, CopyCode, DataState, EmailCodeSignIn, Notice, PageHeader, type SignInPending } from "@labstack/ui";
import { Anchor, Button, Stack, Text, TextInput, Title } from "@mantine/core";
import { ArrowRight, UserPlus } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { createContext, FormEvent, ReactNode, useContext, useEffect, useRef, useState } from "react";
import {
  browserViewerFromMe,
  BrowserViewer,
  clearPendingEmailCode,
  oauthReturnTo,
  oidcReturnTo,
  readPendingEmailCode,
  unauthorizedEvent,
  writePendingEmailCode,
} from "./auth-session";
import { BrandMark } from "./brand";
import { docs } from "../../links";

export { authorizedFetch, logout } from "./auth-session";

export type Status = {
  setup_required: boolean;
  auth_mode: "local" | "oidc";
  agent_available: boolean;
  smtp_configured: boolean;
  self_signup: boolean;
  account_ownership: "local" | "identity_provider_roles" | "identity_provider_roles_no_provisioning" | "identity_provider_directory";
};
type SetupResult = { status: string; ingest_token?: string; ingest_header_name?: string; suggested_endpoint?: string };
const RuntimeStatusContext = createContext<Status | null>(null);

export function useRuntimeStatus(): Status {
  const status = useContext(RuntimeStatusContext);
  if (!status) throw new Error("Pitot runtime status is unavailable");
  return status;
}

export type Viewer = { id: string; email: string; display_name: string; status: "active" | "suspended"; role: string };
const ViewerContext = createContext<Viewer | null>(null);

export function useViewer(): Viewer {
  const viewer = useContext(ViewerContext);
  if (!viewer) throw new Error("Pitot viewer is unavailable");
  return viewer;
}

function viewerFromMe(user: unknown): Viewer | null {
  if (!user || typeof user !== "object") return null;
  const record = user as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id === "") return null;
  if (record.status !== "active" && record.status !== "suspended") return null;
  return {
    id: record.id,
    email: typeof record.email === "string" ? record.email : "",
    display_name: typeof record.display_name === "string" ? record.display_name : "",
    status: record.status,
    role: typeof record.role === "string" ? record.role : "",
  };
}

function authRequestError(path: string, status?: number, reason?: string, runtime?: Status | null) {
  switch (path) {
    case "/api/auth/status":
      return "Authentication status could not be loaded. Reload the page to try again.";
    case "/api/auth/link/verify": {
      if (status === 401 && reason === "user not found or suspended") return "This account cannot sign in. Contact your administrator.";
      const recovery = runtime?.auth_mode === "oidc" ? "Sign in with SSO or ask your operator for a new link."
        : runtime?.auth_mode === "local" && runtime.smtp_configured ? "Request a new link or sign in by email."
        : "Ask your operator for a new link.";
      const message = status === 401 ? "That sign-in link has expired or is invalid." : "The sign-in link could not be verified.";
      return `${message} ${recovery}`;
    }
    case "/api/auth/code/send":
      if (status === 429) return "Too many codes were requested. Wait a moment before trying again.";
      if (status === 503) return "Email delivery is unavailable. Contact your Pitot administrator.";
      if (status === 400) return "We couldn’t send a sign-in code. Check the email address and try again.";
      return "We couldn’t send a sign-in code. Try again in a moment.";
    case "/api/auth/code/verify":
      if (status === 401 && reason === "user not found or suspended") return "This account cannot sign in. Contact your administrator.";
      if (status === 401) return "That code is wrong or has expired. Try again or request a new code.";
      return "The code could not be verified. Try again.";
    case "/api/auth/setup":
      if (status === 410 && reason?.includes("SCIM")) return "Browser setup is disabled. Ask your identity administrator to provision an account.";
      if (status === 410) return "The setup window has closed. Restart Pitot to get a new setup token.";
      if (reason === "setup already complete") return "Setup was completed in another request. Ask the existing administrator for access.";
      if (reason === "failed to create session" || reason === "failed to issue ingest token") {
        return "The admin account was created. Reload the page and sign in.";
      }
      if (status === 403) return "Check that the setup token is current and setup is still required.";
      if (status === 400 || reason === "failed to create admin") return "The admin account could not be created. Check the setup details and try again.";
      return "Setup could not finish. Reload the page to check whether setup is still required.";
    default:
      return "Try again in a moment.";
  }
}

async function jsonRequest(path: string, body?: unknown, runtime?: Status | null) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  }).catch(() => undefined);
  const payload = await response?.json().catch(() => ({}));
  if (!response?.ok) {
    const reason = typeof payload?.message === "string" ? payload.message : undefined;
    throw new Error(authRequestError(path, response?.status, reason, runtime));
  }
  return payload;
}

// The setup credential is delivered in the URL printed at first boot. Reading
// it stays pure so a re-invoked state initializer cannot lose it; stripping it
// from the address bar happens in an effect, so it does not linger in history,
// screenshots, or a shared screen.
function readSetupTokenFromURL(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("setup_token") ?? "";
}

function readLoginTokenFromURL(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("login_token") ?? "";
}

export default function AuthGate({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status | null>(null);
  const [statusReady, setStatusReady] = useState(false);
  const [viewer, setViewer] = useState<BrowserViewer>("none");
  const [account, setAccount] = useState<Viewer | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [setupToken, setSetupToken] = useState(readSetupTokenFromURL);
  const [loginToken, setLoginToken] = useState(readLoginTokenFromURL);
  const [initialPending] = useState(() => {
    if (readSetupTokenFromURL() || readLoginTokenFromURL()) {
      clearPendingEmailCode();
      return null;
    }
    return readPendingEmailCode();
  });
  const [email, setEmail] = useState(() => initialPending?.email ?? "");
  const [displayName, setDisplayName] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(() => initialPending !== null);
  const [expiresAt, setExpiresAt] = useState(() => initialPending?.expiresAt ?? 0);
  const [resendAt, setResendAt] = useState(() => initialPending?.resendAt ?? 0);
  const [now, setNow] = useState(() => Date.now());
  const [signInPending, setSignInPending] = useState<SignInPending>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [setupResult, setSetupResult] = useState<SetupResult | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const codeFlowEpoch = useRef(0);
  const returnTo = oauthReturnTo();
  const authenticated = viewer === "user";

  function resetPendingCode(clearEmail = false, cancelInFlight = true) {
    if (cancelInFlight) codeFlowEpoch.current += 1;
    clearPendingEmailCode();
    setCodeSent(false);
    setCode("");
    setExpiresAt(0);
    setResendAt(0);
    if (clearEmail) setEmail("");
  }

  async function loadAccount() {
    const response = await fetch("/api/auth/me", { credentials: "same-origin" });
    if (!response.ok) { setViewer("none"); setAccount(null); return; }
    const user = await response.json().catch(() => null);
    const nextViewer = browserViewerFromMe(user);
    if (nextViewer === "user") resetPendingCode(true);
    setViewer(nextViewer);
    setAccount(viewerFromMe(user));
  }

  // After a login the session is known to exist; a failed reload must not
  // undo it, so this only fills in the account.
  async function refreshAccount() {
    try {
      const response = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (!response.ok) return;
      setAccount(viewerFromMe(await response.json().catch(() => null)));
    } catch {
      // The typed email stands in until the next boot.
    }
  }

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("setup_token") && !url.searchParams.has("login_token")) return;
    url.searchParams.delete("setup_token");
    url.searchParams.delete("login_token");
    void navigate({ href: url.pathname + url.search + url.hash, replace: true });
  }, [navigate]);

  useEffect(() => {
    jsonRequest("/api/auth/status")
      .then((value) => {
        const nextStatus = value as Status;
        if (nextStatus.setup_required || nextStatus.auth_mode === "oidc" || !nextStatus.smtp_configured) {
          resetPendingCode(true);
        }
        setStatus(nextStatus);
      })
      .catch((value) => {
        setResendAt(0);
        setError(String(value));
      })
      .finally(() => setStatusReady(true));
    loadAccount().catch(() => setViewer("none")).finally(() => setSessionReady(true));
    // The session is gone, so the account that came with it is gone too:
    // leaving it behind would name the signed-out viewer on the next sign-in
    // screen and in whatever renders before the fresh account arrives.
    const handleUnauthorized = () => {
      resetPendingCode();
      setViewer("none");
      setAccount(null);
    };
    window.addEventListener(unauthorizedEvent, handleUnauthorized);
    return () => window.removeEventListener(unauthorizedEvent, handleUnauthorized);
  }, []);

  useEffect(() => {
    if (!sessionReady || !statusReady || viewer !== "none" || !loginToken) return;
    resetPendingCode(true);
    setBusy(true);
    setError("");
    jsonRequest("/api/auth/link/verify", { token: loginToken }, status)
      .then(() => { setViewer("user"); void refreshAccount(); })
      .catch((value) => setError(value instanceof Error ? value.message : String(value)))
      .finally(() => { setLoginToken(""); setBusy(false); });
  }, [loginToken, sessionReady, statusReady, status, viewer]);

  useEffect(() => {
    if (authenticated && sessionReady && returnTo) window.location.replace(returnTo);
  }, [authenticated, returnTo, sessionReady]);

  // The resend cooldown is a wall-clock deadline rather than a tick count, so a
  // backgrounded tab cannot stall it. The ticker exists only for the countdown:
  // it never starts without a live deadline and stops itself at the deadline, so
  // no interval outlives the code step. Focus and visibility changes recheck
  // whether a restored code expired while the user was away in their mail client.
  useEffect(() => {
    if (!codeSent) return;
    const expirePending = () => {
      if (signInPending === "resend") return;
      resetPendingCode(false, false);
    };
    const syncPending = () => {
      const current = Date.now();
      if (expiresAt > 0 && expiresAt <= current) {
        expirePending();
        return;
      }
      setNow(current);
    };
    const current = Date.now();
    if (expiresAt > 0 && expiresAt <= current) {
      expirePending();
      return;
    }
    if (resendAt > 0 && resendAt <= current) {
      setNow((prev) => (prev < resendAt ? current : prev));
    }
    let timer: ReturnType<typeof setInterval> | null = null;
    if (resendAt > current) {
      timer = setInterval(() => {
        const tick = Date.now();
        if (expiresAt > 0 && tick >= expiresAt) {
          if (timer !== null) clearInterval(timer);
          expirePending();
          return;
        }
        setNow(tick);
        if (tick >= resendAt && timer !== null) clearInterval(timer);
      }, 1000);
    }
    window.addEventListener("focus", syncPending);
    document.addEventListener("visibilitychange", syncPending);
    return () => {
      if (timer !== null) clearInterval(timer);
      window.removeEventListener("focus", syncPending);
      document.removeEventListener("visibilitychange", syncPending);
    };
  }, [codeSent, expiresAt, resendAt, signInPending]);
  const resendWait = Math.max(0, Math.ceil((resendAt - now) / 1000));

  if (setupResult?.ingest_token) {
    return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>} size="lg"><Stack gap="lg">
      <PageHeader eyebrow="Setup complete" title="Save your ingest token" />
      <Text c="dimmed">Pitot shows this token once. Store it with your collector secrets before continuing.</Text>
      <CopyCode title="OTLP endpoint" value={setupResult.suggested_endpoint ?? window.location.origin} label="Copy endpoint" />
      <CopyCode title="Header" value={`${setupResult.ingest_header_name ?? "Authorization"}: Bearer ${setupResult.ingest_token}`} label="Copy header" />
      <CopyCode title="Ingest token" value={setupResult.ingest_token} label="Copy token only" />
      <Button rightSection={<ArrowRight />} onClick={() => { setViewer("user"); setSetupResult(null); void refreshAccount(); }}>Continue to Pitot</Button>
    </Stack></AuthFrame>;
  }

  if (!sessionReady || !statusReady || loginToken) return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>}><DataState state="loading" loadingLabel="Loading sign-in" rows={4} /></AuthFrame>;
  if (!status) return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>}><Stack gap="lg"><PageHeader title="Pitot is unavailable" /><Notice tone="danger">{error || "Authentication status could not be loaded."}</Notice></Stack></AuthFrame>;
  if (authenticated && returnTo) return null;
  if (authenticated) return <RuntimeStatusContext.Provider value={status}>
    <ViewerContext.Provider value={account ?? { id: "", email, display_name: displayName, status: "active", role: "" }}>{children}</ViewerContext.Provider>
  </RuntimeStatusContext.Provider>;

  if (status && !status.setup_required && status.auth_mode === "oidc") {
    const oidcReturn = oidcReturnTo();
    const target = oidcReturn ? `/api/auth/oidc/start?return_to=${encodeURIComponent(oidcReturn)}` : "/api/auth/oidc/start";
    return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>}><Stack gap="xl">
      <Stack gap={8}><Title order={1} size="h2">Sign in to Pitot</Title><Text size="sm" c="dimmed">Use your organization’s identity provider to continue.</Text></Stack>
      {error && <Notice tone="danger">{error}</Notice>}
      <Button component="a" href={target} size="md" radius="md" rightSection={<ArrowRight />}>Continue with SSO</Button>
    </Stack></AuthFrame>;
  }

  async function sendCode() {
    if (busy || !status?.smtp_configured || (codeSent && resendWait > 0)) return;
    const epoch = codeFlowEpoch.current;
    setBusy(true);
    setSignInPending(codeSent ? "resend" : "send");
    setError("");
    try {
      await jsonRequest("/api/auth/code/send", { email });
      if (codeFlowEpoch.current !== epoch) return;
      const sentAt = Date.now();
      const pending = writePendingEmailCode(email, sentAt);
      setEmail(pending.email);
      setCodeSent(true);
      setCode("");
      setExpiresAt(pending.expiresAt);
      setResendAt(pending.resendAt);
      setNow(sentAt);
    } catch (value) {
      if (codeFlowEpoch.current !== epoch) return;
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
      setSignInPending(null);
    }
  }

  async function verifyCode(value: string) {
    if (busy || value.length !== 6) return;
    setBusy(true);
    setSignInPending("verify");
    setError("");
    try {
      await jsonRequest("/api/auth/code/verify", { email, code: value });
      setViewer("user");
      // A later re-authentication in the same tab starts on the email step
      // rather than remounting on a stale code step, and clearing the deadline
      // stops the countdown ticker now instead of when it would have expired.
      resetPendingCode();
      void refreshAccount();
    } catch (cause) {
      setCode("");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setSignInPending(null);
    }
  }

  function changeEmail() {
    resetPendingCode();
    setError("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await jsonRequest("/api/auth/setup", { email, display_name: displayName, setup_token: setupToken }) as SetupResult;
      clearPendingEmailCode();
      if (result.ingest_token) setSetupResult(result); else { setViewer("user"); void refreshAccount(); }
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  }

  if (!status.setup_required) return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>}>
    <fieldset disabled={!status.smtp_configured} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <EmailCodeSignIn
        step={codeSent ? "code" : "email"}
        title="Sign in to Pitot"
        description={!status.smtp_configured ? "Email delivery is not configured. Ask the operator to run pitot login-link with your email address." : status.self_signup ? "We'll email you a 6-digit code. New here? This creates your account." : "We'll email you a 6-digit code."}
        email={email} onEmailChange={setEmail} inputRef={emailInput} onSendCode={() => { if (emailInput.current?.reportValidity()) void sendCode(); }}
        code={code} onCodeChange={setCode} onVerify={value => void verifyCode(value)}
        onChangeEmail={changeEmail} onResend={() => void sendCode()} resendIn={resendWait}
        pending={signInPending} error={error || undefined}
        stepLabels={false} expiresInMinutes={5}
        codeNote="Codes expire in 5 minutes. Check your spam folder if the email hasn’t arrived."
        labels={{ continue: "Continue with email", verify: "Verify code", resend: "Resend code", changeEmail: "Change email", codeSent: () => <>Enter the code sent to <Text span inherit fw={700}>{email}</Text>.</>, resendIn: countdown => `Resend in ${countdown}` }}
      />
    </fieldset>
  </AuthFrame>;

  return <AuthFrame surface="plain" brand={<BrandMark />} footer={<Anchor href={docs.home} size="xs" target="_blank" rel="noopener noreferrer">Docs</Anchor>}><Stack gap="xl">
    <Stack gap={8}><Title order={1} size="h2">Create the first admin</Title><Text size="sm" c="dimmed">Use the one-time token printed by the Pitot process.</Text></Stack>
    <form onSubmit={submit}><Stack gap="md">
      <TextInput size="md" label="Email" placeholder="you@company.com" type="email" required value={email} onChange={event => setEmail(event.currentTarget.value)} autoFocus />
      <TextInput size="md" label="Display name" placeholder="Your display name" value={displayName} onChange={event => setDisplayName(event.currentTarget.value)} />
      <TextInput size="md" label="Setup token" placeholder="Paste the token from the startup log" required value={setupToken} onChange={event => setSetupToken(event.currentTarget.value)} autoComplete="one-time-code" />
      {error && <Notice tone="danger">{error}</Notice>}
      <Button type="submit" size="md" loading={busy} leftSection={<UserPlus />}>Create admin</Button>
    </Stack></form>
  </Stack></AuthFrame>;
}
