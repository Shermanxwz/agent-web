// Isolated DeepSeek Harness (dsh) runtime configuration & patch builder.
// Keeps DSH strictly isolated: mounts ONLY DSH's official plugins, `cweb_chatgpt`
// via `@deepseek-ai/dsh-mcp-client`, and neutral shared `.agents/skills` roots
// (never mounting AGY/Codex private or builtin skill directories).

import { SHARED_MCP_NAME } from '../shared-mcp.mjs';
import { sharedMcpScript } from '../shared-mcp-config.mjs';
import { resolveDshCustomSkillDirs } from '../shared-skills.mjs';

/**
 * Build the official Cordis `--patch` entry list for a DSH SDK session turn.
 */
export function buildDshCordisPatchEntries({
  sessionsDir,
  dshProvider,
  rawModel,
  permissionMode,
  resolvedCwd,
  dshHome,
  env = process.env,
  autonomous = false,
  sandboxReadOnly = false,
  disableAskUserTool = false,
  customProviders = {},
  compactionConfig = null,
  sharedMcpEnv = null,
  turnPluginFile,
}) {
  const customSkillDirs = resolveDshCustomSkillDirs({ env, workspace: resolvedCwd });

  const patchEntries = [
    {
      id: 'session-persistence-jsonl',
      config: {
        root: sessionsDir,
      },
    },
    {
      id: 'agent-default-model',
      config: {
        provider: dshProvider,
        model: rawModel,
      },
    },
    {
      id: 'sandbox-policy',
      config: {
        mode: permissionMode,
        workspaceRoot: resolvedCwd,
      },
    },
    {
      id: 'approval',
      config: {
        policy: permissionMode === 'danger-full-access' ? 'never' : 'ask',
      },
    },
    {
      id: 'tool-fs',
      config: {
        applyPatch: true,
      },
    },
    {
      id: 'skill-filesystem',
      config: {
        includeDefaultRoots: true,
        dshHome,
        watch: false,
        ...(customSkillDirs.length > 0 ? { customSkillDirs } : {}),
      },
    },
    ...(autonomous && !sandboxReadOnly && disableAskUserTool
      ? [{ id: 'tool-ask-user', disabled: true }]
      : []),
  ];

  if (customProviders && Object.keys(customProviders).length > 0) {
    patchEntries.push({
      id: 'llm-pi-ai',
      config: {
        providers: customProviders,
      },
    });
  }

  if (compactionConfig) {
    patchEntries.push({
      id: 'compaction-basic',
      config: compactionConfig,
    });
  }

  const insertRows = [
    {
      id: 'worktree',
      name: '@deepseek-ai/dsh-experimental-worktree',
    },
    {
      id: 'tool-worktree',
      name: '@deepseek-ai/dsh-experimental-tool-worktree',
    },
    {
      id: 'auto-review',
      name: '@deepseek-ai/dsh-experimental-auto-review',
    },
    {
      id: 'optional-ralph',
      name: 'cordis:group',
      group: true,
      isolate: {
        workflowEngine: true,
      },
      config: [
        {
          id: 'optional-ralph-workflow',
          name: '@deepseek-ai/dsh-workflow-ptc',
          config: {
            provider: 'spawn',
          },
        },
        {
          id: 'tool-ralph',
          name: '@deepseek-ai/dsh-tool-ralph',
          config: {
            subagentProvider: 'spawn',
            maxRounds: 64,
          },
        },
      ],
    },
  ];

  if (sharedMcpEnv?.CWEB_SHARED_MCP_URL || sharedMcpEnv?.CWEB_SHARED_MCP_SOCK) {
    const mcpEnv = {};
    for (const [envKey, envVal] of Object.entries(sharedMcpEnv)) {
      if (envVal !== undefined && envVal !== null) {
        mcpEnv[envKey] = String(envVal);
      }
    }
    insertRows.push({
      id: 'shared-cweb-mcp',
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        transport: 'stdio',
        serverName: SHARED_MCP_NAME,
        command: process.execPath,
        args: [sharedMcpScript],
        cwd: resolvedCwd,
        env: mcpEnv,
      },
    });
  }

  if (turnPluginFile) {
    insertRows.push({
      id: 'cweb-turn-bridge',
      name: turnPluginFile,
    });
  }

  patchEntries.push({ insert: insertRows });
  return { patchEntries, customSkillDirs };
}
