import { LoadingSkeleton } from "./loading-skeleton";
import { Timestamp } from "./timestamp";
import { BreadcrumbNav, ConfirmDialog, DataState, KeyValueList, NavItem, Notice, PageHeader } from "@labstack/ui";
import { Anchor, Box, Button, Group, Paper, Stack, Text } from "@mantine/core";
import { useHash } from "@mantine/hooks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { getJSON } from "./api";
import { usePitotApp } from "./app-context";
import { authorizedFetch, useRuntimeStatus, useViewer } from "./auth";
import { ConnectTelemetry, IngestTokens, IngestTokensSummary } from "./connect-telemetry";
import { followLink } from "./navigation";
import { docs } from "../../links";
import "./settings.css";

type OAuthConnection = {
  client_id: string;
  client_name: string;
  connected_at: string;
  refreshed_at: string;
  scope: string;
};

const agentsQueryKey = ["settings", "oauth", "connections"] as const;

function ConnectedAgents() {
  const queryClient = useQueryClient();
  const agents = useQuery({ queryKey: agentsQueryKey, queryFn: () => getJSON<{ connections: OAuthConnection[] }>("/api/auth/oauth/connections") });
  const [selected, setSelected] = useState<OAuthConnection | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const disconnect = useMutation({
    onMutate: async () => {
      setAnnouncement("");
      await queryClient.cancelQueries({ queryKey: agentsQueryKey });
    },
    mutationFn: async (agent: OAuthConnection) => {
      const response = await authorizedFetch(`/api/auth/oauth/connections/${encodeURIComponent(agent.client_id)}/revoke`, { method: "POST" });
      if (!response.ok) throw new Error("Pitot could not disconnect this agent. Try again.");
    },
    onSuccess: (_, agent) => {
      queryClient.setQueryData<{ connections: OAuthConnection[] }>(agentsQueryKey, (data) => data && ({ connections: data.connections.filter((connection) => connection.client_id !== agent.client_id) }));
      setSelected(null);
      setAnnouncement(`${agent.client_name} disconnected.`);
    },
  });

  return <SettingsSection id="connected-agents" title="Connected agents" description="Agents you have authorized to access Pitot through MCP.">
    <Paper withBorder radius="md" p="lg">
      {!agents.data
        ? agents.isLoading
          ? <DataState state="loading" loadingLabel="Loading connected agents" skeleton={<LoadingSkeleton shape="agents" rows={3} />} />
          : <Stack gap="sm" align="flex-start">
              <Notice tone="danger">Pitot could not load your connected agents.</Notice>
              <Button size="compact-sm" variant="light" onClick={() => void agents.refetch()}>Try again</Button>
            </Stack>
        : agents.data.connections.length === 0
          ? <DataState state="empty" empty={{title: "No agents connected.", description: "Authorize an agent to access this workspace.", action: <Anchor href={docs.connect} target="_blank" rel="noopener noreferrer" underline="always">Connect an agent over MCP</Anchor>}} />
          : <Stack gap="md">
              {agents.data.connections.map((agent) => <Group key={agent.client_id} justify="space-between" align="center">
                <Box style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <Text size="sm" fw={600}>{agent.client_name}</Text>
                  <KeyValueList layout="columns" labelWidth="max-content" items={[{ label: "Connected", value: <Timestamp value={agent.connected_at} /> }]} />
                </Box>
                <Button variant="default" size="sm" onClick={() => { disconnect.reset(); setSelected(agent); }} disabled={disconnect.isPending}>Disconnect</Button>
              </Group>)}
            </Stack>}
    </Paper>
    <Text size="sm" c="dimmed" role="status" aria-live="polite">{announcement}</Text>
    <ConfirmDialog opened={selected !== null} onClose={() => { disconnect.reset(); setSelected(null); }} title={`Disconnect ${selected?.client_name ?? "agent"}?`} confirmLabel="Disconnect agent" tone="danger" pending={disconnect.isPending ? "confirm" : null} error={disconnect.isError ? "Pitot could not disconnect this agent. Try again." : undefined} onConfirm={() => selected && disconnect.mutate(selected)}>
      {selected?.client_name} loses access immediately. Your other agents and browser session stay connected. You can authorize the agent again to reconnect.
    </ConfirmDialog>
  </SettingsSection>;
}

const accountOwnershipNotice = {
  identity_provider_roles: { tone: "info", title: "Your identity provider assigns roles", reason: "Change roles in your identity provider. Accounts are created at first sign-in." },
  identity_provider_roles_no_provisioning: { tone: "warning", title: "New users need an account before signing in", reason: "Ask your administrator to set up account provisioning." },
  identity_provider_directory: { tone: "info", title: "Your identity provider manages accounts", reason: "Change accounts and roles in your identity provider." },
} as const;

function SettingsSection({ id, title, description, children }: { id: string; title: string; description?: ReactNode; children: ReactNode }) {
  return <Stack component="section" id={id} tabIndex={-1} className="settings-section" gap="sm">
    <PageHeader order={2} title={title} description={description} />
    {children}
  </Stack>;
}

