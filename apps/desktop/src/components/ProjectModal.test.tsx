/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectModal } from "./ProjectModal";

afterEach(cleanup);

describe("ProjectModal", () => {
  it("creates a project from a name and absolute directory", async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<ProjectModal onCreate={onCreate} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "Fieldnotes" },
    });
    fireEvent.change(screen.getByLabelText("Project directory"), {
      target: { value: "/work/fieldnotes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({ name: "Fieldnotes", workdir: "/work/fieldnotes" }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("keeps the dialog open and shows creation errors", async () => {
    const onCreate = vi.fn().mockRejectedValue(new Error("Directory does not exist"));
    const onClose = vi.fn();
    render(<ProjectModal onCreate={onCreate} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Project directory"), {
      target: { value: "/missing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Directory does not exist");
    expect(onClose).not.toHaveBeenCalled();
  });
});
