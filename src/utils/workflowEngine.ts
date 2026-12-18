import {
  CustomAgentProfile,
  FileChangeRecord,
  PermissionPromptRequest,
  RuntimeTeammateTrace,
  ToolTraceItem,
  WorkflowCompiledStep,
  WorkflowCompiledWave,
  WorkflowConnection,
  WorkflowExecutionPlan,
  WorkflowFailurePolicy,
  WorkflowRunState,
  WorkflowStepRuntimeState,
} from '../types/studio';
import type { LiveGraphNode } from './agentGraph';

export function sanitizeWorkflowRunConversationId(
  runId: string,
  nodeId: string,
  attempt = 1
): string {
  const safeRun = runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 28) || 'wf';
  const safeNode = nodeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'step';
  const suffix = `a${Math.max(1, Math.floor(attempt))}`;
  return `wf_${safeRun}_${safeNode}_${suffix}`.slice(0, 120);
}

export function compileWorkflowExecutionPlan(options: {
  sessionId: string;
  nodes: LiveGraphNode[];
  connections: WorkflowConnection[];
  customAgents: CustomAgentProfile[];
}): WorkflowExecutionPlan {
  const executableNodes = options.nodes.filter(
    (n) => n.kind === 'session' || n.kind === 'agent'
  );
  const nodeById = new Map<string, LiveGraphNode>(
    executableNodes.map((n) => [n.nodeId, n])
  );
  const agentById = new Map<string, CustomAgentProfile>(
    options.customAgents.map((a) => [a.id, a])
  );

  // Only consider workflow connections between executable nodes in this session
  const validEdges = options.connections.filter(
    (c) =>
      c.sourceNodeId !== c.targetNodeId &&
      nodeById.has(c.sourceNodeId) &&
      nodeById.has(c.targetNodeId)
  );

  const hasExplicitConnections = validEdges.length > 0;
  let activeNodeIds: string[];

  if (hasExplicitConnections) {
    const connectedSet = new Set<string>();
    for (const edge of validEdges) {
      connectedSet.add(edge.sourceNodeId);
      connectedSet.add(edge.targetNodeId);
    }
    activeNodeIds = executableNodes
      .filter((n) => connectedSet.has(n.nodeId))
      .map((n) => n.nodeId);
  } else {
    const enabledAgents = executableNodes.filter(
      (n) => n.kind === 'agent' && n.enabled !== false
    );
    if (enabledAgents.length > 0) {
      activeNodeIds = enabledAgents.map((n) => n.nodeId);
    } else {
      const sessionRoot = executableNodes.find((n) => n.kind === 'session');
      activeNodeIds = sessionRoot ? [sessionRoot.nodeId] : [];
    }
  }

  if (activeNodeIds.length === 0) {
    return {
      ok: false,
      errorCode: 'EMPTY_WORKFLOW',
      error: 'No executable nodes found in this session workspace.',
      sessionId: options.sessionId,
      hasExplicitConnections,
      executionMode: 'sequential',
      hasReviewGates: false,
      waves: [],
      steps: [],
      stepById: {},
    };
  }

  const activeSet = new Set(activeNodeIds);
  const incomingMap = new Map<string, WorkflowConnection[]>();
  const outgoingMap = new Map<string, WorkflowConnection[]>();
  const inDegree = new Map<string, number>();

  for (const nid of activeNodeIds) {
    incomingMap.set(nid, []);
    outgoingMap.set(nid, []);
    inDegree.set(nid, 0);
  }

  for (const edge of validEdges) {
    if (!activeSet.has(edge.sourceNodeId) || !activeSet.has(edge.targetNodeId)) continue;
    incomingMap.get(edge.targetNodeId)!.push(edge);
    outgoingMap.get(edge.sourceNodeId)!.push(edge);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) || 0) + 1);
  }

  // Kahn's algorithm with deterministic topological wave leveling
  const queue: string[] = [];
  const waveLevel = new Map<string, number>();

  for (const nid of activeNodeIds) {
    if ((inDegree.get(nid) || 0) === 0) {
      queue.push(nid);
      waveLevel.set(nid, 0);
    }
  }

  // Deterministic ordering by canvas reading order (y, then x, then title)
  const sortByCanvas = (aId: string, bId: string): number => {
    const a = nodeById.get(aId)!;
    const b = nodeById.get(bId)!;
    if (Math.abs(a.y - b.y) > 24) return a.y - b.y;
    if (a.x !== b.x) return a.x - b.x;
    return a.title.localeCompare(b.title);
  };
  queue.sort(sortByCanvas);

  const orderedIds: string[] = [];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    orderedIds.push(curr);
    const currWave = waveLevel.get(curr) || 0;
    const outs = outgoingMap.get(curr) || [];
    for (const edge of outs) {
      const target = edge.targetNodeId;
      const candidateWave = currWave + 1;
      waveLevel.set(target, Math.max(waveLevel.get(target) || 0, candidateWave));
      const nextDeg = (inDegree.get(target) || 1) - 1;
      inDegree.set(target, nextDeg);
      if (nextDeg === 0) {
        queue.push(target);
        queue.sort(sortByCanvas);
      }
    }
  }

  if (orderedIds.length !== activeNodeIds.length) {
    return {
      ok: false,
      errorCode: 'CYCLE_DETECTED',
      error: 'Workflow graph contains a cycle and cannot be compiled into an execution plan.',
      sessionId: options.sessionId,
      hasExplicitConnections,
      executionMode: 'sequential',
      hasReviewGates: false,
      waves: [],
      steps: [],
      stepById: {},
    };
  }

  // Group into ordered waves
  const waveBuckets = new Map<number, string[]>();
  for (const nid of orderedIds) {
    const wIdx = waveLevel.get(nid) || 0;
    const list = waveBuckets.get(wIdx);
    if (list) list.push(nid);
    else waveBuckets.set(wIdx, [nid]);
  }

  const sortedWaveIndices = Array.from(waveBuckets.keys()).sort((a, b) => a - b);
  const waves: WorkflowCompiledWave[] = [];
  const steps: WorkflowCompiledStep[] = [];
  const stepById: Record<string, WorkflowCompiledStep> = {};

  let globalOrder = 0;
  for (const wIdx of sortedWaveIndices) {
    const bucket = (waveBuckets.get(wIdx) || []).sort(sortByCanvas);
    waves.push({
      waveIndex: wIdx,
      executionMode: bucket.length > 1 ? 'parallel' : 'sequential',
      stepIds: bucket,
    });

    for (const nid of bucket) {
      const node = nodeById.get(nid)!;
      const incoming = incomingMap.get(nid) || [];
      const outgoing = outgoingMap.get(nid) || [];
      const agent = node.kind === 'agent' ? agentById.get(node.refId) : undefined;
      const requiresReviewGate =
        Boolean(node.reviewGate) || incoming.some((edge) => Boolean(edge.reviewGate));
      const failurePolicy: WorkflowFailurePolicy =
        node.failurePolicy === 'continue' ? 'continue' : 'halt';

      const compiled: WorkflowCompiledStep = {
        nodeId: nid,
        kind: node.kind === 'session' ? 'session' : 'agent',
        refId: node.refId,
        title: node.title,
        agentName: agent ? agent.name : null,
        waveIndex: wIdx,
        orderIndex: globalOrder++,
        dependsOn: incoming.map((e) => e.sourceNodeId),
        handoffFrom: incoming
          .filter((e) => e.type === 'handoff' || e.type === 'workflow' || Boolean(e.label))
          .map((e) => e.sourceNodeId),
        downstreamIds: outgoing.map((e) => e.targetNodeId),
        requiresReviewGate,
        stepPrompt: node.stepPrompt?.trim() || '',
        failurePolicy,
      };

      steps.push(compiled);
      stepById[nid] = compiled;
    }
  }

  const hasParallelWave = waves.some((w) => w.stepIds.length > 1);
  const hasMultipleWaves = waves.length > 1;
  const executionMode: WorkflowExecutionPlan['executionMode'] =
    hasParallelWave && hasMultipleWaves
      ? 'hybrid'
      : hasParallelWave
        ? 'parallel'
        : 'sequential';

  return {
    ok: true,
    sessionId: options.sessionId,
    hasExplicitConnections,
    executionMode,
    hasReviewGates: steps.some((s) => s.requiresReviewGate),
    waves,
    steps,
    stepById,
  };
}

