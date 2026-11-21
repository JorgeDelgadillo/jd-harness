import { useState } from "react";
import type { McpElicitationAction, McpElicitationRequest } from "@jd/contracts";

interface Props {
  request: McpElicitationRequest;
  onRespond: (
    requestId: string,
    action: McpElicitationAction,
    content?: Record<string, unknown>,
  ) => void;
}

type FieldValue = string | boolean | string[];
type Schema = Record<string, unknown>;

interface Field {
  name: string;
  schema: Schema;
  required: boolean;
}

interface Option {
  value: string;
  label: string;
}

function fieldsOf(request: McpElicitationRequest): Field[] {
  const schema = request.requestedSchema;
  const properties = (schema?.["properties"] ?? {}) as Record<string, Schema>;
  const required = new Set(
    Array.isArray(schema?.["required"]) ? (schema["required"] as string[]) : [],
  );
  return Object.entries(properties).map(([name, fieldSchema]) => ({
    name,
    schema: fieldSchema,
    required: required.has(name),
  }));
}

function optionsOf(schema: Schema): Option[] {
  if (Array.isArray(schema["enum"])) {
    return (schema["enum"] as unknown[]).map((value) => ({
      value: String(value),
      label: String(value),
    }));
  }
  if (Array.isArray(schema["oneOf"])) {
    return (schema["oneOf"] as unknown[]).flatMap((entry) => {
      if (!entry || typeof entry !== "object" || !("const" in entry)) return [];
      const option = entry as { const: unknown; title?: unknown };
      return [{ value: String(option.const), label: String(option.title ?? option.const) }];
    });
  }
  return [];
}

function initialValues(fields: Field[]): Record<string, FieldValue> {
  const values: Record<string, FieldValue> = {};
  for (const field of fields) {
    const fallback = field.schema["default"];
    if (Array.isArray(fallback)) values[field.name] = fallback.map(String);
    else if (typeof fallback === "boolean") values[field.name] = fallback;
    else if (fallback !== undefined) values[field.name] = String(fallback);
    else if (field.schema["type"] === "boolean") values[field.name] = false;
    else if (field.schema["type"] === "array") values[field.name] = [];
    else values[field.name] = "";
  }
  return values;
}

function isMissing(field: Field, value: FieldValue): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "boolean") return field.required && !value;
  return value.trim().length === 0;
}

function inputType(schema: Schema): string {
  switch (schema["format"]) {
    case "email":
      return "email";
    case "uri":
      return "url";
    case "date":
      return "date";
    case "date-time":
      return "datetime-local";
    default:
      return schema["type"] === "integer" || schema["type"] === "number" ? "number" : "text";
  }
}

