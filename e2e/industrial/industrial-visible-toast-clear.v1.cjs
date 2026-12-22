'use strict';
// Only dismiss ordinary informational/success notifications using their visible
// close button. Errors and warnings must remain available for investigation.
async function clearNonBlockingToasts(page, { timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout;
  const all = page.locator('[data-sonner-toast]:visible');
  while (await all.count()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Object.assign(new Error('Visible notification did not clear before the action.'), { code: 'TOAST_BLOCKED' });
    // Keep the identity of this notification stable when Sonner reorders the
    // stack or another notification disappears.
    const toast = await all.first().elementHandle();
    if (!toast) continue;
    try {
      const type = await toast.getAttribute('data-type');
      if (['error', 'warning'].includes(type)) {
        throw Object.assign(new Error('An error or warning notification requires review before the action.'), { code: 'TOAST_REVIEW_REQUIRED' });
      }
      if (['success', 'info'].includes(type)) {
        const close = await toast.$('[data-close-button]');
        if (close && await close.isVisible()) {
          try { await close.click({ timeout: Math.min(5000, remaining) }); }
          catch (error) { if (await toast.isVisible()) throw error; }
          finally { await close.dispose(); }
        }
      }
      await toast.waitForElementState('hidden', { timeout: Math.max(1, deadline - Date.now()) });
    } finally { await toast.dispose(); }
  }
}
module.exports = { clearNonBlockingToasts };
