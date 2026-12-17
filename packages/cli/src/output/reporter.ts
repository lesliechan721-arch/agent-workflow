import type { CliIo, CommandDiagnostics } from '../commands/runtime.js';
import type { CommandEvent, CommandNotice, CommandReporter, OutputLevel } from './model.js';
import { redactValue, stringifyRedacted } from './redact.js';

const PLATFORM_LABELS: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
};

function noticeIdentity(notice: CommandNotice): string {
  return notice.identity ?? [
    notice.level,
    notice.source?.platform ?? '',
    notice.source?.plugin ?? '',
    notice.source?.scope ?? '',
    notice.message,
  ].join(':');
}

function formatSource(notice: CommandNotice): string {
  const parts = [
    notice.source?.platform ? PLATFORM_LABELS[notice.source.platform] ?? notice.source.platform : undefined,
    notice.source?.plugin,
    notice.source?.scope,
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(' / ')}: ` : '';
}

function formatEvent(event: CommandEvent): string {
  const data = event.data ? ` ${stringifyRedacted(event.data)}` : '';
  const message = event.message ? `: ${event.message}` : '';
  return `Debug: ${event.type}${message}${data}`;
}

function warningPrefix(level: OutputLevel): string {
  return level === 'warning' ? 'Warning: ' : '';
}

export function formatNotice(notice: CommandNotice): string {
  const source = formatSource(notice);
  const message = notice.level === 'warning'
    ? formatWarningText(notice.message)
    : notice.message;
  return `${warningPrefix(notice.level)}${source}${message}`;
}

export function formatWarningText(warning: string): string {
  const match = warning.match(/^\[(codex|claude)\/([^\]]+)\]\s*(.+)$/);
  if (!match) return warning;
  const [, platform, pluginName, message] = match;
  return `${PLATFORM_LABELS[platform]} / ${pluginName}: ${message}`;
}

export function createIoReporter(io: CliIo, diagnostics: CommandDiagnostics): CommandReporter {
  const seenNotices = new Set<string>();
  return {
    event: (event) => {
      if (diagnostics.verbose) {
        io.stderr(`${formatEvent(event)}\n`);
      }
    },
    notice: (notice) => {
      if (notice.level === 'debug' && !diagnostics.verbose) {
        return;
      }

      const identity = noticeIdentity(notice);
      if (seenNotices.has(identity)) {
        return;
      }
      seenNotices.add(identity);

      const target = notice.target ?? (notice.level === 'warning' ? 'stderr' : 'stdout');
      const line = formatNotice({
        ...notice,
        message: typeof notice.message === 'string'
          ? notice.message
          : String(redactValue(notice.message)),
      });
      if (target === 'stderr') {
        io.stderr(`${line}\n`);
      } else {
        io.stdout(`${line}\n`);
      }
    },
  };
}

export function createNoopReporter(): CommandReporter {
  return {
    event: () => {},
    notice: () => {},
  };
}
