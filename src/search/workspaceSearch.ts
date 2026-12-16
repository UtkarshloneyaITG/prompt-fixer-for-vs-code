// Pro mode's file hints for one workspace folder: ripgrep content search, file-name matches,
// editor and git signals, all on this machine. Returns the formatted section for the brief.
import { relative } from 'node:path'
import * as vscode from 'vscode'
import { focusMatches, formatHints, missingPaths, rankHints } from '../core/hints'
import type { Keyword } from '../core/keywords'
import { filterExisting, findRipgrep, gitChanged, listFiles, nameMatches, runRipgrep, SKIP_GLOBS, stillMissing } from './localSearch'

/** Each search run gets this long; what was found by then is used. */
export const SEARCH_BUDGET_MS = 1000

export function makeFindHints(root: string) {
  // ponytail: the abort signal isn't wired into the child processes; each is killed at the 1 s budget anyway.
  return async (keywords: Keyword[], _signal: AbortSignal): Promise<string> => {
    const rg = findRipgrep(vscode.env.appRoot)
    const [content, files, changed] = await Promise.all([
      rg ? runRipgrep(rg, root, keywords, SEARCH_BUDGET_MS) : Promise.resolve([]),
      rg ? listFiles(rg, root, SEARCH_BUDGET_MS) : findFilesByName(root),
      gitChanged(root),
    ])
    const matches = filterExisting([...content, ...nameMatches(files, keywords)], root)
    const missing = stillMissing(missingPaths(keywords, matches), root)
    return formatHints({ ...rankHints(focusMatches(keywords, matches), { open: openFiles(root), changed }), missing })
  }
}

/** Without ripgrep: list files through VS Code (names only, no content search), within the budget. */
async function findFilesByName(root: string): Promise<string[]> {
  const cancel = new vscode.CancellationTokenSource()
  const timer = setTimeout(() => cancel.cancel(), SEARCH_BUDGET_MS)
  try {
    const exclude = `{${SKIP_GLOBS.map((g) => (g.startsWith('**/') ? g : `**/${g}`)).join(',')}}`
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*'), exclude, 5000, cancel.token)
    return uris.map((u) => toRelative(root, u.fsPath)).filter((p): p is string => !!p)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
    cancel.dispose()
  }
}

/** Files open in editor tabs, relative to root; files outside it are left out. */
function openFiles(root: string): Set<string> {
  const paths = vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => (t.input instanceof vscode.TabInputText ? [t.input.uri.fsPath] : []))
  return new Set(paths.map((p) => toRelative(root, p)).filter((p): p is string => !!p))
}

function toRelative(root: string, path: string): string | undefined {
  const r = relative(root, path).replace(/\\/g, '/')
  return r && !r.startsWith('..') && !/^[a-z]:/i.test(r) ? r : undefined
}
