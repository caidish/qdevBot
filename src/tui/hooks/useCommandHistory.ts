/**
 * Command history with up/down navigation.
 * Saves draft text when first navigating up, restores on down past end.
 */

import { useRef, useCallback } from "react";
import { saveHistory } from "../history.js";

interface HistoryState {
  entries: string[];
  index: number; // -1 = not navigating
  draft: string; // saved draft when entering history
}

export function useCommandHistory(initialEntries: string[] = []) {
  const state = useRef<HistoryState>({
    entries: [...initialEntries],
    index: -1,
    draft: "",
  });

  const push = useCallback((cmd: string) => {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    // Avoid consecutive duplicates
    const { entries } = state.current;
    if (entries.length === 0 || entries[entries.length - 1] !== trimmed) {
      entries.push(trimmed);
      saveHistory(entries);
    }
    state.current.index = -1;
    state.current.draft = "";
  }, []);

  const navigateUp = useCallback((currentValue: string): string | null => {
    const { entries, index } = state.current;
    if (entries.length === 0) return null;

    if (index === -1) {
      // First time navigating up — save current text as draft
      state.current.draft = currentValue;
      state.current.index = entries.length - 1;
      return entries[entries.length - 1];
    }

    if (index > 0) {
      state.current.index = index - 1;
      return entries[index - 1];
    }

    // Already at oldest entry
    return null;
  }, []);

  const navigateDown = useCallback((): string | null => {
    const { entries, index, draft } = state.current;
    if (index === -1) return null;

    if (index < entries.length - 1) {
      state.current.index = index + 1;
      return entries[index + 1];
    }

    // Past the end — restore draft
    state.current.index = -1;
    return draft;
  }, []);

  const reset = useCallback(() => {
    state.current.index = -1;
    state.current.draft = "";
  }, []);

  return { push, navigateUp, navigateDown, reset };
}
