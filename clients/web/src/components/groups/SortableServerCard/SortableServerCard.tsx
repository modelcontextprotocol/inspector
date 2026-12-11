/**
 * Drag-and-drop wrapper around `ServerCard` for reordering the server list. See
 * the comment on `SortableServerCard` below.
 */

import { ActionIcon, Box } from "@mantine/core";
import { RiDraggable } from "react-icons/ri";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ServerCard, type ServerCardProps } from "../ServerCard/ServerCard";

export type SortableServerCardProps = ServerCardProps;

// The drag-activator grip. `server-drag-handle` carries the grab cursor +
// `:active` pseudo (App.css). `ref`, `aria-label`, and the dnd-kit
// attribute/listener spreads are applied at the call site.
const DragHandle = ActionIcon.withProps({
  variant: "subtle",
  color: "gray",
  size: "md",
  className: "server-drag-handle",
});

/**
 * Sortable wrapper around the dumb `ServerCard`. Owns all drag-and-drop
 * concerns (the `@dnd-kit` sortable node, the per-frame transform, and the
 * grip activator) so `ServerCard` itself stays a pure display component that
 * only renders the `dragHandle` slot it's handed.
 *
 * The grip is the sole drag activator (pointer + keyboard) — bound via
 * `listeners`/`attributes` and `setActivatorNodeRef` — so the card's own
 * buttons (Clone / Edit / Remove / Settings) keep working without starting a
 * drag. It's passed into `ServerCard.dragHandle`, which renders it at the start
 * of the header row, before the server name.
 *
 * No story of its own: it needs a `@dnd-kit` `SortableContext` around it, so
 * the `ServerListScreen` stories are where it renders.
 */
export function SortableServerCard(props: SortableServerCardProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.id });

  const grip = (
    <DragHandle
      ref={setActivatorNodeRef}
      aria-label={`Reorder ${props.name}`}
      {...attributes}
      {...listeners}
    >
      <RiDraggable size={16} />
    </DragHandle>
  );

  return (
    // A bare `Box`: a plain block wrapper around one card, whose only props are
    // the per-instance ref and drag style, so a flex primitive would add layout
    // and there is nothing static to extract.
    <Box
      ref={setNodeRef}
      // dnd-kit positions the item with a transform that changes every
      // animation frame during a drag — the one place an inline style is
      // unavoidable, since the value can't be a static theme variant or prop.
      // While dragging we lift the item above its siblings and fade it
      // slightly so the drop target underneath stays legible.
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 2 : undefined,
        opacity: isDragging ? 0.85 : undefined,
      }}
    >
      <ServerCard {...props} dragHandle={grip} />
    </Box>
  );
}
