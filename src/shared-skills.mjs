// Neutral cross-engine Agent Skills & operational-boundary helpers.
// Enforces strict engine isolation: engines share ONLY neutral ~/.agents/skills
// (and workspace .agents/skills) via each runtime's official discovery path,
// while keeping each vendor's private and builtin skills strictly isolated.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SHARED_AGENTS_DIRNAME = '.agents';
export const SHARED_SKILLS_SUBDIR = 'skills';
export const SHARED_RULES_FILENAME = 'AGENTS.md';

export function resolveUserHome(env = process.env) {
  const raw = String(env?.HOME || process.env.HOME || os.homedir() || '/root').trim();
  return path.resolve(raw || '/root');
}

export function resolveSharedAgentsRoot(env = process.env) {
  const explicit = String(env?.CWEB_SHARED_AGENTS_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveUserHome(env), SHARED_AGENTS_DIRNAME);
}

export function resolveGlobalSharedSkillsDir(env = process.env) {
  const explicit = String(env?.CWEB_SHARED_SKILLS_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveSharedAgentsRoot(env), SHARED_SKILLS_SUBDIR);
}

export function resolveWorkspaceSharedSkillsDir(workspace) {
  const ws = typeof workspace === 'string' && workspace.trim() ? path.resolve(workspace.trim()) : '';
  return ws ? path.join(ws, SHARED_AGENTS_DIRNAME, SHARED_SKILLS_SUBDIR) : '';
}

export function resolveSharedOperationalRulesFile(env = process.env) {
  const explicit = String(env?.CWEB_SHARED_RULES_FILE || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveSharedAgentsRoot(env), SHARED_RULES_FILENAME);
}

export function ensureSharedSkillsDirSync(env = process.env) {
  const dir = resolveGlobalSharedSkillsDir(env);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  } catch {
    // Non-fatal on read-only or restricted homes.
  }
  return dir;
}

export function isDirOrDirSymlinkSync(parentDir, dirent) {
  if (!dirent) return false;
  if (dirent.isDirectory()) return true;
  if (!dirent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(parentDir, dirent.name)).isDirectory();
  } catch {
    return false;
  }
}

export function readSkillDescriptionSync(skillFile) {
  try {
    const raw = fs.readFileSync(skillFile, 'utf8');
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      const fmLines = fmMatch[1].split(/\r?\n/);
      for (let i = 0; i < fmLines.length; i += 1) {
        const match = fmLines[i].match(/^description\s*:\s*(.*)$/i);
        if (!match) continue;
        const inline = match[1].trim();
        if (inline && !/^[>|][+-]?$/.test(inline)) {
          return inline.replace(/^['"]|['"]$/g, '').trim().slice(0, 220);
        }
        const block = [];
        for (let j = i + 1; j < fmLines.length; j += 1) {
          if (/^\s+/.test(fmLines[j])) {
            block.push(fmLines[j].trim());
          } else if (fmLines[j].trim() === '') {
            if (block.length > 0) block.push('');
          } else {
            break;
          }
        }
        const joined = block.join(' ').replace(/\s+/g, ' ').trim();
        if (joined) return joined.slice(0, 220);
        break;
      }
    }
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean === '---' || clean.startsWith('#')) continue;
      return clean.slice(0, 180);
    }
  } catch {}
  return '';
}

export function scanSkillsFromRootsSync(roots, {
  platform,
  ready = true,
  statusKey = ready ? 'capabilityEnabled' : 'capabilityInactive',
} = {}) {
  const skills = [];
  const seen = new Set();
  const sources = [];
  for (const [skillsDir, fallbackDesc, sourceScope] of roots) {
    if (!skillsDir) continue;
    try {
      if (!fs.existsSync(skillsDir)) continue;
      let matchedInDir = 0;
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || seen.has(entry.name) || !isDirOrDirSymlinkSync(skillsDir, entry)) continue;
        const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;
        seen.add(entry.name);
        matchedInDir += 1;
        const desc = readSkillDescriptionSync(skillFile);
        skills.push({
          name: entry.name,
          platform,
          kind: 'skill',
          source: sourceScope,
          ready: Boolean(ready),
          statusKey,
          description: desc || fallbackDesc,
          technical: skillFile,
        });
      }
      if (matchedInDir > 0) sources.push(skillsDir);
    } catch {}
  }
  return { skills, sources };
}

/**
 * Antigravity official 1.5.16+ discovery precedence:
 * workspace (.gemini > .agents) > global (.gemini > .agents) > AGY builtin.
 * Never reads Codex or DSH private/builtin directories.
 */
