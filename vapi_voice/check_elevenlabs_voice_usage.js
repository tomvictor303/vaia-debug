const path = require('node:path');

const { fetchVapiAssistants } = require('../utils/vapi_util');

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
  const assistants = await fetchVapiAssistants(process.env.VAPI_API_KEY?.trim());
  printVoiceUsage(assistants.length, collectVoiceUsage(assistants), replacementsById);
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exitCode = 1;
  });
}
