// Only the operator can configure connector identifiers. Never infer an account from a display name here.
export function mailConnectors(env) {
  const read = (key) => {
    const value = String(env[key] ?? '').trim();
    if (!value) return null;
    if (!/^connector_(?!openai_)[a-z0-9][a-z0-9_-]{0,127}$/i.test(value)) {
      throw new TypeError(`Invalid connector identifier in ${key}`);
    }
    return value;
  };
  return {
    GMAIL_CONNECTOR_ID: read('CWEB_GMAIL_CONNECTOR_ID'),
    OUTLOOK_EMAIL_CONNECTOR_ID: read('CWEB_OUTLOOK_EMAIL_CONNECTOR_ID'),
    ICLOUD_MAIL_CONNECTOR_ID: read('CWEB_ICLOUD_MAIL_CONNECTOR_ID'),
  };
}