export function createInitialWorkflowRunState(options: {
  runId: string;
  plan: WorkflowExecutionPlan;
  rootGoal: string;
  startedAt?: string;
  coordinatorConversationId?: string;
}): WorkflowRunState {
  const startedAt = options.startedAt || new Date().toISOString();
  const coordinatorId = options.coordinatorConversationId || options.plan.sessionId;
  const steps: Record<string, WorkflowStepRuntimeState> = {};
  for (const step of options.plan.steps) {
    steps[step.nodeId] = {
      nodeId: step.nodeId,
      runConversationId: coordinatorId,
      matchedTeammateId: null,
      matchedTeammateName: null,
      status: 'pending',
      stageLabel: '',
      outputText: '',
      errorText: null,
      startedAt: null,
      completedAt: null,
      toolCount: 0,
      fileChangesCount: 0,
      modifiedFiles: [],
      pendingPermission: null,
      gateApproved: false,
    };
  }

  return {
    runId: options.runId,
    sessionId: options.plan.sessionId,
    coordinatorConversationId: coordinatorId,
    coordinatorMode: 'native-agent-teams',
    rootGoal: options.rootGoal.trim(),
    status: 'running',
    startedAt,
    completedAt: null,
    plan: options.plan,
    steps,
  };
}

export function buildStepExecutionPrompt(options: {
  runState: WorkflowRunState;
  step: WorkflowCompiledStep;
  connections: WorkflowConnection[];
  customAgents: CustomAgentProfile[];
}): string {
  const { runState, step, connections, customAgents } = options;
  const lines: string[] = [];

  if (runState.rootGoal) {
    lines.push(`[WORKFLOW GOAL]\n${runState.rootGoal}`);
  }

  const matchedAgent =
    step.kind === 'agent'
      ? customAgents.find((a) => a.id === step.refId || a.name === step.agentName)
      : undefined;

  if (step.stepPrompt) {
    lines.push(`[STEP INSTRUCTION FOR ${step.title}]\n${step.stepPrompt}`);
  } else if (matchedAgent?.description) {
    lines.push(`[STEP ROLE: ${matchedAgent.name}]\n${matchedAgent.description}`);
  }

  if (step.dependsOn.length > 0) {
    const handoffSections: string[] = [];
    for (const upstreamId of step.dependsOn) {
      const upstreamStep = runState.plan.stepById[upstreamId];
      const upstreamState = runState.steps[upstreamId];
      const edge = connections.find(
        (c) => c.sourceNodeId === upstreamId && c.targetNodeId === step.nodeId
      );
      const edgeMode = edge?.type || 'dependency';
      const edgeNote = edge?.handoffTemplate?.trim() || edge?.label?.trim() || '';
      const upstreamTitle = upstreamStep?.title || upstreamId;
      const status = upstreamState?.status || 'unknown';
      const output = upstreamState?.outputText?.trim() || '(no textual output captured)';
      const files =
        upstreamState && upstreamState.modifiedFiles.length > 0
          ? `\nModified files: ${upstreamState.modifiedFiles.join(', ')}`
          : '';
      const errNote =
        status === 'failed' && upstreamState?.errorText
          ? `\nUpstream failure (${upstreamStep?.failurePolicy || 'halt'}): ${upstreamState.errorText}`
          : '';

      handoffSections.push(
        `--- Upstream: ${upstreamTitle} [${edgeMode}${edgeNote ? ` · ${edgeNote}` : ''}] (status: ${status}) ---\n${output.slice(0, 6000)}${files}${errNote}`
      );
    }
    lines.push(`[WORKFLOW HANDOFF FROM UPSTREAM NODES]\n${handoffSections.join('\n\n')}`);
  }

  if (lines.length === 0) {
    lines.push(`Execute workflow step for ${step.title}.`);
  }

  return lines.join('\n\n');
}

export interface ReadyWorkflowEvaluation {
  toPauseForReview: string[];
  toLaunch: string[];
}

export function evaluateReadyWorkflowSteps(runState: WorkflowRunState): ReadyWorkflowEvaluation {
  if (runState.status === 'stopped') {
    return { toPauseForReview: [], toLaunch: [] };
  }

  const toPauseForReview: string[] = [];
  const toLaunch: string[] = [];

  for (const step of runState.plan.steps) {
    const state = runState.steps[step.nodeId];
    if (!state || state.status !== 'pending') continue;

    let allDepsSatisfied = true;
    let blockedByUpstream = false;

    for (const depId of step.dependsOn) {
      const depState = runState.steps[depId];
      const depCompiled = runState.plan.stepById[depId];
      if (!depState) {
        allDepsSatisfied = false;
        break;
      }
      if (depState.status === 'completed') {
        continue;
      }
      if (depState.status === 'failed' && depCompiled?.failurePolicy === 'continue') {
        continue;
      }
      if (
        depState.status === 'failed' ||
        depState.status === 'blocked' ||
        depState.status === 'stopped'
      ) {
        blockedByUpstream = true;
        break;
      }
      allDepsSatisfied = false;
    }

    if (blockedByUpstream || !allDepsSatisfied) continue;

    if (step.requiresReviewGate && !state.gateApproved) {
      toPauseForReview.push(step.nodeId);
    } else {
      toLaunch.push(step.nodeId);
    }
  }

  return { toPauseForReview, toLaunch };
}

