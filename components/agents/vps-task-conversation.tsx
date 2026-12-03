"use client";

import { useRouter } from "next/navigation";

import { TaskConversation } from "@/components/tasks/task-conversation";
import type { TaskView } from "@/lib/tasks/service";
import type { TaskAgentId } from "@/lib/validations/task";

export function VpsTaskConversation({ task, issue, connected, sessionId, readOnly, hidePrompt }: {
  task: TaskView;
  sessionId?: string;
  readOnly?: boolean;
  hidePrompt?: boolean;
  issue?: string;
  connected: Record<TaskAgentId, boolean>;
}) {
  const router = useRouter();
  return <TaskConversation key={sessionId ?? task.id} task={task} vps={{ issue, connected, sessionId }} readOnly={readOnly} hidePrompt={hidePrompt} onSent={() => router.refresh()} />;
}
