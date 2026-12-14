const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { fetchAssistants } = require('./check_elevenlabs_voice_usage');
const baseReplacements = require('./elevenlabs_voice_replacements.json');

// Use retiring voice IDs from elevenlabs_voice_replacements.json as keys.
// Set a replacement ElevenLabs voice ID, or use null to skip that voice.
const overrides = {
  // bIHbv24MWmeRgasZH58o: 'your-preferred-voice-id',
  // TX3LPaxmHKxFdv7VOQHJ: null,
};
// =======================================================================
// =======================================================================

const ASSISTANTS_URL = 'https://api.vapi.ai/assistant';
// Pause between assistant PATCH attempts to reduce HTTP 429 responses.
const PATCH_DELAY_MS = 1000;

function buildReplacementMap() {
  const replacements = new Map(
    baseReplacements.map(({ retiringVoiceId, replacementVoiceId }) => [retiringVoiceId, replacementVoiceId])
  );
  const retiringIds = new Set(replacements.keys());

  for (const [retiringId, replacementId] of Object.entries(overrides)) {
    if (!retiringIds.has(retiringId)) {
      throw new Error(`Unknown retiring voice ID in overrides configuration: ${retiringId}`);
    }
    if (replacementId === null) {
      replacements.delete(retiringId);
    } else {
      if (typeof replacementId !== 'string' || !replacementId.trim()) {
        throw new Error(`Override for ${retiringId} must be a voice ID or null`);
      }
      replacements.set(retiringId, replacementId.trim());
    }
  }

  for (const [retiringId, replacementId] of replacements) {
    if (retiringIds.has(replacementId)) {
      throw new Error(`Replacement for ${retiringId} is also a retiring voice ID: ${replacementId}`);
    }
  }

  return replacements;
}

function planVoiceChanges(voice, replacements) {
  const changes = [];

  function replaceVoiceId(currentVoice, index) {
    if (currentVoice?.provider !== '11labs') return currentVoice;
    const from = currentVoice.voiceId;
    const to = replacements.get(from);
    if (!to) return currentVoice;

    changes.push({ index, from, to });
    return { ...currentVoice, voiceId: to };
  }

  const primary = replaceVoiceId(voice, 0);
  const fallbacks = voice?.fallbackPlan?.voices;
  if (!Array.isArray(fallbacks)) return { voice: primary, changes };

  return {
    voice: {
      ...primary,
      fallbackPlan: {
        ...voice.fallbackPlan,
        voices: fallbacks.map((fallback, index) => replaceVoiceId(fallback, index + 1)),
      },
    },
    changes,
  };
}

async function getAssistantMeta(apiKey, id) {
  const response = await fetch(`${ASSISTANTS_URL}/${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Vapi GET failed (HTTP ${response.status})`);

  const assistant = await response.json();
  if (assistant?.id !== id) throw new Error('Vapi returned a different assistant ID than requested');
  return assistant;
}

async function updateAssistantVoice(apiKey, id, voice) {
  const response = await fetch(`${ASSISTANTS_URL}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ voice }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Vapi PATCH failed (HTTP ${response.status})`);

  const assistant = await response.json();
  if (assistant?.id !== id) throw new Error('Vapi returned a different assistant ID than requested');
  return assistant;
}

async function confirmUpdates(count) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`Apply these voice ID changes to ${count} assistant(s)? Type y/n: `);
    return answer.trim().toLowerCase() === 'y';
  } finally {
    rl.close();
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const apiKey = process.env.VAPI_API_KEY?.trim();
  const replacements = buildReplacementMap();
  const assistants = await fetchAssistants(apiKey);
  const pending = [];

  console.log(`Scanned ${assistants.length} saved Vapi assistant(s).`);
  for (const { id, name, voice } of assistants) {
    const { changes } = planVoiceChanges(voice, replacements);
    if (changes.length === 0) continue;
    pending.push({ id, name, changes });
    console.log(`\n${name || '(unnamed)'} (${id})`);
    for (const { index, from, to } of changes) {
      const slot = index === 0 ? 'primary' : `fallback ${index}`;
      console.log(`  ${slot}: ${from} -> ${to}`);
    }
  }

  if (pending.length === 0) {
    console.log('No matching ElevenLabs voice IDs to replace.');
    return;
  }
  console.log(`\nAssistants to update: ${pending.length}`);
  if (!await confirmUpdates(pending.length)) {
    console.log('Cancelled. No assistants were updated.');
    return;
  }

  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let isFirstPatchAttempt = true;
  for (const assistant of pending) {
    const { id, name, changes } = assistant;
    const label = `${name || '(unnamed)'} (${id})`;
    try {
      const current = await getAssistantMeta(apiKey, id);
      const plan = planVoiceChanges(current.voice, replacements);
      if (JSON.stringify(plan.changes) !== JSON.stringify(changes)) {
        console.log(`Skipped ${label}: voice IDs changed after preview.`);
        skipped += 1;
        continue;
      }

      if (!isFirstPatchAttempt) await delay(PATCH_DELAY_MS);
      isFirstPatchAttempt = false;
      const saved = await updateAssistantVoice(apiKey, id, plan.voice);
      const confirmed = changes.every(({ index, to }) => {
        const voice = index === 0 ? saved.voice : saved.voice?.fallbackPlan?.voices?.[index - 1];
        return voice?.provider === '11labs' && voice.voiceId === to;
      });
      if (!confirmed) throw new Error('Vapi response did not confirm the requested voice IDs');

      console.log(`Updated ${label}.`);
      updated += 1;
    } catch (error) {
      console.error(`Failed to update ${label}: ${error.message}`);
      failed += 1;
    }
  }

  console.log(`\nUpdated: ${updated} | Skipped: ${skipped} | Failed: ${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