export function collectTransitiveDownstreamIds(
  plan: WorkflowExecutionPlan,
  startNodeId: string
): string[] {
  const visited = new Set<string>();
  const queue = [...(plan.stepById[startNodeId]?.downstreamIds || [])];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of plan.stepById[curr]?.downstreamIds || []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return Array.from(visited);
}

export function computeWorkflowRunStatus(
  runState: WorkflowRunState
): WorkflowRunState['status'] {
  if (runState.status === 'stopped') return 'stopped';
  const states = Object.values(runState.steps);
  if (states.length === 0) return 'completed';
  const hasRunning = states.some(
    (s) => s.status === 'running' || s.status === 'awaiting-permission'
  );
  const hasReview = states.some((s) => s.status === 'awaiting-review');
  const hasPending = states.some((s) => s.status === 'pending');
  const hasFailed = states.some((s) => s.status === 'failed');
  const hasStopped = states.some((s) => s.status === 'stopped');
  const hasBlocked = states.some((s) => s.status === 'blocked');

  if (hasRunning) return 'running';
  if (hasReview) return 'paused-review';
  if (hasPending) return 'running';
  if (hasFailed) return 'failed';
  if (hasStopped) return 'stopped';
  if (hasBlocked) return 'failed';
  return 'completed';
}

export function applyWorkflowStepFailure(
  runState: WorkflowRunState,
  failedNodeId: string,
  errorText: string,
  completedAt = new Date().toISOString()
): WorkflowRunState {
  const step = runState.plan.stepById[failedNodeId];
  const nextSteps: Record<string, WorkflowStepRuntimeState> = {
    ...runState.steps,
    [failedNodeId]: {
      ...runState.steps[failedNodeId],
      status: 'failed',
      errorText,
      pendingPermission: null,
      completedAt,
    },
  };

  if (step && step.failurePolicy !== 'continue') {
    const downstream = collectTransitiveDownstreamIds(runState.plan, failedNodeId);
    for (const downId of downstream) {
      const existing = nextSteps[downId];
      if (existing && (existing.status === 'pending' || existing.status === 'awaiting-review')) {
        nextSteps[downId] = {
          ...existing,
          status: 'blocked',
          stageLabel: `Blocked by upstream failure: ${step.title}`,
        };
      }
    }
  }

  const draft: WorkflowRunState = {
    ...runState,
    steps: nextSteps,
  };

  if (step && step.failurePolicy === 'continue') {
    const ready = evaluateReadyWorkflowSteps(draft);
    for (const gateId of ready.toPauseForReview) {
      const g = nextSteps[gateId];
      if (g && g.status === 'pending') {
        nextSteps[gateId] = {
          ...g,
          status: 'awaiting-review',
          stageLabel: 'Waiting for user review gate approval',
        };
      }
    }
    for (const launchId of ready.toLaunch) {
      const s = nextSteps[launchId];
      const compiled = draft.plan.stepById[launchId];
      if (s && s.status === 'pending') {
        nextSteps[launchId] = {
          ...s,
          status: 'running',
          startedAt: s.startedAt || completedAt,
          stageLabel: compiled?.agentName
            ? `Coordinator ready · awaiting @${compiled.agentName}`
            : 'Coordinator active',
        };
      }
    }
  }

  const nextStatus = computeWorkflowRunStatus(draft);
  return {
    ...draft,
    status: nextStatus,
    completedAt: nextStatus === 'completed' || nextStatus === 'failed' ? completedAt : null,
  };
}

export function approveWorkflowReviewGate(
  runState: WorkflowRunState,
  nodeId: string
): WorkflowRunState {
  const curr = runState.steps[nodeId];
  if (!curr || curr.status !== 'awaiting-review') return runState;
  const nextSteps: Record<string, WorkflowStepRuntimeState> = {
    ...runState.steps,
    [nodeId]: {
      ...curr,
      status: 'pending',
      gateApproved: true,
      stageLabel: 'Review approved',
    },
  };
  return {
    ...runState,
    status: 'running',
    completedAt: null,
    steps: nextSteps,
  };
}

export function rejectWorkflowReviewGate(
  runState: WorkflowRunState,
  nodeId: string,
  reason = 'Review gate rejected by user'
): WorkflowRunState {
  const curr = runState.steps[nodeId];
  if (!curr) return runState;
  const now = new Date().toISOString();
  const nextSteps: Record<string, WorkflowStepRuntimeState> = {
    ...runState.steps,
    [nodeId]: {
      ...curr,
      status: 'failed',
      gateApproved: false,
      errorText: reason,
      completedAt: now,
    },
  };
  for (const downId of collectTransitiveDownstreamIds(runState.plan, nodeId)) {
    const existing = nextSteps[downId];
    if (existing && (existing.status === 'pending' || existing.status === 'awaiting-review')) {
      nextSteps[downId] = {
        ...existing,
        status: 'blocked',
        stageLabel: reason,
      };
    }
  }
  const draft: WorkflowRunState = { ...runState, steps: nextSteps };
  const nextStatus = computeWorkflowRunStatus(draft);
  return {
    ...draft,
    status: nextStatus,
    completedAt: nextStatus === 'failed' || nextStatus === 'completed' ? now : null,
  };
}

export function retryFailedWorkflowStepState(
  runState: WorkflowRunState,
  nodeId: string
): WorkflowRunState {
  const curr = runState.steps[nodeId];
  if (!curr || (curr.status !== 'failed' && curr.status !== 'stopped')) return runState;

  const downstream = collectTransitiveDownstreamIds(runState.plan, nodeId);
  const nextSteps: Record<string, WorkflowStepRuntimeState> = {
    ...runState.steps,
    [nodeId]: {
      ...curr,
      status: 'pending',
      errorText: null,
      outputText: '',
      runConversationId: null,
      startedAt: null,
      completedAt: null,
      toolCount: 0,
      fileChangesCount: 0,
      modifiedFiles: [],
      pendingPermission: null,
    },
  };

  for (const downId of downstream) {
    const downState = nextSteps[downId];
    if (downState && (downState.status === 'blocked' || downState.status === 'stopped')) {
      nextSteps[downId] = {
        ...downState,
        status: 'pending',
        stageLabel: '',
        errorText: null,
        completedAt: null,
      };
    }
  }

  return {
    ...runState,
    status: 'running',
    completedAt: null,
    steps: nextSteps,
  };
}

