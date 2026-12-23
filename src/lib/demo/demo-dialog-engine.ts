/**
 * Stateful offline Demo Dialog Engine — TypeScript port of iOS `DemoDialogEngine.swift`
 * and Android `DemoDialogEngine.kt`, driven by the shared `demo-dialog-graph.json`.
 *
 * Supports all 5 Demo Worlds (21 personas):
 * - Intent classification & mood detection
 * - Multi-turn FSM arcs with keyword/intent transitions & slot capture
 * - LRU variant deduplication (avoids repeating the same phrasing)
 * - Easter eggs & world-state reactions (approvals resolved, Kanban done, routines run)
 * - Slash commands (`/status`, `/reset`, `/help`)
 * - Multi-agent Group Room choreography (`lead`, `react`, `synthesize` + `pairDynamics`)
 */

import bundledGraphJson from './demo-dialog-graph.json';

export interface DemoDialogToolSpec {
  readonly toolName: string;
  readonly context: string;
  readonly outputJson: string;
}

export interface DemoDialogApprovalSpec {
  readonly title: string;
  readonly summary: string;
  readonly command: string;
  readonly toolName: string;
  readonly risk: string;
}

export interface DemoDialogSlotCapture {
  readonly key: string;
  readonly value: string;
}

export interface DemoDialogTransition {
  readonly onIntents?: readonly string[];
  readonly onKeywords?: readonly string[];
  readonly nextNodeId: string;
  readonly slotCapture?: DemoDialogSlotCapture;
}

export interface DemoDialogNode {
  readonly id: string;
  readonly stage: string;
  readonly variants?: readonly string[];
  readonly voiceVariants?: readonly string[];
  readonly transitions?: readonly DemoDialogTransition[];
  readonly defaultNextNodeId?: string;
  readonly toolCall?: DemoDialogToolSpec;
  readonly approval?: DemoDialogApprovalSpec;
  readonly mediaUrl?: string;
  readonly rapportDelta?: number;
  readonly memoryNote?: string;
}

export interface DemoDialogArc {
  readonly id: string;
  readonly title: string;
  readonly entryKeywords?: readonly string[];
  readonly entryIntents?: readonly string[];
  readonly entryNodeId: string;
  readonly nodes: Readonly<Record<string, DemoDialogNode>>;
}

export interface DemoDialogEasterEgg {
  readonly id: string;
  readonly keywords?: readonly string[];
  readonly replies?: readonly string[];
  readonly voice?: readonly string[];
}

export interface DemoDialogGreetings {
  readonly text?: readonly string[];
  readonly voice?: readonly string[];
}

export interface DemoDialogWorldReactions {
  readonly approvalResolved?: readonly string[];
  readonly kanbanProgressed?: readonly string[];
  readonly routineTriggered?: readonly string[];
}

export interface DemoDialogFallbackPool {
  readonly curious?: readonly string[];
  readonly reflective?: readonly string[];
  readonly action?: readonly string[];
  readonly general?: readonly string[];
  readonly voice?: readonly string[];
}

export interface DemoPersonaDialogGraph {
  readonly personaSlug: string;
  readonly displayName: string;
  readonly voiceStyle: string;
  readonly openers?: Readonly<Record<string, readonly string[]>>;
  readonly closers?: Readonly<Record<string, readonly string[]>>;
  readonly greetings?: DemoDialogGreetings;
  readonly easterEggs?: readonly DemoDialogEasterEgg[];
  readonly worldReactions?: DemoDialogWorldReactions;
  readonly arcs?: readonly DemoDialogArc[];
  readonly fallbackPool?: DemoDialogFallbackPool;
}

export interface DemoRoomPairDynamic {
  readonly from: string;
  readonly to: string;
  readonly lines?: readonly string[];
}

export interface DemoRoomChoreography {
  readonly leadBridges?: Readonly<Record<string, readonly string[]>>;
  readonly pairDynamics?: readonly DemoRoomPairDynamic[];
}

export interface DemoDialogGraph {
  readonly version: string;
  readonly intents: Readonly<Record<string, readonly string[]>>;
  readonly moodLexicon: Readonly<Record<string, readonly string[]>>;
  readonly stopPhrases: readonly string[];
  readonly personas: Readonly<Record<string, DemoPersonaDialogGraph>>;
  readonly roomChoreography: DemoRoomChoreography;
}

