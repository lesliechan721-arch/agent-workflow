import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { AgentsView } from '../src/features/agents/AgentsView.tsx';
import { OnboardingFlow } from '../src/features/onboarding/OnboardingFlow.tsx';
import type { TargetAvailabilityEntry } from '../src/types.ts';

const SAMPLE_TARGETS: TargetAvailabilityEntry[] = [
  { id: 'codex', selected: false, availability: 'available' },
  { id: 'claude', selected: false, availability: 'missing' },
  { id: 'opencode', selected: false, availability: 'unsupported' },
  { id: 'pi', selected: false, availability: 'unknown' },
  { id: 'generic', selected: false, availability: 'notApplicable' },
];

function createStubClient() {
  return {
    setTargets: vi.fn(async () => ({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'target.set', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] },
    })),
    patchUiState: vi.fn(async () => ({
      uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], lastActiveContext: 'user' as const },
      projects: [],
      activeContext: 'user' as const,
    })),
    previewLifecycle: vi.fn(),
    executeLifecycle: vi.fn(),
  } as unknown as ApiClient;
}

describe('onboarding and agents selection rules', () => {
  afterEach(() => cleanup());

  it('pre-selects available targets, does not pre-select generic, and saves generic without --force or confirmation', async () => {
    const apiClient = createStubClient();
    const onCompleted = vi.fn(async () => {});

    render(
      <OnboardingFlow
        locale="en"
        targets={SAMPLE_TARGETS}
        targetsLoading={false}
        recommendedPlugins={[]}
        apiClient={apiClient}
        onToggleLocale={() => {}}
        onCompleted={onCompleted}
      />,
    );

    const codexBtn = screen.getByRole('button', { name: /Codex/i });
    const genericBtn = screen.getByRole('button', { name: /Generic output/i });

    expect(codexBtn.getAttribute('aria-pressed')).toBe('true');
    expect(genericBtn.getAttribute('aria-pressed')).toBe('false');

    // Selecting generic needs NO confirmation dialog
    fireEvent.click(genericBtn);
    expect(genericBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Proceed to Step 2
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(apiClient.setTargets).toHaveBeenCalledWith({
        context: 'user',
        targets: ['codex', 'generic'],
      });
    });

    // Skip step 2 persists onboardingDismissed: true
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    await waitFor(() => {
      expect(apiClient.patchUiState).toHaveBeenCalledWith({ onboardingDismissed: true });
      expect(onCompleted).toHaveBeenCalledTimes(1);
    });
  });

  it('requires secondary confirmation with --force only when newly enabling missing/unsupported/unknown targets in AgentsView', async () => {
    const apiClient = createStubClient();
    const onTargetsUpdated = vi.fn(async () => {});

    const targets: TargetAvailabilityEntry[] = [
      { id: 'codex', selected: true, availability: 'available' },
      { id: 'claude', selected: false, availability: 'missing' },
      { id: 'generic', selected: false, availability: 'notApplicable' },
    ];

    render(
      <AgentsView
        locale="en"
        targets={targets}
        loading={false}
        apiClient={apiClient}
        onTargetsUpdated={onTargetsUpdated}
        onRequestSync={() => {}}
      />,
    );

    // Accurate generic copy reflects shared managed commands & platform snapshots
    expect(screen.getByText(/shared managed commands and platform configuration snapshots/i)).toBeTruthy();

    // Unchecking Codex does NOT pop confirm
    const codexSwitch = screen.getByRole('switch', { name: 'Codex' });
    fireEvent.click(codexSwitch);
    expect(codexSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Enabling generic does NOT pop confirm
    const genericSwitch = screen.getByRole('switch', { name: /Generic output/i });
    fireEvent.click(genericSwitch);
    expect(genericSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Enabling missing Claude Code pops confirm; cancelling keeps it off
    const claudeSwitch = screen.getByRole('switch', { name: 'Claude Code' });
    fireEvent.click(claudeSwitch);
    expect(screen.getByText(/Enable undetected Agents/i)).toBeTruthy();
    expect(claudeSwitch.getAttribute('aria-checked')).toBe('false');

    // Confirming enables Claude and saves with force: true
    fireEvent.click(screen.getByRole('button', { name: 'Enable anyway' }));
    expect(claudeSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(apiClient.setTargets).toHaveBeenCalledWith({
        context: 'user',
        targets: ['generic', 'claude'],
        force: true,
      });
    });
  });
});
