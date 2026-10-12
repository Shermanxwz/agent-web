import { CodexAppServer } from './codex-client.mjs';

// The native WebSocket server can reject an otherwise valid large single
// frame before its filesystem handler sees it. Keep that connection (and its
// active Turns) out of large file writes. A short-lived official stdio client
// does only fs/writeFile; it never starts or resumes a conversation.
export async function writeAttachmentViaStdio(config, params, signal, env = null) {
  const client = new CodexAppServer({
    codexBin: config.codexBin,
    cwd: config.workspace,
    experimental: config.experimental,
    timeoutMs: config.rpcTimeoutMs,
    maxStdinBufferBytes: config.maxStdinBufferBytes,
    maxLineBytes: config.maxJsonlLineBytes,
    env,
  });
  try {
    return await client.request('fs/writeFile', params, config.rpcTimeoutMs, signal);
  } finally {
    await client.closeAsync();
  }
}
