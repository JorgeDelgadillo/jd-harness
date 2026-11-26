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
    <div className="model-picker">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="model-picker-trigger"
        title="Change model"
        aria-expanded={open}
      >
        {provider && <span className="model-provider">{provider} · </span>}
        <span className="model-name">{model || "select model"}</span>
        <span className="model-chevron" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <>
          <div className="menu-scrim" onClick={() => setOpen(false)} />
          <div className={`model-menu ${placement === "up" ? "up" : "down"}`}>
            <input
              autoFocus
              aria-label="Filter models"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter models…"
              className="model-search"
            />
            <div className="model-options">
              {filtered.length === 0 && (
                <p className="model-empty">
                  {models.length === 0
                    ? "No model list available (using the configured model)."
                    : "No matches."}
                </p>
              )}
              {filtered.map((candidate) => (
                <button
                  type="button"
                  key={candidate.id}
                  onClick={() => {
                    onSelect(candidate.id);
                    setOpen(false);
                    setFilter("");
                  }}
                  className={`model-option ${candidate.id === model ? "selected" : ""}`}
                >
                  <span className="model-option-name">{candidate.name}</span>
                  <span className="model-option-meta">
                    <span className="model-option-id">{candidate.id}</span>
                    {candidate.inputPricePerMTok !== null &&
                      candidate.outputPricePerMTok !== null && (
                        <span className="model-price">
                          ${candidate.inputPricePerMTok}/{candidate.outputPricePerMTok} MTok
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