// =========================================================================
// UNIFIED MAIN CLAUDE COORDINATOR + NATIVE AGENT TEAMS WORKFLOW EXECUTION
// =========================================================================

export function buildCoordinatorWorkflowPrompt(options: {
  plan: WorkflowExecutionPlan;
  rootGoal: string;
  connections: WorkflowConnection[];
  customAgents: CustomAgentProfile[];
}): string {
  const { plan, rootGoal, connections, customAgents } = options;
  const agentById = new Map<string, CustomAgentProfile>(
    customAgents.map((a) => [a.id, a])
  );
  const lines: string[] = [];

  lines.push(
    rootGoal.trim()
      ? `[WORKFLOW GOAL]\n${rootGoal.trim()}`
      : `[WORKFLOW GOAL]\nExecute the compiled Agent Map workflow accurately using Native Agent Teams.`
  );

  lines.push(
    [
      '[MAIN CLAUDE COORDINATOR DIRECTIVE]',
      'You are the interactive Main Claude Coordinator (Team Lead). Execute this workflow using native Claude Code Agent Teams (`TeammateTool` / in-process teammates).',
      '1. Follow every wave, dependency, sequential chain, parallel fan-out, handoff contract, and failure policy listed below.',
      '2. For each agent node, spawn a native Claude Code teammate using its exact agent name (`<agentName>` or step title) and include its instructions and upstream handoff context.',
      '3. Run steps in a parallel wave concurrently as teammates; wait for all dependencies before launching downstream waves.',
      '4. CRITICAL REVIEW GATE RULE: Do NOT start any step marked [REVIEW GATE: WAIT FOR APPROVAL] until upstream dependencies complete AND the user explicitly sends approval.',
      '5. Report teammate status, concise deliverable summaries, changed file paths, and errors clearly.',
    ].join('\n')
  );

  const waveBlocks: string[] = [];
  for (const wave of plan.waves) {
    const waveHeader = `Wave ${wave.waveIndex + 1} (${wave.executionMode.toUpperCase()} · ${wave.stepIds.length} step(s)):`;
    const stepLines: string[] = [waveHeader];
    for (const stepId of wave.stepIds) {
      const step = plan.stepById[stepId];
      if (!step) continue;
      const agent =
        step.kind === 'agent'
          ? agentById.get(step.refId) || customAgents.find((a) => a.name === step.agentName)
          : undefined;
      const depNames = step.dependsOn
        .map((id) => plan.stepById[id]?.title || id)
        .join(', ');
      const incomingHandoffs = connections
        .filter((c) => c.targetNodeId === step.nodeId && plan.stepById[c.sourceNodeId])
        .map((c) => {
          const srcTitle = plan.stepById[c.sourceNodeId]?.title || c.sourceNodeId;
          const label = c.handoffTemplate?.trim() || c.label?.trim() || c.type || 'handoff';
          return `${srcTitle} -> ${label}`;
        });

      const meta = [
        `nodeId=${step.nodeId}`,
        `kind=${step.kind}`,
        step.agentName ? `teammateName=${step.agentName}` : 'role=coordinator',
        depNames ? `dependsOn=[${depNames}]` : 'dependsOn=[]',
        `failurePolicy=${step.failurePolicy}`,
        step.requiresReviewGate ? 'REVIEW GATE: WAIT FOR APPROVAL' : 'autoProceed=true',
      ].join(' | ');

      stepLines.push(`  - Step "${step.title}" (${meta})`);
      if (agent?.description) {
        stepLines.push(`    Role: ${agent.description}`);
      }
      if (agent && agent.tools.length > 0) {
        stepLines.push(`    Tools: ${agent.tools.join(', ')}`);
      }
      if (step.stepPrompt) {
        stepLines.push(`    Instruction: ${step.stepPrompt}`);
      } else if (agent?.instructions) {
        stepLines.push(`    Instruction: ${agent.instructions.slice(0, 600)}`);
      }
      if (incomingHandoffs.length > 0) {
        stepLines.push(`    Upstream Handoff: ${incomingHandoffs.join('; ')}`);
      }
    }
    waveBlocks.push(stepLines.join('\n'));
  }

  lines.push(`[COMPILED AGENT MAP EXECUTION PLAN (${plan.executionMode.toUpperCase()})]\n${waveBlocks.join('\n\n')}`);
  return lines.join('\n\n');
}

export function buildCoordinatorGateApprovalPrompt(options: {
  runState: WorkflowRunState;
  step: WorkflowCompiledStep;
}): string {
  const { runState, step } = options;
  const upstreamNotes = step.dependsOn
    .map((depId) => {
      const ds = runState.plan.stepById[depId];
      const dr = runState.steps[depId];
      return `${ds?.title || depId}: ${dr?.outputText?.trim().slice(0, 400) || dr?.status || 'completed'}`;
    })
    .join('\n');

  return [
    `[REVIEW GATE APPROVED] Continue workflow with step "${step.title}" (nodeId=${step.nodeId}${step.agentName ? `, teammateName=${step.agentName}` : ''}).`,
    step.stepPrompt ? `Step instruction: ${step.stepPrompt}` : '',
    upstreamNotes ? `Approved upstream context:\n${upstreamNotes}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildCoordinatorRetryPrompt(options: {
  step: WorkflowCompiledStep;
}): string {
  const { step } = options;
  return [
    `[RETRY WORKFLOW STEP] Retry step "${step.title}" (nodeId=${step.nodeId}${step.agentName ? `, teammateName=${step.agentName}` : ''}) and then continue any newly unblocked downstream steps according to the plan.`,
    step.stepPrompt ? `Step instruction: ${step.stepPrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function initializeCoordinatorRunSteps(
  runState: WorkflowRunState,
  nowIso = new Date().toISOString()
): WorkflowRunState {
  const evalRes = evaluateReadyWorkflowSteps(runState);
  const nextSteps: Record<string, WorkflowStepRuntimeState> = { ...runState.steps };

  for (const gateId of evalRes.toPauseForReview) {
    const existing = nextSteps[gateId];
    if (existing && existing.status === 'pending') {
      nextSteps[gateId] = {
        ...existing,
        status: 'awaiting-review',
        stageLabel: 'Waiting for user review gate approval',
      };
    }
  }

  for (const readyId of evalRes.toLaunch) {
    const existing = nextSteps[readyId];
    const compiled = runState.plan.stepById[readyId];
    if (existing && existing.status === 'pending') {
      nextSteps[readyId] = {
        ...existing,
        status: 'running',
        startedAt: existing.startedAt || nowIso,
        stageLabel: compiled?.agentName
          ? `Coordinator dispatched · awaiting @${compiled.agentName}`
          : 'Main Claude Coordinator active',
      };
    }
  }

  const draft: WorkflowRunState = {
    ...runState,
    steps: nextSteps,
  };
  return {
    ...draft,
    status: computeWorkflowRunStatus(draft),
  };
}

function normalizeMatchToken(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9_-]/g, '');
}

function normalizeCompactToken(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9]/g, '');
}

