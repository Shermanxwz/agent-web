// Session-only policy shared by distillation and final-answer recovery.
export const AGY_TEXT_ONLY_SETTINGS = Object.freeze({
  useG1Credits: false,
  disableSlashCommands: true,
  permissions: {
    deny: [
      'command(*)',
      'write_file(*)',
      'read_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ],
  },
});