export function McpElicitationModal({ request, onRespond }: Props) {
  const fields = fieldsOf(request);
  const [values, setValues] = useState<Record<string, FieldValue>>(() => initialValues(fields));
  const [error, setError] = useState<string | null>(null);
  const isUrl = request.mode === "url";

  const setValue = (name: string, value: FieldValue) => {
    setValues((current) => ({ ...current, [name]: value }));
  };

  const accept = () => {
    const missing = fields.filter((field) => isMissing(field, values[field.name] ?? ""));
    if (missing.length > 0) {
      setError(`Please fill in: ${missing.map((field) => field.name).join(", ")}`);
      return;
    }

    const content: Record<string, unknown> = {};
    for (const field of fields) {
      const value = values[field.name];
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        if (value.length > 0) content[field.name] = value;
        continue;
      }
      if (typeof value === "boolean") {
        content[field.name] = value;
        continue;
      }
      if (value.trim().length === 0) continue;
      content[field.name] =
        field.schema["type"] === "number" || field.schema["type"] === "integer"
          ? Number(value)
          : value;
    }
    onRespond(request.requestId, "accept", content);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg border border-neutral-700 bg-neutral-900 shadow-xl">
        <div className="border-b border-neutral-800 px-5 py-3">
          <h2 className="text-sm font-semibold text-neutral-100">Input requested</h2>
          <p className="mt-0.5 text-[11px] text-neutral-500">
            from MCP server <span className="font-mono text-neutral-400">{request.server}</span>
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <p className="text-sm text-neutral-200">{request.message}</p>

          {isUrl && request.url && (
            <div className="mt-4 rounded border border-neutral-800 bg-neutral-950/60 p-3">
              <p className="text-xs text-neutral-400">
                Complete the flow in your browser, then return here.
              </p>
              <a
                className="mt-1 block break-all text-xs text-emerald-400 underline"
                href={request.url}
                target="_blank"
                rel="noreferrer"
              >
                {request.url}
              </a>
            </div>
          )}

          {!isUrl && (
            <div className="mt-4 flex flex-col gap-3">
              {fields.length === 0 && (
                <p className="text-xs text-neutral-500">The server did not send any fields.</p>
              )}
              {fields.map((field) => {
                const value = values[field.name] ?? "";
                const label = String(field.schema["title"] ?? field.name);
                const description = field.schema["description"];
                const options = optionsOf(field.schema);
                const isMulti = field.schema["type"] === "array";
                const multiOptions = isMulti
                  ? optionsOf((field.schema["items"] ?? {}) as Schema)
                  : [];
                const inputId = `elicitation-${request.requestId}-${field.name}`;

                return (
                  <div key={field.name} className="flex flex-col gap-1">
                    <label htmlFor={inputId} className="text-xs font-medium text-neutral-300">
                      {label}
                      {field.required && <span className="ml-1 text-red-400">*</span>}
                    </label>
                    {description !== undefined && (
                      <p className="text-[11px] text-neutral-500">{String(description)}</p>
                    )}

                    {isMulti ? (
                      <div className="flex flex-col gap-1">
                        {multiOptions.map((option) => {
                          const current = Array.isArray(value) ? value : [];
                          const checked = current.includes(option.value);
                          return (
                            <label
                              key={option.value}
                              className="flex items-center gap-2 text-xs text-neutral-300"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setValue(
                                    field.name,
                                    checked
                                      ? current.filter((entry) => entry !== option.value)
                                      : [...current, option.value],
                                  )
                                }
                              />
                              {option.label}
                            </label>
                          );
                        })}
                      </div>
                    ) : field.schema["type"] === "boolean" ? (
                      <label className="flex items-center gap-2 text-xs text-neutral-300">
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={value === true}
                          onChange={(e) => setValue(field.name, e.target.checked)}
                        />
                        {label}
                      </label>
                    ) : options.length > 0 ? (
                      <select
                        id={inputId}
                        value={typeof value === "string" ? value : ""}
                        onChange={(e) => setValue(field.name, e.target.value)}
                        className="rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
                      >
                        <option value="">Select…</option>
                        {options.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={inputId}
                        type={inputType(field.schema)}
                        value={typeof value === "string" ? value : ""}
                        onChange={(e) => setValue(field.name, e.target.value)}
                        min={
                          field.schema["minimum"] !== undefined
                            ? Number(field.schema["minimum"])
                            : undefined
                        }
                        max={
                          field.schema["maximum"] !== undefined
                            ? Number(field.schema["maximum"])
                            : undefined
                        }
                        maxLength={
                          field.schema["maxLength"] !== undefined
                            ? Number(field.schema["maxLength"])
                            : undefined
                        }
                        className="rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {error && <p className="mt-3 text-[11px] text-red-400">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-neutral-800 px-5 py-3">
          <button
            className="rounded bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
            onClick={() => onRespond(request.requestId, "cancel")}
          >
            Cancel
          </button>
          <button
            className="rounded bg-red-900/70 px-3 py-1.5 text-xs text-red-100 hover:bg-red-800"
            onClick={() => onRespond(request.requestId, "decline")}
          >
            Decline
          </button>
          <button
            className="rounded bg-emerald-700 px-3 py-1.5 text-xs text-white hover:bg-emerald-600"
            onClick={accept}
          >
            {isUrl ? "I finished" : "Submit"}
          </button>
        </div>
      </div>
    </div>
  );
}
