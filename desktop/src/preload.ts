/** Exposes the native folder picker and session pop-out to the workspace UI. */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("openNative", {
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("open:pickFolder"),
  openSessionWindow: (sessionId: string): Promise<void> => ipcRenderer.invoke("open:openSessionWindow", sessionId),
});
