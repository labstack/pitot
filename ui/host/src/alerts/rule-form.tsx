import { Notice } from "@labstack/ui";
import { Autocomplete, Box, Button, Divider, Group, Menu, Modal, NumberInput, SimpleGrid, Stack, Switch, Text, TextInput, Textarea, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useMediaQuery } from "@mantine/hooks";
import { useId, useState } from "react";
import { useDiscard } from "../dashboards/discard";
import { emailOptionsKey, getEmailOptions, schemaQuery, type Rule, type RuleDraft } from "./api";
import { percentMistake } from "./values";
import "./rule-form.css";

/** Starters for the documented variables (site docs: reference/alert-expressions). */
const templates = [
  { label: "Request errors", expression: "error_rate > 0.05 && throughput > 10" },
  { label: "p95 latency", expression: "p95 > 500 && throughput > 10" },
  { label: "Traffic drop", expression: "throughput_delta < -50" },
  { label: "Log volume", expression: "log_count > 1000" },
] as const;

const blank: RuleDraft = { name: "", description: "", enabled: true, service: "", expression: "", for_seconds: 60, cooldown_s: 300, repeat_interval_s: 3600, webhook_url: "", webhook_headers: "", webhook_template: "", notify_on_resolve: false };

function draftOf(rule?: Rule): RuleDraft {
  if (!rule) return blank;
  const { id: _id, created_at: _created, updated_at: _updated, primary_variable: _primary, variables: _variables, email_status: _status, email_status_detail: _detail, email_status_at: _at, ...draft } = rule;
  return { ...blank, ...draft };
}

/** An HTTP header name: one or more token characters (RFC 9110). */
const headerName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** A header value may not hold control characters other than tab, so no line breaks. */
const controlIn = (value: string) => [...value].some(c => { const code = c.charCodeAt(0); return (code < 0x20 && code !== 0x09) || code === 0x7f; });

/** Why webhook headers are invalid, as internal/alert/webhook.go CheckHeaders: a JSON object of valid HTTP header names and string values. */
function headersProblem(headers: string | undefined): string | undefined {
  if (!headers?.trim()) return undefined;
  let value: unknown;
  try { value = JSON.parse(headers); } catch { return "Enter a JSON object"; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "Enter a JSON object";
  for (const [name, header] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!headerName.test(name)) return `"${name}" is not a valid header name`;
    if (typeof header !== "string") return `Header ${name} must be a string`;
    if (controlIn(header)) return `Header ${name} has a line break or control character`;
  }
  return undefined;
}

const parseRecipients = (text: string) => text.split(/[,\s]+/).filter(Boolean);
/** A bare address; the server does the full check (internal/auth/email.go NormalizeRecipients). */
const bareAddress = /^[^\s@,<>]+@[^\s@,<>]+$/;

function recipientsProblem(recipients: string[], max: number): string | undefined {
  const invalid = recipients.find(recipient => !bareAddress.test(recipient));
  if (invalid) return `"${invalid}" is not an email address`;
  return new Set(recipients.map(r => r.toLowerCase())).size > max ? `Enter at most ${max} addresses` : undefined;
}

