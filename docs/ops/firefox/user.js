// Gator: Firefox settings for the production Mac's Google Messages window.
// Firefox reads this file every time it starts, so these settings stick.
// To undo one: delete its line here, then reset that setting on Firefox's about:config page.

// No "What's New" page after a Firefox update, so Messages stays the front tab.
user_pref("browser.startup.homepage_override.mstone", "ignore");
// No one-time Mozilla promo page at startup either (like the "friends" campaign page).
// Firefox queues those separately from the What's New page. This replaces any queued one
// with one that has already expired, so Firefox skips it.
user_pref("browser.startup.homepage_override.once", "{\"url\":\"\",\"expire\":0}");
// Already off by default; kept so it stays off: no big "welcome to the new Firefox" window.
user_pref("browser.startup.upgradeDialog.enabled", false);
// Start with the home page (Messages) only; do not reopen the last session's tabs.
user_pref("browser.startup.page", 1);
// After a crash, start fresh with Messages instead of a "Restore Session" page.
user_pref("browser.sessionstore.resume_from_crash", false);
// No "Quit Firefox?" or "Close tabs?" boxes: they would block a scripted restart.
user_pref("browser.warnOnQuit", false);
user_pref("browser.warnOnQuitShortcut", false);
user_pref("browser.tabs.warnOnClose", false);
// No "This page is asking you to confirm that you want to leave" boxes either.
user_pref("dom.disable_beforeunload", true);
// Already off; kept here so it stays off: no "make Firefox your default browser" bar.
user_pref("browser.shell.checkDefaultBrowser", false);
