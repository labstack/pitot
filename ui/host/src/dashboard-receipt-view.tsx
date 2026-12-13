import { DataState, StatusBadge } from "@labstack/ui";
import { Button, Collapse, Group, Paper, Stack, Text } from "@mantine/core";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { changeChips, type BuildReceipt } from "./dashboard-receipt";
import { duration, plural } from "../../format";
import { DashboardChangeChips } from "./dashboard-change-chips";

function problemText(message: string) {
  const field = /^Unknown field: (.+)$/i.exec(message);
  return field ? `Unknown field “${field[1]}”.` : message;
}

export function DashboardReceiptView({ receipt, running = false, activity = "", awaitingAnswer = false, initialExpanded = false, onFix, disableFix = false }: {
  receipt: BuildReceipt;
  running?: boolean;
  activity?: string;
  awaitingAnswer?: boolean;
  initialExpanded?: boolean;
  onFix?(prompt: string): void;
  disableFix?: boolean;
}) {
  const [expanded, setExpanded] = useState(initialExpanded);
  const detailsID = useId();
  const saved = receipt.saved;
  const check = saved?.receipt.save_check;
  const panelTitle = (id: string) => Object.hasOwn(receipt.panel_titles, id) ? receipt.panel_titles[id] : id;
  const panels = check?.panels ?? receipt.panels;
  const failedPanels = panels.filter(panel => panel.status === "invalid" || panel.status === "error");
  const diagnostics = new Map<string, Set<string>>();
  for (const { panel_id, message } of receipt.problems) {
    const problems = diagnostics.get(panel_id) ?? new Set<string>();
    problems.add(problemText(message));
    diagnostics.set(panel_id, problems);
  }
  for (const panel of panels) {
    if (panel.status === "ok" || panel.status === "not_run" || diagnostics.has(panel.id)) continue;
    const reason = panel.error || panel.diagnosis;
    diagnostics.set(panel.id, new Set([reason ? problemText(reason) : panel.status === "empty" ? "No data matched." : "Check the panel query."]));
  }
  const saveState = receipt.stages.save.state;
  const failure = failedPanels.length
    ? `Couldn't build ${failedPanels.length} of ${receipt.panel_count ?? panels.length} panels`
    : diagnostics.has("dashboard") || receipt.stages.validation.state === "failed" || receipt.stages.preview.state === "failed"
      ? "Couldn't check the dashboard"
      : undefined;
  const outcome = saveState === "interrupted" ? "The save was interrupted. It may still have completed."
    : saveState === "failed" ? saved ? `Couldn't save the latest changes. Version ${saved.version} is still saved.` : "Couldn't save the dashboard."
    : !running && saveState === "incomplete" && !saved && !failure ? "The dashboard wasn't saved."
    : !running && !failure && !saved && panels.some(panel => panel.status === "not_run") ? "Some panels couldn't be checked."
    : undefined;
  const summary = [
    saved ? `Saved v${saved.version}` : undefined,
    !failure && receipt.panel_count !== undefined ? plural(receipt.panel_count, "panel") : undefined,
    check?.checked ? `Checked in ${duration(check.elapsed_ms)}` : undefined,
    failure,
  ].filter(Boolean).join(" · ") || (outcome ? "" : "Building dashboard");
  const chips = [
    ...(saved ? changeChips(saved.receipt) : []),
    ...new Set(receipt.corrections.map(correction => `Fixed ${correction.title}`)),
  ];
  const checkedPanels = panels.filter(panel => panel.status === "ok");
  const retried = receipt.save_attempts.some(attempt => attempt.state === "retried");
  const hasDetails = checkedPanels.length > 0 || chips.length > 4 || receipt.corrections.length > 0 || retried;
  const fix = onFix && (failure || saveState === "failed");
  const repair = () => {
    const target = saved ? `the dashboard “${saved.name}” (ID ${saved.id})` : "the dashboard from this conversation";
    const causes = [...diagnostics].map(([id, reasons]) => `${panelTitle(id)}: ${[...reasons].join(" ")}`);
    onFix?.([`Fix ${target}.`, ...causes].join("\n"));
  };

  return <Paper data-build-receipt={receipt.turn_id} data-dashboard-result={saved?.id} data-chat-anchor withBorder radius="md" p="sm">
    <Stack gap="xs">
      <Group gap="xs" justify="space-between">
        <Text size="sm" role="status" aria-live="polite" aria-atomic="true" c={summary ? undefined : "dimmed"} data-receipt-attention={summary ? undefined : ""}>{summary || outcome}</Text>
        {hasDetails && <Button variant="subtle" color="gray" aria-expanded={expanded} aria-controls={detailsID} onClick={() => setExpanded(value => !value)}>{chips.length > 4 ? `Details (${plural(chips.length - 4, "more change")})` : "Details"}</Button>}
      </Group>
      {running && awaitingAnswer && <div data-build-running><DataState state="loading" loadingLabel={activity || "Analyzing your system"} rows={0} /></div>}
      <DashboardChangeChips labels={chips.slice(0, 4)} />
      {summary && outcome && <Text size="sm" c="dimmed" data-receipt-attention>{outcome}</Text>}
      {check && !check.checked && <Text size="sm" c="dimmed" data-receipt-attention>{check.reason || "Couldn't verify the saved panels."}</Text>}
      {[...diagnostics].map(([id, reasons]) => <Group key={id} gap="xs" align="baseline" data-receipt-attention>
        {id !== "dashboard" && <Text size="sm" fw={600}>{panelTitle(id)}</Text>}
        <Text size="sm" c="dimmed">{[...reasons].join(" ")}</Text>
      </Group>)}
      {(saved || fix) && <Group gap="xs">
        {saved && <Button renderRoot={props => <Link {...props} to="/dashboards/$dashboardId" params={{ dashboardId: saved.id }} search={{}} />} variant="default">Open dashboard</Button>}
        {fix && <Button variant="light" disabled={disableFix} onClick={repair}>Ask Pitot to fix it</Button>}
      </Group>}
      {hasDetails && <Collapse expanded={expanded} id={detailsID}>
        <Stack gap="xs">
          {saved?.label === "Restored" && <Text size="sm">Restored {saved.name}.</Text>}
          {retried && <Text size="sm" c="dimmed">Saved after retrying.</Text>}
          {checkedPanels.map(panel => <Group key={panel.id} gap="xs" align="baseline">
            <Text size="sm">{panelTitle(panel.id)}</Text>
            <StatusBadge tone="success">OK</StatusBadge>
            <Text size="sm" c="dimmed">{[
              panel.rows !== undefined ? plural(panel.rows, "row") : undefined,
              panel.elapsed_ms !== undefined ? duration(panel.elapsed_ms) : undefined,
            ].filter(Boolean).join(" · ")}</Text>
          </Group>)}
          <DashboardChangeChips labels={chips.slice(4)} />
          {receipt.corrections.map(correction => <Text size="sm" key={`${correction.panel_id}:${correction.path}`}>Fixed {correction.title}. {problemText(correction.message)}</Text>)}
        </Stack>
      </Collapse>}
    </Stack>
  </Paper>;
}
