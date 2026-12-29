const secrets = require("./secrets");
const { sanitizeHttpUrl } = require("../utils/safeUrl");

const KEY_NAME_RE = /^[A-Z0-9_.-]+$/;

async function listKeys(supabase) {
  const { data, error } = await supabase
    .from("admin_api_keys")
    .select("id, service, key_name, alias, targets, value_enc, expires_at, last_used_at, created_at, updated_at")
    .order("service", { ascending: true })
    .order("key_name", { ascending: true });
  if (error) throw error;
  return (data || []).map((key) => {
    let masked = "••••••••";
    if (key.value_enc && secrets.isConfigured()) {
      try {
        masked = secrets.mask(secrets.decrypt(key.value_enc));
      } catch {}
    }
    return { ...key, masked };
  });
}

async function getCompany(supabase) {
  const { data, error } = await supabase.from("company_settings").select("*").eq("id", 1).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function saveCompany(supabase, body) {
  const clean = (value) => (value || "").toString().trim() || null;
  const record = {
    id: 1,
    name_company: clean(body.name_company),
    description: clean(body.description),
    street: clean(body.street),
    number_home: clean(body.number_home),
    zip_code: clean(body.zip_code),
    city: clean(body.city),
    email: clean(body.email),
    regon: clean(body.regon),
    nip: clean(body.nip),
    krs: clean(body.krs),
    bank_account_name: clean(body.bank_account_name),
    bank_account: clean(body.bank_account),
    facebook: clean(body.facebook) ? sanitizeHttpUrl(clean(body.facebook)) : null,
    youtube: clean(body.youtube) ? sanitizeHttpUrl(clean(body.youtube)) : null,
    opening_hours: clean(body.opening_hours),
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("company_settings").upsert(record, { onConflict: "id" });
  if (error) throw error;
}

async function addKey(supabase, body, email) {
  if (!secrets.isConfigured()) throw new Error("Brak SECRETS_ENCRYPTION_KEY w env — klucz nie został zapisany.");
  const clean = (value, max = 300) => (value || "").toString().trim().slice(0, max);
  const service = clean(body.service, 40);
  const keyName = clean(body.key_name, 120).toUpperCase().replace(/\s+/g, "_");
  const value = body.value || "";
  if (!service || !keyName || !value) throw new Error("Uzupełnij usługę, nazwę i wartość klucza.");
  if (!KEY_NAME_RE.test(keyName)) {
    throw new Error("Nazwa klucza może zawierać wyłącznie litery A-Z, cyfry oraz znaki _ . -");
  }
  const { error } = await supabase.from("admin_api_keys").insert({
    service,
    key_name: keyName,
    value_enc: secrets.encrypt(value),
    expires_at: body.expires_at || null,
    created_by: email,
    targets: Array.isArray(body.targets) ? body.targets : body.targets ? [body.targets] : [],
    alias: clean(body.alias, 120).toUpperCase().replace(/\s+/g, "_") || null,
  });
  if (error) throw error;
}

async function deleteKey(supabase, id) {
  const { data } = await supabase.from("admin_api_keys").select("key_name").eq("id", id).single();
  const { error } = await supabase.from("admin_api_keys").delete().eq("id", id);
  if (error) throw error;
  return data?.key_name || "";
}

async function getKeyValue(supabase, id) {
  const { data, error } = await supabase.from("admin_api_keys").select("*").eq("id", id).single();
  if (error || !data) throw new Error("Nie znaleziono klucza");
  if (!secrets.isConfigured()) throw new Error("Brak SECRETS_ENCRYPTION_KEY.");
  const value = secrets.decrypt(data.value_enc);
  await supabase.from("admin_api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", id);
  return value;
}

async function getBackup(supabase) {
  const [{ data: users }, { data: enrollments }, { data: materials }] = await Promise.all([
    supabase.from("users").select("id, email, name, surname, phone, created_at"),
    supabase.from("enrollments").select("*"),
    supabase.from("materials").select("*"),
  ]);
  return { exportedAt: new Date().toISOString(), users, enrollments, materials };
}

module.exports = { listKeys, getCompany, saveCompany, addKey, deleteKey, getKeyValue, getBackup };
