import { describe, it } from 'vitest';

import { createPublisherFixture } from '../helpers/catalog-publisher-fixture.js';

const { isolatedPublisherCase } = createPublisherFixture();

describe('version-scoped Catalog publication journal', { timeout: 30_000 }, () => {
  // Test Value Gate: publication history checks spawn multiple Git processes and
  // must settle their process tree before timeout cleanup removes the bare remote on Windows.
  it('rejects damaged historical snapshot content before creating a new publication plan', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('publishes a new Catalog over a legacy plugin snapshot without revalidating its plugin contract', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('preserves snapshot bytes when user Git settings enable CRLF conversion', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('stops first-parent history recovery before reading an older commit with an oversized manifest blob', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('uses both official channel histories without changing the publication parent', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, 90_000);

  it('rejects stable Plugin identity reuse and downgrade after a deletion without remote or formal state writes', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('reuses unchanged beta Plugin identity after deletion', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('continues beta Plugin identity after repeated deletion and restoration', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('rejects a regular historical manifest blob with a non-canonical Plugin source before formal or remote writes', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('uses only the first-parent Catalog history when a merge second parent has a misleading Plugin entry', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, 90_000);
});
