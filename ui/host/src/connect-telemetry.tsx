import { LoadingSkeleton } from "./loading-skeleton";
import { Timestamp } from "./timestamp";
import { ConfirmDialog, CopyCode, DataState, Notice, PageHeader } from "@labstack/ui";
import { Anchor, Box, Button, Group, Paper, Stack, Table, Text, TextInput, VisuallyHidden } from "@mantine/core";
import { Plus } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FormEvent, useState } from "react";
import { getJSON } from "./api";
import { authorizedFetch, useViewer } from "./auth";

type IngestSettings = {
  token_required: boolean;
  suggested_endpoint: string;
  tls_configured: boolean;
  header_name: string;
};

type IngestToken = {
  id: string;
  name: string;
  hint: string;
  created_at: string;
  last_used_at: string | null;
};

type IngestTokenList = { tokens: IngestToken[]; max_active: number };
type CreatedIngestToken = IngestSettings & { token: IngestToken; ingest_token: string };

const ingestQueryKey = ["settings", "ingest"] as const;
const ingestTokensQueryKey = ["settings", "ingest", "tokens"] as const;

/** Whether the exporter reaches this instance over TLS.
 *
 *  Three things can say so: the process holds the certificate itself, the
 *  advertised endpoint carries an https scheme, or it names port 443 — an
 *  operator pointing at a TLS-terminating proxy usually writes the port and
 *  not the scheme, and telling that collector to send plaintext produces a
 *  gRPC error that explains nothing. Anything else is treated as plaintext,
 *  which is what an unproxied instance serves. */
function overTLS(endpoint: string, tlsConfigured: boolean) {
  const value = endpoint.trim();
  return tlsConfigured || /^https:\/\//i.test(value) || /:443$/.test(value);
}

/** The collector block an engineer actually pastes, with this instance's own
 *  endpoint already in it. Everything else on the page is a fact about the
 *  connection; this is the thing that makes telemetry arrive.
 *
 *  The endpoint is quoted because an advertised IPv6 address arrives as
 *  "[2001:db8::1]:7520", which unquoted YAML reads as a flow sequence. The
 *  token is referenced as ${env:INGEST_TOKEN}, the name and the form the
 *  documentation and the README both use — the braced form alone is ambiguous
 *  where a distribution sets its own default config scheme. */