function tokensMatchBoundary(candidate: string, target: string): boolean {
  if (!candidate || !target) return false;
  if (candidate === target) return true;
  if (target.length < 3) return false;
  return (
    candidate.startsWith(`${target}-`) ||
    candidate.startsWith(`${target}_`) ||
    candidate.endsWith(`-${target}`) ||
    candidate.endsWith(`_${target}`)
  );
}

const GENERIC_TEAMMATE_ROLES = new Set([
  'teammate',
  'subagent',
  'worker',
  'agent',
  'coordinator',
]);

function matchesStepIdentifier(
  step: WorkflowCompiledStep,
  st: WorkflowStepRuntimeState | undefined,
  candidateRaw: string | null | undefined
): boolean {
  const candNorm = normalizeMatchToken(candidateRaw);
  const candCompact = normalizeCompactToken(candidateRaw);
  if (!candNorm && !candCompact) return false;

  const rawTrimmed = String(candidateRaw || '').trim().toLowerCase();
  if (rawTrimmed && rawTrimmed === step.nodeId.toLowerCase()) {
    return true;
  }

  const refs = [step.agentName, step.title, st?.matchedTeammateName].filter(
    (v): v is string => Boolean(v && v.trim().length > 0)
  );
  for (const ref of refs) {
    const refNorm = normalizeMatchToken(ref);
    const refCompact = normalizeCompactToken(ref);
    if (
      (refNorm && candNorm === refNorm) ||
      (refCompact && candCompact === refCompact) ||
      tokensMatchBoundary(candNorm, refNorm)
    ) {
      return true;
    }
  }
  return false;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsWholeToken(haystackLower: string, needleRaw: string): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const pattern = new RegExp(`(^|[^a-z0-9_-])${escapeRegExp(needle)}([^a-z0-9_-]|$)`, 'i');
  return pattern.test(haystackLower);
}

function matchTeammateToStepId(
  runState: WorkflowRunState,
  teammate: RuntimeTeammateTrace
): string | null {
  const candidates = runState.plan.steps.filter((s) => {
    const st = runState.steps[s.nodeId];
    if (!st) return false;
    if (st.status === 'blocked' || st.status === 'stopped') return false;
    if (st.status === 'awaiting-review' && !st.gateApproved) return false;
    if (!areStepDependenciesSatisfied(s, runState)) return false;
    return true;
  });

  // 1. Exact runtime teammate ID match
  const byId = candidates.find((s) => runState.steps[s.nodeId]?.matchedTeammateId === teammate.id);
  if (byId) return byId.nodeId;

  const tmName = normalizeMatchToken(teammate.name);
  const tmRole = normalizeMatchToken(teammate.role);
  const tmNameCompact = normalizeCompactToken(teammate.name);
  const tmRoleCompact = normalizeCompactToken(teammate.role);
  const useRoleMatch = Boolean(tmRole && !GENERIC_TEAMMATE_ROLES.has(tmRole));
  const tmTaskLower = String(teammate.task || '').toLowerCase();

  const sortPriority = (a: WorkflowCompiledStep, b: WorkflowCompiledStep) => {
    const sa = runState.steps[a.nodeId]?.status;
    const sb = runState.steps[b.nodeId]?.status;
    const rank = (status: string | undefined) =>
      status === 'running' ? 0 : status === 'awaiting-permission' ? 1 : status === 'pending' ? 2 : 3;
    return rank(sa) - rank(sb) || a.orderIndex - b.orderIndex;
  };

  // 2. Direct agentName / title / matchedTeammateName match (exact or compact alphanumeric)
  const directMatches = candidates
    .filter((s) => {
      const st = runState.steps[s.nodeId];
      const agentTok = normalizeMatchToken(s.agentName);
      const titleTok = normalizeMatchToken(s.title);
      const prevNameTok = normalizeMatchToken(st?.matchedTeammateName);
      const agentCompact = normalizeCompactToken(s.agentName);
      const titleCompact = normalizeCompactToken(s.title);
      const prevCompact = normalizeCompactToken(st?.matchedTeammateName);
      return (
        (prevNameTok && prevNameTok === tmName) ||
        (prevCompact && prevCompact === tmNameCompact) ||
        (agentTok && (agentTok === tmName || (useRoleMatch && agentTok === tmRole))) ||
        (agentCompact && (agentCompact === tmNameCompact || (useRoleMatch && agentCompact === tmRoleCompact))) ||
        (titleTok && titleTok === tmName) ||
        (titleCompact && titleCompact === tmNameCompact)
      );
    })
    .sort(sortPriority);
  if (directMatches.length > 0) return directMatches[0].nodeId;

  // 2b. Hyphen/underscore boundary suffix/prefix match (e.g. planner-1, subagent_planner)
  const boundaryMatches = candidates
    .filter((s) => {
      const agentTok = normalizeMatchToken(s.agentName);
      const titleTok = normalizeMatchToken(s.title);
      return (
        tokensMatchBoundary(tmName, agentTok) ||
        tokensMatchBoundary(tmName, titleTok) ||
        (useRoleMatch && tokensMatchBoundary(tmRole, agentTok))
      );
    })
    .sort(sortPriority);
  if (boundaryMatches.length > 0) return boundaryMatches[0].nodeId;

  // 3. Explicit nodeId or whole-token identifier reference inside teammate.task
  const taskMatches = candidates
    .filter((s) => {
      if (tmTaskLower.includes(s.nodeId.toLowerCase())) return true;
      if (s.agentName && s.agentName.length >= 2 && textMentionsWholeToken(tmTaskLower, s.agentName)) {
        return true;
      }
      if (s.title && s.title.length >= 3 && textMentionsWholeToken(tmTaskLower, s.title)) {
        return true;
      }
      return false;
    })
    .sort(sortPriority);
  if (taskMatches.length > 0) return taskMatches[0].nodeId;

  // Never attribute an unrelated teammate event to an unassigned running step.
  return null;
}

