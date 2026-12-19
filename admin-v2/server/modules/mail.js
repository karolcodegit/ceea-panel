const supabase = require("../../../config/supabase");
const { superOnly } = require("../../../middleware/auth");
const { listTemplates, getTemplateDefaults, renderTemplate, fetchCourseForTemplates } = require("../../../services/email");
const { helpers: mailHelpers } = require("../../../routes/maile");
const { getMailSendUsage, polpoLimits, EMAIL_DAILY_LIMIT } = require("../../../services/mailUsage");

module.exports = function registerMailRoutes(router, { renderStage }) {
  const view = (name) => `features/mail/views/${name}`;
  const url = (res, modulePath) => `${res.locals.v2ModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/maile");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/maile", async (req, res) => {
    try {
      const courses = await mailHelpers.fetchCourses();
      const queue = req.app.get("emailQueue");
      const queueStats = queue
        ? await queue.getStats()
        : { pending: 0, sentToday: 0, failed: 0, limit: EMAIL_DAILY_LIMIT };
      const usage = await getMailSendUsage({ supabase });
      const stats = {
        pending: queueStats.pending || 0,
        failed: queueStats.failed || 0,
        sentToday: usage.sentToday,
        limit: usage.limit,
        remaining: usage.remaining,
        usageSource: usage.source,
        usageSourceLabel: usage.sourceLabel,
        usageNote: usage.note,
      };
      const { data: logs } = await supabase.from("email_logs").select("*").order("created_at", { ascending: false }).limit(20);
      renderStage(req, res, {
        active: "maile",
        pageTitle: "Maile",
        stagePartial: view("stage"),
        extras: {
          templates: listTemplates(),
          courses,
          stats,
          polpoLimits: usage.polpoLimits || polpoLimits(),
          logs: logs || [],
          sent: req.query.sent || null,
          error: req.query.error || null,
          modulePrefix: res.locals.v2ModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[v2/maile]", error);
      res.status(500).render("error", { message: "Błąd pobierania modułu maili" });
    }
  });

  router.post("/maile/template-data", async (req, res) => {
    try {
      const defaults = await getTemplateDefaults(req.body.templateKey, req.body.courseId);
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
      const values = mailHelpers.parseValues(req.body);
      const queue = req.app.get("emailQueue");
      if (!queue) throw new Error("Kolejka mailowa nie jest zainicjalizowana");
      const course = await fetchCourseForTemplates(courseId);

      if (courseId === "test") {
        const rendered = renderTemplate(templateKey, { subject, preheader, values, course, recipient: mailHelpers.TEST_RECIPIENT });
        await queue.enqueue({
          recipientEmail: mailHelpers.TEST_EMAIL,
          recipientName: `${mailHelpers.TEST_RECIPIENT.firstName} ${mailHelpers.TEST_RECIPIENT.lastName}`,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          courseId: null,
          templateKey,
        });
        return redirect(res, "sent", "1");
      }

      let query = supabase.from("enrollments").select("id, status, users(email, name, surname)").or("status.eq.paid,status.eq.active");
      if (courseId && courseId !== "all") query = query.eq("course_id", courseId);
      const { data: enrollments, error } = await query;
      if (error) throw error;
      if (!enrollments?.length) return redirect(res, "error", "Brak odbiorców dla wybranych kryteriów");

      let enqueued = 0;
      for (const enrollment of enrollments) {
        const user = enrollment.users;
        if (!user?.email) continue;
        const rendered = renderTemplate(templateKey, {
          subject,
          preheader,
          values,
          course,
          recipient: { firstName: user.name || "", lastName: user.surname || "", email: user.email },
        });
        const courseIdNum = parseInt(courseId, 10);
        await queue.enqueue({
          recipientEmail: user.email,
          recipientName: `${user.name || ""} ${user.surname || ""}`.trim(),
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          courseId: courseId === "all" || Number.isNaN(courseIdNum) ? null : courseIdNum,
          templateKey,
        });
        enqueued++;
      }
      return redirect(res, "sent", String(enqueued));
    } catch (error) {
      console.error("[v2/maile]", error);
      return redirect(res, "error", error.message);
    }
  });

  router.get("/maile/stats", async (req, res) => {
    try {
      const queue = req.app.get("emailQueue");
      const queueStats = queue
        ? await queue.getStats()
        : { pending: 0, sentToday: 0, failed: 0, limit: EMAIL_DAILY_LIMIT };
      const usage = await getMailSendUsage({ supabase });
      res.json({
        pending: queueStats.pending || 0,
        failed: queueStats.failed || 0,
        sentToday: usage.sentToday,
        limit: usage.limit,
        remaining: usage.remaining,
        usageSourceLabel: usage.sourceLabel,
        polpoLimits: usage.polpoLimits || polpoLimits(),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
};
