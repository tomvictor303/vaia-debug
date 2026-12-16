const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { fetchVapiAssistants } = require('../utils/vapi_util');
const { RETIRING_OPENAI_MODELS } = require('./check_llm_usage');

const ASSISTANTS_URL = 'https://api.vapi.ai/assistant';
const TARGET_MODEL = {
  provider: 'openai',
  model: 'gpt-6-luna',
  reasoningEffort: 'low',
  maxTokens: 10000,
};
const PATCH_DELAY_MS = 1000;
const OMITTED_MODEL_FIELDS = [
  'serviceTier', 'temperature', 'topP', 'top_p', 'topLogprobs', 'top_logprobs',
  'logprobs', 'promptCacheRetention', 'prompt_cache_retention',
];

function needsMigration(model) {
  return model?.provider === 'openai' && RETIRING_OPENAI_MODELS.has(model.model);
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const apiKey = process.env.VAPI_API_KEY?.trim();
  const assistants = await fetchVapiAssistants(apiKey);
  const pending = assistants.filter(assistant => needsMigration(assistant.model));

  console.log(`Assistants to migrate: ${pending.length} of ${assistants.length}`);
  for (const assistant of pending) {
    console.log(`- ${assistant.name || '(unnamed)'} (${assistant.id}) | ${assistant.model.model} -> ${TARGET_MODEL.model}`);
  }
  if (pending.length === 0) return;

  const prompt = readline.createInterface({ input: stdin, output: stdout });
  let answer;
  try {
    answer = await prompt.question('Apply these model changes? Type y/n: ');
  } finally {
    prompt.close();
  }
  if (answer.trim().toLowerCase() !== 'y') {
    console.log('Migration cancelled.');
    return;
  }

  const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` };
  const backupDir = path.join(__dirname, '..', 'backup');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.mkdir(backupDir, { recursive: true });

  let updated = 0;
  let failed = 0;
  let skipped = assistants.length - pending.length;
  for (const { id, name, model: listedModel } of pending) {
    const label = `${name || '(unnamed)'} (${id}) | ${listedModel.model} -> ${TARGET_MODEL.model}`;
    const assistantUrl = `${ASSISTANTS_URL}/${encodeURIComponent(id)}`;

    try {
      const currentResponse = await fetch(assistantUrl, { headers, signal: AbortSignal.timeout(30000) });
      if (!currentResponse.ok) throw new Error(`GET failed (HTTP ${currentResponse.status})`);
      const current = await currentResponse.json();
      if (current.id !== id) throw new Error('Vapi returned a different assistant ID');
      if (!needsMigration(current.model)) {
        console.log(`Skipped ${label} | primary model changed after preview`);
        skipped += 1;
        continue;
      }

      // Compose the new model object.
      const model = { ...current.model, ...TARGET_MODEL };
      for (const field of OMITTED_MODEL_FIELDS) delete model[field];

      const backupFile = path.join(backupDir, `vapi_llm_${timestamp}_${encodeURIComponent(id)}.json`);
      const backup = { assistantId: id, assistantName: current.name, model: current.model };
      await fs.writeFile(backupFile, JSON.stringify(backup, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

      await delay(PATCH_DELAY_MS);
      const patchResponse = await fetch(assistantUrl, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(30000),
      });
      if (!patchResponse.ok) throw new Error(`PATCH failed (HTTP ${patchResponse.status})`);

      const saved = await patchResponse.json();
      const matchesTarget = Object.keys(TARGET_MODEL).every(key => saved.model?.[key] === TARGET_MODEL[key]);
      if (saved.id !== id || !matchesTarget || saved.model?.serviceTier != null) {
        throw new Error('Vapi response did not confirm the requested model settings');
      }
      console.log(`Updated ${label}`);
      updated += 1;
    } catch (error) {
      console.error(`Failed ${label} | ${error.message}`);
      failed += 1;
    }
  }

  console.log(`\nUpdated: ${updated} | Failed: ${failed} | Skipped: ${skipped}`);
  console.log(`Original model backups: ${backupDir}`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
