import type { OpenCodeEvent, OpenCodeRawEvent } from "./types";

/** Convert an OpenCode SSE event into the small set the core consumes. */
export function mapOpenCodeEvent(event: OpenCodeRawEvent): OpenCodeEvent | null {
  const data = event.data ?? {};
  const sessionId = typeof data["sessionID"] === "string" ? data["sessionID"] : null;
  if (!sessionId) return null;

  switch (event.type) {
    case "session.text.delta":
      return {
        type: "text",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        delta: String(data["delta"] ?? ""),
      };

    case "session.reasoning.started":
      return {
        type: "reasoning-start",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
      };

    case "session.reasoning.delta":
      return {
        type: "reasoning",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        delta: String(data["delta"] ?? ""),
      };

    case "session.step.started":
      return {
        type: "status",
        sessionId,
        status: "thinking",
        message: null,
        attempt: null,
      };

    case "session.tool.input.started":
      return {
        type: "tool-start",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        name: String(data["name"] ?? "tool"),
      };

    case "session.tool.input.delta":
      return {
        type: "tool-input",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        delta: String(data["delta"] ?? ""),
      };

    case "session.tool.input.ended":
      return {
        type: "tool-input-end",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        text: String(data["text"] ?? ""),
      };

    case "session.tool.called":
      return {
        type: "tool-call",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        input: data["input"] ?? {},
      };

    case "session.tool.success":
      return {
        type: "tool-result",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        content: textOfContent(data["content"]),
        isError: false,
      };

    case "session.tool.failed":
      return {
        type: "tool-result",
        sessionId,
        messageId: String(data["assistantMessageID"] ?? ""),
        callId: String(data["id"] ?? ""),
        content:
          errorText(data["error"]) ||
          textOfContent(data["content"]) ||
          "OpenCode tool call failed",
        isError: true,
      };

    case "permission.asked":
      return {
        type: "permission",
        sessionId,
        requestId: String(data["id"] ?? ""),
        action: String(data["action"] ?? "tool"),
        resources: Array.isArray(data["resources"])
          ? data["resources"].map((value: unknown) => String(value))
          : [],
        message: typeof data["message"] === "string" ? data["message"] : null,
      };

    case "session.usage.updated":
      return {
        type: "usage",
        sessionId,
        cost: Number(data["cost"] ?? 0),
        inputTokens: Number(data["tokens"]?.input ?? 0),
        outputTokens: Number(data["tokens"]?.output ?? 0),
      };

    case "session.status": {
      const status = data["status"];
      if (!status || typeof status !== "object") return null;
      const record = status as Record<string, unknown>;
      if (record["type"] === "retry") {
        const action = record["action"] as Record<string, unknown> | undefined;
        return {
          type: "status",
          sessionId,
          status: "retry",
          message:
            typeof action?.["message"] === "string"
              ? action["message"]
              : typeof record["message"] === "string"
                ? record["message"]
                : null,
          attempt: typeof record["attempt"] === "number" ? record["attempt"] : null,
        };
      }
      if (record["type"] === "busy") {
        return {
          type: "status",
          sessionId,
          status: "busy",
          message: null,
          attempt: null,
        };
      }
      return null;
    }

    case "session.retry.scheduled":
      return {
        type: "status",
        sessionId,
        status: "retry",
        message: errorText(data["error"]) || "Retrying the request",
        attempt: typeof data["attempt"] === "number" ? data["attempt"] : null,
      };

    case "session.idle":
      return { type: "idle", sessionId };

    case "session.execution.succeeded":
      return { type: "done", sessionId, outcome: "succeeded", error: null };

    case "session.execution.failed":
      return {
        type: "done",
        sessionId,
        outcome: "failed",
        error: errorText(data["error"]) || "OpenCode execution failed",
      };

    case "session.execution.interrupted":
      return { type: "done", sessionId, outcome: "interrupted", error: null };

    default:
      return null;
  }
}

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      if (record["type"] === "text") return String(record["text"] ?? "");
      if (record["type"] === "file") {
        return `[file: ${String(record["name"] ?? record["uri"] ?? "attachment")}]`;
      }
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (!error || typeof error !== "object") return String(error ?? "");
  const record = error as Record<string, unknown>;
  for (const key of ["description", "message", "detail", "reason", "error", "type", "code"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  for (const key of ["data", "cause", "metadata"]) {
    const nested = record[key];
    if (nested && typeof nested === "object") {
      const text = errorText(nested);
      if (text.length > 0) return text;
    }
  }
  try {
    const json = JSON.stringify(error);
    return json.length > 2 ? json.slice(0, 1_500) : "";
  } catch {
    return "";
  }
}
