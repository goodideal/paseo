import { describe, expect, it } from "vitest";
import { resolveEffectiveHarnessConfig } from "../shared/config-resolver.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";
import {
  computeTurnIntentScores,
  evaluateTurn,
  hasMultiItemNumberedApproval,
} from "../shared/turn-policy-engine.js";

const DEFAULT_CFG = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);

describe("TurnPolicyEngine (zero-latency bidirectional routing)", () => {
  it("evaluates turns in under 1ms without external network IO", () => {
    // Warm up regex compilation & V8 JIT on full scoring path before measuring steady-state latency
    evaluateTurn({
      stage: "pre_turn",
      text: "需要讨论技术方案和架构设计并修复报错",
      currentTier: "standard",
      currentPhase: "exec",
      config: DEFAULT_CFG,
    });

    const start = performance.now();
    let decision = evaluateTurn({
      stage: "pre_turn",
      text: "目前来看需要提升本地图像分类能力，我需要好好讨论需求和技术方案",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      config: DEFAULT_CFG,
    });
    for (let i = 0; i < 19; i++) {
      decision = evaluateTurn({
        stage: "pre_turn",
        text: "目前来看需要提升本地图像分类能力，我需要好好讨论需求和技术方案",
        currentTier: "standard",
        currentPhase: "exec",
        currentRole: "general",
        config: DEFAULT_CFG,
      });
    }
    const avgMs = (performance.now() - start) / 20;

    expect(avgMs).toBeLessThan(1);
    expect(decision.scores.durationMs).toBeLessThan(1);
    expect(decision.changed).toBe(true);
    expect(decision.tier).toBe("plan");
    expect(decision.phase).toBe("design");
    expect(decision.tierMatchedRule).toBe("policy:discussion_step_up");
    expect(decision.scores.plan).toBeGreaterThanOrEqual(0.55);
  });

  it("0520525e regressions: Turn 2+ standard -> plan on product/tech/algorithm redesign prompts", () => {
    const prompts = [
      "目前来看需要提升本地图像分类能力，我需要好好讨论需求和技术方案",
      "你要做一个计划和方案",
      "首先我认为现在不应该只做修修补补了，你结合了这么多次使用日志，我们需要重新设计一下Agent Harness的效果，或者它的算法：当前存在什么样的问题",
    ];

    for (const text of prompts) {
      const decision = evaluateTurn({
        stage: "pre_turn",
        text,
        currentTier: "standard",
        currentPhase: "exec",
        currentRole: "general",
        authority: "auto",
        epochCompletedTurns: 1,
        config: DEFAULT_CFG,
      });

      expect(decision.changed).toBe(true);
      expect(decision.tier).toBe("plan");
      expect(decision.phase).toBe("design");
      expect(decision.transitionKind).toBe("auto_upgrade");
    }
  });

  it("assigns pm role for PRD/product requirement discussions and preserves locked specialist labels", () => {
    const pmDecision = evaluateTurn({
      stage: "pre_turn",
      text: "我们需要讨论这个新功能的产品需求、用户故事和验收标准",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      config: DEFAULT_CFG,
    });
    expect(pmDecision.tier).toBe("plan");
    expect(pmDecision.role).toBe("pm");

    const lockedUiDecision = evaluateTurn({
      stage: "pre_turn",
      text: "我们需要讨论需求并重新设计一套架构方案",
      labels: { role: "ui" },
      roleLockedByLabel: true,
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "ui",
      config: DEFAULT_CFG,
    });
    expect(lockedUiDecision.tier).toBe("plan");
    expect(lockedUiDecision.role).toBe("ui");
    expect(lockedUiDecision.roleLocked).toBe(true);
  });

  it("routes product-diagram discussions to pm while keeping architecture/flowchart diagrams on architect", () => {
    for (const pmPrompt of [
      "我们需要规划这个新功能的用户旅程图和服务蓝图方案",
      "帮我梳理故事地图和需求追溯矩阵方案",
      "Let's design the user journey and service blueprint for onboarding",
    ]) {
      const decision = evaluateTurn({
        stage: "create",
        text: pmPrompt,
        config: DEFAULT_CFG,
      });
      expect(decision.tier, pmPrompt).toBe("plan");
      expect(decision.role, pmPrompt).toBe("pm");
      expect(decision.signals, pmPrompt).toContain("pm_product_signal");
    }

    for (const archPrompt of [
      "我们需要设计系统的架构方案和系统架构图与流程图",
      "Let's design the system architecture diagram and flowchart",
    ]) {
      const decision = evaluateTurn({
        stage: "create",
        text: archPrompt,
        config: DEFAULT_CFG,
      });
      expect(decision.tier, archPrompt).toBe("plan");
      expect(decision.role, archPrompt).toBe("architect");
      expect(decision.signals, archPrompt).not.toContain("pm_product_signal");
    }
  });

  it("8f957764 / aa758ed2 regressions: does NOT false-upgrade troubleshooting or past bug complaints to plan", () => {
    const stayStandardPrompts = [
      "检查最近一次请求，你怎么看？",
      "排查接口 500 报错并修复",
      "检查最近几次 agent 的 harness 运作情况，我认为还是挺有问题的。尤其是在我讨论产品需求或者技术方案的时候，它并没有从 standard 改成 plan",
      "帮我修复 login 页面 css 样式错位和单测报错",
    ];

    for (const text of stayStandardPrompts) {
      const decision = evaluateTurn({
        stage: "pre_turn",
        text,
        currentTier: "standard",
        currentPhase: "exec",
        currentRole: "general",
        authority: "auto",
        epochCompletedTurns: 1,
        config: DEFAULT_CFG,
      });

      expect(decision.changed).toBe(false);
      expect(decision.tier).toBe("standard");
      expect(decision.phase).toBe("exec");
      expect(decision.tierMatchedRule).toBe("step_up_skipped");
      expect(decision.skipReason).toBeTruthy();
    }
  });

  it("supports zero-latency step-up to review and routes /to-spec and /opsx:* deterministically", () => {
    const reviewStepUp = evaluateTurn({
      stage: "pre_turn",
      text: "请对当前分支的代码改动做一次完整的代码审查和安全审计",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      config: DEFAULT_CFG,
    });
    expect(reviewStepUp.changed).toBe(true);
    expect(reviewStepUp.tier).toBe("review");
    expect(reviewStepUp.phase).toBe("review");

    const toSpec = evaluateTurn({
      stage: "pre_turn",
      text: "/to-spec 把这个认证重构方案写成规格",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      config: DEFAULT_CFG,
    });
    expect(toSpec.changed).toBe(true);
    expect(toSpec.tier).toBe("plan");
    expect(toSpec.phase).toBe("design");
    expect(toSpec.tierMatchedRule).toBe("slash:/to-spec");

    const opsxApply = evaluateTurn({
      stage: "pre_turn",
      text: "/opsx:apply",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "user_epoch",
      epochCompletedTurns: 0,
      config: DEFAULT_CFG,
    });
    expect(opsxApply.changed).toBe(true);
    expect(opsxApply.tier).toBe("standard");
    expect(opsxApply.phase).toBe("exec");
    expect(opsxApply.tierMatchedRule).toBe("slash:/opsx:apply");
  });

  it("0520525e T15: steps down design -> exec on multi-item numbered approval once epoch has >=1 completed output", () => {
    expect(hasMultiItemNumberedApproval("一、保持底部没有 Tab。二、同意。三、同意")).toBe(true);
    expect(hasMultiItemNumberedApproval("一、同意。二、这里还有疑问？")).toBe(false);

    const approval = evaluateTurn({
      stage: "pre_turn",
      text: "一、保持底部没有 Tab。二、同意。三、同意",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      previousRole: "general",
      authority: "auto",
      epochCompletedTurns: 1,
      assistantState: "PROPOSAL_READY",
      config: DEFAULT_CFG,
    });

    expect(approval.changed).toBe(true);
    expect(approval.tier).toBe("standard");
    expect(approval.phase).toBe("exec");
    expect(approval.role).toBe("general");
    expect(approval.downgradeReason).toBe("plan_approved");

    const oneThenGo = evaluateTurn({
      stage: "pre_turn",
      text: "1,then go",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochCompletedTurns: 1,
      assistantState: "PROPOSAL_READY",
      config: DEFAULT_CFG,
    });
    expect(oneThenGo.changed).toBe(true);
    expect(oneThenGo.tier).toBe("standard");
    expect(oneThenGo.phase).toBe("exec");
  });

  it("blocks short 'yes, go' / '继续' in CLARIFYING state while strong exec commands penetrate", () => {
    const blockedClarify = evaluateTurn({
      stage: "pre_turn",
      text: "yes, go",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochCompletedTurns: 2,
      assistantAwaitingClarification: true,
      assistantState: "CLARIFYING",
      config: DEFAULT_CFG,
    });
    expect(blockedClarify.changed).toBe(false);
    expect(blockedClarify.tier).toBe("plan");
    expect(blockedClarify.skipReason).toBe("assistant_clarifying");

    const penetrated = evaluateTurn({
      stage: "pre_turn",
      text: "按方案直接开始改代码",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochCompletedTurns: 2,
      assistantAwaitingClarification: true,
      assistantState: "CLARIFYING",
      config: DEFAULT_CFG,
    });
    expect(penetrated.changed).toBe(true);
    expect(penetrated.tier).toBe("standard");
    expect(penetrated.phase).toBe("exec");
  });

  it("enforces user_epoch Turn 1 protection on manual switch + '继续' and keeps explicit '保持在 Plan 继续'", () => {
    const manualEpochProtected = evaluateTurn({
      stage: "pre_turn",
      text: "继续",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "user_epoch",
      epochCompletedTurns: 0,
      config: DEFAULT_CFG,
    });
    expect(manualEpochProtected.changed).toBe(false);
    expect(manualEpochProtected.tier).toBe("plan");
    expect(manualEpochProtected.phase).toBe("design");
    expect(manualEpochProtected.skipReason).toBe("authority:user_epoch_first_turn");

    const explicitKeep = evaluateTurn({
      stage: "pre_turn",
      text: "保持在 Plan 模式下继续。",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochCompletedTurns: 3,
      config: DEFAULT_CFG,
    });
    expect(explicitKeep.changed).toBe(false);
    expect(explicitKeep.tier).toBe("plan");
    expect(explicitKeep.phase).toBe("design");
    expect(explicitKeep.tierMatchedRule).toBe("explicit_keep:plan");
    expect(explicitKeep.nextAuthority).toBe("user_epoch");
  });

  it("enforces pinned_session lock against both step-up and step-down, and blocks auto-downgrade to fast on fuzzy prose", () => {
    const pinnedUp = evaluateTurn({
      stage: "pre_turn",
      text: "讨论需求和技术方案并做个计划",
      currentTier: "standard",
      currentPhase: "exec",
      authority: "pinned_session",
      epochCompletedTurns: 3,
      config: DEFAULT_CFG,
    });
    expect(pinnedUp.changed).toBe(false);
    expect(pinnedUp.tier).toBe("standard");
    expect(pinnedUp.skipReason).toBe("authority:pinned_session");

    const pinnedDown = evaluateTurn({
      stage: "pre_turn",
      text: "/implement",
      currentTier: "plan",
      currentPhase: "design",
      authority: "pinned_session",
      epochCompletedTurns: 3,
      config: DEFAULT_CFG,
    });
    expect(pinnedDown.changed).toBe(false);
    expect(pinnedDown.tier).toBe("plan");
    expect(pinnedDown.skipReason).toBe("authority:pinned_session");

    const naturalGreeting = evaluateTurn({
      stage: "create",
      text: "hi, explain what this file does",
      config: DEFAULT_CFG,
    });
    expect(naturalGreeting.tier).toBe("standard");

    const scores = computeTurnIntentScores("讨论一下重构方案");
    expect(scores.plan).toBeGreaterThanOrEqual(0.55);
    expect(scores.exec).toBeLessThan(0.5);
  });

  it("handles negative planning guards, Chinese comma explicit switches, 进入规划模式, and blocks cross-epoch proposal leakage", () => {
    const negativePlan = evaluateTurn({
      stage: "pre_turn",
      text: "不要讨论技术方案，直接改",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      epochCompletedTurns: 2,
      config: DEFAULT_CFG,
    });
    expect(negativePlan.changed).toBe(false);
    expect(negativePlan.tier).toBe("standard");
    expect(negativePlan.phase).toBe("exec");

    const commaKeep = evaluateTurn({
      stage: "pre_turn",
      text: "保持在 plan，继续分析",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      epochId: 2,
      epochCompletedTurns: 2,
      config: DEFAULT_CFG,
    });
    expect(commaKeep.tier).toBe("plan");
    expect(commaKeep.phase).toBe("design");
    expect(commaKeep.tierMatchedRule).toBe("explicit_keep:plan");

    const enterPlanningMode = evaluateTurn({
      stage: "pre_turn",
      text: "进入规划模式",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      epochId: 1,
      epochCompletedTurns: 2,
      config: DEFAULT_CFG,
    });
    expect(enterPlanningMode.changed).toBe(true);
    expect(enterPlanningMode.tier).toBe("plan");
    expect(enterPlanningMode.phase).toBe("design");
    expect(enterPlanningMode.tierMatchedRule).toBe("explicit_switch:plan");

    // Epoch > 1 with epochCompletedTurns === 0 must NOT borrow prior-epoch PROPOSAL_READY fallback
    const noCrossEpochLeak = evaluateTurn({
      stage: "pre_turn",
      text: "好的继续",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochId: 2,
      epochCompletedTurns: 0,
      assistantState: "PROPOSAL_READY",
      config: DEFAULT_CFG,
    });
    expect(noCrossEpochLeak.changed).toBe(false);
    expect(noCrossEpochLeak.phase).toBe("design");
    expect(noCrossEpochLeak.skipReason).toBe("design_epoch_no_assistant_output");
  });

  it("handles audit regressions: exploration plan step-up, option-selection step-down, and Chinese punctuation slash commands", () => {
    // 1. Solution deep-dive exploration ("深挖一些方案") routes to plan/design at create & pre_turn
    const deepDive = evaluateTurn({
      stage: "create",
      text: "你去深挖一些方案：如果要增强本地召回准确率，还有哪些可以尝试的方案？",
      config: DEFAULT_CFG,
    });
    expect(deepDive.tier).toBe("plan");
    expect(deepDive.phase).toBe("design");

    // 2. Diagnostic troubleshooting with "给出修复方案" stays standard/exec due to diagnostic/code signals
    const diagFix = evaluateTurn({
      stage: "create",
      text: "排查接口 500 报错并定位异常，给出修复方案",
      config: DEFAULT_CFG,
    });
    expect(diagFix.tier).toBe("standard");
    expect(diagFix.phase).toBe("exec");

    // 3. "I choose Option 1 (推荐). Please proceed." steps down from design -> exec after assistant proposal
    const optionProceed = evaluateTurn({
      stage: "pre_turn",
      text: "I choose Option 1 (推荐). Please proceed.",
      currentTier: "plan",
      currentPhase: "design",
      currentRole: "architect",
      authority: "auto",
      epochId: 1,
      epochCompletedTurns: 4,
      config: DEFAULT_CFG,
    });
    expect(optionProceed.changed).toBe(true);
    expect(optionProceed.tier).toBe("standard");
    expect(optionProceed.phase).toBe("exec");
    expect(optionProceed.role).toBe("general");

    // 4. Chinese period directly before /grill-me triggers PM step-up
    const cnPunctGrill = evaluateTurn({
      stage: "pre_turn",
      text: "我现在对它的界面也非常不满意，你考虑一下如何进行优化。/grill-me",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      authority: "auto",
      epochId: 1,
      epochCompletedTurns: 7,
      config: DEFAULT_CFG,
    });
    expect(cnPunctGrill.changed).toBe(true);
    expect(cnPunctGrill.tier).toBe("plan");
    expect(cnPunctGrill.phase).toBe("design");
    expect(cnPunctGrill.role).toBe("pm");
  });

  it("routes recent real-world Chinese design/PM/architecture discussions to plan/design without false positives", () => {
    const createAndPreTurnDesignCases: Array<{ text: string; expectedRole?: string }> = [
      {
        text: '根据需求，输出技术方案和计划{"type":"uploaded_file","id":"upload_81516e2a"}',
        expectedRole: "architect",
      },
      {
        text: "ssh ops 只读不写。我让中枢智能体去添加 MCP 协议，但是关于 MCP 当中 credential 这一步，实际上是复用智谱的 key，这一步如何能做到？还是说，应该把所有 credential 都存到单独的地方",
        expectedRole: "architect",
      },
      {
        text: "你作为产品经理，看一下卡片的页面设计存在什么问题，以及有什么隐患和 bug",
        expectedRole: "pm",
      },
      {
        text: "这里存在另一个问题：每张图片的尺寸会不一样。针对不同手机的尺寸，它的比例也会不一样。那怎么办？有什么好方案？",
        expectedRole: "architect",
      },
      {
        text: "关键选择的偏好，不同的用户是不一样的。你怎么获得客户的偏好呢？有什么好方法？",
        expectedRole: "architect",
      },
      {
        text: "关于4，为何不把这个确认机制，加到产品里，和客户二次确认一下意图？以及如何调整的建议。你觉得呢",
        expectedRole: "pm",
      },
      {
        text: "但我依然认为，如果用户的意图不清晰，尤其是前后存在矛盾，一定要指出来，让用户再做一次二次确认。否则你筛出来的百分百不怎么样，你认为呢？",
        expectedRole: "pm",
      },
      {
        text: "webapp-v2还需要增加一个最大宽度，适配pc打开，你建议多少？",
        expectedRole: "architect",
      },
      {
        text: "我现在对它的界面也非常不满意，你考虑一下如何进行优化。",
        expectedRole: "architect",
      },
      {
        text: "我有一个想法：如果后台调用不采用大模型的方式，而是通过AGA协议，利用本地的Agent去做原本调用大模型的事情，效果会不会更好？",
        expectedRole: "architect",
      },
      {
        text: "是否可以通过virtual model将模型provider与mcp整合？",
        expectedRole: "architect",
      },
    ];

    for (const c of createAndPreTurnDesignCases) {
      const created = evaluateTurn({ stage: "create", text: c.text, config: DEFAULT_CFG });
      expect(created.tier, `create tier for: ${c.text}`).toBe("plan");
      expect(created.phase, `create phase for: ${c.text}`).toBe("design");
      if (c.expectedRole) {
        expect(created.role, `create role for: ${c.text}`).toBe(c.expectedRole);
      }

      const preTurn = evaluateTurn({
        stage: "pre_turn",
        text: c.text,
        currentTier: "standard",
        currentPhase: "exec",
        currentRole: "general",
        authority: "auto",
        epochId: 1,
        epochCompletedTurns: 1,
        config: DEFAULT_CFG,
      });
      expect(preTurn.changed, `pre_turn changed for: ${c.text}`).toBe(true);
      expect(preTurn.tier, `pre_turn tier for: ${c.text}`).toBe("plan");
      expect(preTurn.phase, `pre_turn phase for: ${c.text}`).toBe("design");
      if (c.expectedRole) {
        expect(preTurn.role, `pre_turn role for: ${c.text}`).toBe(c.expectedRole);
      }
    }

    // Colloquial "好方法" / "好的方法" must NOT falsely add code_target_noun (+0.25) to exec
    const methodScores = computeTurnIntentScores(
      "关键选择的偏好，不同的用户是不一样的。你怎么获得客户的偏好呢？有什么好方法？",
    );
    expect(methodScores.exec).toBe(0);
    expect(computeTurnIntentScores("有什么好的方法？").exec).toBe(0);

    // Gap analysis prompts enter plan/design at session create
    for (const text of [
      "webapp v2，公司名录功能，与 webapp 相比，存在哪些缺失和问题？",
      "审阅 login 界面，分析问题和缺失",
    ]) {
      const created = evaluateTurn({ stage: "create", text, config: DEFAULT_CFG });
      expect(created.tier, `create tier for gap analysis: ${text}`).toBe("plan");
      expect(created.phase, `create phase for gap analysis: ${text}`).toBe("design");
    }

    // Diagnostic/bugfix/operational prompts and child-agent callbacks must stay standard/exec
    for (const text of [
      "排查接口 500 报错并定位异常，给出修复方案",
      "检查最近一次请求，你怎么看？",
      "检查最近一次请求，如果把重试逻辑改一下，你怎么看？",
      "检查最近一次部署，是不是应该把超时改大，你觉得呢？",
      "从 PM 那里拿到配置后一直报错",
      "你看一下最后的请求和结果，分析一下问题在哪。",
      "但我看分享页显示的样式非常有问题，是不是页面打开有问题啊？不是有专门的一个网页吗？HTML网页吗？样式比这好看多了，怎么回事？",
    ]) {
      const created = evaluateTurn({ stage: "create", text, config: DEFAULT_CFG });
      expect(created.tier, `negative create tier for: ${text}`).toBe("standard");
      expect(created.phase, `negative create phase for: ${text}`).toBe("exec");

      const preTurn = evaluateTurn({
        stage: "pre_turn",
        text,
        currentTier: "standard",
        currentPhase: "exec",
        currentRole: "general",
        authority: "auto",
        epochId: 1,
        epochCompletedTurns: 1,
        config: DEFAULT_CFG,
      });
      expect(preTurn.changed, `negative pre_turn changed for: ${text}`).toBe(false);
      expect(preTurn.tier).toBe("standard");
    }
    const pmPrepositionBypassCheck = evaluateTurn({
      stage: "create",
      text: "从 PM 那里拿到配置后一直报错",
      config: DEFAULT_CFG,
    });
    expect(pmPrepositionBypassCheck.role).toBe("general");

    const callbackPrompt =
      "Agent ab7c76f5-964d-4ad8-bf7e-65827a5adaad (Track L Review: Paseo Provider Surface) finished. Server: srv_xZ0O";
    const callbackScores = computeTurnIntentScores(callbackPrompt);
    expect(callbackScores.plan).toBe(0);
    expect(callbackScores.review).toBe(0);
    expect(callbackScores.signals).toEqual(["agent_lifecycle_callback"]);

    const callbackDecision = evaluateTurn({
      stage: "pre_turn",
      text: callbackPrompt,
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      authority: "auto",
      epochId: 1,
      epochCompletedTurns: 5,
      config: DEFAULT_CFG,
    });
    expect(callbackDecision.changed).toBe(false);
    expect(callbackDecision.tier).toBe("standard");

    // Layer 1 intercepts callbacks containing slash commands and nested parens even on fast tier
    const fastSlashCallbackDecision = evaluateTurn({
      stage: "pre_turn",
      text: "Agent ab7c76f5-964d-4ad8-bf7e-65827a5adaad (Run /review (PR #1)) finished. Server: srv_xZ0O",
      currentTier: "fast",
      currentPhase: "exec",
      currentRole: "general",
      authority: "auto",
      epochId: 1,
      epochCompletedTurns: 1,
      config: DEFAULT_CFG,
    });
    expect(fastSlashCallbackDecision.changed).toBe(false);
    expect(fastSlashCallbackDecision.tier).toBe("fast");
    expect(fastSlashCallbackDecision.role).toBe("general");
    expect(fastSlashCallbackDecision.skipReason).toBe("agent_lifecycle_callback");
  });

  it("preserves domain role detection for isBypassed sessions (Orchestrator models)", () => {
    const pmBypass = evaluateTurn({
      stage: "create",
      text: "你作为产品经理，看一下卡片的页面设计存在什么问题",
      isBypassed: true,
      config: DEFAULT_CFG,
    });
    expect(pmBypass.role).toBe("pm");
    expect(pmBypass.tierMatchedRule).toBe("bypass");

    const archBypass = evaluateTurn({
      stage: "create",
      text: "我们讨论一下需求，把派放在独立容器通过 RPC 解耦",
      isBypassed: true,
      config: DEFAULT_CFG,
    });
    expect(archBypass.role).toBe("architect");
    expect(archBypass.tierMatchedRule).toBe("bypass");

    const uiBypass = evaluateTurn({
      stage: "create",
      text: "重构 client/Panel.tsx 组件样式",
      isBypassed: true,
      config: DEFAULT_CFG,
    });
    expect(uiBypass.role).toBe("ui");
    expect(uiBypass.tierMatchedRule).toBe("bypass");

    const reviewBypass = evaluateTurn({
      stage: "create",
      text: "请对当前分支的代码改动做一次完整的代码审查和安全审计",
      isBypassed: true,
      config: DEFAULT_CFG,
    });
    expect(reviewBypass.role).toBe("review");
    expect(reviewBypass.tierMatchedRule).toBe("bypass");
  });

  it("triggers plan step-up when explicitly invoking planning skills mid-session while honoring negative phrasing", () => {
    const pmSkillUp = evaluateTurn({
      stage: "pre_turn",
      text: "先用 grill-me 帮我把需求边界和状态流理清楚",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      authority: "auto",
      epochCompletedTurns: 1,
      config: DEFAULT_CFG,
    });
    expect(pmSkillUp.changed).toBe(true);
    expect(pmSkillUp.tier).toBe("plan");
    expect(pmSkillUp.phase).toBe("design");
    expect(pmSkillUp.role).toBe("pm");

    const archSkillUp = evaluateTurn({
      stage: "pre_turn",
      text: "我们走 codebase-design skill 评估一下模块接口",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      authority: "auto",
      epochCompletedTurns: 1,
      config: DEFAULT_CFG,
    });
    expect(archSkillUp.changed).toBe(true);
    expect(archSkillUp.tier).toBe("plan");
    expect(archSkillUp.phase).toBe("design");
    expect(archSkillUp.role).toBe("architect");

    const negatedSkill = evaluateTurn({
      stage: "pre_turn",
      text: "不要使用 grill-me，直接把按钮文案改好就行",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "ui",
      authority: "auto",
      epochCompletedTurns: 1,
      config: DEFAULT_CFG,
    });
    expect(negatedSkill.changed).toBe(false);
    expect(negatedSkill.phase).toBe("exec");
  });
});
