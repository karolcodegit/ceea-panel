const supabase = require("../../../config/supabase");
const calendar = require("../../../services/panelCalendar");

module.exports = function registerCalendarRoutes(router, { renderStage }) {
  const view = (name) => `features/calendar/views/${name}`;

  router.get("/kalendarz", async (req, res) => {
    try {
      const { year, month } = calendar.parseMonthQuery(req.query.miesiac);
      const prev = calendar.shiftMonth(year, month, -1);
      const next = calendar.shiftMonth(year, month, 1);
      const listed = await calendar.listCalendarMonth(supabase, year, month);
      const todayKey = calendar.amsterdamDayKey();
      renderStage(req, res, {
        active: "kalendarz",
        pageTitle: "Kalendarz",
        stagePartial: view("stage"),
        extras: {
          modulePrefix: res.locals.adminModulePrefix ?? "",
          year,
          month,
          monthKey: calendar.monthKey(year, month),
          monthTitle: calendar.monthTitle(year, month),
          weekdays: calendar.WEEKDAYS,
          cells: calendar.buildMonthGrid(year, month, listed.eventsByDay, todayKey),
          events: listed.rows.map((row) => ({
            ...row,
            day: calendar.amsterdamDayKey(row.created_at),
          })),
          prevMonth: calendar.monthKey(prev.year, prev.month),
          nextMonth: calendar.monthKey(next.year, next.month),
          todayKey,
        },
      });
    } catch (error) {
      console.error("[admin/kalendarz]", error);
      res.status(500).render("error", { message: "Błąd pobierania kalendarza" });
    }
  });
};
