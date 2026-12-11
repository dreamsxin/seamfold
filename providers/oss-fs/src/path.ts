export class WorkspacePathError extends Error {
  readonly code = 'WORKSPACE_PATH_INVALID'
}

/** Normalize a workspace-relative POSIX path without allowing escape. */
export function normalizeWorkspacePath(input: string): string {
  const raw = input.replaceAll('\\', '/')
  if (raw.includes('\u0000')) throw new WorkspacePathError('workspace path contains NUL')
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw new WorkspacePathError('workspace path escapes its root')
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}

export function joinWorkspacePath(prefix: string, relativePath: string): string {
  const normalizedPrefix = normalizeWorkspacePath(prefix)
  const normalizedPath = normalizeWorkspacePath(relativePath)
  return normalizedPath === '' ? normalizedPrefix : `${normalizedPrefix}/${normalizedPath}`
}
