const UNPAID_COURSE = ["awaiting_transfer", "awaiting_payment"];
const UNPAID_BOOK = ["awaiting_transfer", "awaiting_payment", "new"];

function isUnpaidCourseStatus(status) {
  return UNPAID_COURSE.includes(status);
}

function isUnpaidBookStatus(status) {
  return UNPAID_BOOK.includes(status);
}

async function cancelOwnUnpaidCourse(supabase, { userId, paymentId }) {
  if (!userId || !paymentId) throw new Error("Brak danych zgłoszenia.");
  const { data: payment, error } = await supabase
    .from("payments")
    .select("id, user_id, course_id, status")
    .eq("id", paymentId)
    .maybeSingle();
  if (error) throw error;
  if (!payment || payment.user_id !== userId) throw new Error("Nie znaleziono zgłoszenia.");
  if (payment.status === "paid") throw new Error("Opłaconego zgłoszenia nie można anulować.");
  if (payment.status === "canceled") throw new Error("To zgłoszenie jest już anulowane.");
  if (!isUnpaidCourseStatus(payment.status)) throw new Error("Tego zgłoszenia nie można anulować.");

  const { data: updated, error: updateError } = await supabase
    .from("payments")
    .update({ status: "canceled" })
    .eq("id", payment.id)
    .eq("user_id", userId)
    .in("status", UNPAID_COURSE)
    .select("id, course_id, status")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!updated) throw new Error("Nie udało się anulować zgłoszenia.");

  if (payment.course_id) {
    const { data: stillPaid } = await supabase
      .from("payments")
      .select("id")
      .eq("user_id", userId)
      .eq("course_id", payment.course_id)
      .eq("status", "paid")
      .limit(1)
      .maybeSingle();
    if (!stillPaid) {
      const { error: enrollmentError } = await supabase
        .from("enrollments")
        .update({ status: "canceled" })
        .eq("user_id", userId)
        .eq("course_id", payment.course_id);
      if (enrollmentError) throw enrollmentError;
    }
  }

  return updated;
}

async function cancelOwnUnpaidBook(supabase, { email, orderId }) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail || !orderId) throw new Error("Brak danych zamówienia.");
  const { data: order, error } = await supabase
    .from("book_orders")
    .select("id, email, status")
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw error;
  if (!order || String(order.email || "").trim().toLowerCase() !== cleanEmail) {
    throw new Error("Nie znaleziono zamówienia.");
  }
  if (["paid", "shipped", "completed"].includes(order.status)) {
    throw new Error("Opłaconego zamówienia nie można anulować.");
  }
  if (order.status === "canceled") throw new Error("To zamówienie jest już anulowane.");
  if (!isUnpaidBookStatus(order.status)) throw new Error("Tego zamówienia nie można anulować.");

  const { data: updated, error: updateError } = await supabase
    .from("book_orders")
    .update({ status: "canceled" })
    .eq("id", order.id)
    .in("status", UNPAID_BOOK)
    .select("id, status")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!updated) throw new Error("Nie udało się anulować zamówienia.");
  return updated;
}

module.exports = {
  UNPAID_COURSE,
  UNPAID_BOOK,
  isUnpaidCourseStatus,
  isUnpaidBookStatus,
  cancelOwnUnpaidCourse,
  cancelOwnUnpaidBook,
};
