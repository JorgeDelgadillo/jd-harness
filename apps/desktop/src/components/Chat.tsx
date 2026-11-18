import { useEffect, useRef } from "react";
import type { Message, ToolCallBlock, ToolCallInfo } from "@jd/contracts";
import type { StreamingState } from "../state";
import { ToolCallCard } from "./ToolCallCard";

interface Props {
  messages: Message[];
  calls: ToolCallInfo[];
  streaming: StreamingState | null;
}

export function Chat({ messages, calls, streaming }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);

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
            <MessageView key={message.id} message={message} calls={calls} />
          ))}

        {streaming && (
          <div className="flex justify-start">
            <div className="max-w-[80%] rounded-lg bg-neutral-800/70 px-4 py-2 text-sm whitespace-pre-wrap">
              {streaming.text || "…"}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function MessageView({ message, calls }: { message: Message; calls: ToolCallInfo[] }) {
  const text = message.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  const toolCalls = message.content.filter(
    (block): block is ToolCallBlock => block.type === "tool_call",
  );

  return (
    <div className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
      <div className="flex max-w-[85%] flex-col gap-2">
        {text && (
          <div
            className={`rounded-lg px-4 py-2 text-sm whitespace-pre-wrap ${
              message.role === "user"
                ? "bg-neutral-700/70 text-neutral-100"
                : "bg-neutral-800/70 text-neutral-200"
            }`}
          >
            {text}
          </div>
        )}
        {toolCalls.map((block) => {
          const call = calls.find((c) => c.callId === block.callId);
          return call ? <ToolCallCard key={call.callId} call={call} /> : null;
        })}
      </div>
    </div>
  );
}
