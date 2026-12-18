import { LoadingSkeleton } from "../loading-skeleton";
import { LiveDataMeta } from "../live-data-meta";
import { ConfirmDialog, DataState, Notice, PageHeader, StatusBadge } from "@labstack/ui";
import { ActionIcon, Anchor, Box, Button, Group, Menu, Modal, Paper, Stack, Switch, Table, Text, Tooltip, VisuallyHidden } from "@mantine/core";
import { DotsThree, Plus } from "@phosphor-icons/react";
import { iconSize } from "../icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMediaQuery } from "@mantine/hooks";
import { useRef, useState, type ReactNode } from "react";
import { followLink } from "../navigation";
import { defaultRange, toExploreParams } from "../explore/search";
import { defaultStringifySearch } from "@tanstack/react-router";
import { Timestamp } from "../timestamp";
import { useViewer } from "../auth";
import { useOpener } from "../opener";
import { alertsKey, createRule, deleteRule, listAlerts, listRules, replaceRule, rulesKey, testRule, type Rule, type RuleDraft, type RuleTest } from "./api";
import { RuleForm } from "./rule-form";
import { formatValue } from "./values";
import "./page.css";

const stateTone: Record<string, "danger" | "warning" | "neutral"> = { firing: "danger", pending: "warning", resolved: "neutral" } as const;

/** The rollup variables a rule reads, as the PitotQL source and measure that chart them. */
const charts: Record<string, string> = { error_rate: "spans | error_rate()", p95: "spans | p95(duration)", throughput: "spans | count()", log_count: "logs | count()" };

/** A PitotQL query for the first chartable metric the rule reads. */
function ruleQuery(rule: Pick<Rule, "namespace" | "service" | "variables">): string | undefined {
  const metrics = rule.variables.map(name => name.replace(/_delta$/, ""));
  const watched = metrics.find(name => name in charts);
  if (!watched && metrics.includes("call_error_rate")) return undefined;
  const [source, measure] = charts[watched ?? "throughput"].split(" | ");
  const filters: string[] = [], groups: string[] = [];
  for (const field of ["namespace", "service"] as const) {
    const value = rule[field];
    if (value && value !== "*") filters.push(`${field}:"${value.replaceAll('"', '""')}"`);
    else groups.push(field);
  }
  // Timeseries accept one grouping field. Keep both wildcard dimensions in an unbucketed query.
  const bucket = groups.length > 1 ? "" : " every auto";
  return `${source}${filters.length ? " where " + filters.join(" ") : ""} | ${measure}${groups.length ? " by " + groups.join(", ") : ""}${bucket}`;
}

/** Rules read per-service rollups with error_rate from 0 to 1; Explore reads raw telemetry and shows percent. */
const exploreNote = "Explore charts the original telemetry, so values may differ slightly. An error rate of 0.05 in a rule appears as 5% in Explore.";
const ruleColumns = ["Rule", "Namespace", "Service", "Expression", "State", "Last fired", "Enabled", "Actions"] as const;

const historyColumns = ["State", "Rule", "Namespace", "Service", "Value", "Fired", "Resolved", "Delivery"] as const;

function AlertDetails({ labels, values }: { labels: readonly string[]; values: ReactNode[] }) {
  return <Box component="dl" className="alert-rule-details">
    {labels.map((label, index) => <Group key={label} gap="xs" align="baseline" wrap="nowrap">
      <Text component="dt" size="sm" c="dimmed">{label}</Text>
      <Box component="dd" m={0}>{values[index]}</Box>
    </Group>)}
  </Box>;
}