export function applyCoordinatorTeammateEvent(
  runState: WorkflowRunState,
  teammate: RuntimeTeammateTrace,
  timestamp = new Date().toTimeString().slice(0, 8),
  nowIso = new Date().toISOString()
): { nextState: WorkflowRunState; newlyPausedGateIds: string[] } {
  if (runState.status === 'stopped') {
    return { nextState: runState, newlyPausedGateIds: [] };
  }

  const targetStepId = matchTeammateToStepId(runState, teammate);
  if (!targetStepId) {
    return { nextState: runState, newlyPausedGateIds: [] };
  }

  const existing = runState.steps[targetStepId];
  if (!existing) {
    return { nextState: runState, newlyPausedGateIds: [] };
  }
  if (
    existing.status === 'completed' ||
    existing.status === 'failed' ||
    existing.status === 'stopped' ||
    existing.status === 'blocked'
  ) {
    return { nextState: runState, newlyPausedGateIds: [] };
  }

  if (teammate.status === 'error' || (teammate.status as string) === 'failed') {
    const failedState = applyWorkflowStepFailure(
      runState,
      targetStepId,
      teammate.task || `Teammate @${teammate.name} failed`,
      nowIso
    );
    failedState.steps[targetStepId] = {
      ...failedState.steps[targetStepId],
      matchedTeammateId: teammate.id,
      matchedTeammateName: teammate.name,
    };
    return { nextState: failedState, newlyPausedGateIds: [] };
  }

  const nextSteps: Record<string, WorkflowStepRuntimeState> = { ...runState.steps };
  const activityLine = `[${timestamp} @${teammate.name}] ${teammate.task || teammate.status}`;
  const hasLine = existing.outputText.includes(activityLine);
  const nextOutput = hasLine
    ? existing.outputText
    : `${existing.outputText}${existing.outputText ? '\n' : ''}${activityLine}`.slice(-8000);

  if (teammate.status === 'completed') {
    nextSteps[targetStepId] = {
      ...existing,
      matchedTeammateId: teammate.id,
      matchedTeammateName: teammate.name,
      status: 'completed',
      pendingPermission: null,
      startedAt: existing.startedAt || nowIso,
      completedAt: existing.completedAt || nowIso,
      stageLabel: `${teammate.name}: ${teammate.task || 'Completed'}`,
      outputText: nextOutput,
    };
  } else if (teammate.status === 'stopped') {
    nextSteps[targetStepId] = {
      ...existing,
      matchedTeammateId: teammate.id,
      matchedTeammateName: teammate.name,
      status: 'stopped',
      pendingPermission: null,
      completedAt: nowIso,
      stageLabel: `${teammate.name}: stopped`,
      outputText: nextOutput,
    };
    const stoppedCompiled = runState.plan.stepById[targetStepId];
    if (stoppedCompiled && stoppedCompiled.failurePolicy !== 'continue') {
      for (const downId of collectTransitiveDownstreamIds(runState.plan, targetStepId)) {
        const downState = nextSteps[downId];
        if (downState && (downState.status === 'pending' || downState.status === 'awaiting-review')) {
          nextSteps[downId] = {
            ...downState,
            status: 'blocked',
            stageLabel: `Blocked by stopped step: ${stoppedCompiled.title}`,
          };
        }
      }
    }
  } else {
    // running or idle: never clobber awaiting-permission state
    const preservedStatus =
      existing.status === 'awaiting-permission'
        ? 'awaiting-permission'
        : 'running';
    nextSteps[targetStepId] = {
      ...existing,
      matchedTeammateId: teammate.id,
      matchedTeammateName: teammate.name,
      status: preservedStatus,
      startedAt: existing.startedAt || nowIso,
      stageLabel: `${teammate.name}: ${teammate.task || teammate.status}`,
      outputText: nextOutput,
    };
  }

  // After teammate activity / completion, evaluate newly ready downstream steps & review gates
  let draft: WorkflowRunState = {
    ...runState,
    steps: nextSteps,
  };
  const ready = evaluateReadyWorkflowSteps(draft);
  const newlyPausedGateIds: string[] = [];

  for (const gateId of ready.toPauseForReview) {
    const g = draft.steps[gateId];
    if (g && g.status === 'pending') {
      newlyPausedGateIds.push(gateId);
      draft.steps[gateId] = {
        ...g,
        status: 'awaiting-review',
        stageLabel: 'Waiting for user review gate approval',
      };
    }
  }
  for (const launchId of ready.toLaunch) {
    const s = draft.steps[launchId];
    const compiled = draft.plan.stepById[launchId];
    if (s && s.status === 'pending') {
      draft.steps[launchId] = {
        ...s,
        status: 'running',
        startedAt: s.startedAt || nowIso,
        stageLabel: compiled?.agentName
          ? `Coordinator ready · awaiting @${compiled.agentName}`
          : 'Coordinator active',
      };
    }
  }

  const nextStatus = computeWorkflowRunStatus(draft);
  return {
    nextState: {
      ...draft,
      status: nextStatus,
      completedAt:
        nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'stopped'
          ? draft.completedAt || nowIso
          : null,
    },
    newlyPausedGateIds,
  };
}

function findTargetStepIdsForRuntimeStream(
  runState: WorkflowRunState,
  textHint?: string
): string[] {
  const hintLower = String(textHint || '').toLowerCase();
  const runningSteps = runState.plan.steps.filter(
    (s) => runState.steps[s.nodeId]?.status === 'running'
  );
  if (runningSteps.length === 0) return [];

  if (hintLower) {
    const mentioned = runningSteps.filter((s) => {
      const tm = runState.steps[s.nodeId]?.matchedTeammateName;
      if (hintLower.includes(s.nodeId.toLowerCase())) return true;
      if (tm && textMentionsWholeToken(hintLower, tm)) return true;
      if (s.agentName && textMentionsWholeToken(hintLower, s.agentName)) return true;
      if (s.title.length >= 3 && textMentionsWholeToken(hintLower, s.title)) return true;
      return false;
    });
    if (mentioned.length > 0) return mentioned.map((s) => s.nodeId);
  }

  // Only route unaddressed coordinator output to an explicitly running Main Session node;
  // never fall back to attributing ambiguous output to an arbitrary first running agent step.
  const sessionStep = runningSteps.find((s) => s.kind === 'session');
  return sessionStep ? [sessionStep.nodeId] : [];
}

export function applyCoordinatorPtyOutput(
  runState: WorkflowRunState,
  cleanText: string
): WorkflowRunState {
  if (!cleanText || runState.status === 'stopped') return runState;
  const targets = findTargetStepIdsForRuntimeStream(runState, cleanText);
  if (targets.length === 0) return runState;

  const nextSteps = { ...runState.steps };
  for (const nodeId of targets) {
    const st = nextSteps[nodeId];
    if (!st || st.status !== 'running') continue;
    nextSteps[nodeId] = {
      ...st,
      outputText: `${st.outputText}${cleanText}`.slice(-8000),
    };
  }
  return { ...runState, steps: nextSteps };
}

