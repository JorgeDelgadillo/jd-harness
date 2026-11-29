import { useState } from "react";
import { Icon } from "./Icon";

interface Props {
  onCreate: (input: { name?: string; workdir: string }) => Promise<void>;
  onClose: () => void;
}

export function ProjectModal({ onCreate, onClose }: Props) {
  const [name, setName] = useState("");
  const [workdir, setWorkdir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    const directory = workdir.trim();
    if (!directory.startsWith("/")) {
      setError("Use an absolute directory path, for example /work/my-project.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onCreate({ ...(name.trim() ? { name: name.trim() } : {}), workdir: directory });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="project-modal-backdrop">
      <section
        className="project-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-modal-title"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !saving) onClose();
        }}
      >
        <header className="project-modal-header">
          <div>
            <h2 id="project-modal-title">Add project</h2>
            <p>Chats and agents in this project will use the same workspace.</p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close project dialog">
            <Icon name="close" />
          </button>
        </header>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="project-field">
            <span>Project name</span>
            <input
              autoFocus
              aria-label="Project name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Defaults to the directory name"
              disabled={saving}
            />
          </label>
          <label className="project-field">
            <span>Project directory</span>
            <input
              required
              aria-label="Project directory"
              value={workdir}
              onChange={(event) => setWorkdir(event.target.value)}
              placeholder="/work/my-project"
              disabled={saving}
              spellCheck={false}
            />
            <small>The directory must exist. Its absolute path is validated by the core.</small>
          </label>

          {error && (
            <p className="project-modal-error" role="alert">
              {error}
            </p>
          )}

          <footer className="project-modal-actions">
            <button type="button" className="secondary-action" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="primary-action" disabled={saving}>
              {saving ? "Adding…" : "Add project"}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
