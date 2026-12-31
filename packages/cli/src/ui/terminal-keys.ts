type TerminalInput = NodeJS.ReadableStream & {
  isRaw?: boolean;
  setRawMode?(raw: boolean): void;
};

export function attachTerminalKeys(
  input: TerminalInput,
  actions: { onOpenBrowser(): void; onInterrupt(): void },
): { detach(): void } {
  const enableRaw = !input.isRaw && typeof input.setRawMode === 'function';
  let detached = false;
  let nextOpen = 0;
  let escape: 'plain' | 'esc' | 'sequence' = 'plain';

  function onData(chunk: Buffer | string): void {
    for (const key of chunk.toString()) {
      if (key === '\x03') {
        escape = 'plain';
        actions.onInterrupt();
      } else if (key === '\x1b') {
        escape = 'esc';
      } else if (escape === 'esc') {
        escape = key === '[' || key === 'O' ? 'sequence' : 'plain';
      } else if (escape === 'sequence') {
        // CSI and SS3 can span chunks. Skip parameters through the final byte.
        if (key >= '@' && key <= '~') escape = 'plain';
      } else if (key === 'o' || key === 'O') {
        const now = performance.now();
        if (now < nextOpen) continue;
        nextOpen = now + 500;
        actions.onOpenBrowser();
      }
    }
  }

  function detach(): void {
    if (detached) return;
    detached = true;
    input.off('data', onData);
    try {
      if (enableRaw) input.setRawMode?.(false);
    } finally {
      input.pause?.();
    }
  }

  if (enableRaw) input.setRawMode?.(true);
  try {
    input.on('data', onData);
    input.resume?.();
    return { detach };
  } catch (error) {
    detach();
    throw error;
  }
}
