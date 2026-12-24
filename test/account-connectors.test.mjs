import test from 'node:test';
import assert from 'node:assert/strict';
import { mailConnectors } from '../src/account-connectors.mjs';

test('mail connector IDs are opt-in and scoped to the given environment', () => {
  const empty = mailConnectors({});
  assert.deepEqual(Object.values(empty), [null, null, null]);
  assert.deepEqual(mailConnectors({ CWEB_ICLOUD_MAIL_CONNECTOR_ID: ' connector_example_inbox ' }),
    { ...empty, ICLOUD_MAIL_CONNECTOR_ID: 'connector_example_inbox' });
});

test('malformed or reserved account IDs never configure a mail connector', () => {
  for (const value of ['connector_openai_tools', 'connector_', 'asdk_app_demo', 'connector_mail with space']) {
    assert.throws(() => mailConnectors({ CWEB_GMAIL_CONNECTOR_ID: value }), /Invalid connector identifier/);
  }
});
