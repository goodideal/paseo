import type { AgentProviderNotice, PaseoAgentHandle, PaseoApi } from "./paseo-types.js";

type AgentHandleControls = Partial<Pick<PaseoAgentHandle, "setMode" | "setThinkingOption">>;

function getAgentHandleControls(
  paseo: PaseoApi | null | undefined,
  agentId: string,
): AgentHandleControls | null {
  if (!agentId || !paseo?.agents?.ref) {
    return null;
  }
  return paseo.agents.ref(agentId);
}

function isErrorProviderNotice(notice: AgentProviderNotice | null | undefined): boolean {
  return Boolean(notice && typeof notice === "object" && notice.type === "error");
}

/**
 * 通过 `PaseoAgentHandle.setMode` 实时同步会话模式（由 `./paseo-types.js` 派生自 `@getpaseo/plugin/server`）。
 * 保留运行时方法存在性校验以兼容旧版本 daemon 或精简测试桩；当返回 `type === "error"` 通知或抛出异常时返回 `false`。
 */
export async function applyAgentModeOption(
  paseo: PaseoApi | null | undefined,
  agentId: string,
  modeId: string | null | undefined,
): Promise<boolean> {
  if (!modeId?.trim()) {
    return false;
  }
  const handle = getAgentHandleControls(paseo, agentId);
  if (typeof handle?.setMode !== "function") {
    return false;
  }
  try {
    const notice = await handle.setMode(modeId.trim());
    return !isErrorProviderNotice(notice);
  } catch {
    return false;
  }
}

/**
 * 通过 `PaseoAgentHandle.setThinkingOption` 实时同步思考深度（传入 `null` 时重置为默认）。
 * 保留运行时方法存在性校验以兼容旧版本 daemon 或精简测试桩；当返回 `type === "error"` 通知或抛出异常时返回 `false`。
 */
export async function applyAgentThinkingOption(
  paseo: PaseoApi | null | undefined,
  agentId: string,
  thinkingOptionId: string | null | undefined,
): Promise<boolean> {
  const handle = getAgentHandleControls(paseo, agentId);
  if (typeof handle?.setThinkingOption !== "function") {
    return false;
  }
  try {
    const normalized =
      typeof thinkingOptionId === "string" && thinkingOptionId.trim()
        ? thinkingOptionId.trim()
        : null;
    const notice = await handle.setThinkingOption(normalized);
    return !isErrorProviderNotice(notice);
  } catch {
    return false;
  }
}
