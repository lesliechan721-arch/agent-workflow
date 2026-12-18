import { describe, expect, it } from 'vitest'

import {
  buildWindowsCommandLine,
  createWindowsJobInvocation,
  encodeWindowsJobHelperConfig,
  prepareWindowsJobHelper,
  quoteWindowsCommandLineArgument,
  resolveWindowsJobHelperPath,
  WINDOWS_JOB_HELPER_CONFIG_SCHEMA_VERSION,
} from '../../src/windows-job.js'

function decodeConfig(encoded: string): unknown {
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
}

function parseWindowsCommandLine(commandLine: string): string[] {
  const args: string[] = []
  let i = 0
  while (i < commandLine.length) {
    while (i < commandLine.length && (commandLine[i] === ' ' || commandLine[i] === '\t')) i += 1
    if (i >= commandLine.length) break
    let arg = ''
    let inQuotes = false
    while (i < commandLine.length) {
      if (!inQuotes && (commandLine[i] === ' ' || commandLine[i] === '\t')) break
      if (args.length === 0) {
        if (commandLine[i] === '"') {
          inQuotes = !inQuotes
          i += 1
          continue
        }
        arg += commandLine[i]
        i += 1
        continue
      }
      if (commandLine[i] === '\\') {
        let slashes = 0
        while (i < commandLine.length && commandLine[i] === '\\') {
          slashes += 1
          i += 1
        }
        if (i < commandLine.length && commandLine[i] === '"') {
          arg += '\\'.repeat(Math.floor(slashes / 2))
          if (slashes % 2 === 1) arg += '"'
          else inQuotes = !inQuotes
          i += 1
        } else {
          arg += '\\'.repeat(slashes)
        }
        continue
      }
      if (commandLine[i] === '"') {
        if (inQuotes && commandLine[i + 1] === '"') {
          arg += '"'
          i += 2
        } else {
          inQuotes = !inQuotes
          i += 1
        }
        continue
      }
      arg += commandLine[i]
      i += 1
    }
    args.push(arg)
  }
  return args
}

describe('Windows Job helper contract', () => {
  it('encodes the target command as base64url JSON without shell text', () => {
    const encoded = encodeWindowsJobHelperConfig({
      schemaVersion: WINDOWS_JOB_HELPER_CONFIG_SCHEMA_VERSION,
      executable: 'C:\\Program Files\\agent.exe',
      args: ['two words', 'quote"value', 'tail\\'],
      parentPid: 42,
    })

    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/u)
    expect(decodeConfig(encoded)).toEqual({
      schemaVersion: 1,
      executable: 'C:\\Program Files\\agent.exe',
      args: ['two words', 'quote"value', 'tail\\'],
      parentPid: 42,
    })
  })

  it('quotes only empty, whitespace, or quoted Windows argv values while preserving cmd.exe switches', () => {
    expect(quoteWindowsCommandLineArgument('')).toBe('""')
    expect(quoteWindowsCommandLineArgument('plain')).toBe('plain')
    expect(quoteWindowsCommandLineArgument('/d')).toBe('/d')
    expect(quoteWindowsCommandLineArgument('/s')).toBe('/s')
    expect(quoteWindowsCommandLineArgument('/c')).toBe('/c')
    expect(quoteWindowsCommandLineArgument('..\\setup-0.cmd')).toBe('..\\setup-0.cmd')
    expect(quoteWindowsCommandLineArgument('two words')).toBe('"two words"')
    expect(quoteWindowsCommandLineArgument('tab\tvalue')).toBe('"tab\tvalue"')
    expect(quoteWindowsCommandLineArgument('quote"value')).toBe('"quote\\"value"')
    expect(quoteWindowsCommandLineArgument('tail\\')).toBe('tail\\')
    expect(quoteWindowsCommandLineArgument('a b\\')).toBe('"a b\\\\"')
    expect(quoteWindowsCommandLineArgument('a\\"b')).toBe('"a\\\\\\"b"')
    expect(buildWindowsCommandLine('C:\\Program Files\\agent.exe', ['', 'tail\\', 'a b\\']))
      .toBe('"C:\\Program Files\\agent.exe" "" tail\\ "a b\\\\"')
    expect(buildWindowsCommandLine('C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', 'echo ready > base.txt']))
      .toBe('C:\\Windows\\System32\\cmd.exe /d /s /c "echo ready > base.txt"')
  })

  it('round-trips arbitrary Windows argv values through CommandLineToArgvW parsing', () => {
    const argv = [
      '',
      'plain',
      '/d',
      '/v:off',
      '/c',
      '..\\setup-0.cmd',
      'tail\\',
      'two words',
      'a b\\',
      'quote"value',
      'a\\"b',
      '\\\\server\\share\\',
      'line1\nline2',
      'tab\tsep',
      'a&b>c|d(e)^f%g%',
      'emoji😀',
    ]
    const exe = 'C:\\Program Files\\nodejs\\node.exe'
    const line = buildWindowsCommandLine(exe, argv)
    expect(parseWindowsCommandLine(line)).toEqual([exe, ...argv])
  })

  it('builds a helper invocation and rejects implicit Windows shell scripts', () => {
    const invocation = createWindowsJobInvocation('agent.exe', ['--flag'], {
      helperPath: 'C:\\aw\\aw-windows-job.exe',
      parentPid: 42,
    })
    expect(invocation.command).toBe('C:\\aw\\aw-windows-job.exe')
    expect(invocation.args[0]).toBe('--config')
    expect(decodeConfig(invocation.args[1])).toEqual(invocation.config)
    expect(() => createWindowsJobInvocation('agent.cmd', [], {
      helperPath: 'C:\\aw\\aw-windows-job.exe',
      parentPid: 42,
    })).toThrow('.cmd and .bat targets are unsupported')
  })

  it('rejects unsupported platforms and architectures before dependency resolution', async () => {
    await expect(prepareWindowsJobHelper({ platform: 'linux', arch: 'x64' }))
      .rejects.toMatchObject({ code: 'nativePlatformUnsupported' })
    await expect(resolveWindowsJobHelperPath({ platform: 'win32', arch: 'ia32' }))
      .rejects.toMatchObject({ code: 'nativePlatformUnsupported' })
  })

  it('reports the missing native ESM resolver under vite-node', async () => {
    const resolution = resolveWindowsJobHelperPath({ platform: 'win32', arch: 'x64' })
    await expect(resolution).rejects.toMatchObject({
      code: 'nativeResolverUnavailable',
      message: expect.stringContaining('import.meta.resolve'),
    })
    await expect(resolution).rejects.toBeInstanceOf(TypeError)
  })

  it('requires a prepared path for process launch', () => {
    expect(() => createWindowsJobInvocation('agent.exe', [], { helperPath: '' }))
      .toThrow('prepared native helper')
  })
})
