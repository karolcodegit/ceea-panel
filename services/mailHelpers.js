const supabase = require("../config/supabase");

const TEST_EMAIL =
  process.env.TEST_EMAIL ||
  process.env.SUPPORT_EMAIL ||
  process.env.ORG_EMAIL ||
  "sekretariat@ceea.org.pl";
const TEST_RECIPIENT = { firstName: "Test", lastName: "CEEA", email: TEST_EMAIL };
const PREVIEW_RECIPIENT = { firstName: "Anna", lastName: "Kowalska", email: "anna.kowalska@example.com" };

async function fetchCourses() {
  const { data, error } = await supabase
    .from("courses")
    .select("course_id, title, is_active, start_date")
    .order("start_date", { ascending: false });
  if (error) {
    console.error("maile/kursy:", error.message);
    return [];
  }
  return (data || []).map((c) => ({
    id: c.course_id,
    course_id: c.course_id,
    title: c.title,
    nameCourse: c.title,
    is_active: c.is_active,
    start_date: c.start_date,
  }));
}

function parseValues(body) {
  const v = body.values ?? body.valuesJson;
  if (!v) return {};
  if (typeof v === "object") return Array.isArray(v) ? {} : v;
  try {
    const parsed = JSON.parse(v);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

module.exports = {
  fetchCourses,
  parseValues,
  TEST_EMAIL,
  TEST_RECIPIENT,
  PREVIEW_RECIPIENT,
};
