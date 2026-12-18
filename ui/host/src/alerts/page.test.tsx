import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, within } from "@testing-library/dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Rule } from "./api";

const viewer = vi.hoisted(() => ({ role: "operator" }));
vi.mock("../auth", async original => ({ ...(await original<typeof import("../auth")>()), useViewer: () => ({ id: "u", email: "u@example.test", display_name: "U", status: "active", role: viewer.role }) }));
import { AlertsPage } from "./page";

const rule: Rule = { id: "r1", name: "Checkout errors", namespace: "acme", enabled: true, service: "checkout", expression: "error_rate > 0.05", primary_variable: "error_rate", variables: ["error_rate"], for_seconds: 60, cooldown_s: 300, repeat_interval_s: 3600, notify_on_resolve: false, created_at: "", updated_at: "" };
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => Response.json(body, { status });
const cleanups: (() => void)[] = [];
const calls = (method: string, url: string) => fetchMock.mock.calls.filter(([input, init]) => String(input) === url && (init?.method ?? "GET") === method).map(([, init]) => init?.body ? JSON.parse(String(init.body)) : undefined);
let create: () => Promise<Response>;
let rules: Rule[];
const onExplore = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fetchMock.mockReset();
  viewer.role = "operator";
  create = async () => json({ ...rule, id: "r2" }, 201);
  rules = [rule];
  onExplore.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    if (url === "/api/alerting/rules" && method === "GET") return json({ rules });
    if (url === "/api/alerting/alerts") return json({ alerts: [{ id: "a1", rule_id: "r1", namespace: "acme", service: "checkout", state: "firing", value: 0.09, fired_at: "2026-10-30T10:00:00Z", created_at: "2026-10-30T10:00:00Z" }] });
    if (url === "/api/alerting/rules" && method === "POST") return create();
    if (url === "/api/alerting/rules/r1" && method === "PUT") return json({ ...rule, enabled: false });
    if (url === "/api/alerting/rules/r1" && method === "DELETE") return new Response(null, { status: 204 });
    if (url === "/api/alerting/rules/r1/test") return json({ rule, results: [{ namespace: "acme", service: "checkout", triggered: true, env: { error_rate: 0.0925, throughput: 1204 } }] });
    if (url === "/api/telemetry/schema?window=1h&namespace=acme") return json({ services: [{ value: "acme-worker" }] });
    if (url === "/api/telemetry/schema?window=1h") return json({ signals: { spans: { columns: [{ name: "namespace", values: [{ value: "acme" }] }] } }, services: [{ value: "checkout" }, { value: "cart" }] });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
});
afterEach(async () => { await act(async () => cleanups.splice(0).forEach(cleanup => cleanup())); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

async function render() {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<MantineProvider env="test"><QueryClientProvider client={client}><AlertsPage onExplore={onExplore} /></QueryClientProvider></MantineProvider>));
  cleanups.push(() => { root.unmount(); client.clear(); });
  const ui = within(document.body);
  const wait = async (assertion: () => void) => vi.waitFor(async () => { await act(async () => {}); assertion(); }, { timeout: 3000, interval: 10 });
  // Required fields append an asterisk to their label.
  const input = async (label: string, value: string) => act(async () => { fireEvent.change(ui.getByLabelText(new RegExp(`^${label}\\b`), { selector: "input, textarea" }), { target: { value } }); });
  return { ui, wait, input };
}

