const test = require("node:test");
const assert = require("node:assert/strict");

const original = {
  EMAIL_DAILY_LIMIT: process.env.EMAIL_DAILY_LIMIT,
  POLPO_MAILBOX_HOUR_LIMIT: process.env.POLPO_MAILBOX_HOUR_LIMIT,
  POLPO_MAILBOX_DAY_LIMIT: process.env.POLPO_MAILBOX_DAY_LIMIT,
  POLPO_DOMAIN_DAY_LIMIT: process.env.POLPO_DOMAIN_DAY_LIMIT,
};

test.afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[require.resolve("../mailUsage")];
});

test("getPolpoSendUsage jest niedostępne (brak API send quota)", async () => {
  const { getPolpoSendUsage } = require("../mailUsage");
  const result = await getPolpoSendUsage();
  assert.equal(result.available, false);
  assert.match(result.reason, /Polpo/);
});

test("polpoLimits domyślnie 50/h · 200/24h · domena 1000", () => {
  delete process.env.POLPO_MAILBOX_HOUR_LIMIT;
  delete process.env.POLPO_MAILBOX_DAY_LIMIT;
  delete process.env.POLPO_DOMAIN_DAY_LIMIT;
  delete process.env.EMAIL_DAILY_LIMIT;
  delete require.cache[require.resolve("../mailUsage")];
  const { polpoLimits, EMAIL_DAILY_LIMIT } = require("../mailUsage");
  const limits = polpoLimits();
  assert.equal(limits.mailboxHour, 50);
  assert.equal(limits.mailboxDay, 200);
  assert.equal(limits.domainDay, 1000);
  assert.equal(EMAIL_DAILY_LIMIT, 200);
});

test("getMailSendUsage czyta email_daily_stats względem limitu 200", async () => {
  process.env.EMAIL_DAILY_LIMIT = "200";
  delete require.cache[require.resolve("../mailUsage")];
  const { getMailSendUsage } = require("../mailUsage");
  const supabase = {
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                async limit() {
                  return { data: [{ count: 17 }], error: null };
                },
              };
            },
          };
        },
      };
    },
  };
  const usage = await getMailSendUsage({ supabase });
  assert.equal(usage.sentToday, 17);
  assert.equal(usage.limit, 200);
  assert.equal(usage.remaining, 183);
  assert.equal(usage.polpoLimits.mailboxDay, 200);
  assert.equal(usage.polpoLimits.mailboxHour, 50);
  assert.equal(usage.source, "shared-email-daily-stats");
  assert.equal(usage.polpoAvailable, false);
});
