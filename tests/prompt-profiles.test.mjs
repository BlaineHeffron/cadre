import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  buildPromptProfileCatalog,
  buildPromptProfileFieldSchema,
  getPublicPromptProfileCatalog,
  resolvePromptProfile,
  PromptProfileError,
} from '../modules/integrations/prompt-profile-catalog.mjs';
import {
  buildPromptLaunchArgs,
  preparePromptProfileLaunch,
  cleanupPromptProfileLaunch,
} from '../modules/integrations/prompt-profile-launch.mjs';
import { buildMonitorMcpServer } from '../modules/platform/monitor-mcp.mjs';
import { catalogModels } from '../modules/sessions/models.mjs';

describe('prompt profile catalog', () => {
  it('defaults to no style and publishes command-center as a catalog entry', () => {
    const catalog = getPublicPromptProfileCatalog();
    assert.equal(catalog.defaultProfileId, 'none');
    assert.deepEqual(catalog.profiles.map((entry) => entry.id), [
      'none', 'command-center', 'fleet-supervisor', 'coordinator', 'research', 'caveman', 'asd-ste100', 'personal-agent',
    ]);
    assert.equal(catalog.profiles.find((entry) => entry.id === 'none').hasBody, false);
    assert.equal(catalog.profiles.find((entry) => entry.id === 'command-center').hasBody, true);
    assert.equal(JSON.stringify(catalog).includes('Blaine'), false);
  });

  it('appends a coordinator system prompt whose Command Queue tools exist', () => {
    const resolved = resolvePromptProfile({ promptProfile: 'coordinator' });
    const named = [...new Set(resolved.body.match(/monitor_[a-z_]+/g))];
    const tools = new Set(buildMonitorMcpServer({ requestImpl: async () => ({}) }).listTools().map((tool) => tool.name));

    assert.equal(resolved.placement, 'append');
    assert.deepEqual(buildPromptLaunchArgs({ runtime: 'pi', promptLaunch: { ...resolved, filePath: '/state/p.txt' } }), ['--append-system-prompt', '/state/p.txt']);
    assert.ok(named.includes('monitor_add_human_queue_item'));
    assert.ok(named.includes('monitor_dismiss_human_queue_item'));
    assert.deepEqual(named.filter((name) => !tools.has(name)), []);
    assert.ok(resolved.body.includes("Send findings on a collab's work to its reviewer; the reviewer forwards accepted ones to the implementer."));
    assert.ok(resolved.body.includes('Claude Code: after a Cadre deploy, reconnect the dueno MCP (`/mcp`) before using room tools; tool definitions are cached per session.'));
    assert.match(resolved.body, /Collab task files hold only scope, acceptance, and PR title; Cadre injects the workflow and AGENTS\.md the repo rules \(see Cadre's `docs\/collab-task-template\.md`\)/);
    assert.match(resolved.body, /Cadre delivers a collab's or returnResults child's result to you; never start a Monitor, polling loop, or sleep-check on rooms, repos, or sessions; end your turn and wait for the delivery/);
    assert.match(resolved.body, /Read `room_context` or `monitor_get_session_output` only when a result or failure calls for it/);
    assert.match(resolved.body, /Keep your context on management/);
    assert.match(resolved.body, /use your own subagents when they help, at your judgement\./);
    assert.ok(resolved.body.length <= 3757, 'coordinator prompt should not grow');
  });

  it('names no catalog model in any built-in profile', () => {
    const models = [...catalogModels('codex'), ...catalogModels('claude')].map((model) => model.id);
    const catalog = buildPromptProfileCatalog({ sourceConfig: {} });
    for (const { id } of catalog.profiles) {
      const { body, startupTask } = resolvePromptProfile({ promptProfile: id, catalog });
      assert.deepEqual(models.filter((model) => `${body}\n${startupTask}`.includes(model)), [], id);
    }
  });

  it('renders the command-center body only when selected', () => {
    const none = resolvePromptProfile({ promptProfile: 'none', now: new Date('2026-08-18T12:00:00') });
    assert.equal(none.body, '');
    assert.equal(none.attached || none.body, '');

    const selected = resolvePromptProfile({
      promptProfile: 'command-center',
      now: new Date('2026-08-18T16:00:00'),
    });
    assert.match(selected.body, /Command Center AI/);
    assert.match(selected.body, /August 18, 2026/);
    assert.equal(selected.placement, 'replace');
    assert.match(selected.startupTask, /health check/);
  });

  it('uses an explicit private profile body for an existing profile ID', () => {
    const catalog = buildPromptProfileCatalog({ sourceConfig: {
      promptProfiles: { profiles: { 'command-center': {
        label: 'Command Center', placement: 'replace', template: 'Private operator prompt for {{date}}.',
        startupTask: 'Check the private deployment.',
      } } },
    } });
    const resolved = resolvePromptProfile({
      promptProfile: 'command-center',
      catalog,
    });
    assert.match(resolved.body, /Private operator prompt/);
    assert.equal(resolved.startupTask, 'Check the private deployment.');
  });

  it('takes default models from an overlay profile and rejects a model the catalog does not list', () => {
    const overlay = (defaultModels) => buildPromptProfileCatalog({ sourceConfig: { promptProfiles: { profiles: { 'my-coordinator': { template: 'x', defaultModels } } } } });
    assert.deepEqual(overlay({ claude: 'claude-sonnet-5-6' }).profiles.at(-1).defaultModels, { claude: 'claude-sonnet-5-6' });
    assert.throws(() => overlay({ claude: 'claude-sonnet-9' }), /Prompt profile my-coordinator: unknown claude model "claude-sonnet-9"/);
    assert.throws(() => overlay({ anthropic: 'claude-sonnet-5-6' }), /unknown anthropic model/);
  });

  it('exposes profile IDs as MCP options without dumping bodies', () => {
    const schema = buildPromptProfileFieldSchema();
    assert.ok(schema.enum.includes('caveman'));
    assert.ok(schema.enum.includes('asd-ste100'));
    assert.doesNotMatch(JSON.stringify(schema), /Reply in caveman mode/);
    assert.doesNotMatch(JSON.stringify(schema), /Keep procedural sentences/);
    assert.doesNotMatch(JSON.stringify(schema), /subject-verb-object/);

  });

  it('publishes caveman and ASD-STE100 as append styles', () => {
    const caveman = resolvePromptProfile({ promptProfile: 'caveman' });
    assert.equal(caveman.placement, 'append');
    assert.match(caveman.body, /caveman mode/i);
    const ste = resolvePromptProfile({ promptProfile: 'asd-ste100' });
    assert.equal(ste.placement, 'append');
    assert.match(ste.body, /ASD-STE100/);
    assert.match(ste.body, /20 words/);
  });

  it('rejects unknown profiles', () => {
    assert.throws(
      () => resolvePromptProfile({ promptProfile: 'missing' }),
      (error) => error instanceof PromptProfileError && error.code === 'prompt_profile_unknown',
    );
  });
});

describe('prompt profile launch args', () => {
  it('adds append or replace flags per runtime', () => {
    assert.deepEqual(buildPromptLaunchArgs({ runtime: 'pi', promptLaunch: { body: '', placement: 'append' } }), []);
    assert.deepEqual(buildPromptLaunchArgs({
      runtime: 'pi',
      promptLaunch: { body: 'Be terse.', placement: 'append', filePath: '/tmp/style.txt' },
    }), ['--append-system-prompt', '/tmp/style.txt']);
    assert.deepEqual(buildPromptLaunchArgs({
      runtime: 'claude',
      promptLaunch: { body: 'Be terse.', placement: 'replace', filePath: '/tmp/style.txt' },
    }), ['--system-prompt-file', '/tmp/style.txt']);
    assert.deepEqual(buildPromptLaunchArgs({
      runtime: 'codex',
      promptLaunch: { body: 'Be terse.', placement: 'append', filePath: '/home/u/.codex/cadre-abcd1234.config.toml' },
    }), ['-p', 'cadre-abcd1234']);
  });

  it('writes a session file for selected profiles and cleans it up', async () => {
    const prepared = await preparePromptProfileLaunch({
      promptProfile: 'research',
      backendType: 'claude',
      sessionId: 'styletest',
    });
    assert.equal(prepared.resolved.profileId, 'research');
    assert.match(prepared.prepared.body, /research agent/i);
    assert.ok(prepared.prepared.filePath);
    await cleanupPromptProfileLaunch({ backendType: 'claude', sessionId: 'styletest' });
  });

  it('gives agy the profile as AGENTS.md in a workspace directory that cleanup removes', async () => {
    const { prepared } = await preparePromptProfileLaunch({ promptProfile: 'caveman', backendType: 'agy', sessionId: 'agystyle1' });
    assert.equal(basename(prepared.filePath), 'AGENTS.md');
    assert.equal(await readFile(prepared.filePath, 'utf8'), `${prepared.body}\n`);
    await cleanupPromptProfileLaunch({ backendType: 'agy', sessionId: 'agystyle1' });
    await assert.rejects(stat(dirname(prepared.filePath)), { code: 'ENOENT' });
  });
});
