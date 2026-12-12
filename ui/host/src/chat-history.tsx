import { ConfirmDialog, DataState, NavItem, Notice, PageHeader } from "@labstack/ui";
import { ActionIcon, Box, Button, Group, Menu, Modal, Stack, Text, TextInput } from "@mantine/core";
import { ChatCircle, DotsThree, PencilSimple, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { threadHistoryQueryKey } from "./api";
import { usePitotApp } from "./app-context";
import { authorizedFetch } from "./auth";
import { dashboardsKey } from "./dashboards/api";
import { iconSize } from "./icons";
import { followLink } from "./navigation";

type ThreadSummary = { id: string; title: string; updated_at: string };
type ThreadPage = { items: ThreadSummary[]; next_cursor: string | null };

export function useChatHistory(enabled: boolean, query = "") {
  return useInfiniteQuery({
    queryKey: [...threadHistoryQueryKey, query],
    queryFn: async ({ pageParam, signal }): Promise<ThreadPage> => {
      const params = new URLSearchParams({ page_size: "30" });
      if (query) params.set("q", query);
      if (pageParam) params.set("cursor", pageParam);
      const response = await authorizedFetch(`/api/agent/threads?${params}`, { signal });
      if (!response.ok) throw new Error("Chats could not be loaded.");
      return response.json();
    },
    initialPageParam: "",
    getNextPageParam: page => page.next_cursor ?? undefined,
    enabled,
  });
}

export function ChatHistoryPage() {
  const { agentAvailable, newThread, selectThread } = usePitotApp();
  const history = useChatHistory(agentAvailable);
  const threads = history.data?.pages.flatMap(page => page.items) ?? [];

  return <Stack px={{ base: "md", sm: "xl" }} py="lg" maw={960}>
    <PageHeader title="Chats" actions={agentAvailable && <Button onClick={newThread}>New chat</Button>} />
    {!agentAvailable ? <DataState state="empty" variant="page" bare titleOrder={2} empty={{ title: "Chat is unavailable", description: "Ask your Pitot administrator to enable chat." }} />
      : history.isError ? <DataState state="error" bare error={{ message: "Chats could not be loaded.", onRetry: () => void history.refetch() }} />
      : history.isPending ? <DataState state="loading" loadingLabel="Loading chats" rows={4} />
      : threads.length === 0 ? <DataState state="empty" variant="page" bare titleOrder={2} empty={{ title: "No chats yet", description: "Start a chat to investigate your telemetry." }} />
      : <>
        <ChatRows threads={threads} onSelect={selectThread} />
        {history.hasNextPage && <Button variant="default" style={{ alignSelf: "start" }} loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>Load more chats</Button>}
      </>}
  </Stack>;
}

export function ChatRows({ threads, activeID, onSelect, onDeleted }: {
  threads: ThreadSummary[]; activeID?: string; onSelect(id: string): void; onDeleted?(id: string): void;
}) {
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState<ThreadSummary | null>(null);
  const [deleting, setDeleting] = useState<ThreadSummary | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [busy, setBusy] = useState(false);

  function beginRename(thread: ThreadSummary) { setMutationError(""); setRenameTitle(thread.title); setRenaming(thread); }

  async function renameThread() {
    if (!renaming || !renameTitle.trim()) return;
    setBusy(true); setMutationError("");
    try {
      const response = await authorizedFetch(`/api/agent/threads/${encodeURIComponent(renaming.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: renameTitle.trim() }) });
      if (!response.ok) throw new Error(`Unable to rename chat (${response.status})`);
      await queryClient.invalidateQueries({ queryKey: threadHistoryQueryKey });
      setRenaming(null);
    } catch (cause) {
      setMutationError(cause instanceof Error ? cause.message : "Unable to rename this chat.");
    } finally { setBusy(false); }
  }

  async function deleteThread() {
    if (!deleting) return;
    setBusy(true); setMutationError("");
    try {
      const response = await authorizedFetch(`/api/agent/threads/${encodeURIComponent(deleting.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error(`Unable to delete chat (${response.status})`);
      const deletedID = deleting.id;
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: threadHistoryQueryKey });
      await queryClient.invalidateQueries({ queryKey: dashboardsKey });
      onDeleted?.(deletedID);
    } catch (cause) {
      setMutationError(cause instanceof Error ? cause.message : "Unable to delete this chat.");
    } finally { setBusy(false); }
  }

  return <>
    {threads.map(thread => {
      const title = thread.title || "Untitled chat";
      return <Box key={thread.id} className="rail-chat">
        <NavItem href={`/chat/${encodeURIComponent(thread.id)}`} active={thread.id === activeID} className="shell-nav-item"
          onClick={followLink(() => onSelect(thread.id))} leftSection={<ChatCircle size={iconSize.navigation} />}
          label={<Text span inherit display="block" truncate title={title}>{title}</Text>} />
        <Menu position="bottom-end" withinPortal>
          <Menu.Target>
            <ActionIcon className="rail-chat-actions" variant="default" color="gray" size="sm" aria-label={`Actions for ${title}`}><DotsThree size={iconSize.action} /></ActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Item leftSection={<PencilSimple />} onClick={() => beginRename(thread)}>Rename</Menu.Item>
            <Menu.Item color="bad" leftSection={<Trash />} onClick={() => { setMutationError(""); setDeleting(thread); }}>Delete</Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </Box>;
    })}
    <Modal opened={renaming !== null} onClose={() => !busy && setRenaming(null)} title="Rename chat" centered>
      <form onSubmit={(event) => { event.preventDefault(); void renameThread(); }}>
        <Stack>
          <TextInput label="Name" value={renameTitle} onChange={(event) => setRenameTitle(event.currentTarget.value)} maxLength={120} autoFocus />
          {mutationError && <Notice tone="danger">{mutationError}</Notice>}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRenaming(null)} disabled={busy}>Cancel</Button>
            <Button type="submit" loading={busy} disabled={!renameTitle.trim()}>Save</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
    <ConfirmDialog opened={deleting !== null} onClose={() => setDeleting(null)} title="Delete chat?" confirmLabel="Delete chat" tone="danger" pending={busy ? "confirm" : null} error={mutationError || undefined} onConfirm={() => void deleteThread()}>
      This permanently removes {deleting?.title} and its saved messages.
    </ConfirmDialog>
  </>;
}
