// Strip host-level external Bot memory service overrides before backend tests
// run, so suites never hit real local QMD or embedding daemons by accident.
// Tests that exercise env parsing set these variables explicitly inside the test.
const ISOLATED_ENV_PREFIXES = ['CLOUDCLI_BOT_QMD_', 'CLOUDCLI_BOT_EMBEDDING_'];

for (const key of Object.keys(process.env)) {
  if (ISOLATED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    delete process.env[key];
  }
}
