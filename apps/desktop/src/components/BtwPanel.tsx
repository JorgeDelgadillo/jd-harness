import { useState, type FormEvent, type KeyboardEvent } from "react";
import type { BtwHandoffMode, BtwMessage, BtwMode, BtwThread, ToolCallInfo } from "@jd/contracts";
import type { BtwStreamingState } from "../state";

interface Props {
  threads: BtwThread[];
  activeThreadId: string | null;
  messages: BtwMessage[];
  calls: ToolCallInfo[];
  streaming: BtwStreamingState | null;
  turnActive: boolean;
  onCreate: (mode: BtwMode) => Promise<void> | void;
  onSelect: (threadId: string) => Promise<void> | void;
  onSend: (content: string) => Promise<boolean> | boolean | Promise<void> | void;
  onAbort: () => Promise<void> | void;
  onClear: () => Promise<void> | void;
  onDismiss: () => Promise<void> | void;
  onHandoff: (mode: BtwHandoffMode) => Promise<void> | void;
}

const MODE_LABELS: Record<BtwMode, string> = {
  aside: "Aside",
  tangent: "Tangent",
  ask: "Ask (read-only)",
};

const MODE_HINTS: Record<BtwMode, string> = {
  aside: "Context-aware side thread. Replies stay isolated from the main conversation.",
  tangent: "Contextless thread. Shares zero main-session history or task state.",
  ask: "Read-only exploration. Cannot write files or execute shell commands.",
};

export function BtwPanel({
  threads,
  activeThreadId,
  messages,
  calls,
  streaming,
  turnActive,
  onCreate,
  onSelect,
  onSend,
  onAbort,
  onClear,
  onDismiss,
  onHandoff,
}: Props) {
  const [draft, setDraft] = useState("");
  const [handoffPending, setHandoffPending] = useState<BtwHandoffMode | null>(null);
  const activeThread = threads.find((t) => t.id === activeThreadId) ?? null;

  const submit = async () => {
    const submitted = draft;
    const text = submitted.trim();
    if (!text || turnActive) return;
    const result = await onSend(text);
    if (result !== false) {
      setDraft((current) => (current === submitted ? "" : current));
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  const runHandoff = async (mode: BtwHandoffMode) => {
    if (handoffPending || turnActive || !activeThread || messages.length === 0) return;
    setHandoffPending(mode);
    try {
      await onHandoff(mode);
    } finally {
      setHandoffPending(null);
    }
  };

  const visibleMessages = messages.filter((msg) =>
    msg.content.some((block) => block.type === "text" && block.text.trim().length > 0),
  );

  return (
    <div className="btw-panel" aria-label="BTW side conversation">
      <div className="btw-toolbar">
        <div className="btw-new-group" role="group" aria-label="New BTW conversation">
          <button
            type="button"
            className="btw-mode-btn"
            onClick={() => void onCreate("aside")}
            disabled={turnActive}
            title="Start a context-aware side conversation (/btw)"
          >
            + Aside
          </button>
          <button
            type="button"
            className="btw-mode-btn"
            onClick={() => void onCreate("tangent")}
            disabled={turnActive}
            title="Start a contextless tangent with no main-session content (/btw:tangent)"
          >
            + Tangent
          </button>
          <button
            type="button"
            className="btw-mode-btn"
            onClick={() => void onCreate("ask")}
            disabled={turnActive}
            title="Start a read-only side conversation (/btw:ask)"
          >
            + Ask
          </button>
        </div>

        {activeThread && (
          <div className="btw-thread-controls">
            {threads.length > 1 ? (
              <select
                className="btw-thread-select"
                aria-label="Select BTW thread"
                value={activeThread.id}
                onChange={(e) => void onSelect(e.target.value)}
                disabled={turnActive}
              >
                {threads.map((t) => (
                  <option key={t.id} value={t.id}>
                    [{MODE_LABELS[t.mode]}] {t.title || "Untitled BTW"}
                  </option>
                ))}
              </select>
            ) : (
              <span className={`btw-mode-badge btw-mode-${activeThread.mode}`}>
                {MODE_LABELS[activeThread.mode]}
              </span>
            )}
            <div className="btw-thread-actions">
              <button
                type="button"
                className="btw-action-btn"
                onClick={() => void onClear()}
                disabled={turnActive || messages.length === 0}
                title="Clear messages in this BTW thread"
              >
                Clear
              </button>
              <button
                type="button"
                className="btw-action-btn"
                onClick={() => void onDismiss()}
                disabled={turnActive}
                title="Dismiss and delete this BTW thread"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="btw-transcript">
        {!activeThread ? (
          <div className="btw-empty">
            <p className="btw-empty-title">Isolated side conversations</p>
            <p className="btw-empty-desc">
              Explore tangents or ask quick questions without polluting the main session context.
              Use <code>/btw</code>, <code>/btw:tangent</code>, or <code>/btw:ask</code>.
            </p>
          </div>
        ) : (
          <>
            <p className="btw-mode-hint">{MODE_HINTS[activeThread.mode]}</p>
            {visibleMessages.length === 0 && !streaming && (
              <p className="btw-empty-desc">
                Nothing here enters the main session unless you explicitly summarize or inject it.
              </p>
            )}
            {visibleMessages.map((msg) => (
              <div key={msg.id} className={`btw-message btw-message-${msg.role}`}>
                <div className="btw-message-role">{msg.role === "user" ? "You" : "BTW"}</div>
                <div className="btw-message-body">
                  {msg.content
                    .filter((b): b is { type: "text"; text: string } => b.type === "text")
                    .map((b, idx) => (
                      <p key={idx}>{b.text}</p>
                    ))}
                </div>
              </div>
            ))}
            {calls.length > 0 && (
              <div className="btw-calls" aria-label="BTW tool calls">
                {calls.map((call) => (
                  <div key={call.callId} className={`btw-call btw-call-${call.state}`}>
                    <span className="btw-call-name">{call.name}</span>
                    <span className="btw-call-state">{call.state}</span>
                  </div>
                ))}
              </div>
            )}
            {streaming && (
              <div className="btw-message btw-message-assistant btw-streaming">
                <div className="btw-message-role">BTW</div>
                <div className="btw-message-body">
                  <p>{streaming.text}</p>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {activeThread && visibleMessages.length > 0 && (
        <div className="btw-handoff-bar" role="group" aria-label="Handoff to main session">
          <button
            type="button"
            className="btw-handoff-primary"
            onClick={() => void runHandoff("summarize")}
            disabled={turnActive || handoffPending !== null}
            title="Distill this BTW thread into a concise note for the main session (/btw:summarize)"
          >
            {handoffPending === "summarize" ? "Summarizing…" : "Summarize to main"}
          </button>
          <button
            type="button"
            className="btw-handoff-secondary"
            onClick={() => void runHandoff("inject")}
            disabled={turnActive || handoffPending !== null}
            title="Insert the full BTW discussion into the main session (/btw:inject)"
          >
            {handoffPending === "inject" ? "Injecting…" : "Inject full"}
          </button>
        </div>
      )}

      <form className="btw-composer" onSubmit={handleSubmit}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            activeThread
              ? `Ask in ${MODE_LABELS[activeThread.mode]}… (/btw:summarize, /btw:inject)`
              : "Ask a side question… (creates an Aside thread)"
          }
          rows={2}
          disabled={turnActive}
          aria-label="BTW message"
        />
        <div className="btw-composer-actions">
          {turnActive ? (
            <button type="button" className="btw-stop-btn" onClick={() => void onAbort()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="btw-send-btn" disabled={!draft.trim()}>
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