describe("AlertsPage", () => {
  it.each([false, true])("keeps section headings directly below the page title with empty rules=%s", async empty => {
    if (empty) rules=[];
    const {ui, wait}=await render();
    await wait(() => expect(ui.getByRole("heading", {name:"Rules", level:2})).toBeTruthy());
    expect(ui.getByRole("heading", {name:"Alerts", level:1})).toBeTruthy();
    if (empty) {
      await wait(() => expect(ui.getByText("No rules yet")).toBeTruthy());
      expect(ui.queryByRole("heading", {name:"History", level:2})).toBeNull();
      expect(ui.getAllByRole("button", {name:"New rule"})).toHaveLength(1);
    } else {
      await wait(() => expect(ui.getByRole("heading", {name:"History", level:2})).toBeTruthy());
    }
  });

  it("shows labeled rule details and actions in a stacked list on phones", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: media.includes("48em"), addEventListener() {}, removeEventListener() {} }));
    const { ui } = await render();
    const list = within(await ui.findByRole("list", { name: "Alert rules" }));
    const item = within(list.getByRole("listitem"));
    expect(item.getByText("Expression")).toBeTruthy();
    expect(item.getByText(rule.expression)).toBeTruthy();
    expect(item.getByRole("button", { name: "Checkout errors actions" })).toBeTruthy();
    expect(ui.queryByRole("table", { name: "Alert rules" })).toBeNull();
    const history = within(await ui.findByRole("list", { name: "Alert history" }));
    expect(within(history.getByRole("listitem")).getByText("Delivery")).toBeTruthy();
  });

  it("explains why Create rule is disabled", async () => {
    const { ui, input } = await render();
    await act(async () => (await ui.findByRole("button", { name: "New rule" })).click());
    const create = ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" });
    expect(create.disabled).toBe(true);
    const reason = () => document.getElementById(create.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(reason()).toBe("Enter a name and expression.");
    await input("Name", "Errors");
    expect(reason()).toBe("Enter an expression.");
    await input("Expression", "p95 > 500");
    expect(create.disabled).toBe(false);
  });

  it("opens what each rule watches in Explore", async () => {
    // The API parse test checks these same query strings in testdata/alert-explore.json.
    const exploreCases: Array<Pick<Rule, "namespace" | "service" | "expression" | "variables"> & { text: string }> = [
      { namespace: "acme", service: "checkout", expression: "// p95 > 500 was noisy\nerror_rate > 0.05", variables: ["error_rate"],
        text: 'spans where namespace:"acme" service:"checkout" | error_rate() every auto' },
      { namespace: "acme", service: "worker", expression: "call_error_rate > 0.1 && error_rate > 0.05", variables: ["call_error_rate", "error_rate"],
        text: 'spans where namespace:"acme" service:"worker" | error_rate() every auto' },
      { namespace: "*", service: "", expression: 'service == "error_rate" && [1].exists(p95, p95 > 0) && log_count > 50', variables: ["log_count"],
        text: "logs | count() by namespace, service" },
      { namespace: "", service: 'a"b', expression: "p95 > 500", variables: ["p95"],
        text: 'spans where service:"a""b" | p95(duration) by namespace every auto' },
      { namespace: "acme", service: "*", expression: "throughput == 0", variables: ["throughput"],
        text: 'spans where namespace:"acme" | count() by service every auto' },
    ];
    rules = exploreCases.map(({ namespace, service, expression, variables }, i) => ({ ...rule, id: `r${i}`, namespace, service, expression, variables }));
    rules.push({ ...rule, id: "outbound-only", name: "Outbound errors", expression: "call_error_rate > 0.1", variables: ["call_error_rate"] });
    const { ui, wait } = await render();
    await wait(() => expect(ui.getAllByRole("link", { name: "Open in Explore" })).toHaveLength(exploreCases.length));
    expect(within(ui.getByRole("row", { name: /Outbound errors/ })).queryByRole("link", { name: "Open in Explore" })).toBeNull();
    const links = ui.getAllByRole("link", { name: "Open in Explore" });
    await act(async () => links[0].focus());
    await wait(() => expect(ui.getByRole("tooltip").textContent).toMatch(/appears as 5% in Explore/));
    for (const link of links) await act(async () => link.click());
    expect(onExplore.mock.calls.map(([q]) => q)).toEqual(exploreCases.map(c => c.text));
  });

  it("lists rules with their firing alerts and the history", async () => {
    const { ui, wait } = await render();
    await wait(() => expect(ui.getAllByText("Checkout errors").length).toBeGreaterThan(0));
    expect(ui.getAllByText("Firing")[0]).toBeTruthy();
    expect(ui.getByText("error_rate > 0.05")).toBeTruthy();
    expect(ui.getByText("9%")).toBeTruthy();
    expect(ui.getAllByRole("cell", { name: "acme" })).toHaveLength(2);
  });

  it("formats alert history values using the primary variable returned by the API", async () => {
    rules = [{ ...rule, expression: "// p95 > 500\nerror_rate > 0.05" }];
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByRole("cell", { name: "9%" })).toBeTruthy());
  });

  it("uses the tested rule's API variables, even when the listed rule has changed", async () => {
    rules = [{ ...rule, expression: "// p95 > 500 was noisy\nerror_rate > 0.05", variables: ["error_rate"] }];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input) === "/api/alerting/rules/r1/test"
      ? json({ rule: { ...rule, expression: "[1.0].exists(p95, p95 > 0) && throughput > 10 && error_rate > 0.1", variables: ["throughput", "error_rate"] },
        results: [{ namespace: "acme", service: "checkout", triggered: true, env: { p95: 500, error_rate: 0.0925, throughput: 1204 } }] })
      : base(input, init));
    const { ui, wait } = await render();
    await act(async () => (await ui.findByRole("button", { name: "Checkout errors actions" })).click());
    await act(async () => ui.getByRole("menuitem", { name: "Test against current data", hidden: true }).click());
    await wait(() => expect(ui.getByText("throughput 1,204 · error_rate 9.25%")).toBeTruthy());
    expect(ui.queryByText(/p95 500 ms/)).toBeNull();
  });

  it("keeps state badges whole, lets the keyboard scroll the history, and does not tint rows under dimmed text", async () => {
    const { ui, wait } = await render();
    await wait(() => expect(ui.getAllByText("Firing")[0]).toBeTruthy());
    // A narrow screen squeezes the table's columns; the state badge keeps one
    // line and its width instead of wrapping or shrinking to "Firing · che…".
    const label = ui.getAllByText("Firing")[0].closest<HTMLElement>(".mantine-Badge-label")!;
    expect(label.style.whiteSpace).toBe("nowrap");
    expect(label.closest<HTMLElement>(".mantine-Badge-root")!.style.flexShrink).toBe("0");
    const history = ui.getByRole("region", { name: "Alert history" });
    expect(history.tabIndex).toBe(0);
    expect(history.querySelector("table")).not.toBeNull();
    // Hover tinted the row under dimmed descriptions to 4.3:1; rows do nothing on hover.
    for (const table of document.querySelectorAll("table")) expect(table.hasAttribute("data-hover")).toBe(false);
  });

  it("shows a disabled rule as disabled and a zero value as zero, in the watched variable's unit", async () => {
    rules = [{ ...rule, enabled: false, expression: "service == \"p95\" && log_count > 1000", primary_variable: "log_count", variables: ["log_count"] }];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input) === "/api/alerting/alerts"
      ? json({ alerts: [{ id: "a2", rule_id: "r1", namespace: "acme", service: "checkout", state: "resolved", value: 0, fired_at: "2026-10-30T10:00:00Z", created_at: "2026-10-30T10:00:00Z" }, { id: "a3", rule_id: "r1", namespace: "acme", service: "cart", state: "resolved", value: 35712, fired_at: "2026-10-30T09:00:00Z", created_at: "2026-10-30T09:00:00Z" }] })
      : base(input, init));
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByText("Disabled")).toBeTruthy());
    expect(ui.queryByText("OK")).toBeNull();
    expect(ui.getByText("0")).toBeTruthy();
    expect(ui.getByText("35,712")).toBeTruthy();
  });

  it("keeps a server rejection beside the fixed phone actions", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media, matches: media.includes("48em"), addEventListener() {}, removeEventListener() {},
    }));
    create = async () => json({ code: "invalid_input", message: "The expression must return true or false." }, 400);
    const { ui, wait, input } = await render();
    const newRule = await ui.findByRole("button", { name: "New rule" });
    await act(async () => newRule.click());
    await input("Name", "Errors");
    await input("Expression", "1");
    const submit = ui.getByRole("button", { name: "Create rule" });
    await act(async () => submit.click());
    await wait(() => expect(within(submit.closest<HTMLElement>(".rule-form-footer")!).getByRole("alert").textContent)
      .toContain("The expression must return true or false."));
  });

  it("creates a rule from a template and shows the server's reason when it is rejected", async () => {
    create = async () => json({ code: "invalid_input", message: "invalid expression: undeclared reference to 'errors'" }, 400);
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "New rule" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    await input("Name", "Errors");
    await act(async () => ui.getByRole("button", { name: "Start from a template" }).click());
    await wait(() => expect(ui.getByRole("menuitem", { name: /Request errors/, hidden: true })).toBeTruthy());
    await act(async () => ui.getByRole("menuitem", { name: /Request errors/, hidden: true }).click());
    await act(async () => ui.getByRole("button", { name: "Create rule" }).click());
    await wait(() => expect(ui.getByText(/undeclared reference to 'errors'/)).toBeTruthy());
    expect(calls("POST", "/api/alerting/rules")[0]).toMatchObject({ name: "Errors", expression: "error_rate > 0.05 && throughput > 10", enabled: true, for_seconds: 60 });
  });

  it("rejects webhook headers that are not a JSON object", async () => {
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "New rule" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    await input("Name", "Errors");
    await input("Expression", "p95 > 500");
    await input("Webhook headers", "[1]");
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" }).disabled).toBe(true);
    await input("Webhook headers", "{\"X-Test\": 5}");
    expect(ui.getByText("Header X-Test must be a string")).toBeTruthy();
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" }).disabled).toBe(true);
    await input("Webhook headers", "{\"Bad Name\": \"x\"}");
    expect(ui.getByText("\"Bad Name\" is not a valid header name")).toBeTruthy();
    await input("Webhook headers", "{\"X-Test\": \"a\\r\\nInjected: y\"}");
    expect(ui.getByText("Header X-Test has a line break or control character")).toBeTruthy();
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" }).disabled).toBe(true);
    await input("Webhook headers", "{\"X-Team\": \"core\\tops\"}");
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" }).disabled).toBe(false);
  });

  it("saves other edits to a rule whose stored headers are invalid", async () => {
    rules = [{ ...rule, webhook_headers: "{\"Bad Name\": \"x\"}" }];
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "Checkout errors actions" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Checkout errors actions" }).click());
    await act(async () => ui.getByRole("menuitem", { name: "Edit", hidden: true }).click());
    await input("Description", "Paged");
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Save rule" }).disabled).toBe(false);
    await input("Webhook headers", "{\"Other Bad\": \"x\"}");
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Save rule" }).disabled).toBe(true);
  });

  it("disables a rule by replacing it with every field kept", async () => {
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByRole("switch", { name: "Enable Checkout errors" })).toBeTruthy());
    await act(async () => ui.getByRole("switch", { name: "Enable Checkout errors" }).click());
    await wait(() => expect(calls("PUT", "/api/alerting/rules/r1")).toHaveLength(1));
    const { id: _id, created_at: _c, updated_at: _u, primary_variable: _primary, variables: _variables, ...fields } = rule;
    expect(calls("PUT", "/api/alerting/rules/r1")[0]).toEqual({ ...fields, enabled: false });
  });

  it("tests and deletes a rule", async () => {
    const { ui, wait } = await render();
    const actions = await ui.findByRole("button", { name: "Checkout errors actions" });
    await act(async () => { actions.focus(); actions.click(); });
    await act(async () => ui.getByRole("menuitem", { name: "Test against current data", hidden: true }).click());
    await wait(() => expect(ui.getByText("Would fire")).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Close test" }).focus());
    expect(ui.getByText("error_rate 9.25%")).toBeTruthy();
    expect(within(ui.getByRole("dialog")).getByText("acme/checkout")).toBeTruthy();
    await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await wait(() => expect(document.activeElement).toBe(ui.getByRole("button", { name: "Checkout errors actions" })));
    await act(async () => ui.getByRole("button", { name: "Checkout errors actions" }).click());
    await act(async () => ui.getByRole("menuitem", { name: "Delete", hidden: true }).click());
    await act(async () => ui.getByRole("button", { name: "Delete rule" }).click());
    await wait(() => expect(calls("DELETE", "/api/alerting/rules/r1")).toHaveLength(1));
  });

  it("returns focus to the opener when a dialog closes", async () => {
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "New rule" })).toBeTruthy());
    const opener = ui.getByRole("button", { name: "New rule" });
    opener.focus();
    await act(async () => opener.click());
    await wait(() => expect(document.activeElement).toBe(ui.getByRole("textbox", { name: /^Name/ })));
    await act(async () => ui.getByRole("button", { name: "Cancel" }).click());
    await wait(() => expect(document.activeElement).toBe(opener));
    const actions = ui.getByRole("button", { name: "Checkout errors actions" });
    await act(async () => { actions.focus(); actions.click(); });
    await act(async () => ui.getByRole("menuitem", { name: "Delete", hidden: true }).click());
    await wait(() => expect(document.activeElement).toBe(ui.getByRole("button", { name: "Cancel" })));
    await act(async () => ui.getByRole("button", { name: "Cancel" }).click());
    await wait(() => expect(document.activeElement).toBe(actions));
  });

  it("asks before discarding a filled rule draft on Cancel or Escape", async () => {
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "New rule" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    const form = () => ui.queryByRole("dialog", { name: "New alert rule" });
    // An untouched draft closes at once.
    await act(async () => ui.getByRole("button", { name: "Cancel" }).click());
    await wait(() => expect(form()).toBeNull());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    await input("Name", "Errors");
    await act(async () => ui.getByRole("button", { name: "Cancel" }).click());
    await wait(() => expect(ui.getByText("Discard changes?")).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Keep editing" }).click());
    expect(ui.queryByText("Discard changes?")).toBeNull();
    const name = ui.getByLabelText(/^Name\b/, { selector: "input" }) as HTMLInputElement;
    expect(name.value).toBe("Errors");
    await act(async () => fireEvent.keyDown(name, { key: "Escape" }));
    await wait(() => expect(ui.getByText("Discard changes?")).toBeTruthy());
    expect(form()).not.toBeNull();
    await act(async () => ui.getByRole("button", { name: "Discard changes" }).click());
    await wait(() => expect(form()).toBeNull());
  });

  it("suggests namespaces and discovers services within the selected namespace", async () => {
    const { ui, wait, input } = await render();
    const create = await ui.findByRole("button", { name: "New rule" });
    await act(async () => create.click());
    await act(async () => ui.getByRole("combobox", { name: "Namespace" }).focus());
    await input("Namespace", "ac");
    await wait(() => expect(ui.getByRole("option", { name: "acme", hidden: true })).toBeTruthy());
    await act(async () => ui.getByRole("option", { name: "acme", hidden: true }).click());
    await act(async () => ui.getByRole("combobox", { name: "Service" }).focus());
    await input("Service", "acme");
    await wait(() => expect(ui.getByRole("option", { name: "acme-worker", hidden: true })).toBeTruthy());
    expect(ui.queryByRole("option", { name: "checkout" })).toBeNull();
  });

  it("closes the service suggestions on Escape without asking to discard", async () => {
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "New rule" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    await input("Name", "Errors");
    const service = ui.getByLabelText(/^Service/, { selector: "input" });
    await act(async () => { service.focus(); fireEvent.click(service); });
    await input("Service", "che");
    await wait(() => expect(service.getAttribute("aria-expanded")).toBe("true"));
    await act(async () => fireEvent.keyDown(service, { key: "Escape" }));
    await wait(() => expect(service.getAttribute("aria-expanded")).toBe("false"));
    expect(ui.queryByText("Discard changes?")).toBeNull();
    expect(ui.queryByRole("dialog", { name: "New alert rule" })).not.toBeNull();
  });

  it("warns about a service without recent telemetry, in the form and in a test, but still saves", async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input) === "/api/alerting/rules/r1/test"
      ? json({ rule, results: [{ service: "checkuot", triggered: false, no_data: true, env: {} }] })
      : base(input, init));
    const { ui, wait, input } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "Checkout errors actions" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Checkout errors actions" }).click());
    await act(async () => ui.getByRole("menuitem", { name: "Test against current data", hidden: true }).click());
    await wait(() => expect(ui.getByText("No recent data")).toBeTruthy());
    expect(ui.queryByText("Quiet")).toBeNull();
    await act(async () => ui.getByRole("button", { name: "Close test" }).click());
    await act(async () => ui.getByRole("button", { name: "New rule" }).click());
    await input("Name", "Errors");
    await input("Service", "checkuot");
    await input("Expression", "error_rate > 5");
    await wait(() => expect(ui.getByText(/No telemetry from checkuot in the last hour/)).toBeTruthy());
    expect(ui.getByText(/runs from 0 to 1, so this comparison is always false/).querySelector("code")?.textContent).toBe("error_rate");
    const description = (field: string) => ui.getByLabelText(new RegExp(`^${field}\\b`), { selector: "input, textarea" })
      .getAttribute("aria-describedby")?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(" ");
    expect(description("Expression")).toContain("error_rate runs from 0 to 1");
    await input("Expression", "error_rate < 5");
    expect(description("Expression")).toContain("this comparison is always true");
    expect(description("Service")).toContain("No telemetry from checkuot in the last hour");
    expect(ui.getByRole<HTMLButtonElement>("button", { name: "Create rule" }).disabled).toBe(false);
  });

  it("shows the last fired time and an unknown state when history cannot load", async () => {
    const { ui, wait } = await render();
    await wait(() => expect(ui.getAllByText(/Oct 30/).length).toBeGreaterThan(1));
    fetchMock.mockImplementation(async (input) => String(input) === "/api/alerting/alerts" ? json({ message: "down" }, 500) : json({ rules: [rule] }));
    cleanups.splice(0).forEach(cleanup => cleanup()); document.body.innerHTML = "";
    const again = await render();
    await again.wait(() => expect(again.ui.getByText("Unknown")).toBeTruthy());
    expect(again.ui.queryByText("OK")).toBeNull();
  });

  it("ignores a test answer that arrives after its window closed", async () => {
    let answer: (response: Response) => void = () => {};
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input) === "/api/alerting/rules/r1/test" ? new Promise<Response>(resolve => { answer = resolve; }) : base(input, init));
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByRole("button", { name: "Checkout errors actions" })).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Checkout errors actions" }).click());
    await act(async () => ui.getByRole("menuitem", { name: "Test against current data", hidden: true }).click());
    await wait(() => expect(ui.getByText("Testing the rule")).toBeTruthy());
    await act(async () => ui.getByRole("button", { name: "Close test" }).click());
    await act(async () => answer(json({ rule, results: [{ namespace: "acme", service: "checkout", triggered: true, env: {} }] })));
    await act(async () => {});
    expect(ui.queryByText("Would fire")).toBeNull();
  });

  it("is read-only for viewers", async () => {
    viewer.role = "viewer";
    const { ui, wait } = await render();
    await wait(() => expect(ui.getByRole("switch", { name: "Enable Checkout errors" })).toBeTruthy());
    expect(ui.queryByRole("button", { name: "New rule" })).toBeNull();
    expect(ui.queryByRole("button", { name: "Checkout errors actions" })).toBeNull();
    expect(ui.getByRole<HTMLInputElement>("switch", { name: "Enable Checkout errors" }).disabled).toBe(true);
  });
});
