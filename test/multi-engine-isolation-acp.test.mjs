import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import {
  listNeutralSharedSkillsSync,
  resolveDshCustomSkillDirs,
} from '../src/shared-skills.mjs';
import { buildDshCordisPatchEntries } from '../src/engines/dsh-runtime.mjs';
test('Shared ~/.agents/skills unifies across engines with strict zero cross-engine builtin leakage', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cweb-shared-skills-iso-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const workspace = path.join(root, 'ws');
  const geminiHome = path.join(home, '.gemini');
  const dshHome = path.join(home, '.dsh');
  const codexHome = path.join(home, '.codex');
  const sharedSkills = path.join(home, '.agents', 'skills');
  const wsSharedSkills = path.join(workspace, '.agents', 'skills');

  const mkSkill = (base, name, desc) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n`, 'utf8');
  };

  // Neutral shared skills
  mkSkill(sharedSkills, 'global-shared-skill', 'Global neutral shared skill');
  mkSkill(wsSharedSkills, 'ws-shared-skill', 'Workspace neutral shared skill');
  // Engine-private / builtin skills that MUST NEVER leak across engines
  mkSkill(path.join(geminiHome, 'antigravity-cli', 'builtin', 'skills'), 'agy-only-builtin', 'AGY private builtin');
  mkSkill(path.join(codexHome, 'skills'), 'codex-only-private', 'Codex private skill');
  mkSkill(path.join(dshHome, 'skills'), 'dsh-only-native', 'DSH private skill');

  // Verify DSH Cordis patch mounts ONLY neutral .agents/skills (ZERO AGY/Codex leakage)
  const dshDirs = resolveDshCustomSkillDirs({ env: { HOME: home }, workspace });
  assert.deepEqual(dshDirs, [wsSharedSkills, sharedSkills]);
  const { customSkillDirs } = buildDshCordisPatchEntries({
    sessionsDir: path.join(dshHome, 'sessions'),
    dshProvider: 'deepseek-official',
    rawModel: 'deepseek-chat',
    permissionMode: 'workspace-write',
    resolvedCwd: workspace,
    dshHome,
    env: { HOME: home },
  });
  assert.deepEqual(customSkillDirs, [wsSharedSkills, sharedSkills]);
  assert.ok(!customSkillDirs.some((d) => d.includes('.gemini') || d.includes('.codex')));

  // Verify getPlatformCapabilities respects strict per-engine isolation
  const bridge = new ExternalAgentBridge({
    getStateDir: () => path.join(root, 'state'),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CWEB_GEMINI_HOME: geminiHome,
      CWEB_DSH_HOME: dshHome,
    },
  });
  const caps = await bridge.getPlatformCapabilities({ workspace });
  const agyNames = new Set(caps.agy.skills.map((s) => s.name));
  const dshNames = new Set(caps.dsh.skills.map((s) => s.name));

  // All 3 external engines see both neutral shared skills
  for (const set of [agyNames, dshNames]) {
    assert.ok(set.has('global-shared-skill'));
    assert.ok(set.has('ws-shared-skill'));
  }
  // Strict zero cross-engine private/builtin leakage
  assert.ok(agyNames.has('agy-only-builtin'));
  assert.ok(!dshNames.has('agy-only-builtin'), 'DSH must never inherit AGY builtin skills');
  assert.ok(dshNames.has('dsh-only-native'));
  assert.ok(!dshNames.has('codex-only-private'), 'DSH must never read Codex private skills dir');

  // Verify zero-Codex neutral skills/list response
  const neutral = listNeutralSharedSkillsSync({ env: { HOME: home }, workspace });
  assert.deepEqual(
    neutral.data[0].skills.map((s) => s.name).sort(),
    ['global-shared-skill', 'ws-shared-skill'],
  );
});
