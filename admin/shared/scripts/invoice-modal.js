(function () {
  if (window.__adminInvoiceModalBound) return;
  window.__adminInvoiceModalBound = true;

  function isSafeRelativeAction(action) {
    return typeof action === "string" && action.charAt(0) === "/" && action.indexOf("//") !== 0;
  }

  function getModal() {
    return document.getElementById("invoiceModal");
  }

  function openInvoiceModalFromButton(button) {
    var modal = getModal();
    if (!modal || !button) return;

    var form = modal.querySelector("form");
    var action = button.getAttribute("data-action") || "";
    if (!form || !isSafeRelativeAction(action)) return;

    var nameInput = document.getElementById("mName");
    var nipInput = document.getElementById("mNip");
    var addressInput = document.getElementById("mAddress");

    if (nameInput) nameInput.value = button.getAttribute("data-buyer-name") || "";
    if (nipInput) nipInput.value = button.getAttribute("data-nip") || "";
    if (addressInput) addressInput.value = button.getAttribute("data-address") || "";

    form.setAttribute("action", action);
    modal.classList.remove("hidden");
    if (nameInput && typeof nameInput.focus === "function") nameInput.focus();
  }

  function closeInvoiceModal() {
    var modal = getModal();
    if (modal) modal.classList.add("hidden");
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;

    var openButton = target.closest("[data-open-invoice-modal]");
    if (openButton) {
      openInvoiceModalFromButton(openButton);
      return;
    }

    if (target.closest("[data-close-invoice-modal]")) {
      closeInvoiceModal();
    }
  });

  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") return;
    var modal = getModal();
    if (modal && !modal.classList.contains("hidden")) {
      closeInvoiceModal();
    }
  });
})();
