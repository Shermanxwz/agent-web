// Compatibility exports for existing callers.
export {
  companionTimelineEntries as geminiTimelineEntries,
  companionActiveRunAnchorId as geminiActiveRunAnchorId,
} from './companion-timeline.js';
export { latestCompanionMessage as latestGeminiMessage, mergeCompanionSnapshot as mergeGeminiSnapshot } from './companion-queue.js';
