(function () {
  'use strict';

  var copyBtn = document.getElementById('btn-copy-go');
  var codeEl = document.getElementById('equifax-coupon-code');
  var statusEl = document.getElementById('copy-status');
  var modal = document.getElementById('equifax-modal');
  var modalClose = document.getElementById('equifax-modal-close');
  var modalBackdrop = document.getElementById('equifax-modal-backdrop');
  var heroCta = document.getElementById('equifax-hero-cta');
  var continueLink = document.getElementById('btn-continue-equifax');
  var lastFocus = null;
  var focusables = [];

  function showStatus(text, showContinue) {
    if (!statusEl) return;
    if (!text) {
      statusEl.hidden = true;
      statusEl.textContent = '';
    } else {
      statusEl.textContent = text;
      statusEl.hidden = false;
    }
    if (continueLink) {
      continueLink.hidden = !showContinue;
    }
  }

  function postEvent(eventName) {
    var body = JSON.stringify({ event_name: eventName });
    try {
      if (navigator.sendBeacon) {
        var blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon('/equifax/v1/event', blob)) {
          return Promise.resolve();
        }
      }
    } catch (_e) {
      /* fail-open */
    }
    return fetch('/equifax/v1/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: body,
      keepalive: true,
    }).catch(function () {
      return undefined;
    });
  }

  function refreshFocusables() {
    if (!modal) return;
    var nodes = modal.querySelectorAll(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    );
    focusables = [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].hidden) continue;
      focusables.push(nodes[i]);
    }
  }

  function openModal() {
    if (!modal) return;
    lastFocus = document.activeElement;
    modal.hidden = false;
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('efx-modal-open');
    showStatus('', false);
    refreshFocusables();
    if (modalClose) {
      modalClose.focus();
    }
  }

  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('efx-modal-open');
    showStatus('', false);
    if (lastFocus && lastFocus.focus) {
      lastFocus.focus();
    }
  }

  function onModalKeydown(ev) {
    if (!modal || modal.hidden) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeModal();
      return;
    }
    if (ev.key !== 'Tab') return;
    refreshFocusables();
    if (!focusables.length) return;
    var first = focusables[0];
    var last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  async function copyCode(code) {
    if (!code) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
        return true;
      }
    } catch (_e) {
      /* fallback below */
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_e2) {
      return false;
    }
  }

  if (heroCta) {
    heroCta.addEventListener('click', function () {
      openModal();
    });
  }

  if (modalClose) {
    modalClose.addEventListener('click', closeModal);
  }
  if (modalBackdrop) {
    modalBackdrop.addEventListener('click', closeModal);
  }
  document.addEventListener('keydown', onModalKeydown);

  if (copyBtn && codeEl) {
    copyBtn.addEventListener('click', async function () {
      showStatus('', false);
      var code = String(codeEl.textContent || '').trim();
      var copied = await copyCode(code);
      if (copied) {
        await postEvent('equifax_coupon_copy');
        window.location.href = '/equifax/out';
        return;
      }
      showStatus(
        'No pudimos copiar el código automáticamente. Seleccionalo y copialo manualmente.',
        true,
      );
      try {
        var range = document.createRange();
        range.selectNodeContents(codeEl);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (_e) {
        /* ignore */
      }
    });
  }
})();