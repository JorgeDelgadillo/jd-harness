import { useEffect, useRef } from "react";
import type { Message, ToolCallBlock, ToolCallInfo } from "@jd/contracts";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import type { StreamingState } from "../state";
import { ToolActivity } from "./ToolActivity";
import { ToolCallCard } from "./ToolCallCard";

interface Props {
  messages: Message[];
  calls: ToolCallInfo[];
  streaming: StreamingState | null;
  onBranch: (messageId: string) => void;
}

export function Chat({ messages, calls, streaming, onBranch }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeCalls = calls.filter(
    (call) => call.state === "running" || call.state === "pending",
  );

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, calls, streaming?.text]);

  return (
    <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        {messages
          .filter((message) => message.content.some((block) => block.type !== "tool_result"))
          .map((message) => (
            <MessageView
              key={message.id}
              message={message}
              calls={calls}
              onBranch={onBranch}
            />
          ))}

        {streaming && (
          <div className="flex justify-start">
            <div className="max-w-[85%] rounded-lg bg-neutral-800/70 px-4 py-2">
              <Markdown text={streaming.text || "…"} />
            </div>
          </div>
        )}

        {activeCalls.length > 0 && <ToolActivity calls={activeCalls} />}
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
  calls,
  onBranch,
}: {
  message: Message;
  calls: ToolCallInfo[];
  onBranch: (messageId: string) => void;
}) {
  const text = message.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  const toolCalls = message.content.filter(
    (block): block is ToolCallBlock => block.type === "tool_call",
  );
  const settledCalls = toolCalls
    .map((block) => calls.find((call) => call.callId === block.callId))
    .filter(
      (call): call is ToolCallInfo =>
        call !== undefined && call.state !== "running" && call.state !== "pending",
    );
  const failed = settledCalls.filter((call) => call.isError || call.state === "denied").length;
  const names = [...new Set(settledCalls.map((call) => call.name))];

  return (
    <div className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
      <div className="group flex max-w-[85%] flex-col gap-2">
        {text &&
          (message.role === "user" ? (
            <div className="rounded-lg bg-neutral-700/70 px-4 py-2 text-sm whitespace-pre-wrap text-neutral-100">
              {text}
            </div>
          ) : (
            <div className="rounded-lg bg-neutral-800/70 px-4 py-2">
              <Markdown text={text} />
            </div>
          ))}
        {settledCalls.length > 0 && (
          <details className="w-full rounded-md border border-neutral-800 bg-neutral-900/30">
            <summary className="flex cursor-pointer select-none items-center gap-2 px-2.5 py-1.5 text-[11px] text-neutral-500 hover:text-neutral-300">
              <span>⚙</span>
              <span>
                {settledCalls.length} tool call{settledCalls.length === 1 ? "" : "s"}
              </span>
              <span className="truncate font-mono text-neutral-600">
                {names.slice(0, 3).join(", ")}
                {names.length > 3 ? ` +${names.length - 3}` : ""}
              </span>
              {failed > 0 && (
                <span className="ml-auto shrink-0 text-red-400">{failed} failed</span>
              )}
            </summary>
            <div className="flex flex-col gap-1.5 border-t border-neutral-800/70 p-1.5">
              {settledCalls.map((call) => (
                <ToolCallCard key={call.callId} call={call} />
              ))}
            </div>
          </details>
        )}
        {text && (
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
