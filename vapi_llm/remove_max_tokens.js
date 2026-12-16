const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { fetchVapiAssistants } = require('../utils/vapi_util');

const ASSISTANTS_URL = 'https://api.vapi.ai/assistant';
const TARGET_MODELS = ['gpt-6-luna'];
const PATCH_DELAY_MS = 6500;

function needsMaxTokensRemoved(model) {
  return model?.provider === 'openai' &&
    TARGET_MODELS.includes(model.model) &&
    model.maxTokens != null;
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const apiKey = process.env.VAPI_API_KEY?.trim();
  const assistants = await fetchVapiAssistants(apiKey);
  const pending = assistants.filter(assistant => needsMaxTokensRemoved(assistant.model));
  console.log(`Assistants with maxTokens to remove: ${pending.length}`);

  const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` };
  let updated = 0;
  let failed = 0;

  for (const { id, name } of pending) {
    const label = `${name || '(unnamed)'} (${id})`;
    const url = `${ASSISTANTS_URL}/${encodeURIComponent(id)}`;

    try {
      const currentResponse = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      if (!currentResponse.ok) throw new Error(`GET failed (HTTP ${currentResponse.status})`);
      const current = await currentResponse.json();
      if (current.id !== id) throw new Error('Vapi returned a different assistant ID');
      if (!needsMaxTokensRemoved(current.model)) {
        console.log(`Skipped ${label} | model no longer matches`);
        continue;
      }

      // Preserve the current model settings and remove the maxTokens field.
      const model = { ...current.model };
      delete model.maxTokens;

      await delay(PATCH_DELAY_MS);
      const patchResponse = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(30000),
      });
      if (!patchResponse.ok) throw new Error(`PATCH failed (HTTP ${patchResponse.status})`);

      const saved = await patchResponse.json();
      if (saved.id !== id || saved.model?.provider !== model.provider ||
          saved.model?.model !== model.model || saved.model.maxTokens != null) {
        throw new Error('Vapi response did not confirm removal of maxTokens');
      }

      console.log(`Removed maxTokens (${current.model.maxTokens}) from ${label}`);
      updated += 1;
    } catch (error) {
      console.error(`Failed ${label} | ${error.message}`);
      failed += 1;
    }
  }

  console.log(`Updated: ${updated} | Failed: ${failed} | Skipped: ${assistants.length - updated - failed}`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