export interface DemoDialogWorldSnapshot {
  readonly pendingApprovalCount?: number;
  readonly pendingApprovalTitle?: string;
  readonly resolvedApprovalTitle?: string;
  readonly doneCount?: number;
  readonly latestDoneTaskTitle?: string;
  readonly lastTriggeredRoutineName?: string;
}

interface DemoDialogSessionState {
  activeArcId: string | null;
  currentNodeId: string | null;
  turnCount: number;
  rapport: number;
  lastMood: string;
  lastTopic: string;
  slots: Record<string, string>;
  usedVariants: string[];
  seenApprovalResolved: string | null;
  seenDoneTask: string | null;
  seenRoutine: string | null;
}

export interface DemoDialogReply {
  readonly text: string;
  readonly toolCall?: DemoDialogToolSpec;
  readonly approval?: DemoDialogApprovalSpec;
  readonly mediaUrl?: string;
  readonly memoryNote?: string;
  readonly activeArcId?: string | null;
  readonly nodeId?: string | null;
  readonly detectedMood: string;
  readonly detectedIntents: readonly string[];
}

export interface DemoRoomMemberInput {
  readonly profileName: string;
  readonly personaSlug: string;
  readonly displayName: string;
  readonly memberId: string;
}

export interface DemoRoomDialogTurn {
  readonly profileName: string;
  readonly personaSlug: string;
  readonly displayName: string;
  readonly memberId: string;
  readonly role: 'lead' | 'react' | 'synthesize';
  readonly text: string;
}

const MAX_LRU_VARIANTS = 24;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, ' ');
}

function containsPhrase(haystack: string, phrase: string): boolean {
  const needle = phrase.toLowerCase();
  if (needle.length <= 2) {
    return new RegExp(`(?:^|\\b)${escapeRegex(needle)}(?:\\b|$)`, 'i').test(haystack);
  }
  return haystack.includes(needle);
}

function interpolate(template: string, vars: Readonly<Record<string, string>>): string {
  let result = template;
  for (const [k, v] of Object.entries(vars)) {
    result = result.replaceAll(`{{${k}}}`, v);
  }
  return result;
}

function createInitialSessionState(): DemoDialogSessionState {
  return {
    activeArcId: null,
    currentNodeId: null,
    turnCount: 0,
    rapport: 0,
    lastMood: 'default',
    lastTopic: '',
    slots: {},
    usedVariants: [],
    seenApprovalResolved: null,
    seenDoneTask: null,
    seenRoutine: null,
  };
}

export class DemoDialogEngine {
  readonly graph: DemoDialogGraph;
  private readonly sessions = new Map<string, DemoDialogSessionState>();
  private readonly customPersonas = new Map<string, DemoPersonaDialogGraph>();
  private readonly resolvedApprovalByServer = new Map<string, string>();
  private readonly latestDoneTaskByServer = new Map<string, string>();
  private readonly lastTriggeredRoutineByServer = new Map<string, string>();

  constructor(graph: DemoDialogGraph = bundledGraphJson as unknown as DemoDialogGraph) {
    this.graph = graph;
  }

  recordApprovalResolved(serverId: string, title: string): void {
    this.resolvedApprovalByServer.set(serverId, title);
  }

  recordKanbanDone(serverId: string, title: string): void {
    this.latestDoneTaskByServer.set(serverId, title);
  }

  recordRoutineTriggered(serverId: string, name: string): void {
    this.lastTriggeredRoutineByServer.set(serverId, name);
  }

  registerCustomPersona(persona: DemoPersonaDialogGraph): void {
    this.customPersonas.set(persona.personaSlug, persona);
  }

  resetSession(serverId: string, profileName: string, conversationKey: string): void {
    this.sessions.delete(this.sessionKey(serverId, profileName, conversationKey));
  }

  resetServer(serverId: string): void {
    const prefix = `${serverId}::`;
    for (const key of this.sessions.keys()) {
      if (key.startsWith(prefix)) {
        this.sessions.delete(key);
      }
    }
    this.resolvedApprovalByServer.delete(serverId);
    this.latestDoneTaskByServer.delete(serverId);
    this.lastTriggeredRoutineByServer.delete(serverId);
  }

