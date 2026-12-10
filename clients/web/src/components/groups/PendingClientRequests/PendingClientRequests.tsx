/**
 * Titled alert that frames a stack of pending server-initiated client requests
 * with their count. A layout wrapper only: the requests themselves are rendered
 * by the children the caller supplies.
 */

import type { ReactNode } from "react";
import { Alert, Stack } from "@mantine/core";

export interface PendingClientRequestsProps {
  count: number;
  children: ReactNode;
}

function formatTitle(count: number): string {
  return `Pending Client Requests (${count})`;
}

const PendingAlert = Alert.withProps({
  color: "blue",
  variant: "light",
});

export function PendingClientRequests({
  count,
  children,
}: PendingClientRequestsProps) {
  return (
    <PendingAlert title={formatTitle(count)}>
      <Stack gap="md">{children}</Stack>
    </PendingAlert>
  );
}
