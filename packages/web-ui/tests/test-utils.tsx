import { render as renderUi, type RenderOptions, type RenderResult } from '@testing-library/react';
import type { ReactNode } from 'react';

export * from '@testing-library/react';

type Options = Omit<RenderOptions, 'reactStrictMode'> & { strictMode?: boolean };

export function render(ui: ReactNode, { strictMode = true, ...options }: Options = {}): RenderResult {
  // Testing Library keeps StrictMode outside the caller's wrapper on rerender too.
  return renderUi(ui, { ...options, reactStrictMode: strictMode });
}
