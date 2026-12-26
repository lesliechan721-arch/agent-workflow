import { compareStrictSemVer, tryParseStrictSemVer } from '../../../../plugin-core/src/strict-semver.ts';
import { getMessages } from '../../i18n/messages.ts';
import type { TargetAvailabilityEntry, TargetAvailabilityState, UiLocale } from '../../types.ts';

export function needsConfirmation(state: TargetAvailabilityState): boolean {
  return state === 'missing' || state === 'unsupported' || state === 'unknown';
}

export function availabilityLabel(state: TargetAvailabilityState, locale: UiLocale): string {
  const m = getMessages(locale);
  return {
    available: m.agentDetected,
    missing: m.agentNotDetected,
    unsupported: m.agentUnsupported,
    unknown: m.agentUnknown,
    notApplicable: m.agentNoProbe,
  }[state];
}

export function installationStatus(target: TargetAvailabilityEntry, locale: UiLocale,
  installation?: NonNullable<TargetAvailabilityEntry['installations']>[number]) {
  const m = getMessages(locale);
  const state = installation?.availability ?? target.availability;
  const reasons = installation?.reasonCodes ?? [];
  const label = availabilityLabel(state, locale);
  // A desktop installation can be detected independently of the CLI version check.
  const version = tryParseStrictSemVer(installation?.version);
  const minimum = tryParseStrictSemVer(target.minimumVersion);
  if (minimum && (version ? compareStrictSemVer(version, minimum) < 0 : reasons.includes('clientVersionUnsupported'))) {
    return { status: 'unsupported', minimum: minimum.raw, label: m.agentVersionLow, hint: m.agentUpgrade.replace('{version}', minimum.raw) };
  }
  if (state === 'missing') return { status: state, label, hint: m.agentMissingHint };
  if (state === 'unknown') return { status: state, label, hint: m.agentUnknownHint };
  if (state === 'unsupported') {
    if (reasons.some(code => code === 'clientInstallEntryUnavailable' || code === 'clientLocalRuntimeMissing')) {
      return { status: state, label, hint: m.agentRepairHint };
    }
    return { status: state, label, hint: m.agentUnsupportedHint };
  }
  return { status: state, label };
}
