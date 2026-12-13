import { CopyCode, DataState, Notice, StatusBadge } from "@labstack/ui";
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { Box, Button, Collapse, Drawer, Group, Paper, ScrollArea, Stack, Text, Title, VisuallyHidden } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { plural, relativeTime } from "../../../format";
import { Timestamp } from "../timestamp";
import { changeChips } from "../dashboard-receipt";
import { DashboardChangeChips } from "../dashboard-change-chips";
import { iconSize } from "../icons";
import { dashboardDataPredicate } from "./cache";
import { ApiError, dashboardKey, dashboardsKey, dashboardVersionsKey, getVersion, listVersions, restoreVersion, type DashboardRecord, type VersionInfo, type VersionRecord } from "./api";

type HistoryProps = { id: string; currentVersion: number; currentSpec: DashboardRecord["spec"]; opened: boolean; onClose(): void; onRestored(record: DashboardRecord): void };

export function HistoryDrawer({ id, currentVersion, currentSpec, opened, onClose, onRestored }: HistoryProps) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<number>();
  // Each confirmation is a new object, so the same text twice still takes focus.
  const [success, setSuccess] = useState<{ text: string }>();
  const [pending, setPending] = useState(false);
  const [contentMounted, setContentMounted] = useState(opened);
  const feedbackGeneration = useRef(0);
  const isOpen = useRef(opened);
  isOpen.current = opened;
  // Synchronous guard covers clicks in the same render and closing/reopening
  // during a POST. Mutation retries are disabled; a new click is required.
  const submitting = useRef(false);
  const mounted = useRef(false);
  const restoredCallback = useRef(onRestored);
  restoredCallback.current = onRestored;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const restore = useMutation({
    mutationFn: ({ version }: { version: number; generation: number }) => restoreVersion(id, version),
    retry: false,
    onSuccess: (record, { version, generation }) => {
      void client.cancelQueries({ queryKey: dashboardKey(id), exact: true });
      void client.cancelQueries({ predicate: dashboardDataPredicate(id) });
      void client.cancelQueries({ queryKey: ["exemplars"] });
      void client.cancelQueries({ queryKey: ["drill-trace"] });
      client.setQueryData(dashboardKey(id), record);
      // Mark data stale without re-posting the old spec. The page refetches
      // mounted keys after the committed record renders.
      void client.invalidateQueries({ predicate: dashboardDataPredicate(id), refetchType: "none" });
      if (mounted.current) {
        if (isOpen.current && generation === feedbackGeneration.current) setSuccess({ text: `Restored v${version} as v${record.version}` });
        restoredCallback.current(record);
      }
      void client.invalidateQueries({ queryKey: dashboardsKey });
      void client.invalidateQueries({ queryKey: dashboardVersionsKey(id) }, { cancelRefetch: false });
      void client.invalidateQueries({ queryKey: ["exemplars"], refetchType: "none" });
      void client.invalidateQueries({ queryKey: ["drill-trace"], refetchType: "none" });
    },
    onError: error => {
      if (error instanceof ApiError && error.code === "dashboard_version_not_found") void client.invalidateQueries({ queryKey: dashboardVersionsKey(id) });
    },
    onSettled: () => { submitting.current = false; if (mounted.current) setPending(false); },
  });
  const resetFeedback = () => { feedbackGeneration.current++; restore.reset(); setSuccess(undefined); };
  useEffect(() => {
    if (opened) { setContentMounted(true); return; }
    feedbackGeneration.current++;
    restore.reset(); setSuccess(undefined);
    void client.cancelQueries({ queryKey: dashboardVersionsKey(id) });
    void client.cancelQueries({ queryKey: ["dashboard-version", id] });
  }, [opened, id, client, restore.reset]);
  const observedVersion = useRef(currentVersion);
  useEffect(() => {
    if (observedVersion.current === currentVersion) return;
    observedVersion.current = currentVersion;
    void client.invalidateQueries({ queryKey: dashboardVersionsKey(id) }, { cancelRefetch: false });
  }, [currentVersion, id, client]);
  const submit = (version: number) => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setSuccess(undefined);
    restore.mutate({ version, generation: feedbackGeneration.current });
  };
  return <Drawer opened={opened} onClose={() => { resetFeedback(); onClose(); }} onExitTransitionEnd={() => setContentMounted(false)} title="Version history" position="right" size="xl">
    {(opened || contentMounted) && <HistoryContent id={id} opened={opened} currentVersion={currentVersion} currentSpec={currentSpec} selected={selected} onSelect={version => { resetFeedback(); setSelected(version); }} pending={pending} error={restore.error} failedVersion={restore.variables?.version} success={success} onRestore={submit} />}
  </Drawer>;
}

