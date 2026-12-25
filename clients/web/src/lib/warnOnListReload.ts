/**
 * Wrap an import's save so a failed server-list reload after it is reported.
 *
 * A `ServerListReloadError` means the save landed and only reading the list
 * back failed (#1914). The two import dialogs count that as an add and close
 * (#3398): kept open, they invited a retry that, once a refresh listed the new
 * row, saved the server a second time under the next free id. Closing alone,
 * though, left the server possibly missing from the list with no word why.
 * This wrapper is that word: a warning toast saying the server was saved and
 * the list could not be reloaded. It rethrows, so the dialog's own handling of
 * the error stays the authority on whether the save counted.
 *
 * Lives in `lib/` because it shows a notification, a side effect, and as a
 * named unit rather than inline in `App.tsx`, which the coverage gate does not
 * reach (see `refreshingPersist`, which it composes with).
 */
import { notifications } from "@mantine/notifications";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { errorMessage } from "../utils/errorFormat";
import { TOAST_AUTOCLOSE_LONG_MS } from "../utils/toasts/toastDurations";

export function warnOnListReload<Args extends unknown[]>(
  persist: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args: Args) => {
    try {
      await persist(...args);
    } catch (error) {
      if (error instanceof ServerListReloadError) {
        notifications.show({
          title: "Server saved",
          // The cause can end in its own period; drop it before adding ours.
          message: `${errorMessage(error).replace(/\.$/, "")}. Reload the page if it doesn't appear.`,
          color: "yellow",
          autoClose: TOAST_AUTOCLOSE_LONG_MS,
        });
      }
      throw error;
    }
  };
}