/** Creates or replaces a rule; the server checks the expression and returns why it is invalid. */
export function RuleForm({ rule, onClose, onSave }: { rule?: Rule; onClose(): void; onSave(draft: RuleDraft): Promise<void> }) {
  const [draft, setDraft] = useState<RuleDraft>(() => draftOf(rule));
  const [saving, setSaving] = useState(false);
  const discard = useDiscard(JSON.stringify(draft) !== JSON.stringify(draftOf(rule)), onClose, rule ? "this rule" : "the new rule");
  const [error, setError] = useState<string>();
  const set = (patch: Partial<RuleDraft>) => { setDraft(current => ({ ...current, ...patch })); setError(undefined); };
  // Like the server, check headers only when they change, so other edits still save.
  const headers = draft.webhook_headers === rule?.webhook_headers ? undefined : headersProblem(draft.webhook_headers);
  const email = useQuery({ queryKey: emailOptionsKey, queryFn: ({ signal }) => getEmailOptions(signal), staleTime: 60_000, retry: false });
  const emailHelp = email.data?.available
    ? `Separate up to ${email.data.max_recipients} addresses with commas.${email.data.default_destination ? " Leave this and the webhook empty to use the default destination." : ""}`
    : email.data?.reason === "alerts_disabled" ? "Alerts are disabled on this server."
    : email.data?.reason === "email_not_configured" ? "Email isn't set up. Ask your server administrator to set it up."
    : email.isError ? "Couldn't check whether email is available."
    : email.data ? "Email delivery is unavailable." : undefined;
  const [emailText, setEmailText] = useState(() => (rule?.email_recipients ?? []).join(", "));
  const savedRecipients = (rule?.email_recipients?.length ?? 0) > 0;
  const recipientsChanged = JSON.stringify(draft.email_recipients ?? []) !== JSON.stringify(rule?.email_recipients ?? []);
  // Like the server, check recipients only when they change, so a rule stays editable after SMTP is removed.
  const recipients = recipientsChanged ? recipientsProblem(draft.email_recipients ?? [], email.data?.max_recipients ?? 10) : undefined;
  const phone = useMediaQuery("(width < 48em)", false, { getInitialValueInEffect: false });
  const reasonId = useId();
  const missingName = !draft.name.trim();
  const missingExpression = !draft.expression.trim();
  const blocked = missingName && missingExpression ? "Enter a name and expression."
    : missingName ? "Enter a name."
    : missingExpression ? "Enter an expression."
    : headers ? "Fix the webhook headers."
    : recipients ? "Check the email addresses."
    : undefined;
  const namespace = draft.namespace?.trim() || "";
  const catalog = useQuery({ ...schemaQuery(), staleTime: 60_000, retry: false });
  const services = useQuery({ ...schemaQuery(namespace === "*" ? "" : namespace), staleTime: 60_000, retry: false });
  const service = draft.service?.trim() ?? "";
  const unseen = service !== "" && service !== "*" && services.data !== undefined && !services.data.services.includes(service);
  const mistake = percentMistake(draft.expression);
  const seconds = (label: string, key: "for_seconds" | "cooldown_s" | "repeat_interval_s", description: string) =>
    <NumberInput label={label} description={description} suffix=" s" min={0} step={30} value={draft[key]} onChange={value => set({ [key]: typeof value === "number" ? value : 0 })} />;

  const save = async () => {
    setSaving(true);
    try { await onSave({ ...draft, name: draft.name.trim(), expression: draft.expression.trim() }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "The rule could not be saved"); }
    finally { setSaving(false); }
  };

  return <Modal opened onClose={() => { if (!saving) discard.request(); }} closeOnEscape={false} onKeyDown={saving ? undefined : discard.onKeyDown} closeButtonProps={{ "aria-label": "Close" }} title={rule ? `Edit rule · ${rule.name}` : "New alert rule"} size="xl" padding="lg" fullScreen={phone} classNames={{ content: "rule-modal", body: "rule-modal-body" }}>
    {discard.prompt}
    <Stack gap="xl" className="rule-form-fields">
      <Stack component="section" gap="md">
        <Title order={3}>Rule</Title>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput label="Name" required value={draft.name} onChange={event => set({ name: event.currentTarget.value })} data-autofocus />
          <TextInput label="Description" value={draft.description ?? ""} onChange={event => set({ description: event.currentTarget.value })} />
        </SimpleGrid>
      </Stack>
      <Stack component="section" gap="md">
        <Title order={3}>Condition</Title>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <Autocomplete label="Namespace" placeholder="All namespaces (*)" data={catalog.data?.namespaces ?? []} value={draft.namespace ?? ""} onChange={namespace => set({ namespace })} />
          <Autocomplete label="Service" description={unseen
            ? <Text span inherit c="warn">No telemetry from {service} in the last hour. Check the service name.</Text>
            : "Leave empty to evaluate every service."} data={services.data?.services ?? []} value={draft.service ?? ""} onChange={value => set({ service: value })} />
        </SimpleGrid>
        <Stack gap="xs" align="flex-start">
          <Box w="100%">
            <Textarea label="Expression" required autosize minRows={2} classNames={{ input: "code-entry-input" }} value={draft.expression} onChange={event => set({ expression: event.currentTarget.value })}
              description={<>Use <code>error_rate</code> for served requests and <code>call_error_rate</code> for outbound calls. Both range from 0 to 1. Latency is in milliseconds.
                {mistake && <Text span inherit display="block" c="warn"><code>{mistake.variable}</code> runs from 0 to 1, so this comparison is always {mistake.alwaysTrue ? "true" : "false"}. For {mistake.threshold}%, write {mistake.fraction}.</Text>}
              </>} />
          </Box>
          <Menu position="bottom-start">
            <Menu.Target><Button size="compact-sm" variant="subtle" px={0}>Start from a template</Button></Menu.Target>
            <Menu.Dropdown>{templates.map(t => <Menu.Item key={t.label} onClick={() => set({ expression: t.expression })}>{t.label}<Text size="xs" c="dimmed"><code>{t.expression}</code></Text></Menu.Item>)}</Menu.Dropdown>
          </Menu>
        </Stack>
      </Stack>
      <Stack component="section" gap="md">
        <Title order={3}>Timing</Title>
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          {seconds("Hold for", "for_seconds", "Time the condition must stay true.")}
          {seconds("Cooldown", "cooldown_s", "Quiet period after the alert resolves.")}
          {seconds("Repeat every", "repeat_interval_s", "Set to 0 to notify once.")}
        </SimpleGrid>
      </Stack>
      <Stack component="section" gap="md">
        <Title order={3}>Notifications</Title>
        <TextInput label="Email recipients" placeholder="oncall@example.com, team@example.com" disabled={!email.data?.available && !savedRecipients} value={emailText} error={recipients}
          description={emailHelp}
          onChange={event => { const text = event.currentTarget.value, parsed = parseRecipients(text); setEmailText(text); set({ email_recipients: parsed.length > 0 ? parsed : undefined }); }} />
        <TextInput label="Webhook URL" value={draft.webhook_url ?? ""} onChange={event => set({ webhook_url: event.currentTarget.value })} />
        <Textarea label="Webhook headers" description="A JSON object with header names and values." autosize minRows={1} classNames={{ input: "code-entry-input" }} value={draft.webhook_headers ?? ""} error={headers} onChange={event => set({ webhook_headers: event.currentTarget.value })} />
        <Textarea label="Webhook body template" description="Leave empty to send the default payload." autosize minRows={1} classNames={{ input: "code-entry-input" }} value={draft.webhook_template ?? ""} onChange={event => set({ webhook_template: event.currentTarget.value })} />
        <Divider />
        <Switch label="Notify when resolved" description="Send another notification when the alert clears." checked={draft.notify_on_resolve} onChange={event => set({ notify_on_resolve: event.currentTarget.checked })} />
        <Switch label="Enabled" description="Start evaluating this rule after you save it." checked={draft.enabled} onChange={event => set({ enabled: event.currentTarget.checked })} />
      </Stack>
    </Stack>
    <Stack className="rule-form-footer" gap="xs">
      {error && <Notice tone="danger" title="Couldn't save the rule">{error}</Notice>}
      <Group justify="space-between" gap="xs">
        <Text size="sm" c="dimmed" id={reasonId} role="status">{blocked}</Text>
        <Group gap="xs" ml="auto">
          <Button variant="default" disabled={saving} onClick={discard.request}>Cancel</Button>
          <Button loading={saving} disabled={!!blocked} aria-describedby={blocked ? reasonId : undefined} onClick={() => void save()}>{rule ? "Save rule" : "Create rule"}</Button>
        </Group>
      </Group>
    </Stack>
  </Modal>;
}
