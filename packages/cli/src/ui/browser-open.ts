import { spawn } from 'node:child_process';

export async function openBrowser(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise<boolean>(resolve => {
    const child = spawn(command, args, { env, shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 });
    child.once('error', () => resolve(false));
    child.once('exit', code => resolve(code === 0));
  }).catch(() => false);
}