  planReply(input: {
    readonly serverId: string;
    readonly profileName: string;
    readonly personaSlug: string;
    readonly displayName: string;
    readonly conversationKey: string;
    readonly userText: string;
    readonly isVoiceTurn?: boolean;
    readonly worldState?: DemoDialogWorldSnapshot;
  }): DemoDialogReply {
    const {
      serverId,
      profileName,
      personaSlug,
      displayName,
      conversationKey,
      userText,
      isVoiceTurn = false,
      worldState,
    } = input;

    const key = this.sessionKey(serverId, profileName, conversationKey);
    let state = this.sessions.get(key);
    if (!state) {
      state = createInitialSessionState();
      this.sessions.set(key, state);
    }
    state.turnCount += 1;

    const trimmed = userText.trim();
    const lower = normalizeText(trimmed);
    const intents = this.classifyIntents(lower);
    const mood = this.detectMood(lower);
    const topic = this.extractTopic(trimmed);
    state.lastMood = mood;
    if (topic && topic !== 'that') {
      state.lastTopic = topic;
    }

    const persona = this.graph.personas[personaSlug] ?? this.customPersonas.get(personaSlug);
    if (!persona) {
      return {
        text: `${displayName} here — noted "${topic}". Ready for your next move.`,
        detectedMood: mood,
        detectedIntents: intents,
      };
    }

    const effectiveWorld: Required<
      Pick<DemoDialogWorldSnapshot, 'pendingApprovalCount' | 'doneCount'>
    > &
      DemoDialogWorldSnapshot = {
      pendingApprovalCount: worldState?.pendingApprovalCount ?? 0,
      pendingApprovalTitle: worldState?.pendingApprovalTitle,
      resolvedApprovalTitle:
        worldState?.resolvedApprovalTitle ?? this.resolvedApprovalByServer.get(serverId),
      doneCount: worldState?.doneCount ?? 0,
      latestDoneTaskTitle:
        worldState?.latestDoneTaskTitle ?? this.latestDoneTaskByServer.get(serverId),
      lastTriggeredRoutineName:
        worldState?.lastTriggeredRoutineName ?? this.lastTriggeredRoutineByServer.get(serverId),
    };

    const vars: Record<string, string> = {
      ...state.slots,
      topic,
      lastTopic: state.lastTopic || topic,
      userMood: mood,
      rapport: String(state.rapport),
      doneCount: String(effectiveWorld.doneCount),
      doneTaskTitle: effectiveWorld.latestDoneTaskTitle ?? 'your latest card',
      pendingApprovalTitle:
        effectiveWorld.resolvedApprovalTitle ??
        effectiveWorld.pendingApprovalTitle ??
        'the pending approval',
      lastRoutineName: effectiveWorld.lastTriggeredRoutineName ?? 'your scheduled routine',
    };

    // 1. Slash commands
    if (trimmed.startsWith('/')) {
      return this.handleSlashCommand(persona, trimmed, state, mood, intents, effectiveWorld);
    }

    // 2. Easter eggs
    for (const egg of persona.easterEggs ?? []) {
      if ((egg.keywords ?? []).some((kw) => containsPhrase(lower, kw))) {
        const pool =
          isVoiceTurn && (egg.voice?.length ?? 0) > 0 ? (egg.voice ?? []) : (egg.replies ?? []);
        const reply = interpolate(
          this.pickVariant(pool, state, `${persona.personaSlug}:egg:${egg.id}`),
          vars,
        );
        state.rapport = Math.min(5, state.rapport + 1);
        return {
          text: reply,
          activeArcId: state.activeArcId,
          nodeId: state.currentNodeId,
          detectedMood: mood,
          detectedIntents: intents,
        };
      }
    }

    // 3. World reaction prefix
    const worldPrefix = this.buildWorldReactionPrefix(persona, state, effectiveWorld, vars);

    // 4. Explicit topic switch
    if (intents.includes('switch_topic')) {
      state.activeArcId = null;
      state.currentNodeId = null;
    }

    // 5. Pure greeting
    const isPureGreeting =
      intents.includes('greeting') &&
      trimmed.length <= 48 &&
      intents.every((intent) => intent === 'greeting' || intent === 'gratitude');
    if (isPureGreeting && !state.activeArcId) {
      const pool = isVoiceTurn
        ? (persona.greetings?.voice ?? [])
        : (persona.greetings?.text ?? []);
      const greeting = interpolate(
        this.pickVariant(pool, state, `${persona.personaSlug}:greeting`),
        vars,
      );
      if (greeting) {
        return {
          text: worldPrefix ? `${worldPrefix}\n\n${greeting}` : greeting,
          detectedMood: mood,
          detectedIntents: intents,
        };
      }
    }

    // 6. Active arc continuation
    const arcs = persona.arcs ?? [];
    let activeArc: DemoDialogArc | undefined = state.activeArcId
      ? arcs.find((a) => a.id === state.activeArcId)
      : undefined;
    let nextNode: DemoDialogNode | undefined;

    if (activeArc && state.currentNodeId) {
      const currentNode = activeArc.nodes[state.currentNodeId];
      if (currentNode) {
        const matchedTr = this.matchTransition(currentNode, lower, intents);
        if (matchedTr) {
          if (matchedTr.slotCapture) {
            state.slots[matchedTr.slotCapture.key] = matchedTr.slotCapture.value;
            vars[matchedTr.slotCapture.key] = matchedTr.slotCapture.value;
          }
          nextNode = activeArc.nodes[matchedTr.nextNodeId];
        } else {
          const otherArc = this.findBestArcEntry(persona, lower, intents, activeArc.id);
          if (otherArc) {
            activeArc = otherArc;
            nextNode = otherArc.nodes[otherArc.entryNodeId];
          } else if (
            currentNode.defaultNextNodeId &&
            (intents.includes('affirmative') ||
              intents.includes('elaborate') ||
              intents.includes('negative') ||
              intents.includes('gratitude') ||
              intents.includes('why') ||
              intents.includes('challenge') ||
              trimmed.length <= 64)
          ) {
            nextNode = activeArc.nodes[currentNode.defaultNextNodeId];
          }
        }
      }
    }

    // 7. New arc entry
    if (!nextNode) {
      const matchedArc = this.findBestArcEntry(persona, lower, intents, null);
      if (matchedArc) {
        activeArc = matchedArc;
        nextNode = matchedArc.nodes[matchedArc.entryNodeId];
      }
    }

    // 8. Render FSM node
    if (activeArc && nextNode) {
      state.activeArcId = activeArc.id;
      state.currentNodeId = nextNode.id;
      if (nextNode.rapportDelta) {
        state.rapport = Math.min(5, state.rapport + nextNode.rapportDelta);
      }

      const pool =
        isVoiceTurn && (nextNode.voiceVariants?.length ?? 0) > 0
          ? (nextNode.voiceVariants ?? [])
          : (nextNode.variants ?? []);
      let body = interpolate(
        this.pickVariant(pool, state, `${persona.personaSlug}:${activeArc.id}:${nextNode.id}`),
        vars,
      );
      if (worldPrefix) {
        body = `${worldPrefix}\n\n${body}`;
      }
      if (!isVoiceTurn && nextNode.mediaUrl && !body.includes('MEDIA:') && !body.includes(nextNode.mediaUrl)) {
        body = `${body}\n\n![${activeArc.title}](${nextNode.mediaUrl})`;
      }
      if (nextNode.stage === 'wrap') {
        state.activeArcId = null;
        state.currentNodeId = null;
      }

      return {
        text: body,
        toolCall: isVoiceTurn ? undefined : nextNode.toolCall,
        approval: nextNode.approval,
        mediaUrl: nextNode.mediaUrl,
        memoryNote: nextNode.memoryNote,
        activeArcId: activeArc.id,
        nodeId: nextNode.id,
        detectedMood: mood,
        detectedIntents: intents,
      };
    }

    // 9. Mood-aware fallback
    const fallback = this.composeFallback(
      persona,
      state,
      trimmed,
      mood,
      intents,
      vars,
      isVoiceTurn,
      worldPrefix,
    );
    return {
      text: fallback,
      activeArcId: state.activeArcId,
      nodeId: state.currentNodeId,
      detectedMood: mood,
      detectedIntents: intents,
    };
  }

