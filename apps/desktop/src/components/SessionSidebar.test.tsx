/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project, Session } from "@jd/contracts";
import { SessionSidebar } from "./SessionSidebar";

afterEach(cleanup);

const project: Project = {
  id: "project-a",
  name: "jd-harness",
  workdir: "/work/jd-harness",
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
};

const otherProject: Project = {
  ...project,
  id: "project-b",
  name: "Other",
  workdir: "/work/other",
};

const session: Session = {
  id: "s1",
  projectId: project.id,
  title: "Measure request context",
  workdir: "/work/jd-harness",
  backend: "native",
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
};

function setup() {
  const props = {
    sessions: [
      session,
      { ...session, id: "s2", projectId: otherProject.id, title: "Outside project" },
    ],
    projects: [project, otherProject],
    activeProjectId: project.id,
    activeId: session.id,
    width: 264,
    onWidthChange: vi.fn(),
    onSelect: vi.fn(),
    onOpenSessionId: vi.fn(),
    onSearch: vi.fn().mockResolvedValue([]),
    onCreate: vi.fn(),
    onDelete: vi.fn(),
    onSelectProject: vi.fn(),
    onAddProject: vi.fn(),
    onDeleteProject: vi.fn(),
    onCollapse: vi.fn(),
    footer: <div>Core healthy</div>,
  };
  render(<SessionSidebar {...props} />);
  return props;
}

describe("SessionSidebar workspace navigation", () => {
  it("keeps session actions available with labeled controls and a status footer", () => {
    const props = setup();

    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(props.onCreate).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Measure request context" }));
    expect(props.onSelect).toHaveBeenCalledWith(session);

    fireEvent.click(screen.getByRole("button", { name: "Delete Measure request context" }));
    expect(props.onDelete).toHaveBeenCalledWith(session);

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(props.onCollapse).toHaveBeenCalledOnce();
    expect(screen.getByText("Core healthy")).toBeTruthy();
  });

  it("filters chats by project and exposes project actions", () => {
    const props = setup();
    expect(screen.queryByRole("button", { name: "Outside project" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Active project"), {
      target: { value: otherProject.id },
    });
    expect(props.onSelectProject).toHaveBeenCalledWith(otherProject.id);

    fireEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(props.onAddProject).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Delete jd-harness" }));
    expect(props.onDeleteProject).toHaveBeenCalledWith(project);
  });

  it("searches through the existing callback", async () => {
    const props = setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), {
      target: { value: "context" },
    });

    await waitFor(() => expect(props.onSearch).toHaveBeenCalledWith("context"));
  });
});
