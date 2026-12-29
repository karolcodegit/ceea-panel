const supabase = require("../../../config/supabase");
const { superOnly } = require("../../../middleware/auth");
const { listTemplates, getTemplate, getTemplateDefaults, renderTemplate, fetchCourseForTemplates } = require("../../../services/email");
const mailHelpers = require("../../../services/mailHelpers");
const { getMailSendUsage, polpoLimits, EMAIL_DAILY_LIMIT } = require("../../../services/mailUsage");
const EmailQueue = require("../../../services/emailQueue");

function formatRetryTime(iso) {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("pl-PL", {
      timeZone: "Europe/Warsaw",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

module.exports = function registerMailRoutes(router, { renderStage }) {
  const view = (name) => `features/mail/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/maile");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/maile", async (req, res) => {
    try {
      const courses = await mailHelpers.fetchCourses();
      const queue = req.app.get("emailQueue");
      const queueStats = queue
        ? await queue.getStats()
        : { pending: 0, sentToday: 0, failed: 0, retrying: 0, permanentlyFailed: 0, limit: EMAIL_DAILY_LIMIT, cooldownUntil: null, cooldownReason: null };
      const usage = await getMailSendUsage({ supabase });
      const stats = {
        pending: queueStats.pending || 0,
        failed: queueStats.failed || 0,
        retrying: queueStats.retrying || 0,
        permanentlyFailed: queueStats.permanentlyFailed || 0,
        sentToday: usage.sentToday,
        limit: usage.limit,
        remaining: usage.remaining,
        usageSource: usage.source,
        usageSourceLabel: usage.sourceLabel,
        usageNote: usage.note,
        cooldownUntil: queueStats.cooldownUntil || null,
        cooldownReason: queueStats.cooldownReason || null,
      };
      const activity =
        queue && typeof queue.getRecentActivity === "function"
          ? await queue.getRecentActivity({ sentLimit: 10 })
          : await EmailQueue.getRecentActivity(supabase, { sentLimit: 10 });
      renderStage(req, res, {
        active: "maile",
        pageTitle: "Maile",
        stagePartial: view("stage"),
        extras: {
          templates: listTemplates(),
          courses,
          stats,
          polpoLimits: usage.polpoLimits || polpoLimits(),
          logs: activity.items,
          activity,
          sent: req.query.sent || null,
          retried: req.query.retried || null,
          info: req.query.info || null,
          error: req.query.error || null,
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[admin/maile]", error);
      res.status(500).render("error", { message: "Błąd pobierania modułu maili" });
    }
  });

  router.post("/maile/template-data", async (req, res) => {
    try {
      const defaults = await getTemplateDefaults(req.body.templateKey, req.body.courseId, { allowTransactional: false });
      res.json({ ok: true, ...defaults });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  router.post("/maile/preview", async (req, res) => {
    try {
      const values = mailHelpers.parseValues(req.body);
      const course = await fetchCourseForTemplates(req.body.courseId);
      const rendered = renderTemplate(req.body.templateKey, {
        subject: req.body.subject,
        preheader: req.body.preheader,
        values,
        course,
        recipient: mailHelpers.PREVIEW_RECIPIENT,
        allowTransactional: false,
      });
      res.json({
        ok: true,
        html: rendered.html,
        text: rendered.text,
        subject: rendered.subject,
        preheader: rendered.preheader,
        sampleName: mailHelpers.PREVIEW_RECIPIENT.firstName,
      });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  router.post("/maile", superOnly, async (req, res) => {
    try {
      const { courseId, templateKey, subject, preheader } = req.body;
      const tpl = getTemplate(templateKey, { allowTransactional: false });
      const values = mailHelpers.parseValues(req.body);
      const queue = req.app.get("emailQueue");
      if (!queue) throw new Error("Kolejka mailowa nie jest zainicjalizowana");
      const course = await fetchCourseForTemplates(courseId);

      if (courseId === "test") {
        const rendered = renderTemplate(tpl.key, {
          subject,
          preheader,
          values,
          course,
          recipient: mailHelpers.TEST_RECIPIENT,
          allowTransactional: false,
        });
        await queue.enqueue({
          recipientEmail: mailHelpers.TEST_EMAIL,
          recipientName: `${mailHelpers.TEST_RECIPIENT.firstName} ${mailHelpers.TEST_RECIPIENT.lastName}`,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          courseId: null,
          templateKey: tpl.key,
        });
        return redirect(res, "sent", "1");
      }

      let query = supabase.from("enrollments").select("id, status, users(email, name, surname)").or("status.eq.paid,status.eq.active");
      if (courseId && courseId !== "all") query = query.eq("course_id", courseId);
      const { data: enrollments, error } = await query;
      if (error) throw error;
      if (!enrollments?.length) return redirect(res, "error", "Brak odbiorców dla wybranych kryteriów");

      let enqueued = 0;
      const seenEmails = new Set();
      for (const enrollment of enrollments) {
        const user = enrollment.users;
        const normalizedEmail = String(user?.email || "").trim().toLowerCase();
        if (!normalizedEmail || seenEmails.has(normalizedEmail)) continue;
        seenEmails.add(normalizedEmail);
        const rendered = renderTemplate(tpl.key, {
          subject,
          preheader,
          values,
          course,
          recipient: { firstName: user.name || "", lastName: user.surname || "", email: normalizedEmail },
          allowTransactional: false,
        });
        const courseIdNum = parseInt(courseId, 10);
        await queue.enqueue({
          recipientEmail: normalizedEmail,
          recipientName: `${user.name || ""} ${user.surname || ""}`.trim(),
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          courseId: courseId === "all" || Number.isNaN(courseIdNum) ? null : courseIdNum,
          templateKey: tpl.key,
        });
        enqueued++;
      }
      return redirect(res, "sent", String(enqueued));
    } catch (error) {
      console.error("[admin/maile]", error);
      return redirect(res, "error", error.message);
    }
  });

  router.post("/maile/retry-all", superOnly, async (req, res) => {
    try {
      const queue = req.app.get("emailQueue");
      if (!queue) throw new Error("Kolejka mailowa nie jest zainicjalizowana");
      const result = await queue.retryAllFailed();
      if (!result.count) {
        return redirect(res, "info", "Brak niewysłanych wiadomości z błędem do ponowienia.");
      }
      if (result.waitingForLimit) {
        return redirect(
          res,
          "info",
          `Zaplanowano ponowną wysyłkę (${result.count}) po zwolnieniu limitu Polpo (ok. ${formatRetryTime(result.scheduledAt)}).`
        );
      }
      return redirect(res, "retried", `Dodano do kolejki ponownej wysyłki: ${result.count}`);
    } catch (error) {
      console.error("[admin/maile/retry-all]", error);
      return redirect(res, "error", error.message);
    }
  });

  router.post("/maile/retry/:id", superOnly, async (req, res) => {
    try {
      const queue = req.app.get("emailQueue");
      if (!queue) throw new Error("Kolejka mailowa nie jest zainicjalizowana");
      const result = await queue.retryMessage(req.params.id);
      if (!result.ok) {
        return redirect(res, "error", result.error || "Nie udało się ponowić wiadomości.");
      }
      if (result.waitingForLimit) {
        return redirect(
          res,
          "info",
          `Zaplanowano ponowną wysyłkę po zwolnieniu limitu Polpo (ok. ${formatRetryTime(result.scheduledAt)}).`
        );
      }
      return redirect(res, "retried", "Wiadomość została dodana do ponownej wysyłki.");
    } catch (error) {
      console.error("[admin/maile/retry]", error);
      return redirect(res, "error", error.message);
    }
  });

  router.get("/maile/stats", async (req, res) => {
    try {
      const queue = req.app.get("emailQueue");
      const queueStats = queue
        ? await queue.getStats()
        : { pending: 0, sentToday: 0, failed: 0, retrying: 0, permanentlyFailed: 0, limit: EMAIL_DAILY_LIMIT, cooldownUntil: null, cooldownReason: null };
      const usage = await getMailSendUsage({ supabase });
      res.json({
        pending: queueStats.pending || 0,
        failed: queueStats.failed || 0,
        retrying: queueStats.retrying || 0,
        permanentlyFailed: queueStats.permanentlyFailed || 0,
        sentToday: usage.sentToday,
        limit: usage.limit,
        remaining: usage.remaining,
        cooldownUntil: queueStats.cooldownUntil || null,
        cooldownReason: queueStats.cooldownReason || null,
        usageSourceLabel: usage.sourceLabel,
        polpoLimits: usage.polpoLimits || polpoLimits(),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
};
