import { screen, within } from "@testing-library/dom";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Rail from "./rail";
import { threadHistoryQueryKey } from "./api";

const fetchMock = vi.fn<typeof fetch>();
const cleanups: (() => void)[] = [];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function respond(input: RequestInfo | URL, init?: RequestInit) {
  const { pathname } = new URL(String(input), "http://localhost");
  if (pathname === "/api/dashboards") return json({ dashboards: [
    { id: "dash-main", name: "System overview", is_default: true, origin: { thread_id: "source", request_excerpt: "Private request" } },
    { id: "dash-checkout", name: "Checkout", is_default: false },
  ] });
  if (pathname === "/api/agent/threads") return json({ items: [{ id: "thread-checkout", title: "Checkout latency" }], next_cursor: null });
  if (pathname.startsWith("/api/agent/threads/") && init?.method === "PATCH") return json({ title: "Checkout follow-up" });
  if (pathname.startsWith("/api/agent/threads/") && init?.method === "DELETE") return new Response(null, { status: 204 });
  throw new Error(`unexpected request: ${pathname}`);
}

function mount(props: Partial<Parameters<typeof Rail>[0]> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cleanups.push(() => { root.unmount(); client.clear(); });
  const handlers = {
    onNewChat: vi.fn(), onSelectThread: vi.fn(), onDeletedThread: vi.fn(), onSelectDashboard: vi.fn(), onNavigate: vi.fn(),
  };
  const render = () => root.render(<QueryClientProvider client={client}><MantineProvider>
    <Rail agentAvailable {...handlers} {...props} />
  </MantineProvider></QueryClientProvider>);
  return { root, handlers, render, client };
}

function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
}

describe("Rail", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input, init) => respond(input, init));
    localStorage.clear();
  });

  afterEach(async () => {
    await act(async () => cleanups.splice(0).forEach(cleanup => cleanup()));
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("keeps primary navigation and Settings outside the recent lists' scroll viewport", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/agent/threads") return json({ items: Array.from({ length: 30 }, (_, i) => ({ id: `chat-${i}`, title: `Chat ${i}`, updated_at: "2026-07-22 03:00:00" })), next_cursor: "next" });
      if (path === "/api/dashboards") return json({ dashboards: Array.from({ length: 25 }, (_, i) => ({ id: `dash-${i}`, name: `Dashboard ${i}` })) });
      return respond(input, init);
    });
    const { root, render } = mount();
    try {
      await act(async () => render());
      await screen.findByText("Dashboard 0");
      await screen.findByText("Chat 0");
      const viewport = screen.getByText("Dashboard 0").closest(".mantine-ScrollArea-viewport");
      expect(viewport?.contains(screen.getByText("Chat 0"))).toBe(true);
      for (const label of ["New chat", "Explore", "Logs", "Traces", "Alerts", "Settings"]) {
        expect(viewport?.contains(screen.getByText(label, { exact: true })), label).toBe(false);
      }
      expect(screen.getByRole("link", { name: "Dashboards" }).getAttribute("href")).toBe("/dashboards");
      expect(screen.queryByRole("textbox", { name: /search/i })).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens existing rows and keeps dashboard provenance out of navigation", async () => {
    const { render, handlers } = mount({ activeThreadID: "thread-checkout" });
    await act(async () => render());
    const chat = await screen.findByRole("link", { name: "Checkout latency" });
    expect(chat.getAttribute("aria-current")).toBe("page");
    expect(chat.getAttribute("href")).toBe("/chat/thread-checkout");
    await act(async () => chat.click());
    expect(handlers.onSelectThread).toHaveBeenCalledWith("thread-checkout");
    const board = await screen.findByRole("link", { name: "Checkout" });
    expect(board.getAttribute("href")).toBe("/dashboards/dash-checkout");
    await act(async () => board.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    expect(handlers.onSelectDashboard).not.toHaveBeenCalled();
    await act(async () => board.click());
    expect(handlers.onSelectDashboard).toHaveBeenCalledWith("dash-checkout");
    expect(screen.getByRole("img", { name: "Default" })).toBeTruthy();
    expect(screen.queryByText(/Built from|Private request/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View all chats" })).toBeNull();
    expect(screen.queryByRole("link", { name: "View all dashboards" })).toBeNull();
  });

  it("keeps an active chat from a later cached page alongside recent chats", async () => {
    const { client, render } = mount({ activePath: "/chat/older", activeThreadID: "older" });
    client.setQueryDefaults(threadHistoryQueryKey, { staleTime: Infinity });
    client.setQueryData([...threadHistoryQueryKey, ""], {
      pages: [
        { items: Array.from({ length: 6 }, (_, i) => ({ id: `recent-${i}`, title: `Recent chat ${i}` })), next_cursor: "next" },
        { items: [{ id: "older", title: "Older investigation" }], next_cursor: null },
      ],
      pageParams: ["", "next"],
    });
    await act(async () => render());
    expect(screen.getByRole("link", { name: "Older investigation", current: "page" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Recent chat 0" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Recent chat 5" })).toBeNull();
    expect(screen.getByRole("link", { name: "View all chats" })).toBeTruthy();
  });

  it("remembers a collapsed section across mounts", async () => {
    const first = mount();
    await act(async () => first.render());
    await screen.findByRole("link", { name: "Checkout latency" });
    await act(async () => screen.getByRole("button", { name: "Recent" }).click());
    expect(screen.queryByRole("link", { name: "Checkout latency" })).toBeNull();
    await act(async () => first.root.unmount());
    const next = mount();
    await act(async () => next.render());
    expect(screen.getByRole("button", { name: "Recent" }).getAttribute("aria-expanded")).toBe("false");
    await act(async () => screen.getByRole("button", { name: "Recent" }).click());
    expect(await screen.findByRole("link", { name: "Checkout latency" })).toBeTruthy();
  });

  it.each([true, false])("links primary destinations and hides chats when disabled (collapsed=%s)", async collapsed => {
    const { render } = mount({ collapsed, agentAvailable: false, activePath: "/settings/ingest" });
    await act(async () => render());
    const rail = within(screen.getByRole("navigation"));
    for (const label of ["Explore", "Logs", "Traces", "Dashboards", "Alerts", "Settings"]) {
      expect(rail.getByRole("link", { name: label }).getAttribute("href")).toBe(`/${label.toLowerCase()}`);
    }
    expect(rail.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    expect(rail.queryByRole("button", { name: "New chat" })).toBeNull();
    expect(rail.queryByRole("link", { name: /chats/i })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/agent/threads"))).toBe(false);
  });

  it("renames and deletes a chat", async () => {
    const { root, handlers, render } = mount();
    await act(async () => render());
    await vi.waitFor(() => expect(document.querySelector('button[aria-label="Actions for Checkout latency"]')).not.toBeNull());
    const openActions = () => document.querySelector('button[aria-label="Actions for Checkout latency"]') as HTMLButtonElement;

    await act(async () => openActions().click());
    const rename = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent?.includes("Rename"));
    await act(async () => rename?.click());
    const name = document.querySelector('input[value="Checkout latency"]') as HTMLInputElement;
    await act(async () => setValue(name, "Checkout follow-up"));
    const save = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "Save");
    await act(async () => save?.click());
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));

    await act(async () => openActions().click());
    const remove = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent?.includes("Delete"));
    await act(async () => remove?.click());
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((button) => button.textContent?.trim() === "Delete chat");
    await act(async () => confirm?.click());
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true));
    expect(handlers.onDeletedThread).toHaveBeenCalledWith("thread-checkout");
    await act(async () => root.unmount());
  });
});
