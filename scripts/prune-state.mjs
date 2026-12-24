import { config } from '../src/config.mjs';
import { pruneTrackedAttachmentArtifacts } from '../src/attachment-maintenance.mjs';
import { pruneStateArtifacts } from '../src/state-maintenance.mjs';

const result = pruneStateArtifacts(config.stateDir);
console.log(`STATE_PRUNE scanned=${result.scanned} removed=${result.removed.length}`);
if (result.fileErrors) {
  console.error(`STATE_PRUNE errors=${result.fileErrors}`);
  process.exitCode = 1;
}
if (result.removed.length) console.log(result.removed.join('\n'));

const attachments = pruneTrackedAttachmentArtifacts(config.stateDir, { fallbackWorkspaces: [config.workspace] });
console.log(`ATTACHMENT_PRUNE workspaces=${attachments.workspaces.length} removed=${attachments.removed.length} stagingRemoved=${attachments.stagingRemoved.length} retentionDays=7`);
if (attachments.removed.length) console.log(attachments.removed.join('\n'));
if (attachments.stagingRemoved.length) console.log(attachments.stagingRemoved.join('\n'));
