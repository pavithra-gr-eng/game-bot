import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { TRAINING_STATUS_LABELS } from '@gaa/shared';
import { analyzePlayer } from '../capabilities/player-behaviour';
import { prettyKey } from '../capabilities/perception';
import { brainDeps, callTool } from '../tools/context';
import { objectKnowledgeTool } from '../tools/knowledge-tools';
import { learnedStrategiesTool, policyInsightsTool, trainingStatusTool } from '../tools/rl-tools';

const inputSchema = z.object({ gameId: z.string() });

const sectionSchema = z.object({ title: z.string(), items: z.array(z.string()) });
const levelSchema = z.object({
  levelId: z.string(), name: z.string(), index: z.number(), objective: z.string(), trainingStatus: z.string(), sections: z.array(sectionSchema),
});
export const fullGameHintsSchema = z.object({
  gameId: z.string(), gameName: z.string(), isMock: z.boolean(), howToStart: z.string(),
  controls: z.array(z.object({ label: z.string(), keys: z.array(z.string()), meaning: z.string() })),
  levels: z.array(levelSchema), general: z.array(z.string()), generatedAt: z.string(),
});

const gathered = inputSchema.extend({
  statuses: z.array(z.object({ levelId: z.string(), status: z.string(), reason: z.string() })),
  entities: z.array(z.object({ levelId: z.string(), entityType: z.string(), kind: z.string(), seenCount: z.number(), encounterCount: z.number(), defeatedCount: z.number(), deathsCaused: z.number() })),
});

const gatherStep = createStep({
  id: 'gather-learning-data',
  description: 'RL Training Agent and Knowledge Agent gather per-level status and object knowledge.',
  inputSchema,
  outputSchema: gathered,
  execute: async ({ inputData, requestContext }) => {
    const status = await callTool<any>(trainingStatusTool, { gameId: inputData.gameId }, requestContext);
    const objects = await callTool<any>(objectKnowledgeTool, { gameId: inputData.gameId }, requestContext);
    return {
      ...inputData,
      statuses: status.levels.map((l: any) => ({ levelId: l.levelId, status: l.status, reason: l.reason })),
      entities: objects.entities,
    };
  },
});

const assembleStep = createStep({
  id: 'assemble-guide',
  description: 'Assemble a per-level guide organised by objective, obstacles, enemies, events and learned strategies.',
  inputSchema: gathered,
  outputSchema: fullGameHintsSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    const manifest = d.game.getManifest(i.gameId);
    const knowledge = d.memory.listKnowledge(i.gameId);
    const objectText = (type: string) => knowledge.find((k) => k.key === `object:${type}`);
    const nameOf = (type: string) => manifest.objects.find((o) => o.type === type)?.name ?? type;

    const levels = [];
    for (const l of [...manifest.levels].sort((a, b) => a.index - b.index)) {
      const ents = i.entities.filter((e) => e.levelId === l.id);
      const st = i.statuses.find((s) => s.levelId === l.id);
      const sections: Array<{ title: string; items: string[] }> = [];
      sections.push({ title: 'Objective', items: [l.objective, ...(l.description ? [l.description] : []), ...(l.features?.length ? [`Level features: ${l.features.join(', ')}.`] : [])] });

      const obstacleItems: string[] = [];
      for (const e of ents.filter((x) => ['gap', 'hazard', 'block', 'obstacle'].includes(x.kind))) {
        const k = objectText(e.entityType);
        obstacleItems.push(`${nameOf(e.entityType)}${e.deathsCaused ? ` — caused ${e.deathsCaused} death(s) so far` : ''}${k ? `. ${k.content}` : ''}`);
      }
      if (!ents.some((x) => x.kind === 'gap') && (l.features ?? []).some((f) => /gap|pit/i.test(f))) {
        const pit = manifest.objects.find((o) => o.kind === 'gap');
        if (pit?.howToHandle) obstacleItems.push(`Pits: ${pit.howToHandle}`);
      }
      sections.push({ title: 'Obstacles', items: obstacleItems.length ? obstacleItems : ['No obstacle information recorded yet.'] });

      const enemies = ents.filter((x) => x.kind === 'enemy');
      sections.push({
        title: 'Enemies',
        items: enemies.length
          ? enemies.map((e) => `${nameOf(e.entityType)}: met ${e.encounterCount}×, defeated ${e.defeatedCount}×, caused ${e.deathsCaused} death(s). ${objectText(e.entityType)?.content ?? ''}`.trim())
          : (l.features ?? []).some((f) => /enem|walker/i.test(f))
            ? manifest.objects.filter((o) => o.kind === 'enemy').map((o) => `${o.name}: ${o.howToHandle ?? o.description}`)
            : ['No enemy encounters recorded yet for this level.'],
      });

      const events: string[] = [];
      for (const e of ents.filter((x) => ['checkpoint', 'powerup'].includes(x.kind))) events.push(`${nameOf(e.entityType)} in this level. ${objectText(e.entityType)?.content ?? ''}`.trim());
      const deaths = d.memory.deathCauses(i.gameId, l.id);
      if (deaths.length) events.push(`Most common cause of death here: ${nameOf(deaths[0].cause)} (${deaths[0].count}).`);
      sections.push({ title: 'Important events', items: events.length ? events : ['No events recorded yet.'] });

      const insights = await callTool<any>(policyInsightsTool, { gameId: i.gameId, levelId: l.id }, requestContext);
      const strategies = await callTool<any>(learnedStrategiesTool, { gameId: i.gameId, levelId: l.id }, requestContext);
      const stratItems = [
        ...insights.insights.map((x: any) => `${x.situation}: ${x.label} (${x.keys.join(' + ')}) — learned by RL from ${x.visits} visits.`),
        ...strategies.strategies.filter((s: any) => s.outcome === 'failure').slice(0, 2).map((s: any) => `Avoid: ${s.description}`),
      ];
      sections.push({ title: 'Learned strategies', items: stratItems.length ? stratItems : ['No learned strategies yet — train the AI or play this level.'] });

      const status = (st?.status ?? 'not_trained') as keyof typeof TRAINING_STATUS_LABELS;
      levels.push({ levelId: l.id, name: l.name, index: l.index, objective: l.objective, trainingStatus: status, sections });
    }

    const profile = analyzePlayer(d.memory, i.gameId);
    const general: string[] = [];
    if (profile.sessions) general.push(`You have played ${profile.sessions} session(s) with ${profile.totalDeaths} death(s).`);
    if (profile.deathCauses[0]) general.push(`Your most frequent cause of death: ${nameOf(profile.deathCauses[0].cause)} on ${profile.deathCauses[0].levelId}.`);
    if (manifest.isMock) general.push('This is the development mock game; guidance reflects the mock adapter only.');

    return {
      gameId: i.gameId,
      gameName: manifest.name,
      isMock: manifest.isMock,
      howToStart: manifest.howToStart,
      controls: manifest.controls.map((c) => ({
        label: c.label,
        keys: c.bindings.map((b) => (b.device === 'keyboard' ? prettyKey(b.key ?? '') : `Mouse ${b.button ?? ''}`.trim())),
        meaning: c.meaning,
      })),
      levels,
      general,
      generatedAt: new Date().toISOString(),
    };
  },
});

export const fullGameHintsWorkflow = createWorkflow({
  id: 'full-game-hints',
  description: 'Build a complete per-level game guide from game knowledge, gameplay memory and RL policies.',
  inputSchema,
  outputSchema: fullGameHintsSchema,
})
  .then(gatherStep)
  .then(assembleStep)
  .commit();

