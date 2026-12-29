const supabase = require("../../../config/supabase");

module.exports = function registerContactRoutes(router, { renderStage }) {
  const view = (name) => `features/contact/views/${name}`;

  router.get("/kontakt", async (req, res) => {
    let support = [];
    try {
      const { data, error } = await supabase
        .from("admin_users")
        .select("email, name, phone, position, avatar_url, bio")
        .eq("is_super", true)
        .order("created_at", { ascending: true });
      if (error) throw error;
      support = data || [];
    } catch (err) {
      console.error("[admin/kontakt]", err.message);
    }

    renderStage(req, res, {
      active: "kontakt",
      pageTitle: "Pomoc i kontakt",
      stagePartial: view("stage"),
      extras: {
        support,
        modulePrefix: res.locals.adminModulePrefix ?? "",
      },
    });
  });
};
