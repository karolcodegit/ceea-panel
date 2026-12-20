// services/notify.js — powiadomienia zespołu w panelu (bez maili organizatora)
const supabase = require("../config/supabase");
const { defaultNotificationLink } = require("./notificationLinks");

async function notify({ type, title, body = "", link = null }) {
  const { error } = await supabase.from("notifications").insert({
    type,
    title,
    body,
    link: defaultNotificationLink(type, link),
  });
  if (error) console.error("notify:", error.message);
}

module.exports = { notify };