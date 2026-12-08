import * as vscode from "vscode";
import { ChatViewProvider } from "./chatView";

export function activate(context: vscode.ExtensionContext): void {
  const provider = new ChatViewProvider(context);
  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("opentui.newSession", () => provider.newSession()),
    vscode.commands.registerCommand("opentui.stop", () => provider.stopAll()),
    vscode.commands.registerCommand("opentui.focus", () =>
      vscode.commands.executeCommand("opentui.chat.focus")),
  );
}

export function deactivate(): void { /* processes are killed per-session on stop/dispose */ }
