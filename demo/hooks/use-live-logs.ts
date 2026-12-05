"use client";

import { useEffect, useRef } from "react";
import type { SettlementEvent } from "@/services/types";

/**
 * Hook to subscribe to Server-Sent Events for settlement progress
 */
export function useLiveLogs(
  token: string | null,
  onEvent: (event: SettlementEvent) => void,
  onError?: (error: string) => void,
) {
  const eventSourceRef = useRef<EventSource | null>(null);
  const onEventRef = useRef(onEvent);
  const onErrorRef = useRef(onError);
  const completedRef = useRef(false);

  // Keep refs updated
  useEffect(() => {
    onEventRef.current = onEvent;
    onErrorRef.current = onError;
  }, [onEvent, onError]);

  useEffect(() => {
    if (!token) return;

    // Reset completion state for new token
    completedRef.current = false;

    // Close existing connection
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }

    const eventSource = new EventSource(
      `/api/events?token=${encodeURIComponent(token)}`,
    );
    eventSourceRef.current = eventSource;

    eventSource.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data as string) as SettlementEvent;

        onEventRef.current(event);
        // A proof report precedes the terminal settlement decision.
        if (event.type === "complete" || event.type === "error") {
          completedRef.current = true;
          eventSource.close();
        }
      } catch {
        onErrorRef.current?.("Failed to parse event");
      }
    };

    eventSource.onerror = () => {
      // Only report error if stream closed unexpectedly (before completion)
      if (!completedRef.current) {
        onErrorRef.current?.("Connection lost");
      }
      eventSource.close();
    };

    return () => {
      eventSource.close();
      eventSourceRef.current = null;
    };
  }, [token]);
}
