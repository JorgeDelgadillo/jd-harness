import { useEffect, useRef } from "react";
import type { Message, ToolCallInfo, TurnStatusInfo } from "@jd/contracts";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import type { StreamingState } from "../state";
import { ToolActivity } from "./ToolActivity";
import { ToolCallGroup } from "./ToolCallGroup";

interface Props {
  messages: Message[];
  calls: ToolCallInfo[];
  streaming: StreamingState | null;
  turnActive: boolean;
  turnStatus: TurnStatusInfo | null;
  canBranch: boolean;
  onBranch: (messageId: string) => void;
}

interface Turn {
  key: string;
  messages: Message[];
  calls: ToolCallInfo[];
  lastToolIndex: number;
}

function buildTurns(messages: Message[], calls: ToolCallInfo[]): Turn[] {
  const visible = messages.filter((message) =>
    message.content.some((block) => block.type !== "tool_result"),
  );
  const turns: Turn[] = [];

  for (const message of visible) {
    if (message.role === "user") {
      turns.push({ key: message.id, messages: [message], calls: [], lastToolIndex: -1 });
      continue;
    }

    let current = turns[turns.length - 1];
    if (!current || current.key === message.id || current.messages[0]?.role === "assistant") {
      current = { key: message.id, messages: [], calls: [], lastToolIndex: -1 };
      turns.push(current);
    }
    current.messages.push(message);
    for (const block of message.content) {
      if (block.type !== "tool_call") continue;
      const call = calls.find((candidate) => candidate.callId === block.callId);
      if (!call) continue;
      current.calls.push(call);
      current.lastToolIndex = current.messages.length - 1;
    }
  }

  return turns;
}

function hasText(message: Message): boolean {
  return message.content.some((block) => block.type === "text");
}

export function Chat({
  messages,
  calls,
  streaming,
  turnActive,
  turnStatus,
  canBranch,
  onBranch,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const turns = buildTurns(messages, calls);
  const persistedCalls = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_call") persistedCalls.add(block.callId);
    }
  }
  const liveCalls = calls.filter((call) => !persistedCalls.has(call.callId));

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, calls, streaming?.text, streaming?.reasoning, turnStatus, turnActive]);

  return (
    <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-5">
        {turns.map((turn) => {
          const before =
            turn.lastToolIndex >= 0
              ? turn.messages.slice(0, turn.lastToolIndex + 1)
              : turn.messages;
          const after = turn.lastToolIndex >= 0 ? turn.messages.slice(turn.lastToolIndex + 1) : [];

          return (
            <div key={turn.key} className="flex flex-col gap-3">
              {before
                .filter((message) => hasText(message))
                .map((message) => (
                  <MessageView
                    key={message.id}
                    message={message}
                    canBranch={canBranch}
                    onBranch={onBranch}
                  />
                ))}
              {turn.calls.length > 0 && <ToolCallGroup calls={turn.calls} />}
              {after
                .filter((message) => hasText(message))
                .map((message) => (
                  <MessageView
                    key={message.id}
                    message={message}
                    canBranch={canBranch}
                    onBranch={onBranch}
                  />
                ))}
            </div>
          );
        })}

        {turnActive && (
          <ToolActivity
            calls={liveCalls}
            reasoning={streaming?.reasoning ?? ""}
            status={turnStatus}
            hasText={(streaming?.text.length ?? 0) > 0}
          />
        )}

        {streaming && streaming.text.length > 0 && (
          <div className="flex justify-start">
            <div className="max-w-[85%] rounded-lg bg-neutral-800/70 px-4 py-2">
              <Markdown text={streaming.text} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="prose prose-invert prose-sm max-w-none prose-pre:bg-neutral-950 prose-pre:text-xs prose-code:text-xs prose-a:text-emerald-400 prose-headings:text-neutral-100">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

function MessageView({
  message,
  canBranch,
  onBranch,
}: {
  message: Message;
  canBranch: boolean;
  onBranch: (messageId: string) => void;
}) {
  const text = message.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  if (text.length === 0) return null;

  return (
    <div className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
      <div className="group flex max-w-[85%] flex-col gap-2">
        {message.role === "user" ? (
          <div className="rounded-lg bg-neutral-700/70 px-4 py-2 text-sm whitespace-pre-wrap text-neutral-100">
            {text}
          </div>
        ) : (
          <div className="rounded-lg bg-neutral-800/70 px-4 py-2">
            <Markdown text={text} />
          </div>
        )}
        {canBranch && (
          <button
            className={`${
              message.role === "user" ? "self-end" : "self-start"
            } text-[10px] text-neutral-600 opacity-0 hover:text-neutral-300 group-hover:opacity-100`}
            onClick={() => onBranch(message.id)}
            title="Create a new session from this point"
          >
            ⑂ branch
          </button>
        )}
      </div>
    </div>
  );
}
