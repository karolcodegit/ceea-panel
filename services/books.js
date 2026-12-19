const crypto = require("crypto");
const newDatocmsId = () => crypto.randomBytes(16).toString("base64url");

async function listBooks(supabase, { q = "", availability = "all", stock = "all" } = {}) {
  const { data, error } = await supabase.from("products").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  const search = q.trim().toLowerCase();
  return (data || []).filter((book) => {
    const matchesSearch = !search || [book.name, book.author, book.publisher].filter(Boolean).join(" ").toLowerCase().includes(search);
    const matchesAvailability = availability === "all" || (availability === "available" ? book.available : !book.available);
    const quantity = Number(book.stock_quantity) || 0;
    const matchesStock = stock === "all" || (stock === "zero" && quantity === 0) || (stock === "low" && quantity > 0 && quantity < 5) || (stock === "ok" && quantity >= 5);
    return matchesSearch && matchesAvailability && matchesStock;
  });
}

async function saveBook(supabase, body) {
  const record = {
    name: (body.name || "").trim(),
    author: (body.author || "").trim(),
    price: parseFloat(String(body.price || "0").replace(",", ".")) || 0,
    year: parseInt(body.year, 10) || null,
    publisher: (body.publisher || "").trim() || null,
    cover_type: (body.cover_type || "").trim() || null,
    image_url: (body.image_url || "").trim() || null,
    additional_info: (body.additional_info || "").trim() || null,
    stock_quantity: Math.max(0, parseInt(body.stock_quantity, 10) || 0),
    available: body.available === "1",
    print_on_demand: body.print_on_demand === "1",
    reprint: body.reprint === "1",
  };
  if (!record.name || !record.author) throw new Error("Tytuł i autor są wymagane");
  if (body.id) {
    const { error } = await supabase.from("products").update(record).eq("id", body.id);
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("products").insert({ ...record, datocms_id: newDatocmsId() });
  if (error) throw error;
  return { created: true };
}

async function deleteBook(supabase, id) {
  const { error } = await supabase.from("products").delete().eq("id", id);
  if (error) throw error;
}

function toExportRows(books) {
  return books.map((book) => ({
    "Tytuł": book.name || "",
    "Autor": book.author || "",
    "Cena (zł)": book.price ?? "",
    "Rok wydania": book.year ?? "",
    "Wydawnictwo": book.publisher || "",
    "Okładka": book.cover_type || "",
    "Stan magazynowy": Number(book.stock_quantity) || 0,
    "Dostępna": book.available ? "Tak" : "Nie",
    "Dodruk": book.reprint ? "Tak" : "Nie",
    "Druk na żądanie": book.print_on_demand ? "Tak" : "Nie",
    "URL okładki": book.image_url || "",
    "Dodatkowe informacje": book.additional_info || "",
  }));
}

function toCsv(rows) {
  if (!rows.length) return "\uFEFF";
  const headers = Object.keys(rows[0]);
  const escapeCell = (value) => {
    const text = String(value ?? "");
    return /["\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return "\uFEFF" + [headers.join(";"), ...rows.map((row) => headers.map((key) => escapeCell(row[key])).join(";"))].join("\n");
}

module.exports = { listBooks, saveBook, deleteBook, toExportRows, toCsv };
