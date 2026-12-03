import { appendFileSync, writeFileSync } from 'node:fs';

let reportPath;

export function initialize({ moduleReportPath }) {
  reportPath = moduleReportPath;
  writeFileSync(reportPath, '');
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  // Persist before returning the source to the application thread. A CLI
  // can exit before the loader thread has time to flush asynchronous output.
  if (url.startsWith('file:')) appendFileSync(reportPath, `${url}\n`);
  return loaded;
}
