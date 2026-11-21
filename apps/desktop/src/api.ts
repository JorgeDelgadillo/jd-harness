import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CoreEvent, CoreMethod, CoreRequestMap, CoreResultMap } from "@jd/contracts";

/**
 * The webview never talks to providers or the core process directly:
 * everything goes through Rust shell commands and relayed events.
 */
export async function coreCall<M extends CoreMethod>(
  method: M,
  params: CoreRequestMap[M],
): Promise<CoreResultMap[M]> {
  return invoke<CoreResultMap[M]>("core_command", { method, params });
}

export function onCoreEvent(handler: (event: CoreEvent) => void): Promise<UnlistenFn> {
  return listen<CoreEvent>("core-event", (e) => handler(e.payload));
}

export const shell = {
  setSecret: (key: string, value: string) => invoke<void>("set_secret", { key, value }),
  secretExists: (key: string) => invoke<boolean>("secret_exists", { key }),
  deleteSecret: (key: string) => invoke<void>("delete_secret", { key }),
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  restartCore: () => invoke<void>("restart_core"),
};
