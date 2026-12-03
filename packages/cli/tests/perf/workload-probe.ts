import {
  FORBIDDEN_STARTUP_SUBSYSTEMS,
  probeCliStartupModules as collectStartupModules,
  withSandboxFsProbe as collectSandboxFsWork,
} from '../../../../scripts/perf/workload-probe.mjs';

export { FORBIDDEN_STARTUP_SUBSYSTEMS };

export interface ScopedFsWork {
  readonly total: number;
  readonly lstat: number;
  readonly readFile: number;
  readonly readdir: number;
  readonly realpath: number;
}

export interface StartupModuleReport {
  readonly commandArgs: readonly string[];
  readonly exitCode: number;
  readonly totalModules: number;
  readonly workspaceModules: number;
  readonly nodeModules: number;
  readonly loadedSubsystems: Readonly<Record<string, number>>;
  readonly forbiddenHits: readonly { readonly subsystem: string; readonly url: string }[];
  readonly stdout: string;
  readonly stderr: string;
  readonly fs: ScopedFsWork | null;
}

export async function withSandboxFsProbe<T>(
  sandboxRoot: string,
  fn: () => T | Promise<T>,
  options?: { workspaceRoot?: string; includePaths?: boolean },
): Promise<{ result: T; fs: ScopedFsWork; byPath?: ReadonlyMap<string, ScopedFsWork> }> {
  return collectSandboxFsWork(sandboxRoot, fn, options);
}

export async function probeCliStartupModules(
  cliEntry: string,
  args: readonly string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    sandboxRoot?: string;
    workspaceRoot?: string;
    signal?: AbortSignal;
  },
): Promise<StartupModuleReport> {
  return collectStartupModules(cliEntry, args, options);
}
