import { useLayoutEffect, useRef, useState } from "react";

interface Props {
  turnActive: boolean;
  onSend: (content: string) => void;
  onAbort: () => void;
}

export function Composer({ turnActive, onSend, onAbort }: Props) {
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const fit = () => {
      textarea.style.height = "auto";
      const max = Math.min(window.innerHeight * 0.5, 480);
      textarea.style.height = `${Math.min(textarea.scrollHeight, max)}px`;
      textarea.style.overflowY = textarea.scrollHeight > max ? "auto" : "hidden";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [text]);

  const submit = () => {
    const value = text.trim();
    if (!value || turnActive) return;
    onSend(value);
    setText("");
    textareaRef.current?.focus();
  };

  return (
    <div className="border-t border-neutral-800 px-4 py-3">
      <div className="mx-auto max-w-4xl">
        <div className="flex items-end gap-2 rounded-lg border border-neutral-700 bg-neutral-900 p-2 focus-within:border-neutral-500">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={turnActive}
            placeholder={
              turnActive
                ? "Working — abort or wait…"
                : "Ask anything (Enter to send, Shift+Enter for newline)"
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            className="min-h-[2.75rem] max-h-[50vh] flex-1 resize-none overflow-y-hidden bg-transparent px-2 py-1.5 text-[15px] leading-6 text-neutral-200 outline-none placeholder:text-neutral-600"
          />
          {turnActive ? (
            <button
              className="rounded bg-red-900/70 px-3 py-1.5 text-sm text-red-100 hover:bg-red-800"
              onClick={onAbort}
            >
              Abort
            </button>
          ) : (
            <button
              className="rounded bg-emerald-700 px-3 py-1.5 text-sm text-white hover:bg-emerald-600 disabled:opacity-40"
              disabled={text.trim().length === 0}
              onClick={submit}
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
