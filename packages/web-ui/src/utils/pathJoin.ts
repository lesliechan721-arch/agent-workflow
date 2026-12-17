export function joinChildPath(parentDir: string, childName: string): string {
  if (!parentDir) return childName;
  const usesBackslash = parentDir.includes('\\') && !parentDir.includes('/');
  const sep = usesBackslash ? '\\' : '/';
  if (parentDir.endsWith('/') || parentDir.endsWith('\\')) {
    return `${parentDir}${childName}`;
  }
  return `${parentDir}${sep}${childName}`;
}