function HistoryContent({ id, opened, currentVersion, currentSpec, selected, onSelect, pending, error, failedVersion, success, onRestore }: {
  id: string; opened: boolean; currentVersion: number; currentSpec: DashboardRecord["spec"]; selected?: number; onSelect(version: number): void;
  pending: boolean; error: Error | null; failedVersion?: number; success?: { text: string }; onRestore(version: number): void;
}) {
  const list = useQuery({ queryKey: dashboardVersionsKey(id), queryFn: ({ signal }) => listVersions(id, signal), enabled: opened, retry: false });
  const version = selected ?? list.data?.[0]?.version;
  const detail = useQuery({ queryKey: ["dashboard-version", id, version], queryFn: ({ signal }) => getVersion(id, version!, signal), enabled: opened && version !== undefined, retry: false });
  // The restore button is disabled while it works, which drops focus; the confirmation takes it.
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => { if (success) confirmation.current?.focus(); }, [success]);
  return <Stack gap="md" data-version-history>
    <Text size="sm" c="dimmed">Restoring a version saves it as the newest version.</Text>
    {/* Focus reads it out; a live region as well would announce it twice. */}
    {success && <Box ref={confirmation} tabIndex={-1} role="note"><Notice live={false} tone="success">{success.text}</Notice></Box>}
    {error && failedVersion === version && <RestoreError error={error} version={version!} />}
    <Box>
      {list.isPending && <DataState state="loading" loadingLabel="Loading history…" rows={3} />}
      {list.error && <Box><Notice tone="danger" title="History unavailable">{list.error.message}<Button mt="xs" variant="default" size="xs" onClick={() => void list.refetch()}>Retry history</Button></Notice></Box>}
      {list.data?.length === 0 && <DataState state="empty" empty={{title: "No versions available.", description: "Version history appears after a dashboard is saved.", action: <Button variant="default" onClick={() => void list.refetch()}>Retry history</Button>}} />}
      {!!list.data?.length && <ScrollArea.Autosize mah={240} type="auto">
        <Stack gap="xs" pr="sm" role="list" aria-label="Saved versions">
          {list.data.map(item => <Paper key={item.version} role="listitem" withBorder p="xs" radius="sm" style={{ borderColor: version === item.version ? "var(--mantine-color-accent-filled)" : undefined }}>
            <Group justify="space-between" gap="xs">
              <Group gap="xs">
              <Button color="accent" variant={version === item.version ? "light" : "subtle"} size="compact-sm" aria-pressed={version === item.version} onClick={() => onSelect(item.version)}>Version {item.version}</Button>
              {item.version === currentVersion && <StatusBadge tone="neutral">Current</StatusBadge>}
              </Group>
              <VersionTime at={item.created_at} />
            </Group>
            <Text size="xs" c="dimmed" mt={4}>{authorLabel(item)} · {item.message || "No edit message"}</Text>
          </Paper>)}
        </Stack>
      </ScrollArea.Autosize>}
    </Box>
    <VisuallyHidden role="status" aria-live="polite">{version === undefined ? "Select a version." : detail.isFetching ? `Loading version ${version}…` : detail.error ? `Version ${version} unavailable.` : `Version ${version} ready.`}</VisuallyHidden>
    <Box aria-busy={detail.isFetching}>
      {version !== undefined && detail.isPending && <DataState state="loading" loadingLabel="Loading version…" rows={3} />}
      {detail.error && <Box><Notice tone="danger" title={detail.error instanceof ApiError && detail.error.code === "dashboard_version_not_found" ? "This version is no longer available" : "Version unavailable"}>
        {detail.error.message}<Button mt="xs" variant="default" size="xs" onClick={() => void detail.refetch()}>Retry version</Button>
      </Notice></Box>}
      {detail.data && !detail.error && <VersionDetails key={detail.data.dashboard.version} record={detail.data} currentVersion={currentVersion} current={JSON.stringify(detail.data.dashboard.spec) === JSON.stringify(currentSpec)} pending={pending} onRestore={() => onRestore(detail.data.dashboard.version)} />}
    </Box>
  </Stack>;
}

function authorLabel(info: Pick<VersionInfo, "author_kind">): string {
  return info.author_kind === "agent" ? "Agent" : info.author_kind === "user" ? "You" : "System";
}

