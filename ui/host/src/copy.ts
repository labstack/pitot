import { useEffect, useRef, useState } from "react";

type CopyState = "idle" | "copied" | "failed";

export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Report clipboard feedback for the latest attempt, including permission failures. */
export function useCopy() {
  const [state, setState] = useState<CopyState>("idle");
  const attempt = useRef(0);
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    attempt.current++;
    clearTimeout(reset.current);
  }, []);

  async function copy(text: string) {
    const current = ++attempt.current;
    clearTimeout(reset.current);
    setState("idle");
    const written = await writeClipboard(text);
    if (current !== attempt.current) return;
    setState(written ? "copied" : "failed");
    reset.current = setTimeout(() => setState("idle"), 1500);
  }

  return { state, copy };
}