export function resolveAgySkillRoots({ env = process.env, geminiHome, workspace = '' } = {}) {
  const sharedGlobal = resolveGlobalSharedSkillsDir(env);
  const sharedWs = resolveWorkspaceSharedSkillsDir(workspace);
  const resolvedWs = typeof workspace === 'string' && workspace.trim() ? path.resolve(workspace.trim()) : '';
  return [
    ...(resolvedWs ? [
      [path.join(resolvedWs, '.gemini', 'skills'), '工作区 Gemini 技能 (.gemini/skills)', 'workspace'],
      [sharedWs, '工作区跨工具技能 (.agents/skills)', 'workspace'],
    ] : []),
    [path.join(geminiHome, 'skills'), 'Antigravity 全局技能 (~/.gemini/skills)', 'global'],
    [path.join(geminiHome, 'antigravity', 'skills'), 'Antigravity 全局技能 (~/.gemini/antigravity/skills)', 'global'],
    [path.join(geminiHome, 'antigravity-cli', 'skills'), 'Antigravity CLI 技能 (~/.gemini/antigravity-cli/skills)', 'global'],
    [sharedGlobal, '跨工具通用技能 (~/.agents/skills)', 'shared'],
    [path.join(geminiHome, 'antigravity-cli', 'builtin', 'skills'), 'Google Antigravity 内置技能', 'builtin'],
  ];
}

/**
 * DeepSeek Harness discovery precedence:
 * workspace (.dsh > .agents) > global (~/.dsh/skills > ~/.agents/skills).
 * Strictly isolated: NEVER mounts AGY builtin or Codex private directories.
 */
export function resolveDshSkillRoots({ env = process.env, dshHome, workspace = '' } = {}) {
  const sharedGlobal = resolveGlobalSharedSkillsDir(env);
  const sharedWs = resolveWorkspaceSharedSkillsDir(workspace);
  const resolvedWs = typeof workspace === 'string' && workspace.trim() ? path.resolve(workspace.trim()) : '';
  return [
    ...(resolvedWs ? [
      [path.join(resolvedWs, '.dsh', 'skills'), '工作区 DSH 技能 (.dsh/skills)', 'workspace'],
      [sharedWs, '工作区跨工具技能 (.agents/skills)', 'workspace'],
    ] : []),
    [path.join(dshHome, 'skills'), 'DSH 自定义技能 (~/.dsh/skills)', 'native'],
    [sharedGlobal, '跨工具通用技能 (~/.agents/skills)', 'shared'],
  ];
}

/**
 * Directories passed to DSH's official `skill-filesystem` plugin (`customSkillDirs`).
 * Only includes existing neutral `.agents/skills` roots (DSH's own roots are mounted
 * natively via `includeDefaultRoots: true`).
 */
export function resolveDshCustomSkillDirs({ env = process.env, workspace = '' } = {}) {
  const candidates = [
    resolveWorkspaceSharedSkillsDir(workspace),
    resolveGlobalSharedSkillsDir(env),
  ].filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    try {
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {}
  }
  return out;
}

/**
 * Read optional neutral shared operational rules (~/.agents/AGENTS.md) if present.
 * Strictly reads ONLY the neutral shared file, never any engine-private rules file.
 */
export function readSharedOperationalRulesSync(env = process.env) {
  const rulesFile = resolveSharedOperationalRulesFile(env);
  try {
    const st = fs.statSync(rulesFile);
    if (!st.isFile() || st.size === 0 || st.size > 64 * 1024) return '';
    return fs.readFileSync(rulesFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Neutral skills/list response for zero-Codex mode or unified skill queries.
 */
export function listNeutralSharedSkillsSync({ env = process.env, workspace = '' } = {}) {
  const resolvedWs = typeof workspace === 'string' && workspace.trim() ? path.resolve(workspace.trim()) : resolveUserHome(env);
  const roots = [
    ...(workspace ? [[resolveWorkspaceSharedSkillsDir(workspace), 'Workspace shared skill (.agents/skills)', 'workspace']] : []),
    [resolveGlobalSharedSkillsDir(env), 'Global shared skill (~/.agents/skills)', 'shared'],
  ];
  const { skills } = scanSkillsFromRootsSync(roots, { platform: 'shared', ready: true });
  return {
    data: [{
      cwd: resolvedWs,
      skills: skills.map((s) => ({
        name: s.name,
        description: s.description,
        path: s.technical,
        scope: s.source === 'workspace' ? 'repo' : 'user',
        enabled: true,
      })),
      errors: [],
    }],
  };
}