export function applyCoordinatorNdjsonDelta(
  runState: WorkflowRunState,
  delta: {
    toolStarts?: ToolTraceItem[];
    fileChanges?: FileChangeRecord[];
    assistantTextChunks?: string[];
    partialTextDeltas?: string[];
    stageLabel?: string | null;
  }
): WorkflowRunState {
  if (runState.status === 'stopped') return runState;
  const chunk =
    delta.partialTextDeltas?.join('') ||
    delta.assistantTextChunks?.join('\n') ||
    '';
  const targets = findTargetStepIdsForRuntimeStream(runState, chunk || delta.stageLabel || '');
  if (targets.length === 0) return runState;

  const addedTools = delta.toolStarts?.length || 0;
  const addedFiles = (delta.fileChanges || []).map((f) => f.filePath);
  const nextSteps = { ...runState.steps };
  for (const nodeId of targets) {
    const st = nextSteps[nodeId];
    if (!st || st.status !== 'running') continue;
    const mergedFiles =
      addedFiles.length > 0
        ? Array.from(new Set([...st.modifiedFiles, ...addedFiles]))
        : st.modifiedFiles;
    nextSteps[nodeId] = {
      ...st,
      toolCount: st.toolCount + addedTools,
      fileChangesCount: st.fileChangesCount + addedFiles.length,
      modifiedFiles: mergedFiles,
      stageLabel: delta.stageLabel || st.stageLabel,
      outputText: chunk ? `${st.outputText}${chunk}`.slice(-8000) : st.outputText,
    };
  }
  return { ...runState, steps: nextSteps };
}

export function applyCoordinatorPermissionResolution(
  runState: WorkflowRunState,
  options: {
    allow: boolean;
    requestId?: string | null;
    nowIso?: string;
  }
): WorkflowRunState {
  if (
    runState.status === 'stopped' ||
    runState.status === 'completed' ||
    runState.status === 'failed'
  ) {
    return runState;
  }
  const nowIso = options.nowIso || new Date().toISOString();
  const awaitingEntries = Object.entries(runState.steps).filter(
    ([, st]) => st.status === 'awaiting-permission'
  );
  if (awaitingEntries.length === 0) return runState;

  const requestedId = typeof options.requestId === 'string' ? options.requestId.trim() : '';
  let resolvedIds: string[];
  if (requestedId) {
    resolvedIds = awaitingEntries
      .filter(([, st]) => st.pendingPermission?.requestId === requestedId)
      .map(([nid]) => nid);
    if (resolvedIds.length === 0) {
      // Never fall back to resolving unrelated waiting permission requests
      return runState;
    }
  } else {
    if (awaitingEntries.length !== 1) {
      // Reject ambiguous omitted requestId when multiple steps await permission
      return runState;
    }
    resolvedIds = [awaitingEntries[0][0]];
  }

  if (!options.allow) {
    let draft = runState;
    for (const nid of resolvedIds) {
      draft = applyWorkflowStepFailure(draft, nid, 'Tool permission denied', nowIso);
    }
    return draft;
  }

  const nextSteps = { ...runState.steps };
  for (const nid of resolvedIds) {
    const st = nextSteps[nid];
    if (!st || st.status !== 'awaiting-permission') continue;
    nextSteps[nid] = {
      ...st,
      status: 'running',
      pendingPermission: null,
      errorText: null,
      stageLabel: 'Permission granted · resuming',
    };
  }
  const draft: WorkflowRunState = {
    ...runState,
    steps: nextSteps,
  };
  return {
    ...draft,
    status: computeWorkflowRunStatus(draft),
  };
}

export function applyCoordinatorPermissionState(
  runState: WorkflowRunState,
  permissionRequest: PermissionPromptRequest | null
): WorkflowRunState {
  if (
    runState.status === 'stopped' ||
    runState.status === 'completed' ||
    runState.status === 'failed'
  ) {
    return runState;
  }
  if (!permissionRequest) {
    return applyCoordinatorPermissionResolution(runState, { allow: true });
  }

  const alreadyAwaitingSame = Object.values(runState.steps).some(
    (st) =>
      st.status === 'awaiting-permission' &&
      st.pendingPermission?.requestId === permissionRequest.requestId
  );
  if (alreadyAwaitingSame) return runState;

  const nextSteps = { ...runState.steps };
  const runningSteps = runState.plan.steps.filter(
    (s) => nextSteps[s.nodeId]?.status === 'running'
  );
  const targets = findTargetStepIdsForRuntimeStream(
    runState,
    permissionRequest.description || permissionRequest.commandOrPath || permissionRequest.toolName
  );
  const targetId =
    targets[0] ||
    (runningSteps.length === 1 ? runningSteps[0].nodeId : undefined);
  if (targetId && nextSteps[targetId] && nextSteps[targetId].status === 'running') {
    nextSteps[targetId] = {
      ...nextSteps[targetId],
      status: 'awaiting-permission',
      pendingPermission: permissionRequest,
      stageLabel: permissionRequest.description || 'Awaiting tool permission',
    };
  }
  return {
    ...runState,
    status: computeWorkflowRunStatus({ ...runState, steps: nextSteps }),
    steps: nextSteps,
  };
}

export function applyCoordinatorSessionStopped(
  runState: WorkflowRunState,
  nowIso = new Date().toISOString()
): WorkflowRunState {
  const nextSteps = { ...runState.steps };
  for (const [nid, st] of Object.entries(nextSteps)) {
    if (
      st.status === 'running' ||
      st.status === 'pending' ||
      st.status === 'awaiting-review' ||
      st.status === 'awaiting-permission'
    ) {
      nextSteps[nid] = {
        ...st,
        status: 'stopped',
        pendingPermission: null,
        completedAt: nowIso,
      };
    }
  }
  return {
    ...runState,
    status: 'stopped',
    completedAt: nowIso,
    steps: nextSteps,
  };
}

export function applyCoordinatorSessionError(
  runState: WorkflowRunState,
  errorText: string,
  nowIso = new Date().toISOString()
): WorkflowRunState {
  let draft = runState;
  const activeIds = runState.plan.steps
    .filter((s) => {
      const st = runState.steps[s.nodeId]?.status;
      return st === 'running' || st === 'awaiting-permission';
    })
    .map((s) => s.nodeId);

  if (activeIds.length === 0) {
    const firstPending = runState.plan.steps.find(
      (s) => runState.steps[s.nodeId]?.status === 'pending'
    );
    if (firstPending) {
      draft = applyWorkflowStepFailure(draft, firstPending.nodeId, errorText, nowIso);
    }
  } else {
    for (const id of activeIds) {
      draft = applyWorkflowStepFailure(draft, id, errorText, nowIso);
    }
  }
  return draft;
}

