const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCourseRecord, saveCourse, listCourses, listParticipants } = require("../courses");

test("buildCourseRecord normalizuje program, ceny, opcje i dania", () => {
  const record = buildCourseRecord({
    title: "  Kurs testowy  ",
    price: "1800,50",
    program: [{ date: "2027-05-06", events: "Otwarcie\n**Wykład**" }],
    price_option: [{ price: "1800", room: "Pokój" }],
    meal_option: [{ label: "Obiad", price: "50", available: "1" }],
    dish: [{ name: "Wegetariańskie" }],
    available: "1",
  });
  assert.equal(record.title, "Kurs testowy");
  assert.equal(record.price, 1800.5);
  assert.deepEqual(record.program, [{ date: "2027-05-06", events: ["Otwarcie", "**Wykład**"] }]);
  assert.deepEqual(record.info_prices, [{ price: 1800, room: "Pokój" }]);
  assert.deepEqual(record.meal_options, [{ label: "Obiad", price: 50, available: true }]);
  assert.deepEqual(record.dishes, [{ name: "Wegetariańskie" }]);
  assert.equal(record.available, true);
});

test("saveCourse waliduje i zapisuje nowy kurs", async () => {
  let inserted = null;
  const supabase = {
    from() {
      return {
        insert(value) { inserted = value; return { error: null }; },
      };
    },
  };
  await assert.rejects(() => saveCourse(supabase, { title: "" }), /Nazwa kursu jest wymagana/);
  await assert.rejects(() => saveCourse(supabase, { title: "Kurs" }), /Identyfikator kursu jest wymagany/);
  const result = await saveCourse(supabase, { title: "Kurs", new_course_id: "kurs-1" });
  assert.deepEqual(result, { courseId: "kurs-1", created: true });
  assert.equal(inserted.course_id, "kurs-1");
  assert.equal(inserted.title, "Kurs");
});

function mockSupabase(tables) {
  const chain = (rows) => {
    const filters = [];
    const api = {
      select() { return api; },
      eq(col, val) { filters.push((row) => row[col] === val); return api; },
      in(col, vals) { filters.push((row) => vals.includes(row[col])); return api; },
      order() { return api; },
      then(resolve) {
        const filtered = rows.filter((row) => filters.every((fn) => fn(row)));
        resolve({ data: filtered, error: null });
      },
    };
    return api;
  };
  return {
    from(table) {
      return chain(tables[table] || []);
    },
  };
}

test("listCourses liczy tylko osoby z opłaconą płatnością", async () => {
  const supabase = mockSupabase({
    courses: [{ course_id: "kurs-1", title: "Neurologia", available: true }],
    materials: [],
    enrollments: [
      { course_id: "kurs-1", user_id: "u1", status: "active" },
      { course_id: "kurs-1", user_id: "u2", status: "canceled" },
      { course_id: "kurs-1", user_id: "u10", status: "active" },
    ],
    payments: [
      { course_id: "kurs-1", user_id: "u1", status: "paid" },
      { course_id: "kurs-1", user_id: "u3", status: "paid" },
      { course_id: "kurs-1", user_id: "u4", status: "paid" },
      { course_id: "kurs-1", user_id: "u5", status: "paid" },
      { course_id: "kurs-1", user_id: "u6", status: "paid" },
      { course_id: "kurs-1", user_id: "u7", status: "paid" },
      { course_id: "kurs-1", user_id: "u8", status: "paid" },
      { course_id: "kurs-1", user_id: "u9", status: "paid" },
      { course_id: "kurs-1", user_id: "u10", status: "awaiting_transfer" },
    ],
  });

  const result = await listCourses(supabase);
  assert.equal(result.length, 1);
  assert.equal(result[0].materialsCount, 0);
  assert.equal(result[0].participantsCount, 8);
});

test("listParticipants pomija zapisy bez opłaconej płatności", async () => {
  const supabase = mockSupabase({
    enrollments: [
      { id: "e1", course_id: "kurs-1", user_id: "u1", status: "active", created_at: "2026-01-01", users: { email: "a@b.pl", name: "Anna", surname: "Kowalska" } },
      { id: "e2", course_id: "kurs-1", user_id: "u3", status: "active", created_at: "2026-01-04", users: { email: "c@b.pl", name: "Ewa", surname: "Lis" } },
    ],
    payments: [
      { id: "p1", course_id: "kurs-1", user_id: "u1", status: "paid", paid_at: "2026-01-02", users: { email: "a@b.pl", name: "Anna", surname: "Kowalska" } },
      { id: "p2", course_id: "kurs-1", user_id: "u2", status: "paid", paid_at: "2026-01-03", users: { email: "b@b.pl", name: "Jan", surname: "Nowak" } },
      { id: "p3", course_id: "kurs-1", user_id: "u3", status: "awaiting_transfer", created_at: "2026-01-04", users: { email: "c@b.pl", name: "Ewa", surname: "Lis" } },
    ],
  });

  const result = await listParticipants(supabase, "kurs-1");
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((p) => p.status).sort(), ["paid", "paid"]);
  assert.equal(result[0].email, "b@b.pl");
  assert.equal(result.some((p) => p.email === "c@b.pl"), false);
});
