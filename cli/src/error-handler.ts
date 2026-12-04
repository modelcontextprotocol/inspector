import { sanitizeText } from "./utils/terminal-safe.js";

function formatError(error: unknown): string {
  let message: string;

  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  } else {
    message = "Unknown error";
  }

  // An error message can quote what the server sent back, so its control
  // characters must not reach the terminal raw.
  return sanitizeText(message);
}

export function handleError(error: unknown): never {
  const errorMessage = formatError(error);
  console.error(errorMessage);

  process.exit(1);
}
