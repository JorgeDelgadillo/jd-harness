import { useEffect, useRef, useState } from "react";

interface Props {
  /** Which edge of the panel owns the handle. */
  side: "left" | "right";
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onChange: (width: number) => void;
}

export function ResizeHandle({ side, width, min, max, defaultWidth, onChange }: Props) {
  const [dragging, setDragging] = useState(false);
  const start = useRef({ x: 0, width });

  useEffect(() => {
    if (!dragging) return;
    const previous = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.userSelect = previous;
    };
  }, [dragging]);

  const limit = () => Math.max(min, Math.min(max, window.innerWidth - 480));

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panel"
      title="Drag to resize (double-click to reset)"
      className={`absolute top-0 z-20 h-full w-1.5 touch-none cursor-col-resize ${
        side === "right" ? "left-0" : "right-0"
      } ${dragging ? "bg-emerald-600/60" : "bg-transparent hover:bg-neutral-600/60"}`}
      onPointerDown={(event) => {
        event.preventDefault();
        start.current = { x: event.clientX, width };
        setDragging(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!dragging) return;
        const delta =
          side === "right" ? start.current.x - event.clientX : event.clientX - start.current.x;
        onChange(Math.max(min, Math.min(limit(), start.current.width + delta)));
      }}
      onPointerUp={(event) => {
        setDragging(false);
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={() => setDragging(false)}
      onDoubleClick={() => onChange(defaultWidth)}
    />
  );
}
