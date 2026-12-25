import { useCallback, useRef, useState } from "react";
import type { TerminalHandle } from "../components/Terminal";

/** The open workspace tab, and `run`, which types a command into a terminal. */
export function useWorkspace() {
  const terminals = useRef(new Map<string, TerminalHandle | null>());
  const [activeId, setActiveId] = useState("terminal-1");
  const run = useCallback(
    (command: string) => {
      const target = activeId.startsWith("terminal-") ? activeId : "terminal-1";
      const handle = terminals.current.get(target);
      setActiveId(target);
      handle?.write(`${command}\n`);
      handle?.focus();
    },
    [activeId]
  );
  return { terminals, activeId, setActiveId, run };
}