function VersionTime({ at }: { at: string }) {
  const seconds = Math.min(0, (Date.parse(at) - Date.now()) / 1000);
  const [divisor, unit]: [number, Intl.RelativeTimeFormatUnit] = Math.abs(seconds) < 60 ? [1, "second"] : Math.abs(seconds) < 3600 ? [60, "minute"] : Math.abs(seconds) < 86400 ? [3600, "hour"] : [86400, "day"];
  return <Timestamp value={at} size="xs" c="dimmed" label={relativeTime.format(Math.round(seconds / divisor), unit)} />;
}

/** current: the version's spec is the dashboard's, so restoring it would only add a duplicate. */
function VersionDetails({ record, currentVersion, current, pending, onRestore }: { record: VersionRecord; currentVersion: number; current: boolean; pending: boolean; onRestore(): void }) {
  const { dashboard } = record;
  const [showAdded, setShowAdded] = useState(false);
  const [showJSON, setShowJSON] = useState(false);
  const id = useId();
  const added = record.changes.filter(change => change.kind === "added");
  const labels = changeChips({ ...record, changes: record.changes.filter(change => change.kind !== "added") });
  return <Stack gap="sm" data-history-version={dashboard.version}>
    <Group justify="space-between" align="flex-start">
      <Box miw={0}><Title order={2} fz="lg">{dashboard.name} · v{dashboard.version}</Title></Box>
      {dashboard.version === currentVersion ? <Button size="sm" variant="default" disabled>Current version</Button> : current ? <Button size="sm" variant="default" disabled>Same as current</Button> : <Button size="sm" disabled={pending} loading={pending} onClick={onRestore}>Restore version {dashboard.version}</Button>}
    </Group>
    {dashboard.description && <Text size="sm">{dashboard.description}</Text>}
    {record.changes_available ? <>
      <DashboardChangeChips labels={labels} />
      {added.length > 0 && <Box>
        <Button variant="subtle" size="compact-sm" px={0} leftSection={showAdded ? <CaretDown size={iconSize.inline} aria-hidden /> : <CaretRight size={iconSize.inline} aria-hidden />} aria-expanded={showAdded} aria-controls={`${id}-added`} onClick={() => setShowAdded(open => !open)}>{plural(added.length, "panel")} added</Button>
        <Collapse id={`${id}-added`} expanded={showAdded}><ul>{added.map(change => <li key={change.panel_id}>{change.title}</li>)}</ul></Collapse>
      </Box>}
      {!labels.length && !added.length && !record.layout_changed && <DataState state="empty" empty={{ title: "No authored changes." }} />}
    </> : <Box><Notice tone="warning" title="Changes unavailable">The preceding version is no longer retained. This saved spec is still available.</Notice></Box>}
    <Box>
      <Button variant="subtle" size="compact-sm" px={0} leftSection={showJSON ? <CaretDown size={iconSize.inline} aria-hidden /> : <CaretRight size={iconSize.inline} aria-hidden />} aria-expanded={showJSON} aria-controls={`${id}-json`} onClick={() => setShowJSON(open => !open)}>{showJSON ? "Hide JSON" : "View JSON"}</Button>
      <Collapse id={`${id}-json`} expanded={showJSON} transitionDuration={0}>
        {showJSON && <CopyCode value={JSON.stringify(dashboard.spec, null, 2)} label="Copy JSON" codeLabel="Saved dashboard JSON" />}
      </Collapse>
    </Box>
  </Stack>;
}

function RestoreError({ error, version }: { error: Error; version: number }) {
  const code = error instanceof ApiError ? error.code : undefined;
  const advice = !(error instanceof ApiError) || error.status >= 500 ? "Try again with the restore button." : code === "invalid_spec" ? "This saved spec is invalid. Review the fields below and choose another version." : code === "dashboard_version_not_found" ? "Reload history and choose a retained version." : code === "already_current" ? "The dashboard already has this version's contents, so there is nothing to restore." : ["dashboard_version_conflict", "conflict"].includes(code ?? "") ? "This dashboard changed or its name conflicts. Reload history and choose another version." : "Check your access and reload history.";
  return <Box><Notice tone="danger" title={`Restore of version ${version} failed`}>
    <Text size="sm">{error.message}</Text>
    {error instanceof ApiError && error.problems.length > 0 && <ul>{error.problems.map((problem, index) => <li key={index}>{problem.path}: {problem.message}{problem.hint ? ` (${problem.hint})` : ""}</li>)}</ul>}
    <Text size="sm" mt="xs">{advice}</Text>
  </Notice></Box>;
}