function sentenceCase(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Email outcomes that need attention on a rule; a sent email does not. */
const emailIssues: Record<string, { tone: "danger" | "warning"; label: string }> = {
  failed: { tone: "danger", label: "Email failed" },
  unavailable: { tone: "danger", label: "Email unavailable" },
  suppressed: { tone: "warning", label: "Email suppressed" },
  retrying: { tone: "warning", label: "Email retrying" },
};

/** Alert rules and their history (proposal 0004, section 4); works without chat. */
export function AlertsPage({ onExplore }: { onExplore(query: string): void }) {
  const client = useQueryClient();
  const phone = useMediaQuery("(width < 48em)", false, { getInitialValueInEffect: false });
  // Viewers read; operators and admins hold alerts:manage.
  const canManage = useViewer().role !== "viewer";
  const rules = useQuery({ queryKey: rulesKey, queryFn: ({ signal }) => listRules(signal), refetchInterval: 30_000 });
  const alerts = useQuery({ queryKey: alertsKey, queryFn: ({ signal }) => listAlerts(signal), refetchInterval: 30_000 });
  const [editing, setEditing] = useState<{ rule?: Rule }>();
  const [deleting, setDeleting] = useState<Rule>();
  const [tested, setTested] = useState<{ rule: Rule; result?: RuleTest; error?: string }>();
  // Dialogs return focus to what opened them: New rule, or the rule's actions menu.
  const opener = useOpener();
  const newRule = useRef<HTMLButtonElement>(null);
  const menus = useRef(new Map<string, HTMLButtonElement>());
  const openFrom = (rule: Rule) => opener.remember(menus.current.get(rule.id) ?? null);
  const closeForm = () => { setEditing(undefined); opener.restore(newRule.current); };
  const closeDelete = () => { setDeleting(undefined); opener.restore(newRule.current); };
  const refresh = () => { void client.invalidateQueries({ queryKey: rulesKey }); void client.invalidateQueries({ queryKey: alertsKey }); };
  const toggle = useMutation({ mutationFn: (rule: Rule) => replaceRule(rule.id, { ...draftFields(rule), enabled: !rule.enabled }), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (rule: Rule) => deleteRule(rule.id), onSuccess: () => { testRun.current++; closeDelete(); refresh(); } });

  const save = async (draft: RuleDraft) => {
    if (editing?.rule) await replaceRule(editing.rule.id, draft); else await createRule(draft);
    closeForm(); refresh();
  };
  // Only the latest test may answer, and only while its window is open.
  const testResult = tested?.result;
  const testRun = useRef(0);
  const closeTest = () => { testRun.current++; setTested(undefined); opener.restore(newRule.current); };
  const runTest = (rule: Rule) => {
    const run = ++testRun.current;
    setTested({ rule });
    const answer = (next: { result?: RuleTest; error?: string }) => { if (testRun.current === run) setTested({ rule, ...next }); };
    testRule(rule.id).then(result => answer({ result }), (failure: unknown) => answer({ error: failure instanceof Error ? failure.message : "The test failed" }));
  };
  const byId = new Map((rules.data ?? []).map(rule => [rule.id, rule]));
  const lastFired = (rule: Rule) => (alerts.data ?? []).filter(a => a.rule_id === rule.id && a.fired_at).map(a => a.fired_at!).sort().at(-1);
  const active = (rule: Rule) => (alerts.data ?? []).filter(a => a.rule_id === rule.id && (a.state === "firing" || a.state === "pending"));
  const history = [...(alerts.data ?? [])].sort((a, b) => (b.fired_at ?? b.created_at).localeCompare(a.fired_at ?? a.created_at));

  const historyRows = history.map(alert => {
    const rule = byId.get(alert.rule_id);
    const cells = [
      <StatusBadge tone={stateTone[alert.state] ?? "neutral"}>{sentenceCase(alert.state)}</StatusBadge>,
      <Text size="sm">{rule?.name ?? alert.rule_id}</Text>,
      alert.namespace || "—",
      alert.service,
      <Text size="sm" data-mono={alert.value !== undefined || undefined}>{alert.value === undefined ? "—" : formatValue(rule?.primary_variable, alert.value)}</Text>,
      <Timestamp size="sm" cell value={alert.fired_at} />,
      <Timestamp size="sm" cell value={alert.resolved_at} />,
      <Text size="xs" c="dimmed">{alert.last_delivery_status ? <>{sentenceCase(alert.last_delivery_status.replaceAll("_", " "))} · <Timestamp inherit cell value={alert.last_delivery_at} /></> : "—"}</Text>,
    ];
    return { id: alert.id, cells };
  });

  const hasRules = !!rules.data?.length;
  const createButton = canManage && <Button ref={newRule} leftSection={<Plus />} onClick={event => { opener.remember(event.currentTarget); setEditing({}); }}>New rule</Button>;
  const rows = rules.data?.map(rule => {
    const now = active(rule);
    const exploreQuery = ruleQuery(rule);
    const title = <Stack gap={4}>
      <Text size="sm" fw={600}>{rule.name}</Text>
      {rule.description && <Text size="xs" c="dimmed">{rule.description}</Text>}
      {rule.email_status && emailIssues[rule.email_status] && <Stack gap={4} align="flex-start" role="status">
        <StatusBadge tone={emailIssues[rule.email_status].tone}>{emailIssues[rule.email_status].label}</StatusBadge>
        {rule.email_status_detail && <Text size="xs" c="dimmed">{rule.email_status === "unavailable" ? "Ask your server administrator to set up email." : rule.email_status_detail}</Text>}
      </Stack>}
    </Stack>;
    const cells = [
      title,
      rule.namespace && rule.namespace !== "*" ? rule.namespace : "All namespaces",
      rule.service && rule.service !== "*" ? rule.service : "All services",
      <Stack gap={4} align="flex-start">
        <Text className="alert-expression" data-mono size="xs" role="region" aria-label={`Expression for ${rule.name}`} tabIndex={0}>{rule.expression}</Text>
        {exploreQuery && <Tooltip label={exploreNote} multiline w={240} events={{ hover: true, focus: true, touch: true }}>
          <Anchor size="xs" href={`/explore${defaultStringifySearch(toExploreParams({ q: exploreQuery, range: defaultRange, tab: "query" }))}`}
            onClick={followLink(() => onExplore(exploreQuery))}>Open in Explore</Anchor>
        </Tooltip>}
      </Stack>,
      !rule.enabled ? <StatusBadge tone="neutral">Disabled</StatusBadge>
        : !alerts.isSuccess ? <StatusBadge tone="neutral">Unknown</StatusBadge>
        : now.length ? <Stack gap={4} align="flex-start">{now.map(a => <Stack key={a.id} gap={2} align="flex-start">
          <StatusBadge tone={stateTone[a.state] ?? "neutral"}>{sentenceCase(a.state)}</StatusBadge>
          <Text size="xs" c="dimmed">{a.namespace && `${a.namespace}/`}{a.service}</Text>
        </Stack>)}</Stack> : <StatusBadge tone="success">OK</StatusBadge>,
      <Timestamp size="sm" cell value={alerts.isSuccess ? lastFired(rule) : undefined} />,
      <Switch aria-label={`Enable ${rule.name}`} checked={rule.enabled} disabled={!canManage || toggle.isPending} onChange={() => toggle.mutate(rule)} />,
      canManage && <Menu position="bottom-end">
        <Menu.Target><ActionIcon ref={node => { if (node) menus.current.set(rule.id, node); else menus.current.delete(rule.id); }} variant="subtle" color="gray" aria-label={`${rule.name} actions`}><DotsThree size={iconSize.action} /></ActionIcon></Menu.Target>
        <Menu.Dropdown>
          <Menu.Item onClick={() => { openFrom(rule); setEditing({ rule }); }}>Edit</Menu.Item>
          <Menu.Item onClick={() => { openFrom(rule); runTest(rule); }}>Test against current data</Menu.Item>
          <Menu.Item color="bad" onClick={() => { openFrom(rule); setDeleting(rule); }}>Delete</Menu.Item>
        </Menu.Dropdown>
      </Menu>,
    ];
    return { id: rule.id, cells };
  });

  return <Stack gap="lg" px={{base:"md",sm:"xl"}} pt="lg" pb="xl" maw={1600} mx="auto" data-alerts>
    <PageHeader title="Alerts" description="Evaluate service rules and deliver notifications when they fire." meta={<LiveDataMeta updatedAt={alerts.dataUpdatedAt} />} actions={hasRules && createButton} />

    <Stack gap="sm">
      <PageHeader order={2} title="Rules" />
      {rules.isLoading ? <DataState state="loading" loadingLabel="Loading alert rules" skeleton={<LoadingSkeleton shape="table" columns={8} rows={4} />} /> : rules.error ? <DataState state="error" error={{ message: "Couldn't load alert rules.", onRetry: () => void rules.refetch() }} />
        : !hasRules ? <DataState state="empty" empty={{title: "No rules yet", description: canManage ? "Create a rule to get notified when a service misbehaves." : "An operator or admin can create rules.", action: createButton}} />
        : phone ? <Stack component="ul" role="list" aria-label="Alert rules" className="alert-rule-list" gap="sm">
          {rows?.map(({ id, cells }) => <Paper component="li" withBorder p="md" key={id}>
            <Group justify="space-between" align="flex-start" wrap="nowrap">{cells[0]}{cells[7]}</Group>
            <AlertDetails labels={ruleColumns.slice(1, -1)} values={cells.slice(1, -1)} />
          </Paper>)}
        </Stack>
        : <Table.ScrollContainer minWidth={760} scrollAreaProps={{ viewportProps: { tabIndex: 0, role: "region", "aria-label": "Alert rules" } }}>
          <Table aria-label="Alert rules" verticalSpacing="sm">
            <Table.Thead><Table.Tr>{ruleColumns.map(label => <Table.Th key={label}>{label === "Actions" ? <VisuallyHidden>Actions</VisuallyHidden> : label}</Table.Th>)}</Table.Tr></Table.Thead>
            <Table.Tbody>{rows?.map(({ id, cells }) => <Table.Tr key={id}>{cells.map((cell, index) => <Table.Td key={ruleColumns[index]}>{cell}</Table.Td>)}</Table.Tr>)}</Table.Tbody>
          </Table>
        </Table.ScrollContainer>}
      {toggle.error && <Notice tone="danger">{toggle.error.message}</Notice>}
    </Stack>

    {hasRules && <Stack gap="sm">
      <PageHeader order={2} title="History" />
      {alerts.isLoading ? <DataState state="loading" loadingLabel="Loading alert history" skeleton={<LoadingSkeleton shape="table" columns={8} rows={4} />} /> : alerts.error ? <Notice tone="danger">Alert history could not be loaded: {alerts.error.message}</Notice>
        : history.length === 0 ? <DataState state="empty" empty={{title: "Nothing has fired yet", description: "Alerts appear here when a rule fires."}} />
        : phone ? <Stack component="ul" role="list" aria-label="Alert history" className="alert-rule-list" gap="sm">
          {historyRows.map(({ id, cells }) => <Paper component="li" withBorder p="md" key={id}>
            <Group justify="space-between" align="flex-start" wrap="nowrap">{cells[1]}{cells[0]}</Group>
            <AlertDetails labels={historyColumns.slice(2)} values={cells.slice(2)} />
          </Paper>)}
        </Stack>
        : <Table.ScrollContainer minWidth={760} scrollAreaProps={{ viewportProps: { tabIndex: 0, role: "region", "aria-label": "Alert history" } }}>
          <Table aria-label="Alert history" verticalSpacing="sm">
            <Table.Thead><Table.Tr>{historyColumns.map(label => <Table.Th key={label} ta={label === "Value" ? "right" : undefined}>{label}</Table.Th>)}</Table.Tr></Table.Thead>
            <Table.Tbody>{historyRows.map(({ id, cells }) => <Table.Tr key={id}>
              {cells.map((cell, index) => <Table.Td key={historyColumns[index]} ta={historyColumns[index] === "Value" ? "right" : undefined}>{cell}</Table.Td>)}
            </Table.Tr>)}</Table.Tbody>
          </Table>
        </Table.ScrollContainer>}
    </Stack>}

    {editing && <RuleForm rule={editing.rule} onClose={closeForm} onSave={save} />}
    {deleting && <ConfirmDialog opened onClose={closeDelete} title={`Delete ${deleting.name}?`} confirmLabel="Delete rule" tone="danger" pending={remove.isPending ? "confirm" : null} error={remove.error?.message} onConfirm={() => remove.mutate(deleting)}>
      Deleting {deleting.name} removes the rule and its alert history. You can&apos;t undo this.
    </ConfirmDialog>}
    {tested && <Modal opened onClose={closeTest} returnFocus={false} closeButtonProps={{ "aria-label": "Close test" }} title={`Test · ${tested.rule.name}`}>
      {tested.error ? <Notice tone="danger">{tested.error}</Notice>
        : !testResult ? <DataState state="loading" loadingLabel="Testing the rule" rows={3} />
        : !testResult.results?.length ? <DataState state="empty" empty={{ title: "No services have data in the current window." }} />
        : <Stack gap="xs">{testResult.results.map(r => <Stack key={JSON.stringify([r.namespace, r.service])} gap={2}>
          <Group justify="space-between">
            <Text size="sm">{r.namespace && `${r.namespace}/`}{r.service}</Text>
            {r.error ? <Text size="xs" c="bad">{r.error}</Text>
              : r.no_data && !r.triggered ? <StatusBadge tone="warning">No recent data</StatusBadge>
              : <StatusBadge tone={r.triggered ? "danger" : "success"}>{r.triggered ? "Would fire" : "Quiet"}</StatusBadge>}
          </Group>
          {r.no_data ? <Text size="xs" c="dimmed">This target is missing span data required by the rule.</Text>
            : <Text size="xs" c="dimmed">{testResult.rule.variables.filter(name => typeof r.env?.[name] === "number").map(name => `${name} ${formatValue(name, r.env![name] as number)}`).join(" · ")}</Text>}
        </Stack>)}</Stack>}
    </Modal>}
  </Stack>;
}

function draftFields(rule: Rule): RuleDraft {
  const { id: _id, created_at: _created, updated_at: _updated, primary_variable: _primary, variables: _variables, email_status: _status, email_status_detail: _detail, email_status_at: _at, ...draft } = rule;
  return draft;
}
