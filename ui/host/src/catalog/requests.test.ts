import { afterEach, expect, it, vi } from "vitest";
import { dashboardQuestion, question, savedMessages, userMessage } from "./fixtures";
import { makeService, type CatalogService } from "./requests";
import type { Frame } from "../../../panels/types";

const active: CatalogService[] = [];
afterEach(() => { active.splice(0).forEach(service => service.dispose()); vi.useRealTimers(); });
const service = (scenario: Parameters<typeof makeService>[0]) => { const next = makeService(scenario); active.push(next); return next; };
const get = (api: CatalogService, path: string) => api.handle(path).then(response => response.json());
const run = (api: CatalogService, prompt: string) => api.handle("/api/agent/runs", { method: "POST", body: JSON.stringify({ threadId: "new-thread", runId: "run-001", messages: [{ ...userMessage, content: prompt }] }) });

it.each([
  { viz: "logs", distributions: ["log_volume", "log_volume_unspecified"] },
  { viz: "traces", distributions: ["trace_duration"] },
])("makes the $viz distribution agree with its result rows", async ({ viz, distributions }) => {
  const api = service({});
  const response = await api.handle("/api/queries/run", {
    method: "POST",
    body: JSON.stringify({ dashboard: { panels: [{ id: "search", viz }, ...distributions.map(id => ({ id }))] } }),
  });
  const { results }: { results: { frame: Frame }[] } = await response.json();
  const [rows, ...charts] = results.map(result => result.frame);
  const column = (frame: Frame, name: string) => frame.values[frame.columns.findIndex(candidate => candidate.name === name)];
  if (viz === "logs") {
    const [volume, unspecified] = charts;
    const times = column(volume, "time");
    expect(times).toEqual([...column(rows, "time")].sort((a, b) => Number(a) - Number(b)));
    for (const [index, time] of times.entries()) {
      const severity = String(column(rows, "severity")[column(rows, "time").indexOf(time)]).toLowerCase();
      expect(column(volume, severity)[index]).toBe(1);
      expect(column(unspecified, "unspecified")[index]).toBe(0);
    }
    expect(volume.values.slice(1).flat().reduce<number>((sum, value) => sum + Number(value), 0)).toBe(rows.rows);
  } else {
    const [histogram] = charts;
    const durations = column(rows, "duration_ms").map(Number);
    const uppers = column(histogram, "bucket_upper").map(Number);
    expect(column(histogram, "count")).toEqual(column(histogram, "bucket_lower").map((lower, i) =>
      durations.filter(duration => duration >= Number(lower) && duration < uppers[i]).length));
    expect(column(histogram, "count").reduce<number>((sum, value) => sum + Number(value), 0)).toBe(rows.rows);
  }
});

it("persists a new thread, saved dashboard provenance and transcript within one story only", async () => {
  vi.useFakeTimers();
  const api = service({ empty: true, run: "dashboard" });
  const other = service({ empty: true });
  const response = await run(api, dashboardQuestion);
  expect((await get(api, "/api/agent/threads")).items).toEqual([expect.objectContaining({ id: "new-thread", title: `${dashboardQuestion.slice(0, 72).trim()}…` })]);
  expect((await get(api, "/api/dashboards")).dashboards).toEqual([]);
  const stream = response.text();
  await vi.runAllTimersAsync();
  await stream;
  expect((await get(api, "/api/dashboards")).dashboards).toEqual([expect.objectContaining({ origin: { thread_id: "new-thread", message_id: userMessage.id, request_excerpt: dashboardQuestion } })]);
  expect((await get(api, "/api/agent/threads/new-thread")).messages).toEqual([{ ...userMessage, content: dashboardQuestion }, ...savedMessages.slice(1)]);
  expect((await get(api, "/api/agent/threads?q=missing")).items).toEqual([]);
  expect((await get(other, "/api/agent/threads")).items).toEqual([]);
  expect((await get(other, "/api/dashboards")).dashboards).toEqual([]);
});

it.each(["answered", "saved"] as const)("seeds thread and dashboard lists for the %s history independently", async chat => {
  const api = service({ empty: true, chat });
  expect((await get(api, "/api/agent/threads")).items).toEqual([expect.objectContaining({ id: "commerce-review" })]);
  expect((await get(api, "/api/dashboards")).dashboards).toHaveLength(1);
  expect((await get(api, "/api/agent/threads/commerce-review")).messages[0].content).toBe(chat === "saved" ? dashboardQuestion : question);
});

it("paces recording tool work at 1–2 seconds and streams text at a readable rate", async () => {
  vi.useFakeTimers();
  const api = service({ empty: true, run: "question", pace: "recording" });
  const response = await run(api, question);
  const reader = response.body!.getReader();
  const events: { type: string; delta?: string; at: number }[] = [];
  const consume = async () => {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      events.push({ ...JSON.parse(new TextDecoder().decode(next.value).slice(6)), at: Date.now() });
    }
  };
  const finished = consume();
  await vi.runAllTimersAsync();
  await finished;
  const work = events.find(event => event.type === "TOOL_CALL_RESULT")!.at - events.find(event => event.type === "TOOL_CALL_START")!.at;
  expect(work).toBeGreaterThanOrEqual(1000);
  expect(work).toBeLessThanOrEqual(2000);
  const chunks = events.filter(event => event.type === "TEXT_MESSAGE_CONTENT");
  const rate = chunks.slice(1).reduce((sum, event) => sum + event.delta!.length, 0) / ((chunks.at(-1)!.at - chunks[0].at) / 1000);
  expect(rate).toBeGreaterThanOrEqual(20);
  expect(rate).toBeLessThanOrEqual(40);
});
