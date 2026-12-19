const test = require("node:test");
const assert = require("node:assert/strict");

const originalFetch = global.fetch;
const originalToken = process.env.POLPO_MAIL_TOKEN;
const originalReadToken = process.env.POLPO_MAIL_TOKEN_READ;

test.afterEach(() => {
  global.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.POLPO_MAIL_TOKEN;
  else process.env.POLPO_MAIL_TOKEN = originalToken;
  if (originalReadToken === undefined) delete process.env.POLPO_MAIL_TOKEN_READ;
  else process.env.POLPO_MAIL_TOKEN_READ = originalReadToken;
  delete require.cache[require.resolve("../polpoMail")];
});

test("getUnreadCount bez POLPO_MAIL_TOKEN_READ zwraca configured:false", async () => {
  delete process.env.POLPO_MAIL_TOKEN_READ;
  process.env.POLPO_MAIL_TOKEN = "pm_send_only";
  const polpoMail = require("../polpoMail");
  polpoMail.clearCache();
  const result = await polpoMail.getUnreadCount({ force: true });
  assert.equal(result.configured, false);
  assert.equal(result.unread, 0);
  assert.match(result.error, /POLPO_MAIL_TOKEN_READ/);
});

test("getUnreadCount nie używa POLPO_MAIL_TOKEN (send) do read", async () => {
  delete process.env.POLPO_MAIL_TOKEN_READ;
  process.env.POLPO_MAIL_TOKEN = "pm_send_only";
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return { status: 200, ok: true, async json() { return { mailboxes: [] }; } };
  };
  const polpoMail = require("../polpoMail");
  polpoMail.clearCache();
  await polpoMail.getUnreadCount({ force: true });
  assert.equal(fetchCalled, false);
});

test("getUnreadCount mapuje insufficient_scope na needsReadScope", async () => {
  process.env.POLPO_MAIL_TOKEN_READ = "pm_test_read";
  global.fetch = async () => ({
    status: 403,
    ok: false,
    async json() {
      return { error: { code: "insufficient_scope", message: "needs read" } };
    },
  });
  const polpoMail = require("../polpoMail");
  polpoMail.clearCache();
  const result = await polpoMail.getUnreadCount({ force: true });
  assert.equal(result.needsReadScope, true);
  assert.equal(result.unread, 0);
  assert.match(result.error, /read/);
});

test("getUnreadCount sumuje unread z INBOX", async () => {
  process.env.POLPO_MAIL_TOKEN_READ = "pm_test_read";
  global.fetch = async (url, opts) => {
    assert.match(String(url), /\/mailboxes$/);
    assert.equal(opts.headers.Authorization, "Bearer pm_test_read");
    return {
      status: 200,
      ok: true,
      async json() {
        return {
          mailboxes: [
            { name: "INBOX", unread: 4, messages: 10 },
            { name: "Trash", role: "trash", unread: 9, messages: 9 },
          ],
        };
      },
    };
  };
  const polpoMail = require("../polpoMail");
  polpoMail.clearCache();
  const result = await polpoMail.getUnreadCount({ force: true });
  assert.equal(result.unread, 4);
  assert.equal(result.needsReadScope, false);
  assert.equal(result.error, null);
});
