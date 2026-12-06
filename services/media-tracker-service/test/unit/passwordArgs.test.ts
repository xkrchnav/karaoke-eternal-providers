import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readPassword } from '../../src/cli/passwordArgs.js';

test('readPassword accepts the documented --password form', () => {
  assert.equal(readPassword(['--password', 'secret-value']), 'secret-value');
  assert.equal(readPassword(['-p', 'secret-value']), 'secret-value');
  assert.equal(readPassword(['--password=secret-value']), 'secret-value');
});

test('readPassword accepts the value npm leaves behind', () => {
  // `npm run tracker:hash-password --password secret` strips --password and
  // passes the value as the script's first argument.
  assert.equal(readPassword(['secret-value']), 'secret-value');
});

test('readPassword reads TRACKER_PASSWORD and npm_config_password', () => {
  assert.equal(readPassword([], { TRACKER_PASSWORD: 'from-env' }), 'from-env');
  assert.equal(readPassword([], { npm_config_password: 'from-npm' }), 'from-npm');
  assert.equal(
    readPassword([], { TRACKER_PASSWORD: 'from-env', npm_config_password: 'from-npm' }),
    'from-env',
  );

  // npm sets npm_config_password=true when it consumes `--password` itself; that
  // is a flag value, not a password.
  assert.equal(readPassword([], { npm_config_password: 'true' }), null);
  assert.equal(readPassword([], { npm_config_password: 'false' }), null);
});

test('a bare positional value wins over npm_config_password=true', () => {
  assert.equal(
    readPassword(['testpassword'], { npm_config_password: 'true' }),
    'testpassword',
  );
});

test('named arguments take precedence over the environment and positionals', () => {
  assert.equal(
    readPassword(['--password', 'from-arg', 'bare'], { TRACKER_PASSWORD: 'from-env' }),
    'from-arg',
  );
});

test('readPassword returns null when no password was supplied', () => {
  assert.equal(readPassword([]), null);
  assert.equal(readPassword([], {}), null);
  assert.equal(readPassword(['--password']), null);
  assert.equal(readPassword(['--password=']), null);
  assert.equal(readPassword(['--help'], {}), null);
});
