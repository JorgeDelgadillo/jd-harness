import { useMemo, useState } from "react";
import type { ModelInfo } from "@jd/contracts";

interface Props {
  provider: string;
  model: string;
  models: ModelInfo[];
  onSelect: (model: string) => void;
  placement?: "up" | "down";
}

export function ModelPicker({ provider, model, models, onSelect, placement = "down" }: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");

  const filtered = useMemo(() => {
    const term = filter.trim().toLowerCase();
    if (term.length === 0) return models;
    return models.filter(
      (m) => m.id.toLowerCase().includes(term) || m.name.toLowerCase().includes(term),
    );
  }, [models, filter]);

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-700"
        title="Change model"
      >
        {provider && <span className="text-neutral-500">{provider} · </span>}
        <span className="max-w-[16rem] truncate">{model || "select model"}</span>
        <span className="text-[9px] text-neutral-500">▼</span>
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div
            className={`absolute right-0 z-40 w-96 rounded-lg border border-neutral-700 bg-neutral-900 p-2 shadow-xl ${
              placement === "up" ? "bottom-full mb-1" : "top-full mt-1"
            }`}
          >
            <input
              autoFocus
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter models…"
              className="mb-2 w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
            />
            <div className="max-h-72 overflow-y-auto">
              {filtered.length === 0 && (
                <p className="px-2 py-3 text-xs text-neutral-600">
                  {models.length === 0
                    ? "No model list available (using the configured model)."
                    : "No matches."}
                </p>
              )}
              {filtered.map((candidate) => (
                <button
                  key={candidate.id}
                  onClick={() => {
                    onSelect(candidate.id);
                    setOpen(false);
                    setFilter("");
                  }}
                  className={`flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left hover:bg-neutral-800 ${
                    candidate.id === model ? "bg-neutral-800/70" : ""
                  }`}
                >
                  <span className="w-full truncate text-xs text-neutral-200">{candidate.name}</span>
                  <span className="flex w-full items-center gap-2 text-[10px] text-neutral-500">
                    <span className="truncate">{candidate.id}</span>
                    {candidate.inputPricePerMTok !== null &&
                      candidate.outputPricePerMTok !== null && (
                        <span className="ml-auto shrink-0">
                          ${candidate.inputPricePerMTok}/${candidate.outputPricePerMTok} MTok
                        </span>
                      )}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
