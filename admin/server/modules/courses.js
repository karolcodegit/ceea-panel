const supabase = require("../../../config/supabase");
const { superOnly } = require("../../../middleware/auth");
const courses = require("../../../services/courses");

module.exports = function registerCourseRoutes(router, { renderStage }) {
  const view = (name) => `features/courses/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const kursy = (res) => url(res, "/kursy");
  const redirect = (res, path, type, message) =>
    res.redirect(`${path}?${type}=${encodeURIComponent(message)}`);

  router.get("/kursy", async (req, res) => {
    const filter = ["all", "active", "archive"].includes(req.query.filter) ? req.query.filter : "all";
    try {
      const items = await courses.listCourses(supabase, filter);
      renderStage(req, res, {
        active: "kursy",
        pageTitle: "Kursy",
        stagePartial: view("list"),
        extras: { courses: items, filter, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/kursy]", error);
      res.status(500).render("error", { message: "Błąd pobierania kursów" });
    }
  });

  router.get("/kursy/nowy", (req, res) => {
    renderStage(req, res, {
      active: "kursy",
      pageTitle: "Nowy kurs",
      stagePartial: view("form"),
      extras: {
        course: null,
        query: req.query,
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET,
        modulePrefix: res.locals.adminModulePrefix ?? "",
      },
    });
  });

  router.get("/kursy/:id/edytuj", async (req, res) => {
    try {
      const course = await courses.getCourse(supabase, req.params.id);
      if (!course) return res.redirect(kursy(res));
      renderStage(req, res, {
        active: "kursy",
        pageTitle: "Edytuj kurs",
        stagePartial: view("form"),
        extras: {
          course,
          query: req.query,
          cloudName: process.env.CLOUDINARY_CLOUD_NAME,
          uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET,
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[admin/kursy/edytuj]", error);
      res.redirect(kursy(res));
    }
  });

  router.post("/kursy/zapis", async (req, res) => {
    try {
      const result = await courses.saveCourse(supabase, req.body);
      return redirect(res, kursy(res), "success", result.created ? "Dodano kurs" : "Zapisano kurs");
    } catch (error) {
      console.error("[admin/kursy/zapis]", error);
      const target = req.body.course_id ? `${kursy(res)}/${req.body.course_id}/edytuj` : url(res, "/kursy/nowy");
      return redirect(res, target, "error", error.message);
    }
  });

  router.post("/kursy/:id/usun", superOnly, async (req, res) => {
    try {
      await courses.deleteCourse(supabase, req.params.id);
      return redirect(res, kursy(res), "success", "Usunięto kurs");
    } catch (error) {
      return redirect(res, kursy(res), "error", error.message);
    }
  });

  router.get("/kursy/:id/materials", async (req, res) => {
    try {
      const course = courses.toViewCourse(await courses.getCourse(supabase, req.params.id));
      if (!course) return res.redirect(kursy(res));
      const materials = await courses.listMaterials(supabase, req.params.id);
      renderStage(req, res, {
        active: "kursy",
        pageTitle: course.nameCourse,
        stagePartial: view("materials"),
        extras: {
          course,
          materials,
          query: req.query,
          cloudName: process.env.CLOUDINARY_CLOUD_NAME,
          uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET,
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[admin/kursy/materials]", error);
      res.redirect(kursy(res));
    }
  });

  router.post("/kursy/:id/materials", async (req, res) => {
    try {
      await courses.addMaterial(supabase, req.params.id, req.body);
    } catch (error) {
      console.error("[admin/kursy/materials/add]", error);
    }
    res.redirect(`${kursy(res)}/${req.params.id}/materials`);
  });

  router.post("/materials/:id/delete", async (req, res) => {
    try {
      const courseId = await courses.deleteMaterial(supabase, req.params.id);
      return res.redirect(`${kursy(res)}/${courseId}/materials`);
    } catch (error) {
      return res.redirect(kursy(res));
    }
  });

  router.get("/kursy/:id/uczestnicy", async (req, res) => {
    try {
      const course = courses.toViewCourse(await courses.getCourse(supabase, req.params.id));
      if (!course) return res.redirect(kursy(res));
      const enrollments = await courses.listParticipants(supabase, req.params.id);
      renderStage(req, res, {
        active: "kursy",
        pageTitle: course.nameCourse,
        stagePartial: view("participants"),
        extras: { course, enrollments, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/kursy/participants]", error);
      res.redirect(kursy(res));
    }
  });

  router.post("/kursy/:id/uczestnicy", async (req, res) => {
    try {
      await courses.grantCourseAccess({ email: req.body.email, courseId: req.params.id });
    } catch (error) {
      console.error("[admin/kursy/participants/add]", error);
    }
    res.redirect(`${kursy(res)}/${req.params.id}/uczestnicy`);
  });
};
