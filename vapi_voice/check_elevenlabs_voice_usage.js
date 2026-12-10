const path = require('node:path');

const ASSISTANTS_URL = 'https://api.vapi.ai/assistant';
const PAGE_LIMIT = 1000;

async function fetchAssistants(apiKey, start = -Infinity, end = Infinity) {
  if (!apiKey) throw new Error('VAPI_API_KEY environment variable is required');

  const url = new URL(ASSISTANTS_URL);
  url.searchParams.set('limit', String(PAGE_LIMIT));
  if (Number.isFinite(start)) url.searchParams.set('createdAtGe', new Date(start).toISOString());
  if (Number.isFinite(end)) url.searchParams.set('createdAtLt', new Date(end).toISOString());

  const response = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Vapi assistant lookup failed (HTTP ${response.status})`);

  const assistants = await response.json();
  if (!Array.isArray(assistants)) throw new Error('Unexpected Vapi response: expected an array of assistants');
  if (assistants.length < PAGE_LIMIT) return assistants;

  // Split a capped response into disjoint time ranges independently of API sort order.
  const timestamps = assistants.map(assistant => Date.parse(assistant?.createdAt));
  const oldest = Math.min(...timestamps);
  const newest = Math.max(...timestamps);
  if (!Number.isFinite(oldest) || oldest < start || newest >= end) {
    throw new Error('Cannot split a capped assistant response with missing or out-of-range creation times');
  }
  const split = Math.max(start + 1, oldest + Math.ceil((newest - oldest) / 2));
  if (split >= end) throw new Error('Vapi assistant list limit reached within a single millisecond');

  const earlier = await fetchAssistants(apiKey, start, split);
  const later = await fetchAssistants(apiKey, split, end);
  return earlier.concat(later);
}

function collectVoiceUsage(assistants) {
  const groups = new Map();

  for (const assistant of assistants) {
    const primary = assistant?.voice;
    const fallbacks = primary?.fallbackPlan?.voices;
    const voices = [primary, ...(Array.isArray(fallbacks) ? fallbacks : [])];

    for (const [index, voice] of voices.entries()) {
      if (voice?.provider !== '11labs') continue;

      const model = voice.model || '(model not set)';
      const voiceId = voice.voiceId || '(voice ID not set)';
      const key = JSON.stringify([model, voiceId]);
      if (!groups.has(key)) groups.set(key, { model, voiceId, assistants: new Map() });

      const group = groups.get(key);
      if (!group.assistants.has(assistant.id)) {
        group.assistants.set(assistant.id, { id: assistant.id, name: assistant.name, slots: [] });
      }
      group.assistants.get(assistant.id).slots.push(index === 0 ? 'primary' : `fallback ${index}`);
    }
  }

  return [...groups.values()].sort((first, second) =>
    first.model.localeCompare(second.model) || first.voiceId.localeCompare(second.voiceId)
  );
}

function printVoiceUsage(assistantCount, groups, replacementsById) {
  const elevenLabsAssistants = new Set();
  const affectedAssistants = new Set();
  const affectedByVoiceId = new Map();

  console.log(`Scanned ${assistantCount} saved Vapi assistant(s).`);

  for (const { model, voiceId, assistants } of groups) {
    const replacement = replacementsById.get(voiceId);
    console.log(`\n${model} | ${voiceId} | ${assistants.size} assistant(s)`);
    if (replacement) {
      const assistantIds = affectedByVoiceId.get(voiceId) ?? new Set();
      for (const id of assistants.keys()) {
        assistantIds.add(id);
        affectedAssistants.add(id);
      }
      affectedByVoiceId.set(voiceId, assistantIds);
      console.log(
        `  Retiring voice: ${replacement.retiringVoice}. Replacement: ${replacement.replacementVoice} (${replacement.replacementVoiceId}).`
      );
    }

    const entries = [...assistants.values()].sort((first, second) =>
      (first.name || first.id).localeCompare(second.name || second.id)
    );
    for (const { id, name, slots } of entries) {
      elevenLabsAssistants.add(id);
      console.log(`  - ${name || '(unnamed)'} (${id}) [${slots.join(', ')}]`);
    }
  }

  console.log(`\nAssistants configured with ElevenLabs: ${elevenLabsAssistants.size}`);
  console.log(`Distinct ElevenLabs model/voice ID combinations: ${groups.length}`);
  console.log(`Assistants with a listed retiring voice ID: ${affectedAssistants.size}`);

  console.log('\nRetiring ElevenLabs voices found:');
  if (affectedByVoiceId.size === 0) {
    console.log('  None');
    return;
  }

  for (const [voiceId, replacement] of replacementsById) {
    const assistantIds = affectedByVoiceId.get(voiceId);
    if (!assistantIds) continue;
    console.log(
      `  - ${replacement.retiringVoice} (${voiceId}) -> ${replacement.replacementVoice} (${replacement.replacementVoiceId}) | ${assistantIds.size} assistant(s)`
    );
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const replacements = require('./elevenlabs_voice_replacements.json');
  const replacementsById = new Map(replacements.map(pair => [pair.retiringVoiceId, pair]));
  const assistants = await fetchAssistants(process.env.VAPI_API_KEY?.trim());
  printVoiceUsage(assistants.length, collectVoiceUsage(assistants), replacementsById);
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { fetchAssistants };