export default function Settings() {
  const { agentAvailable } = usePitotApp();
  const [hash] = useHash();
  const [hashSelection, selectHashAgain] = useReducer((selection: number) => selection + 1, 0);
  const content = useRef<HTMLDivElement>(null);
  const [endpointOverride, setEndpointOverride] = useState("");
  const [currentSection, setCurrentSection] = useState("telemetry");
  const { account_ownership: ownership } = useRuntimeStatus();
  const canManage = useViewer().role === "admin";
  const account = ownership === "local" ? undefined : accountOwnershipNotice[ownership];

  useEffect(() => {
    const container = content.current;
    if (!container) return;
    const sections = Array.from(container.querySelectorAll<HTMLElement>(".settings-section"));
    let target = sections.find(section => `#${section.id}` === hash);
    let anchorLayout: { top: number; maxScroll: number } | undefined;

    const update = () => {
      const margin = parseFloat(getComputedStyle(sections[0]).scrollMarginTop) || 0;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const scrollY = window.scrollY;
      if (target) {
        const top = Math.round(scrollY + target.getBoundingClientRect().top - margin);
        const offset = Math.min(maxScroll, Math.max(0, top));
        const atAnchor = Math.abs(scrollY - offset) <= 1;
        // The browser can adjust scroll for a layout change before ResizeObserver runs.
        // Compare the layout before treating a changed scroll position as manual scrolling.
        if (anchorLayout?.top !== top || anchorLayout.maxScroll !== maxScroll) {
          anchorLayout = { top, maxScroll };
          if (!atAnchor) window.scrollTo({ top: offset, behavior: "instant" });
        } else if (!atAnchor) {
          target = undefined;
        }
        if (target) {
          setCurrentSection(target.id);
          return;
        }
      }

      const atBottom = scrollY > 0 && scrollY >= maxScroll - 1;
      const section = atBottom ? sections.at(-1) : sections.filter(item => item.getBoundingClientRect().top <= margin + 1).at(-1);
      setCurrentSection(section?.id ?? "telemetry");
    };

    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : undefined;
    observer?.observe(container);
    sections.forEach(section => observer?.observe(section));
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [hash, hashSelection, agentAvailable, account]);

  const sectionLink = (id: string, label: string) => <NavItem label={label} href={`#${id}`} active={currentSection === id} current="location"
    onClick={hash === `#${id}` ? followLink(() => {
      document.getElementById(id)?.focus({ preventScroll: true });
      selectHashAgain();
    }) : undefined} />;

  return <Stack px={{ base: "md", sm: "xl" }} pt="lg" pb="xl" gap="xl">
    <PageHeader title="Settings" description="Manage telemetry connections and authorized agents." />
    <Box className="settings-layout">
      <Stack component="nav" aria-label="Settings sections" className="settings-navigation" gap={4}>
        {sectionLink("telemetry", "Telemetry")}
        <NavItem label="Ingest tokens" active={currentSection === "ingest-tokens"} current="location" renderRoot={props => <Link {...props} to="/settings/ingest" state={{ ingestEndpointOverride: endpointOverride.trim() || undefined }} />} />
        {!agentAvailable && sectionLink("chat", "Chat")}
        {account && sectionLink("user-accounts", "User accounts")}
        {sectionLink("connected-agents", "Connected agents")}
      </Stack>
      <Stack ref={content} gap="xl" className="settings-content">
        <SettingsSection id="telemetry" title="Connect telemetry" description={<>Point an OpenTelemetry collector or SDK at this workspace. See <Anchor href={docs.ingest} underline="always">Sending telemetry</Anchor> for setup instructions.</>}>
          <ConnectTelemetry endpointOverride={endpointOverride} onEndpointOverride={setEndpointOverride} />
        </SettingsSection>
        <SettingsSection id="ingest-tokens" title="Ingest tokens">
          <IngestTokensSummary endpointOverride={endpointOverride} />
        </SettingsSection>
        {!agentAvailable && <SettingsSection id="chat" title="Chat">
          <Notice title="Chat is off" tone="info">
            <Anchor href={docs.chat} underline="always">Set up chat</Anchor> on your server, or <Anchor href={docs.connect} underline="always">connect an agent over MCP</Anchor>.
          </Notice>
        </SettingsSection>}
        {account && <SettingsSection id="user-accounts" title="User accounts">
          <Notice tone={account.tone} title={account.title}>
            {ownership === "identity_provider_roles_no_provisioning" && canManage
              ? <><Anchor href={docs.authentication} underline="always">Set up account provisioning</Anchor> to let new users sign in.</>
              : account.reason}
          </Notice>
        </SettingsSection>}
        <ConnectedAgents />
      </Stack>
    </Box>
  </Stack>;
}

/** /settings/ingest also serves as a sign-in return path. */
export function IngestSettings({ endpointOverride }: { endpointOverride?: string } = {}) {
  return <Stack px={{ base: "md", sm: "xl" }} pt="lg" pb="xl" gap="lg">
    <BreadcrumbNav items={[{ label: "Settings", href: "/settings" }, { label: "Ingest tokens" }]}
      renderLink={({ href }, children) => <Anchor component={Link} to={href} inherit>{children}</Anchor>} />
    <PageHeader title="Ingest tokens" description="Create and revoke the tokens your collectors use to send telemetry." />
    <Stack className="settings-content" gap="sm"><IngestTokens endpointOverride={endpointOverride} /></Stack>
  </Stack>;
}