  planRoomReplies(input: {
    readonly serverId: string;
    readonly roomId: string;
    readonly userText: string;
    readonly responders: readonly DemoRoomMemberInput[];
    readonly worldState?: DemoDialogWorldSnapshot;
  }): DemoRoomDialogTurn[] {
    const active = input.responders.slice(0, 3);
    const lead = active[0];
    if (!lead) return [];

    const turns: DemoRoomDialogTurn[] = [];
    const leadPlan = this.planReply({
      serverId: input.serverId,
      profileName: lead.profileName,
      personaSlug: lead.personaSlug,
      displayName: lead.displayName,
      conversationKey: `${input.roomId}::${lead.profileName}`,
      userText: input.userText,
      isVoiceTurn: false,
      worldState: input.worldState,
    });
    turns.push({
      profileName: lead.profileName,
      personaSlug: lead.personaSlug,
      displayName: lead.displayName,
      memberId: lead.memberId,
      role: 'lead',
      text: leadPlan.text,
    });

    for (let i = 1; i < active.length; i += 1) {
      const member = active[i]!;
      const prev = active[i - 1]!;
      const role: 'react' | 'synthesize' = i === 1 ? 'react' : 'synthesize';
      const key = this.sessionKey(
        input.serverId,
        member.profileName,
        `${input.roomId}::${member.profileName}`,
      );
      let state = this.sessions.get(key);
      if (!state) {
        state = createInitialSessionState();
        this.sessions.set(key, state);
      }
      state.turnCount += 1;

      const pair = (this.graph.roomChoreography.pairDynamics ?? []).find(
        (p) => p.from === member.personaSlug && p.to === prev.personaSlug,
      );

      let replyText: string;
      if (pair && (pair.lines?.length ?? 0) > 0 && state.turnCount % 2 === 1) {
        replyText = this.pickVariant(
          pair.lines ?? [],
          state,
          `room:${input.roomId}:${member.personaSlug}:${prev.personaSlug}`,
        );
      } else {
        const bridgeKind =
          role === 'synthesize' ? 'synthesize' : state.turnCount % 2 === 0 ? 'pushback' : 'agree';
        const bridgePool = this.graph.roomChoreography.leadBridges?.[bridgeKind] ?? [];
        const bridge = interpolate(
          this.pickVariant(bridgePool, state, `room:bridge:${bridgeKind}`),
          { prevSpeaker: prev.displayName },
        );
        const memberPlan = this.planReply({
          serverId: input.serverId,
          profileName: member.profileName,
          personaSlug: member.personaSlug,
          displayName: member.displayName,
          conversationKey: `${input.roomId}::${member.profileName}`,
          userText: input.userText,
          isVoiceTurn: true,
          worldState: input.worldState,
        });
        replyText = bridge.trim() ? `${bridge} ${memberPlan.text}` : memberPlan.text;
      }

      turns.push({
        profileName: member.profileName,
        personaSlug: member.personaSlug,
        displayName: member.displayName,
        memberId: member.memberId,
        role,
        text: replyText,
      });
    }

    return turns;
  }

