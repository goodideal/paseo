import {
  switchAgentModel,
  type ModelSwitcherComposer,
  type PaseoClientApi,
} from "./host-capabilities.js";
import type { QuickPromptItem } from "../shared/contracts.js";

export interface ExecuteQuickPromptOptions {
  item: QuickPromptItem;
  agentId: string | null;
  paseo: PaseoClientApi | null;
  composer?: ModelSwitcherComposer | null;
  availableModelIds?: readonly string[];
  onToastError?: (message: string) => void;
  onSendText?: (text: string) => void | Promise<void>;
}

export async function executeQuickPrompt(options: ExecuteQuickPromptOptions): Promise<boolean> {
  const { item, agentId, paseo, composer, availableModelIds, onToastError, onSendText } = options;

  if (!agentId || !paseo?.agents) {
    if (onSendText) {
      await onSendText(item.content);
      return true;
    }
    onToastError?.("无法定位当前 Agent，已停止发送 / Cannot resolve agent, prompt not sent");
    return false;
  }

  const targetModelId = item.targetModelId?.trim();
  if (targetModelId) {
    if (
      availableModelIds &&
      availableModelIds.length > 0 &&
      !availableModelIds.includes(targetModelId)
    ) {
      onToastError?.(
        "目标模型在当前 Provider 不可用，已停止发送 / Model unavailable, prompt not sent",
      );
      return false;
    }

    try {
      const outcome = await switchAgentModel({
        agentId,
        paseo,
        composer,
        modelId: targetModelId,
      });
      if (outcome === "unsupported") {
        onToastError?.(
          "当前宿主不支持切换目标模型，已停止发送 / Model switching unavailable in this host, prompt not sent",
        );
        return false;
      }
    } catch {
      onToastError?.("模型切换失败，已停止发送 / Failed to switch model, prompt not sent");
      return false;
    }
  }

  if (onSendText) {
    await onSendText(item.content);
  } else {
    await paseo.agents.ref(agentId).send(item.content);
  }
  return true;
}
