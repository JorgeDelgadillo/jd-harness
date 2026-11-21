import type { ModelInfo, OpenCodeLoginAttempt } from "@jd/contracts";

/** Raw v2 model shape (subset we depend on). */
export interface OpenCodeModel {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  enabled?: boolean;
  status?: string;
  capabilities?: { tools?: boolean };
  limit?: { context?: number };
  cost?: Array<{ input?: number; output?: number }>;
}

export interface OpenCodeCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value?: { type?: string };
}

export interface OpenCodeProvider {
  id: string;
  name: string;
  activation?: string;
}

export interface OpenCodeSession {
  id: string;
  title?: string;
}

export interface OpenCodeIntegrationMethod {
  id?: string;
  type: string;
  label?: string;
  form?: Array<{ key: string; default?: unknown; hidden?: boolean }>;
}

export interface OpenCodeIntegration {
  id: string;
  name: string;
  methods: OpenCodeIntegrationMethod[];
}

export type { OpenCodeLoginAttempt };

/**
 * Minimal OpenCode client surface the host uses. The real `@opencode/client`
 * (ESM) is loaded with a native dynamic import and structurally adapted to
 * this interface, which also serves as the test seam.
 */
export interface OpenCodeClientLike {
  credential: {
    list(): Promise<OpenCodeCredential[]>;
    activate(input: { credentialID: string }): Promise<void>;
    remove(input: { credentialID: string }): Promise<void>;
  };
  provider: {
    list(input: { location: { directory: string } }): Promise<{ data: OpenCodeProvider[] }>;
  };
  model: {
    list(input: { location: { directory: string } }): Promise<{ data: OpenCodeModel[] }>;
    default(input: {
      location: { directory: string };
    }): Promise<{ data: OpenCodeModel | null }>;
  };
  session: {
    create(input: {
      location: { directory: string };
      title?: string;
      model?: { providerID: string; id: string };
    }): Promise<OpenCodeSession>;
    get(input: { sessionID: string }): Promise<OpenCodeSession>;
    prompt(input: { sessionID: string; text: string }): Promise<{ id: string }>;
    switchModel(input: {
      sessionID: string;
      model: { providerID: string; id: string };
    }): Promise<void>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
    command(input: { sessionID: string; name: string; text: string }): Promise<void>;
    inbox: {
      cancel(input: { sessionID: string; inboxID: string }): Promise<void>;
    };
  };
  permission: {
    reply(input: {
      sessionID: string;
      requestID: string;
      decision: "once" | "always" | "reject";
    }): Promise<void>;
  };
  integration: {
    list(input: { location: { directory: string } }): Promise<{ data: OpenCodeIntegration[] }>;
    oauth: {
      connect(input: {
        integrationID: string;
        methodID: string;
        location: { directory: string };
        answer?: Record<string, string | number | boolean | string[]>;
      }): Promise<{
        data: {
          attemptID: string;
          url: string;
          instructions: string;
          mode: "auto" | "code";
          paste?: true;
        };
      }>;
      status(input: {
        integrationID: string;
        attemptID: string;
        location: { directory: string };
      }): Promise<{
        data: {
          status: "pending" | "complete" | "failed" | "expired";
          message?: string;
        };
      }>;
      complete(input: {
        integrationID: string;
        attemptID: string;
        location: { directory: string };
        code?: string;
      }): Promise<void>;
      cancel(input: {
        integrationID: string;
        attemptID: string;
        location: { directory: string };
      }): Promise<void>;
    };
  };
  event: {
    subscribe(): AsyncIterable<OpenCodeRawEvent>;
  };
}

export interface OpenCodeRawEvent {
  type: string;
  data?: Record<string, any>;
}

export type OpenCodeEvent =
  | { type: "text"; sessionId: string; messageId: string; delta: string }
  | { type: "reasoning-start"; sessionId: string; messageId: string }
  | { type: "reasoning"; sessionId: string; messageId: string; delta: string }
  | {
      type: "tool-start";
      sessionId: string;
      messageId: string;
      callId: string;
      name: string;
    }
  | {
      type: "tool-input";
      sessionId: string;
      messageId: string;
      callId: string;
      delta: string;
    }
  | {
      type: "tool-input-end";
      sessionId: string;
      messageId: string;
      callId: string;
      text: string;
    }
  | {
      type: "tool-call";
      sessionId: string;
      messageId: string;
      callId: string;
      input: unknown;
    }
  | {
      type: "tool-result";
      sessionId: string;
      messageId: string;
      callId: string;
      content: string;
      isError: boolean;
    }
  | {
      type: "permission";
      sessionId: string;
      requestId: string;
      action: string;
      resources: string[];
      message: string | null;
    }
  | {
      type: "usage";
      sessionId: string;
      cost: number;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      type: "status";
      sessionId: string;
      status: "thinking" | "busy" | "retry";
      message: string | null;
      attempt: number | null;
    }
  | { type: "idle"; sessionId: string }
  | {
      type: "done";
      sessionId: string;
      outcome: "succeeded" | "failed" | "interrupted";
      error: string | null;
    };

export function toModelInfo(raw: OpenCodeModel): ModelInfo {
  const cost = raw.cost?.[0];
  return {
    id: `${raw.providerID}/${raw.modelID}`,
    name: raw.name,
    contextLength: raw.limit?.context ?? null,
    inputPricePerMTok: cost?.input ?? null,
    outputPricePerMTok: cost?.output ?? null,
  };
}

export function parseModelId(
  value: string,
): { providerID: string; modelID: string } | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}
