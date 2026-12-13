import { createFileRoute } from "@tanstack/react-router";
import { ChatHistoryPage } from "../chat-history";

export const Route = createFileRoute("/chat/history")({ component: ChatHistoryPage });
