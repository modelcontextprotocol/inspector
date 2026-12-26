/**
 * Icon button that re-sends a history request verbatim. See the comment on
 * `ReplayButton` below.
 */

import { ActionIcon, Tooltip } from "@mantine/core";
import { MdReplay } from "react-icons/md";

export interface ReplayButtonProps {
  /** Re-send the owning history request. */
  onReplay: () => void;
  /**
   * Accessible name, when a list holds several replay buttons that need telling
   * apart (the Tools screen's Call History names its run). Defaults to
   * "Replay"; the tooltip always reads "Replay".
   */
  ariaLabel?: string;
  /** Disable the button, e.g. while a call is in flight. */
  disabled?: boolean;
}

const ReplayActionIcon = ActionIcon.withProps({
  variant: "subtle",
  color: "gray",
  size: "md",
});

/**
 * Icon form of the "Replay" action, used in the compact (column) ProtocolEntry
 * layout where the text button is replaced by a replay icon sitting next to the
 * pin toggle (#1616). Matches PinToggle's subtle gray icon-button styling.
 */
export function ReplayButton({
  onReplay,
  ariaLabel = "Replay",
  disabled = false,
}: ReplayButtonProps) {
  return (
    <Tooltip label="Replay">
      <ReplayActionIcon
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={onReplay}
      >
        <MdReplay size={18} />
      </ReplayActionIcon>
    </Tooltip>
  );
}
