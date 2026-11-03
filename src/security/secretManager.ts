import type * as vscode from 'vscode'
import type { ProviderId } from '../config'

// Keys live only in VS Code SecretStorage (the OS keychain), never in settings or workspace files.
export class SecretManager {
  constructor(private readonly storage: vscode.SecretStorage) {}

  private id = (provider: ProviderId) => `promptpilot.apiKey.${provider}`

  get(provider: ProviderId) {
    return this.storage.get(this.id(provider))
  }

  set(provider: ProviderId, key: string) {
    return this.storage.store(this.id(provider), key.trim())
  }

  delete(provider: ProviderId) {
    return this.storage.delete(this.id(provider))
  }
}
