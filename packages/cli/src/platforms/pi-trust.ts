import {
  canonicalizeHostTrustPath, grantHostProjectTrust, inspectHostProjectTrust, type HostProjectTrustState,
} from './host-trust.js';

export { findNearestPiTrustEntry, parsePiTrustStore } from './host-trust.js';
export type PiProjectTrustState = HostProjectTrustState;
export interface PiProjectTrustWrite {
  readonly trustFilePath: string;
  readonly previousRawText: string | null;
  readonly currentRawText: string;
}
export interface PiProjectTrustObservation {
  readonly state: PiProjectTrustState;
  readonly trustFilePath: string;
  readonly canonicalProjectRoot: string;
  readonly savedDecision: boolean | null;
  readonly defaultProjectTrust: 'ask' | 'always' | 'never' | 'unknown';
  readonly rawTrustFileText: string | null;
}

interface PiTrustLocation {
  agentRoot: string;
  projectRoot: string;
  platform?: NodeJS.Platform;
}

export async function canonicalizePiTrustPath(targetPath: string, options: {
  platform?: NodeJS.Platform;
  realpath?: (file: string) => Promise<string>;
} = {}): Promise<string> {
  return canonicalizeHostTrustPath(targetPath, { osPlatform: options.platform, realpath: options.realpath });
}

export async function inspectPiProjectTrust({ agentRoot, projectRoot, userSettings, platform }: PiTrustLocation & {
  userSettings: Readonly<Record<string, unknown>>;
}): Promise<PiProjectTrustObservation> {
  const { state, trustFilePath, canonicalProjectRoot, rawTrustFileText, detail } = await inspectHostProjectTrust({
    platform: 'pi', hostConfigRoot: agentRoot, projectRoot, osPlatform: platform, piUserSettings: userSettings,
  });
  if (detail?.defaultProjectTrust === undefined || detail.savedDecision === undefined) throw new Error('piTrustStoreInvalid');
  return { state, trustFilePath, canonicalProjectRoot, rawTrustFileText,
    savedDecision: detail.savedDecision, defaultProjectTrust: detail.defaultProjectTrust };
}

export async function grantPiProjectTrust({ agentRoot, projectRoot, expectedRawText, platform = process.platform,
  beforeRename }: PiTrustLocation & {
  expectedRawText?: string | null;
  beforeRename?: (targetPath: string, temporaryPath: string) => Promise<void> | void;
}): Promise<PiProjectTrustWrite & { changed: boolean; canonicalProjectRoot: string }> {
  const { changed, trustFilePath, canonicalProjectRoot, previousRawText, currentRawText } = await grantHostProjectTrust({
    platform: 'pi', hostConfigRoot: agentRoot, projectRoot, osPlatform: platform, expectedRawText, beforeRename,
  });
  return { changed, trustFilePath, canonicalProjectRoot, previousRawText, currentRawText };
}
