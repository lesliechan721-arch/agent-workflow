import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Test staging carries the complete command source in the same layout.
export function guideRuntimeScripts(from) {
  return fileURLToPath(new URL('../commands/scripts', from));
}

export async function readBuiltCommandAsset(from, relativeAssetPath) {
  const asset = fileURLToPath(new URL(`../commands/assets/${relativeAssetPath}`, from));
  try {
    return await readFile(asset, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' || !new URL('../', from).pathname.endsWith('/plugins/agent-subagent/')) throw error;
    const fileName = new URL(from).pathname.split('/').at(-1);
    const testFileFlag = fileName ? ` --test-file scripts/${fileName}` : '';
    throw new Error([
      `Missing built command asset ${asset}. Run the plugin test with`,
      `pnpm plugin:test agent-subagent${testFileFlag}`,
      'Or after pnpm build, run',
      `pnpm plugin:test:built agent-subagent${testFileFlag}`,
    ].join('\n'));
  }
}
