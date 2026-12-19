import { parseUniqueJson } from '../utils/strict-json.js';
import type { IncomingMessage } from 'node:http';

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

export function check(valid: unknown): asserts valid {
  if (!valid) throw new ApiError('invalidRequest');
}

export type Fields = Record<string, unknown>;

export function record(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function only(fields: Fields, allowed: string[]): void {
  check(Object.keys(fields).every(key => allowed.includes(key)));
}

export async function readBody(req: IncomingMessage): Promise<Fields> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 32 * 1024 * 1024) throw new ApiError('bodyTooLarge', 413);
    }
    if (!size) return {};
    const bytes = Buffer.concat(chunks);
    try {
      const body = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      check(record(body));
      return body;
    } catch {
      throw new ApiError('invalidRequest');
    } finally { bytes.fill(0); }
  } finally { for (const chunk of chunks) chunk.fill(0); }
}