function collectorConfig(endpoint: string, header: string, tlsConfigured: boolean) {
  // Collector's gRPC exporter requires an explicit port even with an HTTP(S)
  // scheme. Keep the scheme so its TLS semantics survive normalization.
  if (/^https?:\/\//i.test(endpoint.trim())) {
    try {
      const url = new URL(endpoint);
      endpoint = `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    } catch {
      // Leave an invalid advertised override visible without breaking the page.
    }
  }
  const insecure = overTLS(endpoint, tlsConfigured) ? "" : "\n    tls:\n      insecure: true";
  return `exporters:
  otlp/pitot:
    endpoint: "${endpoint}"
    headers:
      ${header}: "Bearer \${env:INGEST_TOKEN}"${insecure}

service:
  pipelines:
    traces:
      exporters: [otlp/pitot]
    logs:
      exporters: [otlp/pitot]
    metrics:
      exporters: [otlp/pitot]`;
}

const ingestTokensQuery = { queryKey: ingestTokensQueryKey, queryFn: () => getJSON<IngestTokenList>("/api/settings/ingest/tokens") };

export function IngestTokensSummary({ endpointOverride }: { endpointOverride: string }) {
  const canManage = useViewer().role === "admin";
  const tokens = useQuery({ ...ingestTokensQuery, enabled: canManage });
  const count = tokens.data?.tokens?.length;
  if (!canManage) return <Text size="sm" c="dimmed">Ask an administrator to create or revoke an ingest token.</Text>;
  return <Stack gap="sm" align="flex-start">
    {count === 0 ? <Notice tone="warning" title="No active tokens">Create a token to start sending telemetry.</Notice>
      : count !== undefined && <Text size="sm" c="dimmed">{count} active {count === 1 ? "token" : "tokens"}</Text>}
    <Anchor component={Link} to="/settings/ingest" state={{ ingestEndpointOverride: endpointOverride.trim() || undefined }} size="sm" underline="always">Manage ingest tokens</Anchor>
  </Stack>;
}

/** The one place a token's value appears. The state holding it lives in this
 *  page and dies with it; the mutation that produced it keeps nothing. */
function CreatedToken({ created, config, onDone }: { created: { name: string; value: string }; config: string; onDone: () => void }) {
  return <Paper withBorder radius="md" p="lg">
    <Stack gap="sm">
      <Notice tone="warning" title="Save this token now">Copy the token before closing this page. You can't see it again after you leave or choose Done.</Notice>
      <Text size="sm" fw={600}>{created.name}</Text>
      <CopyCode title="Token" value={created.value} label="Copy token" />
      <Stack gap={4}>
        <Text size="sm" fw={600}>Collector configuration</Text>
        <Text c="dimmed" size="xs">Set INGEST_TOKEN in the collector&apos;s environment.</Text>
        <CopyCode value={`INGEST_TOKEN=${created.value}`} label="Copy environment variable" />
        <CopyCode title="Configuration file" value={config} label="Copy configuration" />
      </Stack>
      <Group>
        <Button variant="subtle" color="gray" size="compact-sm" onClick={onDone}>Done</Button>
      </Group>
    </Stack>
  </Paper>;
}

export function IngestTokens({ endpointOverride }: { endpointOverride?: string }) {
  const canManage = useViewer().role === "admin";
  return canManage ? <TokenManager endpointOverride={endpointOverride} /> : <Notice tone="info">Ask an administrator to create or revoke an ingest token.</Notice>;
}

function TokenManager({ endpointOverride }: { endpointOverride?: string }) {
  const queryClient = useQueryClient();
  const tokens = useQuery(ingestTokensQuery);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; value: string; config: string } | null>(null);
  const [revoking, setRevoking] = useState<IngestToken | null>(null);

  const refreshAfterChange = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ingestTokensQueryKey, exact: true }),
    queryClient.invalidateQueries({ queryKey: ingestQueryKey, exact: true }),
  ]);

  const create = useMutation({
    // The plaintext is in this result, and a result otherwise stays cached for
    // minutes after its last observer leaves.
    gcTime: 0,
    // A list request already in flight would otherwise land after the create
    // and drop the new row.
    onMutate: () => queryClient.cancelQueries({ queryKey: ingestTokensQueryKey, exact: true }),
    mutationFn: async (tokenName: string) => {
      const response = await authorizedFetch("/api/settings/ingest/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: tokenName }),
      }).catch(() => { throw new Error("Pitot could not be reached. A token may still have been created; reload this page before trying again."); });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { message?: string };
        throw new Error(payload.message ?? "Pitot could not create the token. Try again.");
      }
      return response.json() as Promise<CreatedIngestToken>;
    },
    onSuccess: (data) => {
      setCreated({ name: data.token.name, value: data.ingest_token, config: collectorConfig(endpointOverride || data.suggested_endpoint, data.header_name, data.tls_configured) });
      setName("");
      void refreshAfterChange();
    },
  });

  const revoke = useMutation({
    onMutate: () => queryClient.cancelQueries({ queryKey: ingestTokensQueryKey, exact: true }),
    mutationFn: async (token: IngestToken) => {
      const response = await authorizedFetch(`/api/settings/ingest/tokens/${encodeURIComponent(token.id)}/revoke`, { method: "POST" })
        .catch(() => { throw new Error("Pitot could not be reached. Reload this page to see whether the token was revoked."); });
      if (response.status === 404) throw new Error("That token was already revoked. Reload this page.");
      if (!response.ok) throw new Error("Pitot could not revoke the token. Try again.");
    },
    onSuccess: () => {
      setRevoking(null);
      void refreshAfterChange();
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() === "" || create.isPending) return;
    create.mutate(name.trim());
  }

  function dismissCreated() {
    setCreated(null);
    // Drops the mutation's result, and with gcTime: 0 the cache entry goes too.
    create.reset();
  }

  const active = tokens.data?.tokens ?? [];
  const lastToken = active.length === 1;
  const limit = tokens.data?.max_active ?? 0;
  const atLimit = tokens.data !== undefined && active.length >= limit;

  return <>
    {created && <CreatedToken created={created} config={created.config} onDone={dismissCreated} />}
    <Paper withBorder radius="md" p="lg">
      <Stack gap="md">
        <form onSubmit={submit}>
          <Stack gap="xs">
            <Group align="flex-end">
              <TextInput label="Token name" description="Name the collector or environment that will use it." placeholder="e.g. production-collector" inputWrapperOrder={["label", "description", "input", "error"]} maxLength={64} value={name} onChange={(event) => { create.reset(); setName(event.currentTarget.value); }} className="settings-short-input" />
              <Button type="submit" leftSection={<Plus />} loading={create.isPending} disabled={name.trim() === "" || atLimit}>Create token</Button>
            </Group>
            {create.isError && <Notice tone="danger">{create.error.message}</Notice>}
            {atLimit && <Text c="dimmed" size="xs">This workspace has {limit} active tokens, the maximum. Revoke one to create another.</Text>}
          </Stack>
        </form>
        {!tokens.data
          ? tokens.isLoading
            ? <DataState state="loading" loadingLabel="Loading ingest tokens" skeleton={<LoadingSkeleton shape="agents" rows={3} />} />
            : <Stack gap="sm" align="flex-start">
                <Notice tone="danger">Pitot could not load the ingest tokens.</Notice>
                <Button size="compact-sm" variant="light" onClick={() => void tokens.refetch()}>Try again</Button>
              </Stack>
          : active.length === 0
            ? <Notice tone="warning" title="No active tokens">Create a token to start sending telemetry.</Notice>
            : <Table role="table" aria-label="Ingest tokens" verticalSpacing="sm" className="settings-token-table">
                <Table.Thead><Table.Tr>
                  <Table.Th>Name</Table.Th><Table.Th>Hint</Table.Th><Table.Th>Created</Table.Th><Table.Th>Last used</Table.Th>
                  <Table.Th><VisuallyHidden>Actions</VisuallyHidden></Table.Th>
                </Table.Tr></Table.Thead>
                <Table.Tbody role="rowgroup">{active.map(token => <Table.Tr role="row" key={token.id}>
                  <Table.Th role="rowheader" scope="row"><Text size="sm" fw={600} className="settings-token-name">{token.name}</Text></Table.Th>
                  <Table.Td role="cell" data-label="Hint">{token.hint ? <Text size="sm" ff="monospace">foi_…{token.hint}</Text> : <Text size="sm" c="dimmed">Not recorded</Text>}</Table.Td>
                  <Table.Td role="cell" data-label="Created"><Timestamp size="sm" cell value={token.created_at} /></Table.Td>
                  <Table.Td role="cell" data-label="Last used"><Timestamp size="sm" cell value={token.last_used_at} empty="Never" c={token.last_used_at ? undefined : "dimmed"} /></Table.Td>
                  <Table.Td role="cell" className="settings-token-action"><Button variant="default" size="sm" disabled={revoke.isPending} onClick={() => { revoke.reset(); setRevoking(token); }}>Revoke</Button></Table.Td>
                </Table.Tr>)}</Table.Tbody>
              </Table>}
      </Stack>
    </Paper>
    <ConfirmDialog opened={revoking !== null} onClose={() => { revoke.reset(); setRevoking(null); }} title={`Revoke ${revoking?.name ?? "token"}?`} confirmLabel="Revoke token" tone="danger" pending={revoke.isPending ? "confirm" : null} error={revoke.error?.message} onConfirm={() => revoking && revoke.mutate(revoking)}>
      {lastToken
        ? <Stack gap="xs"><Notice tone="danger" title="This is the last active token">Revoking it stops all ingest. Create a new token to resume ingest.</Notice><Text size="sm">The revocation takes effect immediately and cannot be undone.</Text></Stack>
        : "Collectors using this token lose access immediately. Other tokens keep working. You can't undo this."}
    </ConfirmDialog>
  </>;
}

export function ConnectTelemetry({ endpointOverride, onEndpointOverride }: { endpointOverride: string; onEndpointOverride(value: string): void }) {
  const settings = useQuery({ queryKey: ingestQueryKey, queryFn: () => getJSON<IngestSettings>("/api/settings/ingest") });

  // A page that has loaded stays loaded: one failed background refetch is not
  // a reason to replace a working screen with an alert.
  if (!settings.data) {
    return settings.isLoading
      ? <DataState state="loading" loadingLabel="Loading connection details" skeleton={<LoadingSkeleton shape="settings" />} />
      : <DataState state="error" error={{ message: "Pitot could not load this workspace's connection details.", onRetry: () => void settings.refetch() }} />;
  }

  const { suggested_endpoint: suggestedEndpoint, header_name: header, tls_configured: tlsConfigured } = settings.data;
  const endpoint = endpointOverride.trim() || suggestedEndpoint;
  const authorization = `${header}: Bearer <your token>`;
  const config = collectorConfig(endpoint, header, tlsConfigured);

  return <>
    <Paper withBorder radius="md" p="lg">
      <Stack gap="lg" align="flex-start">
        <Stack gap="xs" className="settings-connection-fields">
          <CopyCode key={endpoint} value={endpoint} field={{ label: "Endpoint" }} label="Copy endpoint" />
          <Text c="dimmed" size="sm">{overTLS(endpoint, tlsConfigured) ? "OTLP over gRPC, secured with TLS." : "OTLP over gRPC without TLS. Use a secure endpoint if you send telemetry across a public network."}</Text>
          <TextInput label="Endpoint override" description="Enter the hostname and port your collector uses to reach Pitot." value={endpointOverride} onChange={event => onEndpointOverride(event.currentTarget.value)}
            className="settings-short-input" classNames={{ input: "code-entry-input" }} />
        </Stack>
        <Box className="settings-connection-fields">
          <CopyCode value={authorization} field={{ label: "Authorization" }} label="Copy authorization" />
        </Box>
      </Stack>
    </Paper>
    <Stack gap="sm">
      <PageHeader order={2} title="Collector configuration" description="Merge these blocks into your collector configuration alongside the existing receivers. Set INGEST_TOKEN in the collector's environment." />
      <CopyCode value={config} label="Copy configuration" codeLabel="Collector configuration" />
    </Stack>
  </>;
}
