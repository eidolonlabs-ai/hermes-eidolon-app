import { describe, expect, it } from 'vitest';

import { DEMO_SERVER_PRESETS } from '../src/lib/demo/demo-catalog';
import { DemoDialogEngine } from '../src/lib/demo/demo-dialog-engine';

describe('DemoDialogEngine (ported FSM across all 5 Demo Worlds)', () => {
  it('covers every agent persona across all 5 Demo Worlds in demo-dialog-graph.json', () => {
    const engine = new DemoDialogEngine();
    const allSlugs = DEMO_SERVER_PRESETS.flatMap((w) => w.companions.map((c) => c.personaSlug));
    const uniqueSlugs = Array.from(new Set(allSlugs));
    expect(uniqueSlugs.length).toBe(21);

    for (const slug of uniqueSlugs) {
      const persona = engine.graph.personas[slug];
      expect(persona, `Missing dialog graph persona for ${slug}`).toBeDefined();
      expect(persona!.arcs?.length ?? 0).toBeGreaterThanOrEqual(1);
    }
  });

  it('advances multi-turn FSM arcs, captures slots, and resets on wrap or /reset', () => {
    const engine = new DemoDialogEngine();

    // Enter Atlas's ZFS / snapshot arc
    const turn1 = engine.planReply({
      serverId: 'demo',
      profileName: 'atlas',
      personaSlug: 'atlas',
      displayName: 'Atlas',
      conversationKey: 'main',
      userText: 'Can you check the zfs pool snapshot status?',
    });
    expect(turn1.activeArcId).toBeTruthy();
    expect(turn1.nodeId).toBeTruthy();

    // Follow-up affirmative advances the arc
    const turn2 = engine.planReply({
      serverId: 'demo',
      profileName: 'atlas',
      personaSlug: 'atlas',
      displayName: 'Atlas',
      conversationKey: 'main',
      userText: 'yes go ahead',
    });
    expect(turn2.nodeId).not.toBe(turn1.nodeId);

    // /status reports active turn count and rapport
    const status = engine.planReply({
      serverId: 'demo',
      profileName: 'atlas',
      personaSlug: 'atlas',
      displayName: 'Atlas',
      conversationKey: 'main',
      userText: '/status',
    });
    expect(status.text).toContain('Atlas Demo Status');

    // /reset clears arc state
    const reset = engine.planReply({
      serverId: 'demo',
      profileName: 'atlas',
      personaSlug: 'atlas',
      displayName: 'Atlas',
      conversationKey: 'main',
      userText: '/reset',
    });
    expect(reset.text.toLowerCase()).toContain('fresh slate');
  });

  it('reacts once to world-state events (approval resolved, Kanban done, routine triggered)', () => {
    const engine = new DemoDialogEngine();
    engine.recordApprovalResolved('demo', 'ZFS snapshot prune');

    const first = engine.planReply({
      serverId: 'demo',
      profileName: 'default',
      personaSlug: 'hermes',
      displayName: 'Hermes',
      conversationKey: 'main',
      userText: 'hello',
    });
    expect(first.text).toContain('ZFS snapshot prune');

    // Should not repeat the same world reaction on the next turn
    const second = engine.planReply({
      serverId: 'demo',
      profileName: 'default',
      personaSlug: 'hermes',
      displayName: 'Hermes',
      conversationKey: 'main',
      userText: 'hello',
    });
    expect(second.text).not.toContain('ZFS snapshot prune');
  });

  it('choreographs multi-agent Group Room replies (lead, react, synthesize) for Arx Software Factory', () => {
    const engine = new DemoDialogEngine();
    const turns = engine.planRoomReplies({
      serverId: 'demo-arx',
      roomId: 'room-standup',
      userText: 'What is blocking the release pipeline?',
      responders: [
        { profileName: 'default', personaSlug: 'arx', displayName: 'Arx', memberId: 'arx' },
        {
          profileName: 'factory-architect',
          personaSlug: 'factory-architect',
          displayName: 'Architect',
          memberId: 'factory-architect',
        },
        {
          profileName: 'factory-qa',
          personaSlug: 'factory-qa',
          displayName: 'QA',
          memberId: 'factory-qa',
        },
      ],
    });
    expect(turns).toHaveLength(3);
    expect(turns.map((t) => t.role)).toEqual(['lead', 'react', 'synthesize']);
    for (const t of turns) {
      expect(t.text.trim().length).toBeGreaterThan(10);
    }
  });
});