  private sessionKey(serverId: string, profileName: string, conversationKey: string): string {
    return `${serverId}::${profileName}::${conversationKey}`;
  }

  private extractTopic(rawInput: string): string {
    const cleaned = rawInput
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/[?!.]+$/u, '');
    const lower = cleaned.toLowerCase();
    let candidate = cleaned;
    for (const phrase of this.graph.stopPhrases) {
      if (lower.startsWith(phrase)) {
        const sliced = cleaned.slice(phrase.length).trim();
        if (sliced.length >= 3) candidate = sliced;
        break;
      }
    }
    return candidate.slice(0, 72).trim() || 'that';
  }

  private classifyIntents(lower: string): string[] {
    const scored: Array<[string, number]> = [];
    for (const [intent, phrases] of Object.entries(this.graph.intents)) {
      let score = 0;
      for (const phrase of phrases) {
        if (containsPhrase(lower, phrase)) {
          score += phrase.includes(' ') ? 3 : 2;
        }
      }
      if (score > 0) scored.push([intent, score]);
    }
    return scored.toSorted((a, b) => b[1] - a[1]).map(([intent]) => intent);
  }

  private detectMood(lower: string): string {
    let bestMood = 'default';
    let bestScore = 0;
    for (const [mood, keywords] of Object.entries(this.graph.moodLexicon)) {
      let score = 0;
      for (const kw of keywords) {
        if (containsPhrase(lower, kw)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestMood = mood;
      }
    }
    return bestMood;
  }

  private pickVariant(
    pool: readonly string[],
    state: DemoDialogSessionState,
    bucketKey: string,
  ): string {
    if (pool.length === 0) return '';
    if (pool.length === 1) return pool[0] ?? '';

    const unused: number[] = [];
    for (let i = 0; i < pool.length; i += 1) {
      if (!state.usedVariants.includes(`${bucketKey}#${i}`)) {
        unused.push(i);
      }
    }
    const chosenIdx =
      unused.length > 0
        ? (unused[state.turnCount % unused.length] ?? 0)
        : state.turnCount % pool.length;

    state.usedVariants.push(`${bucketKey}#${chosenIdx}`);
    while (state.usedVariants.length > MAX_LRU_VARIANTS) {
      state.usedVariants.shift();
    }
    return pool[chosenIdx] ?? '';
  }

  private buildWorldReactionPrefix(
    persona: DemoPersonaDialogGraph,
    state: DemoDialogSessionState,
    world: DemoDialogWorldSnapshot,
    vars: Readonly<Record<string, string>>,
  ): string | null {
    const reactions = persona.worldReactions;
    if (!reactions) return null;

    const resolved = world.resolvedApprovalTitle;
    if (
      resolved &&
      resolved !== state.seenApprovalResolved &&
      (reactions.approvalResolved?.length ?? 0) > 0
    ) {
      state.seenApprovalResolved = resolved;
      return interpolate(
        this.pickVariant(reactions.approvalResolved ?? [], state, `${persona.personaSlug}:wr:approval`),
        vars,
      );
    }

    const doneTask = world.latestDoneTaskTitle;
    if (
      doneTask &&
      doneTask !== state.seenDoneTask &&
      (reactions.kanbanProgressed?.length ?? 0) > 0
    ) {
      state.seenDoneTask = doneTask;
      return interpolate(
        this.pickVariant(reactions.kanbanProgressed ?? [], state, `${persona.personaSlug}:wr:kanban`),
        vars,
      );
    }

    const routine = world.lastTriggeredRoutineName;
    if (
      routine &&
      routine !== state.seenRoutine &&
      (reactions.routineTriggered?.length ?? 0) > 0
    ) {
      state.seenRoutine = routine;
      return interpolate(
        this.pickVariant(reactions.routineTriggered ?? [], state, `${persona.personaSlug}:wr:routine`),
        vars,
      );
    }

    return null;
  }

  private findBestArcEntry(
    persona: DemoPersonaDialogGraph,
    lower: string,
    intents: readonly string[],
    excludeArcId: string | null,
  ): DemoDialogArc | null {
    let bestArc: DemoDialogArc | null = null;
    let bestScore = 0;
    for (const arc of persona.arcs ?? []) {
      if (arc.id === excludeArcId) continue;
      let score = 0;
      for (const kw of arc.entryKeywords ?? []) {
        if (containsPhrase(lower, kw)) score += 3;
      }
      for (const intent of arc.entryIntents ?? []) {
        if (intents.includes(intent)) score += 2;
      }
      if (score > bestScore) {
        bestScore = score;
        bestArc = arc;
      }
    }
    return bestScore >= 2 ? bestArc : null;
  }

  private matchTransition(
    node: DemoDialogNode,
    lower: string,
    intents: readonly string[],
  ): DemoDialogTransition | null {
    let best: DemoDialogTransition | null = null;
    let bestScore = 0;
    for (const tr of node.transitions ?? []) {
      let score = 0;
      for (const kw of tr.onKeywords ?? []) {
        if (containsPhrase(lower, kw)) score += 4;
      }
      for (const intent of tr.onIntents ?? []) {
        if (intents.includes(intent)) score += 3;
      }
      if (score > bestScore) {
        bestScore = score;
        best = tr;
      }
    }
    return best;
  }

  private composeFallback(
    persona: DemoPersonaDialogGraph,
    state: DemoDialogSessionState,
    trimmed: string,
    mood: string,
    intents: readonly string[],
    vars: Readonly<Record<string, string>>,
    isVoiceTurn: boolean,
    worldPrefix: string | null,
  ): string {
    const fb = persona.fallbackPool;
    if (isVoiceTurn) {
      const line = interpolate(
        this.pickVariant(fb?.voice ?? fb?.general ?? [], state, `${persona.personaSlug}:fb:voice`),
        vars,
      );
      return worldPrefix ? `${worldPrefix} ${line}` : line;
    }

    let pool: readonly string[];
    let bucket: string;
    if (trimmed.endsWith('?') || intents.includes('why')) {
      pool = fb?.curious ?? fb?.general ?? [];
      bucket = 'curious';
    } else if (mood === 'stressed' || intents.includes('gratitude')) {
      pool = fb?.reflective ?? fb?.general ?? [];
      bucket = 'reflective';
    } else if (mood === 'decisive' || intents.includes('approve_action')) {
      pool = fb?.action ?? fb?.general ?? [];
      bucket = 'action';
    } else {
      pool = fb?.general ?? [];
      bucket = 'general';
    }

    const core = interpolate(this.pickVariant(pool, state, `${persona.personaSlug}:fb:${bucket}`), vars);

    const openers = persona.openers ?? {};
    const openerKey =
      mood !== 'default' && (openers[mood]?.length ?? 0) > 0
        ? mood
        : state.turnCount > 2 && (openers['returning']?.length ?? 0) > 0
          ? 'returning'
          : 'default';
    const openerPool = openers[openerKey] ?? openers['default'] ?? [];
    const opener =
      openerPool.length > 0 && state.turnCount % 2 === 0
        ? this.pickVariant(openerPool, state, `${persona.personaSlug}:op:${openerKey}`)
        : '';

    const closers = persona.closers ?? {};
    const closerPool =
      state.turnCount % 3 === 0 ? (closers['question'] ?? []) : (closers['nudge'] ?? []);
    const closer =
      closerPool.length > 0 && !core.endsWith('?')
        ? this.pickVariant(closerPool, state, `${persona.personaSlug}:cl`)
        : '';

    const combined = opener.trim() ? `${opener} ${core}` : core;
    return [worldPrefix, combined, closer.trim() || null]
      .filter((part): part is string => Boolean(part))
      .join('\n\n');
  }

  private handleSlashCommand(
    persona: DemoPersonaDialogGraph,
    trimmed: string,
    state: DemoDialogSessionState,
    mood: string,
    intents: readonly string[],
    worldState: Required<Pick<DemoDialogWorldSnapshot, 'pendingApprovalCount' | 'doneCount'>>,
  ): DemoDialogReply {
    const cmd = trimmed.split(/\s+/u)[0]?.toLowerCase() ?? '/';
    if (cmd === '/reset' || cmd === '/clear') {
      state.activeArcId = null;
      state.currentNodeId = null;
      state.slots = {};
      return {
        text: `${persona.displayName}: cleared our current conversation thread — fresh slate. What would you like to explore next?`,
        detectedMood: mood,
        detectedIntents: intents,
      };
    }
    if (cmd === '/status') {
      const arcLabel = state.activeArcId
        ? `active arc \`${state.activeArcId}\``
        : 'idle (ready for any topic)';
      return {
        text: `**${persona.displayName} Demo Status:** ${arcLabel} · turn \`${state.turnCount}\` · rapport \`${state.rapport}/5\` · board done \`${worldState.doneCount}\` · pending approvals \`${worldState.pendingApprovalCount}\`.`,
        activeArcId: state.activeArcId,
        nodeId: state.currentNodeId,
        detectedMood: mood,
        detectedIntents: intents,
      };
    }
    const arcTitles = (persona.arcs ?? []).map((a) => `**${a.title}**`).join(', ');
    return {
      text: `${persona.displayName} here (offline Demo Mode). Try asking about ${arcTitles}, say \`approve\` to test an approval card, or use \`/status\` / \`/reset\`.`,
      activeArcId: state.activeArcId,
      nodeId: state.currentNodeId,
      detectedMood: mood,
      detectedIntents: intents,
    };
  }
}

export const demoDialogEngine = new DemoDialogEngine();