function areStepDependenciesSatisfied(
  step: WorkflowCompiledStep,
  runState: WorkflowRunState
): boolean {
  for (const depId of step.dependsOn) {
    const depState = runState.steps[depId];
    const depCompiled = runState.plan.stepById[depId];
    if (!depState) return false;
    if (depState.status === 'completed') continue;
    if (depState.status === 'failed' && depCompiled?.failurePolicy === 'continue') continue;
    return false;
  }
  return true;
}

function hasStructuredStepCompletionProof(
  step: WorkflowCompiledStep,
  st: WorkflowStepRuntimeState
): boolean {
  const output = st.outputText.trim();
  if (!output) return false;

  const lines = output.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Explicit teammate completion trace recorded for THIS step's matching identity
    const traceMatch = trimmed.match(/^\[[^\]]+@([^\]]+)\]\s*(.+)$/);
    if (
      traceMatch &&
      /\b(completed|finished|done|deliverable ready)\b/i.test(traceMatch[2]) &&
      matchesStepIdentifier(step, st, traceMatch[1])
    ) {
      return true;
    }

    // Explicit CLI/coordinator teammate completion line matching THIS step's identity
    const cliTeammateMatch = trimmed.match(
      /^teammate\s+@?([a-z0-9._-]+)\s+(?:completed|finished)\b/i
    );
    if (cliTeammateMatch && matchesStepIdentifier(step, st, cliTeammateMatch[1])) {
      return true;
    }

    // Explicit [step completed] / [workflow step completed] tag targeting THIS step
    const stepTagMatch = trimmed.match(
      /^\[(?:workflow\s+)?step\s+completed\]\s*[:@-]?\s*([a-z0-9._:-]+(?:\s+[a-z0-9._:-]+)*)?/i
    );
    if (stepTagMatch && stepTagMatch[1] && matchesStepIdentifier(step, st, stepTagMatch[1])) {
      return true;
    }

    // Structured JSON line confirming completion — MUST carry a valid matching target identifier
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const status = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
        const type = typeof parsed.type === 'string' ? parsed.type.toLowerCase() : '';
        const targetRefRaw =
          parsed.nodeId ??
          parsed.stepId ??
          parsed.name ??
          parsed.teammate ??
          parsed.agent ??
          '';
        const targetRef = typeof targetRefRaw === 'string' ? targetRefRaw.trim() : '';
        if (
          targetRef &&
          (status === 'completed' || type === 'teammate_completed' || type === 'step_completed') &&
          matchesStepIdentifier(step, st, targetRef)
        ) {
          return true;
        }
      } catch {
        // Ignore non-JSON lines
      }
    }
  }
  return false;
}

function hasValidatedStepCompletionProof(
  step: WorkflowCompiledStep,
  st: WorkflowStepRuntimeState,
  runState: WorkflowRunState
): boolean {
  if (st.status !== 'running') return false;
  if (!areStepDependenciesSatisfied(step, runState)) return false;

  if (step.kind === 'session') {
    return st.outputText.trim().length > 0 || st.toolCount > 0 || st.fileChangesCount > 0;
  }

  const stepKind: string = step.kind;
  if (stepKind === 'skill' || stepKind === 'mcp') {
    return (
      st.toolCount > 0 ||
      st.fileChangesCount > 0 ||
      hasStructuredStepCompletionProof(step, st)
    );
  }

  // Agent nodes require either runtime teammate completion (handled on teammate event)
  // or validated coordination/deliverable proof — never blind exitCode === 0 completion.
  if (st.matchedTeammateId) {
    return hasStructuredStepCompletionProof(step, st);
  }
  return hasStructuredStepCompletionProof(step, st);
}

export function applyCoordinatorSessionCompleted(
  runState: WorkflowRunState,
  exitCode: number | null | undefined,
  nowIso = new Date().toISOString()
): WorkflowRunState {
  if (runState.status === 'stopped') return runState;
  if (exitCode && exitCode !== 0) {
    return applyCoordinatorSessionError(
      runState,
      `Main Claude Coordinator exited with code ${exitCode}`,
      nowIso
    );
  }

  let draft: WorkflowRunState = {
    ...runState,
    steps: { ...runState.steps },
  };

  for (const step of draft.plan.steps) {
    const st = draft.steps[step.nodeId];
    if (!st) continue;

    if (st.status === 'awaiting-permission') {
      draft = applyWorkflowStepFailure(
        draft,
        step.nodeId,
        'Main Claude Coordinator exited before tool permission was resolved',
        nowIso
      );
      continue;
    }

    if (st.status === 'running') {
      if (hasValidatedStepCompletionProof(step, st, draft)) {
        draft = {
          ...draft,
          steps: {
            ...draft.steps,
            [step.nodeId]: {
              ...st,
              status: 'completed',
              pendingPermission: null,
              startedAt: st.startedAt || nowIso,
              completedAt: st.completedAt || nowIso,
              stageLabel:
                step.kind === 'session'
                  ? 'Completed by Main Claude Coordinator'
                  : 'Completed with validated coordination proof',
            },
          },
        };
      } else {
        draft = applyWorkflowStepFailure(
          draft,
          step.nodeId,
          'Main Claude Coordinator exited without verified completion proof for this step',
          nowIso
        );
      }
    }
  }

  // Promote any newly unblocked Review Gate instead of falsely skipping or marking completed;
  // fail ready non-gate pending steps since coordinator exited before executing them.
  const evalAfterExit = evaluateReadyWorkflowSteps(draft);
  for (const gateId of evalAfterExit.toPauseForReview) {
    const g = draft.steps[gateId];
    if (g && g.status === 'pending') {
      draft.steps[gateId] = {
        ...g,
        status: 'awaiting-review',
        stageLabel: 'Waiting for user review gate approval',
      };
    }
  }
  for (const unlaunchedId of evalAfterExit.toLaunch) {
    const s = draft.steps[unlaunchedId];
    if (s && s.status === 'pending') {
      draft = applyWorkflowStepFailure(
        draft,
        unlaunchedId,
        'Main Claude Coordinator exited before executing this downstream step',
        nowIso
      );
    }
  }

  const nextStatus = computeWorkflowRunStatus(draft);
  return {
    ...draft,
    status: nextStatus,
    completedAt:
      nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'stopped'
        ? draft.completedAt || nowIso
        : null,
  };
}

