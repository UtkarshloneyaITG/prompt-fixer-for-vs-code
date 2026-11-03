import * as vscode from 'vscode'

const SCHEME = 'promptpilot'

/** Read-only in-memory documents for VS Code's built-in diff editor. */
export class DiffDocuments implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly docs = new Map<string, string>()
  private readonly registration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, this)
  private n = 0

  provideTextDocumentContent(uri: vscode.Uri) {
    return this.docs.get(uri.path) ?? ''
  }

  async show(original: string, corrected: string, title = 'PromptPilot: Original ↔ Corrected') {
    const id = ++this.n
    const a = vscode.Uri.from({ scheme: SCHEME, path: `/${id}/original.md` })
    const b = vscode.Uri.from({ scheme: SCHEME, path: `/${id}/corrected.md` })
    // Keep only the documents of the latest diff: prompt text shouldn't pile up in memory.
    this.docs.clear()
    this.docs.set(a.path, original)
    this.docs.set(b.path, corrected)
    await vscode.commands.executeCommand('vscode.diff', a, b, title, { preview: true, preserveFocus: true })
  }

  dispose() {
    this.docs.clear()
    this.registration.dispose()
  }
}

export type PreviewChoice = 'corrected' | 'original' | 'edit'

/**
 * Asks which version to send. Resolves 'original' if the user dismisses it,
 * the deadline passes or the submission is abandoned, so silence never blocks a prompt.
 */
export async function askPreview(docs: DiffDocuments, original: string, corrected: string, deadlineMs: number, signal: AbortSignal): Promise<PreviewChoice> {
  await docs.show(original, corrected)
  const pick = vscode.window.createQuickPick<vscode.QuickPickItem & { choice: PreviewChoice }>()
  pick.title = 'PromptPilot: send the corrected prompt?'
  pick.placeholder = `Corrected: ${corrected.replace(/\s+/g, ' ').slice(0, 160)}`
  pick.ignoreFocusOut = true
  pick.items = [
    { label: '$(check) Accept: send corrected', choice: 'corrected' },
    { label: '$(discard) Reject: send original', choice: 'original' },
    { label: '$(edit) Edit: copy corrected and keep it unsent', description: 'Puts your original back in the Claude input', choice: 'edit' },
  ]

  return new Promise((resolve) => {
    let done = false
    const finish = (c: PreviewChoice) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      pick.dispose()
      resolve(c)
    }
    const onAbort = () => finish('original')
    const timer = setTimeout(() => finish('original'), deadlineMs)
    signal.addEventListener('abort', onAbort)
    pick.onDidAccept(() => finish(pick.selectedItems[0]?.choice ?? 'original'))
    pick.onDidHide(() => finish('original'))
    pick.show()
  })
}
