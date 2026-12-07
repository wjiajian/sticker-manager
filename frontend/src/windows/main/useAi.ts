import { createContext, useContext } from "react";
import { ipc, type AiStatus } from "../../lib/ipc";

export const AiContext = createContext<{ batches: AiStatus[]; openSettings: () => void }>({ batches: [], openSettings: () => {} });
export function useAi() {
  const { batches, openSettings } = useContext(AiContext);
  async function configured() {
    const config = (await ipc.getSettings()).ai;
    if (config.enabled && config.address && config.model) return config;
    openSettings();
    return null;
  }
  return { batches, configured };
}
