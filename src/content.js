/**
 * Content script for Twitter Auto Cleaner.
 * Injected into X/Twitter pages to handle tweet deletion, unliking, unreposting, and reply deletion.
 */

// Delay constants (in ms)
const BUTTON_CLICK_DELAY = 500;
const SCROLL_VIEW_DELAY = 200;
const CONFIRM_DELAY = 300;
const LOAD_NEW_TWEETS_DELAY = 1000;

// DOM utility functions
const qs = (selector, node = document) => node.querySelector(selector);
const qsa = (selector, node = document) => node.querySelectorAll(selector);
const scrollToBottom = () => window.scrollTo(0, document.body.scrollHeight);
const scrollToTweet = (element) => element.scrollIntoView({ behavior: 'smooth', block: 'center' });

// Debug logging helpers
const DEBUG = true;
const LOG_PREFIX = '[TwitterCleaner]';
const debugLog = (...args) => {
  if (DEBUG) console.log(LOG_PREFIX, ...args);
};
const debugWarn = (...args) => {
  if (DEBUG) console.warn(LOG_PREFIX, ...args);
};
const countNodes = (selector, root = document) => root.querySelectorAll(selector).length;
const loggedTargetUserMisses = new WeakSet();
let lastSnapshotSignature = '';
let lastSnapshotTime = 0;

/**
 * Counts spans indicating a repost entry on the current page.
 *
 * @returns {number} Number of spans whose text includes You reposted.
 */
function getRepostedSpanCount() {
  return Array.from(qsa('span')).filter((span) => span.textContent && span.textContent.includes('You reposted')).length;
}

/**
 * Normalizes a profile href to a lowercase path without trailing slashes.
 *
 * @param {string|null} href - Href attribute value.
 *
 * @returns {string} Normalized pathname.
 */
function normalizeProfilePath(href) {
  if (!href) {
    return '';
  }
  try {
    return new URL(href, location.origin).pathname.replace(/\/+$/, '').toLowerCase();
  } catch {
    return String(href).split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Checks whether a span begins with the target handle as a standalone token.
 *
 * @param {Element} span - Span element to inspect.
 * @param {string} targetHandle - Full handle including the leading @.
 *
 * @returns {boolean} True if the span text starts with the target handle token.
 */
function spanMatchesHandle(span, targetHandle) {
  const text = span.textContent ? span.textContent.trim().toLowerCase() : '';
  const handle = targetHandle.toLowerCase();
  if (!text.startsWith(handle)) {
    return false;
  }
  const nextChar = text.charAt(handle.length);
  return nextChar === '' || /[^a-z0-9_]/i.test(nextChar);
}

/**
 * Returns the tweet permalink from either the legacy <time> element or the new timestamp link.
 *
 * @param {Element} article - Article element.
 *
 * @returns {string} Tweet href or empty string.
 */
function getTweetUrl(article) {
  const statusLink = qs('a[id$="-time"], a[href*="/status/"]', article);
  if (statusLink) {
    return statusLink.getAttribute('href') || '';
  }
  return qs('time', article)?.parentElement?.getAttribute('href') || '';
}

/**
 * Returns the tweet date string from either the legacy <time> element or the new timestamp link.
 *
 * @param {Element} article - Article element.
 *
 * @returns {string} Tweet date or empty string.
 */
function getTweetDate(article) {
  const timeElement = qs('time', article);
  if (timeElement) {
    return timeElement.getAttribute('datetime') || timeElement.textContent || '';
  }
  const statusLink = qs('a[id$="-time"], a[href*="/status/"]', article);
  return statusLink ? (statusLink.textContent || '').trim() : '';
}

/**
 * Returns tweet text from the legacy test id or a fallback language block.
 *
 * @param {Element} article - Article element.
 *
 * @returns {string} Tweet text or empty string.
 */
function getTweetText(article) {
  const legacy = qs('[data-testid="tweetText"]', article);
  if (legacy) {
    return legacy.textContent || '';
  }
  const fallback = qs('[lang][dir="auto"]', article);
  return fallback ? (fallback.textContent || '').trim() : '';
}

/**
 * Finds like buttons that are currently in the liked state across old and new markup.
 *
 * @returns {Element[]} Liked tweet buttons.
 */
function getUnlikeButtons() {
  const newButtons = Array.from(qsa('[data-engagement-action="like"] button')).filter((button) => {
    const pressed = button.getAttribute('aria-pressed');
    const label = button.getAttribute('aria-label') || '';
    return pressed === 'true' || /\b(unlike|liked)\b/i.test(label);
  });
  const legacyButtons = Array.from(qsa('[data-testid="unlike"]'));
  return [...new Set([...legacyButtons, ...newButtons])];
}

/**
 * Finds repost buttons that are currently in the reposted state across old and new markup.
 *
 * @returns {Element[]} Reposted tweet buttons.
 */
function getUnrepostButtons() {
  const newButtons = Array.from(qsa('[data-engagement-action="retweet"] button')).filter((button) => {
    const pressed = button.getAttribute('aria-pressed');
    const label = button.getAttribute('aria-label') || '';
    return pressed === 'true' || /\b(reposted|unrepost|undo repost)\b/i.test(label);
  });
  const legacyButtons = Array.from(qsa('[data-testid="unretweet"]'));
  const repostedArticles = Array.from(qsa('span'))
    .filter((span) => span.textContent && span.textContent.includes('You reposted'))
    .map((span) => span.closest('article'))
    .filter(Boolean);
  const buttonsFromSpans = repostedArticles
    .map((article) =>
      qs(
        '[data-engagement-action="retweet"] button[aria-pressed="true"], [data-engagement-action="retweet"] button, [data-testid="unretweet"]',
        article
      )
    )
    .filter(Boolean);
  return [...new Set([...legacyButtons, ...newButtons, ...buttonsFromSpans])];
}

/**
 * Finds the delete confirmation button in legacy or new dialog markup.
 *
 * @returns {Element|null} Confirmation button if present.
 */
function findDeleteConfirmButton() {
  const legacy = qs('[data-testid="confirmationSheetConfirm"]');
  if (legacy) {
    return legacy;
  }
  const dialogs = qsa('[role="alertdialog"], [role="dialog"]');
  for (const dialog of dialogs) {
    const buttons = Array.from(qsa('button', dialog));
    const match = buttons.find((button) => {
      const text = (button.textContent || '').trim();
      const aria = (button.getAttribute('aria-label') || '').trim();
      return /^delete$/i.test(text) || /^delete$/i.test(aria);
    });
    if (match) {
      return match;
    }
  }
  return null;
}

/**
 * Finds the unrepost confirmation item or button in legacy or new menu markup.
 *
 * @returns {Element|null} Unrepost confirmation element if present.
 */
function findUnrepostConfirmButton() {
  const legacy = qs('[data-testid="unretweetConfirm"]');
  if (legacy) {
    return legacy;
  }
  const menuItems = Array.from(qsa('[role="menuitem"], [role="menu"] button'));
  return (
    menuItems.find((item) => {
      const text = (item.textContent || '').trim();
      return /undo repost|unrepost|remove repost/i.test(text);
    }) || null
  );
}

/**
 * Explains why an article matches or does not match the target user.
 *
 * @param {Element} tweetElement - Article element to inspect.
 *
 * @returns {object} Match result with a diagnostic reason and supporting details.
 */
function diagnoseTargetUserTweet(tweetElement) {
  if (!TARGET_USERNAME) {
    return {
      match: false,
      reason: 'TARGET_USERNAME is empty (twitterUsername was not loaded from chrome.storage.local)',
    };
  }

  const targetHandle = `@${TARGET_USERNAME}`;
  const targetPath = `/${TARGET_USERNAME}`.toLowerCase();
  const userNameContainer = qs('[data-testid="User-Name"], [id$="-author"]', tweetElement);
  const headerRoot = userNameContainer || tweetElement;
  const allLinks = Array.from(qsa('a[href]', tweetElement));
  const profileLinks = allLinks.filter((a) => normalizeProfilePath(a.getAttribute('href')) === targetPath);
  const allSpans = Array.from(qsa('span', tweetElement));
  const handleSpans = allSpans.filter((span) => spanMatchesHandle(span, targetHandle));
  const handleCandidates = [
    ...new Set(allSpans.map((s) => (s.textContent ? s.textContent.trim() : '')).filter((text) => text.startsWith('@'))),
  ].slice(0, 8);

  const profileLinkInHeader = profileLinks.find((a) => userNameContainer && userNameContainer.contains(a));
  if (profileLinkInHeader) {
    return { match: true, reason: 'profile link inside [data-testid="User-Name"]' };
  }

  if (userNameContainer && handleSpans.some((span) => userNameContainer.contains(span))) {
    return { match: true, reason: `handle span "${targetHandle}" inside [data-testid="User-Name"]` };
  }

  const tweetText = qs('[data-testid="tweetText"]', tweetElement);
  const profileLinkOutsideText = profileLinks.find((a) => !a.closest('[data-testid="tweetText"]'));
  if (profileLinkOutsideText) {
    return {
      match: true,
      reason: userNameContainer
        ? 'profile link found in article outside [data-testid="User-Name"]'
        : '[data-testid="User-Name"] missing; profile link found in article',
    };
  }

  const headerHandleSpan = allSpans.find(
    (span) => spanMatchesHandle(span, targetHandle) && !(tweetText && tweetText.contains(span))
  );
  if (headerHandleSpan) {
    return {
      match: true,
      reason: userNameContainer
        ? 'handle span found in article outside link chain'
        : '[data-testid="User-Name"] missing; handle span found in article header',
    };
  }

  return {
    match: false,
    reason: `no profile link for "${targetPath}" and no handle span "${targetHandle}" outside tweet text`,
    userNameContainerFound: Boolean(userNameContainer),
    profileLinksFound: profileLinks.map((a) => a.getAttribute('href')),
    handleSpansFound: handleSpans.length,
    handleCandidates,
    headerSpanSample: Array.from(qsa('span', headerRoot))
      .map((s) => (s.textContent ? s.textContent.trim() : ''))
      .filter(Boolean)
      .slice(0, 8),
    tweetTextFound: Boolean(tweetText),
  };
}

/**
 * Collects author details for the first few articles on the page.
 *
 * @param {number} limit - Maximum number of articles to inspect.
 *
 * @returns {Array<object>} Diagnostic details per article.
 */
function collectAuthorDiagnostics(limit = 5) {
  return Array.from(qsa('article'))
    .slice(0, limit)
    .map((article, index) => {
      const userName = qs('[data-testid="User-Name"], [id$="-author"]', article);
      const scope = userName || article;
      const links = Array.from(qsa('a[href]', scope))
        .map((a) => a.getAttribute('href'))
        .slice(0, 12);
      const spans = Array.from(qsa('span', scope))
        .map((s) => (s.textContent ? s.textContent.trim() : ''))
        .filter(Boolean)
        .slice(0, 10);
      return { index, userNameFound: Boolean(userName), links, spans, targetMatch: diagnoseTargetUserTweet(article) };
    });
}

/**
 * Logs a snapshot of relevant selector counts and author diagnostics.
 * Suppresses duplicate snapshots within five seconds to keep the console readable.
 *
 * @param {string} action - Current action name.
 * @param {object} extra - Extra details to include in the log entry.
 */
function logDomSnapshot(action, extra = {}) {
  const snapshot = {
    url: location.href,
    targetUsername: TARGET_USERNAME || '(empty)',
    articles: countNodes('article'),
    tweetArticles: countNodes('article[data-testid="tweet"]'),
    authorBlocksById: countNodes('[id$="-author"]'),
    moreButtonsAriaLabel: countNodes('[aria-label="More"]'),
    caretButtons: countNodes('[data-testid="caret"]'),
    unlikeButtonsLegacy: countNodes('[data-testid="unlike"]'),
    likeButtonsLegacy: countNodes('[data-testid="like"]'),
    likeActionButtons: countNodes('[data-engagement-action="like"] button'),
    likePressedButtons: countNodes('[data-engagement-action="like"] button[aria-pressed="true"]'),
    retweetActionButtons: countNodes('[data-engagement-action="retweet"] button'),
    retweetPressedButtons: countNodes('[data-engagement-action="retweet"] button[aria-pressed="true"]'),
    unretweetButtonsLegacy: countNodes('[data-testid="unretweet"]'),
    retweetButtonsLegacy: countNodes('[data-testid="retweet"]'),
    tweetTextBlocks: countNodes('[data-testid="tweetText"]'),
    userNameBlocksLegacy: countNodes('[data-testid="User-Name"]'),
    youRepostedSpans: getRepostedSpanCount(),
    likeButtonLabels: Array.from(qsa('[data-engagement-action="like"] button'))
      .slice(0, 5)
      .map((button) => `${button.getAttribute('aria-pressed')}:${button.getAttribute('aria-label')}`),
    retweetButtonLabels: Array.from(qsa('[data-engagement-action="retweet"] button'))
      .slice(0, 5)
      .map((button) => `${button.getAttribute('aria-pressed')}:${button.getAttribute('aria-label')}`),
  };

  const signature = JSON.stringify([action, snapshot, extra]);
  const now = Date.now();
  if (signature === lastSnapshotSignature && now - lastSnapshotTime < 5000) {
    return;
  }

  lastSnapshotSignature = signature;
  lastSnapshotTime = now;

  debugLog(`[${action}] DOM snapshot`, snapshot, extra);
  const authors = collectAuthorDiagnostics();
  if (authors.length > 0) {
    debugLog(`[${action}] Author diagnostics (first ${authors.length} articles)`, authors);
  }
}

let deletionInterval = null;
let actionInterval = null;
let unfollowObserver = null;
let unfollowObserverActive = false;
/** @type {{ deleted: number, found: number }} */
let twitterDeleterStats = { deleted: 0, found: 0 };
/** @type {Array<{ date: string, text: string, likes: string, retweets: string, url: string }>} */
let deletedTweets = [];
/** @type {Array<{ date: string, text: string, url: string }>} */
let deletedReplies = [];
/** @type {{ unlikes: number, foundLikes: number, unreposts: number, foundReposts: number, repliesDeleted: number, repliesFound: number }} */
let actionStats = {
  unlikes: 0,
  foundLikes: 0,
  unreposts: 0,
  foundReposts: 0,
  repliesDeleted: 0,
  repliesFound: 0,
  unfollowed: 0,
  foundFollow: 0,
};
/** @type {string|null} */
let currentAction = null;

let TARGET_USERNAME = '';
chrome.storage.local.get(['twitterUsername'], (result) => {
  // Check if twitterUsername exists in storage
  if (result.twitterUsername) {
    TARGET_USERNAME = result.twitterUsername;
  }
  debugLog('Content script loaded; TARGET_USERNAME =', TARGET_USERNAME || '(empty)', 'url =', location.href);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  debugLog('Message received:', message && message.action, 'currentAction =', currentAction, 'url =', location.href);
  switch (message.action) {
    case 'startDelete':
      startDeletion();
      sendResponse({ status: 'started', action: 'delete' });
      break;
    case 'startUnlike':
      startUnliking();
      sendResponse({ status: 'started', action: 'unlike' });
      break;
    case 'startUnrepost':
      startUnreposting();
      sendResponse({ status: 'started', action: 'unrepost' });
      break;
    case 'startDeleteReplies':
      startDeletingReplies();
      sendResponse({ status: 'started', action: 'deleteReplies' });
      break;
    case 'startUnfollow':
      startUnfollowing();
      sendResponse({ status: 'started', action: 'unfollow' });
      break;
    case 'stop':
      stopAll();
      sendResponse({ status: 'stopped' });
      break;
    case 'getStats':
      sendResponse(getStats());
      break;
    case 'getDeletedTweets':
      sendResponse({ deletedTweets: [...deletedTweets] });
      break;
  }
  return true;
});

/**
 * Returns aggregated statistics for the popup UI.
 * Includes current action, tweet deletion counts, and action-specific metrics.
 *
 * @returns {{ currentAction: string|null, twitterDeleterStats: { deleted: number, found: number }, actionStats: object, deletedTweetsCount: number, deletedRepliesCount: number }} Aggregated statistics for the popup UI.
 */
function getStats() {
  return {
    currentAction,
    twitterDeleterStats: { ...twitterDeleterStats },
    actionStats: { ...actionStats },
    deletedTweetsCount: deletedTweets.length,
    deletedRepliesCount: deletedReplies.length,
  };
}

/**
 * Stops any active deletion or action loops and resets state.
 * Clears interval/timeout identifiers and flags, then clears the current action.
 */
function stopAll() {
  // Check if deletion interval is active
  if (deletionInterval) {
    // Clear interval if numeric ID, otherwise just reset flag
    clearInterval(deletionInterval);
    deletionInterval = false;
  }

  // Check if action interval is active
  if (actionInterval) {
    // Clear both interval and timeout IDs; also handle boolean flag for recursive loop
    clearTimeout(actionInterval);
    actionInterval = false; // stop recursive process if it's a boolean flag
  }
  stopUnfollowObserver();
  currentAction = null;
}

function checkAndClickUnfollowConfirm() {
  const alertDialog = qs('[role="alertdialog"]');
  if (!alertDialog) {
    return false;
  }

  const confirmButton = qs('button[data-testid="confirmationSheetConfirm"][role="button"]', alertDialog);
  if (!confirmButton) {
    return false;
  }

  const isVisible = confirmButton.offsetParent !== null;
  const isEnabled = !confirmButton.disabled;

  if (isVisible && isEnabled) {
    setTimeout(() => {
      try {
        confirmButton.click();
        actionStats.unfollowed++;
      } catch (error) {
        console.error('Error clicking unfollow confirmation:', error);
      }
    }, BUTTON_CLICK_DELAY);
    return true;
  }

  return false;
}

function startUnfollowObserver() {
  if (unfollowObserverActive) {
    return;
  }

  checkAndClickUnfollowConfirm();

  unfollowObserver = new MutationObserver(() => {
    if (!actionInterval || currentAction !== 'unfollow') {
      return;
    }
    checkAndClickUnfollowConfirm();
  });

  unfollowObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['role', 'data-testid', 'disabled', 'style', 'class'],
  });
  unfollowObserverActive = true;
}

function stopUnfollowObserver() {
  if (unfollowObserver) {
    unfollowObserver.disconnect();
    unfollowObserver = null;
  }
  if (unfollowObserverActive) {
    unfollowObserverActive = false;
  }
}

/**
 * Determines whether a tweet element belongs to the configured target user.
 *
 * @param {Element} tweetElement - The tweet DOM element to inspect.
 *
 * @returns {boolean} True if the tweet is authored by the TARGET_USERNAME.
 */
function isTargetUserTweet(tweetElement) {
  const result = diagnoseTargetUserTweet(tweetElement);
  if (!result.match && !loggedTargetUserMisses.has(tweetElement)) {
    loggedTargetUserMisses.add(tweetElement);
    debugWarn('isTargetUserTweet: rejected article', result);
  }
  return result.match;
}

/**
 * Initiates the recursive tweet deletion process for the target user's tweets.
 * Sets up a flag and begins an async loop that scans for "More" buttons,
 * clicks through delete menus, confirms deletion, and scrolls to load more.
 * The loop recurses with a delay to continue until stopped.
 */
function startDeletion() {
  if (deletionInterval || actionInterval) {
    debugWarn('[delete] Ignored start request because an action is already running', {
      deletionInterval,
      actionInterval,
      currentAction,
    });
    return;
  }

  currentAction = 'delete';
  debugLog('[delete] Starting deletion', { targetUsername: TARGET_USERNAME || '(empty)', url: location.href });

  twitterDeleterStats = { deleted: 0, found: 0 };
  deletedTweets = [];

  // Recursive async deletion loop using await delay
  deletionInterval = true; // running flag
  const delay = (ms) => new Promise((res) => setTimeout(res, ms));

  const process = async () => {
    // Check if deletion interval is still active
    if (!deletionInterval) {
      return;
    }

    const moreButtons = qsa('[aria-label="More"]');
    twitterDeleterStats.found = moreButtons.length;
    logDomSnapshot('delete', {
      moreButtons: moreButtons.length,
      moreButtonsByTestIdCaret: qsa('[data-testid="caret"]').length,
    });
    debugLog('[delete] Iteration found More buttons:', moreButtons.length);

    for (const button of moreButtons) {
      // Check if deletion interval is still active
      if (!deletionInterval) {
        return;
      }

      try {
        const tweetElement = button.closest('article');

        // Check if tweet element exists
        if (!tweetElement) {
          debugWarn('[delete] More button has no ancestor <article>; button info:', {
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
            outerHTML: button.outerHTML.slice(0, 200),
          });
          continue;
        }

        // Check if tweet belongs to target user
        if (!isTargetUserTweet(tweetElement)) {
          continue;
        }

        // Capture tweet metadata before deletion
        const likeButton = qs('[data-engagement-action="like"] button, [data-testid="like"]', tweetElement);
        const retweetButton = qs('[data-engagement-action="retweet"] button, [data-testid="retweet"]', tweetElement);
        const tweetData = {
          date: getTweetDate(tweetElement),
          text: getTweetText(tweetElement),
          likes: likeButton?.getAttribute('aria-label') || likeButton?.textContent || '0',
          retweets: retweetButton?.getAttribute('aria-label') || retweetButton?.textContent || '0',
          url: getTweetUrl(tweetElement),
        };

        button.click();
        await delay(BUTTON_CLICK_DELAY);

        const menuItems = qsa('[role="menuitem"]');
        const deleteButton = Array.from(menuItems).find((item) => item.textContent.includes('Delete'));
        debugLog('[delete] Opened More menu', {
          menuItemCount: menuItems.length,
          menuItemTexts: Array.from(menuItems)
            .map((item) => (item.textContent || '').trim())
            .slice(0, 10),
          deleteButtonFound: Boolean(deleteButton),
          tweetUrl: tweetData.url,
        });

        // Check if delete button exists in menu
        if (deleteButton) {
          // Ensure tweet is in view before deletion
          scrollToTweet(tweetElement);
          await delay(SCROLL_VIEW_DELAY);
          deleteButton.click();
          await delay(CONFIRM_DELAY);

          const confirmButton = findDeleteConfirmButton();
          // Confirm deletion action
          if (confirmButton) {
            confirmButton.click();
            twitterDeleterStats.deleted++;
            deletedTweets.push(tweetData);
            debugLog('[delete] Deleted tweet:', tweetData.url || tweetData.text.slice(0, 60));
          } else {
            debugWarn('[delete] Delete confirmation button not found after clicking Delete', {
              dialogCount: qsa('[role="dialog"]').length,
              alertDialogCount: qsa('[role="alertdialog"]').length,
              dialogButtons: Array.from(qsa('[role="dialog"] button, [role="alertdialog"] button')).map((btn) => ({
                text: (btn.textContent || '').trim().slice(0, 40),
                ariaLabel: btn.getAttribute('aria-label'),
                testId: btn.getAttribute('data-testid'),
              })),
              tweetUrl: tweetData.url,
            });
          }
        } else {
          debugWarn('[delete] Delete menu item not found in More menu', {
            menuItemTexts: Array.from(menuItems)
              .map((item) => (item.textContent || '').trim())
              .slice(0, 10),
            tweetUrl: tweetData.url,
          });
        }
      } catch (error) {
        console.error('Error during deletion:', error);
      }
    }

    // Load more tweets if no more actions available
    if (moreButtons.length === 0) {
      debugLog('[delete] No More buttons found; scrolling to bottom');
      scrollToBottom();
    }

    // Wait before next iteration
    await delay(LOAD_NEW_TWEETS_DELAY);
    await process();
  };

  // Start recursion
  process();
}

/**
 * Starts the recursive unlike process.
 * Finds unlike buttons, clicks them, updates stats, and recurses.
 */
function startUnliking() {
  currentAction = 'unlike';
  debugLog('[unlike] Starting unliking', { targetUsername: TARGET_USERNAME || '(empty)', url: location.href });

  actionStats = { ...actionStats, unlikes: 0, foundLikes: 0 };

  // Recursive async unlike loop using await delay
  actionInterval = true;

  const delay = (ms) => new Promise((res) => setTimeout(res, ms));
  const process = async () => {
    if (!actionInterval) {
      return;
    }

    // Find all unlike buttons currently in view
    const likeButtons = getUnlikeButtons();
    actionStats.foundLikes = likeButtons.length;
    logDomSnapshot('unlike', {
      unlikeButtonsMatched: likeButtons.length,
      legacyUnlikeButtons: qsa('[data-testid="unlike"]').length,
      pressedLikeButtons: qsa('[data-engagement-action="like"] button[aria-pressed="true"]').length,
    });
    debugLog('[unlike] Iteration found unlike buttons:', likeButtons.length);

    for (const button of likeButtons) {
      if (!actionInterval) {
        return;
      }

      try {
        const tweetElement = button.closest('article');
        // Scroll tweet into view before action
        if (tweetElement) {
          scrollToTweet(tweetElement);
          await delay(SCROLL_VIEW_DELAY);
        } else {
          debugWarn('[unlike] Unlike button has no ancestor <article>', {
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
          });
        }

        // Perform unlike action
        debugLog('[unlike] Clicking unlike button', {
          ariaLabel: button.getAttribute('aria-label'),
          ariaPressed: button.getAttribute('aria-pressed'),
          testId: button.getAttribute('data-testid'),
          tweetUrl: tweetElement ? getTweetUrl(tweetElement) : '',
        });
        button.click();
        actionStats.unlikes++;
        await delay(BUTTON_CLICK_DELAY);
      } catch (error) {
        console.error('Error during unlike:', error);
      }
    }

    // Load more tweets if no like buttons found
    if (likeButtons.length === 0) {
      debugLog('[unlike] No unlike buttons found; scrolling to bottom');
      scrollToBottom();
    }

    // Wait before next iteration
    await delay(LOAD_NEW_TWEETS_DELAY);
    await process();
  };

  // Start the recursive process
  process();
}

/**
 * Starts the recursive unrepost (unretweet) process.
 * Finds unretweet buttons, triggers them, confirms the action, updates stats,
 * scrolls for additional content, and recurses with a delay.
 */
function startUnreposting() {
  if (deletionInterval || actionInterval) {
    debugWarn('[unrepost] Ignored start request because an action is already running', {
      deletionInterval,
      actionInterval,
      currentAction,
    });
    return;
  }

  currentAction = 'unrepost';
  debugLog('[unrepost] Starting unreposting', { targetUsername: TARGET_USERNAME || '(empty)', url: location.href });

  actionStats = { ...actionStats, unreposts: 0, foundReposts: 0 };

  // Recursive async unrepost loop using await delay
  actionInterval = true;

  const delay = (ms) => new Promise((res) => setTimeout(res, ms));
  const process = async () => {
    if (!actionInterval) {
      return;
    }

    // Locate reposted tweets in both legacy and new markup
    const repostSpans = Array.from(qsa('span')).filter((s) => s.textContent && s.textContent.includes('You reposted'));
    const repostButtons = getUnrepostButtons();
    actionStats.foundReposts = repostButtons.length;
    logDomSnapshot('unrepost', { repostSpans: repostSpans.length, repostButtons: repostButtons.length });
    debugLog('[unrepost] Detection result', {
      repostSpans: repostSpans.length,
      repostButtons: repostButtons.length,
      sampleSpanTexts: repostSpans.map((span) => (span.textContent || '').trim()).slice(0, 5),
      buttonDetails: repostButtons
        .slice(0, 5)
        .map((button) => ({
          ariaLabel: button.getAttribute('aria-label'),
          ariaPressed: button.getAttribute('aria-pressed'),
          testId: button.getAttribute('data-testid'),
        })),
    });

    for (const button of repostButtons) {
      if (!actionInterval) {
        return;
      }

      try {
        const tweetElement = button.closest('article');
        if (tweetElement) {
          scrollToTweet(tweetElement);
          await delay(SCROLL_VIEW_DELAY);
        }

        // Log unrepost action
        debugLog('[unrepost] Clicking unretweet button', {
          ariaLabel: button.getAttribute('aria-label'),
          ariaPressed: button.getAttribute('aria-pressed'),
          testId: button.getAttribute('data-testid'),
          tweetUrl: tweetElement ? getTweetUrl(tweetElement) : '',
        });
        button.click();
        await delay(BUTTON_CLICK_DELAY);
        const confirmButton = findUnrepostConfirmButton();

        // Confirm unrepost action
        if (confirmButton) {
          confirmButton.click();
          actionStats.unreposts++;
          debugLog(
            '[unrepost] Confirmed unrepost via',
            (confirmButton.textContent || '').trim() || confirmButton.getAttribute('data-testid')
          );
        } else if (button.getAttribute('aria-pressed') === 'false' && qsa('[role="menu"]').length === 0) {
          actionStats.unreposts++;
          debugLog('[unrepost] Button toggled directly without confirmation menu');
        } else {
          debugWarn('[unrepost] Unrepost confirmation not found after clicking retweet button', {
            menuItemTexts: Array.from(qsa('[role="menuitem"]'))
              .map((item) => (item.textContent || '').trim())
              .slice(0, 10),
            dialogCount: qsa('[role="dialog"]').length,
            menuOpen: qsa('[role="menu"]').length > 0,
            ariaPressedAfterClick: button.getAttribute('aria-pressed'),
            ariaLabelAfterClick: button.getAttribute('aria-label'),
          });
        }

        await delay(CONFIRM_DELAY);
      } catch (error) {
        console.error('Error during unrepost:', error);
      }
    }

    // Load more tweets if no repost buttons found
    if (repostButtons.length === 0) {
      debugLog('[unrepost] No repost buttons found; scrolling to bottom');
      scrollToBottom();
    }

    // Wait before next iteration
    await delay(LOAD_NEW_TWEETS_DELAY);
    await process();
  };

  // Start the recursive process
  process();
}

/**
 * Launches a recursive process to delete reply tweets authored by the target user.
 * It searches for "More" buttons on reply tweets, opens the delete menu,
 * confirms deletion, records statistics, scrolls when none are found,
 * and repeats after a delay.
 */
function startDeletingReplies() {
  if (deletionInterval || actionInterval) {
    debugWarn('[deleteReplies] Ignored start request because an action is already running', {
      deletionInterval,
      actionInterval,
      currentAction,
    });
    return;
  }

  currentAction = 'deleteReplies';
  debugLog('[deleteReplies] Starting reply deletion', {
    targetUsername: TARGET_USERNAME || '(empty)',
    url: location.href,
  });

  // Initialize reply deletion statistics
  actionStats = { ...actionStats, repliesDeleted: 0, repliesFound: 0 };
  deletedReplies = [];

  // Use a recursive async function with await delay instead of setTimeout intervals
  actionInterval = true; // act as a running flag
  const delay = (ms) => new Promise((res) => setTimeout(res, ms));

  const process = async () => {
    // Check if action interval is still active
    if (!actionInterval) {
      return;
    }

    // Find all "More" buttons on reply tweets
    const moreButtons = qsa('[aria-label="More"]');
    const replyTweets = Array.from(moreButtons).filter((button) => {
      const tweetElement = button.closest('article');

      // Check if tweet element exists
      if (!tweetElement) {
        return false;
      }

      // Check if tweet belongs to target user
      if (!isTargetUserTweet(tweetElement)) {
        return false;
      }

      return true;
    });

    actionStats.repliesFound = replyTweets.length;
    logDomSnapshot('deleteReplies', { moreButtons: moreButtons.length, replyTweets: replyTweets.length });
    debugLog('[deleteReplies] Iteration detection', {
      moreButtons: moreButtons.length,
      replyTweetsForTarget: replyTweets.length,
    });

    for (const button of replyTweets) {
      if (!actionInterval) {
        return;
      }

      try {
        const tweetElement = button.closest('article');
        // Capture reply tweet metadata before deletion
        const replyData = {
          date: getTweetDate(tweetElement),
          text: getTweetText(tweetElement),
          url: getTweetUrl(tweetElement),
        };

        button.click();
        await delay(BUTTON_CLICK_DELAY);
        const menuItems = qsa('[role="menuitem"]');
        const deleteButton = Array.from(menuItems).find((item) => item.textContent.includes('Delete'));
        debugLog('[deleteReplies] Opened More menu', {
          menuItemCount: menuItems.length,
          menuItemTexts: Array.from(menuItems)
            .map((item) => (item.textContent || '').trim())
            .slice(0, 10),
          deleteButtonFound: Boolean(deleteButton),
          replyUrl: replyData.url,
        });

        // Check if delete button exists in menu
        if (deleteButton) {
          // Scroll tweet into view before initiating delete action
          scrollToTweet(tweetElement);
          await delay(SCROLL_VIEW_DELAY);

          deleteButton.click();
          await delay(CONFIRM_DELAY);

          const confirmButton = findDeleteConfirmButton();
          // Confirm deletion action
          if (confirmButton) {
            confirmButton.click();
            actionStats.repliesDeleted++;
            deletedReplies.push(replyData);
            debugLog('[deleteReplies] Deleted reply:', replyData.url || replyData.text.slice(0, 60));
          } else {
            debugWarn('[deleteReplies] Delete confirmation button not found after clicking Delete', {
              dialogCount: qsa('[role="dialog"]').length,
              alertDialogCount: qsa('[role="alertdialog"]').length,
              dialogButtons: Array.from(qsa('[role="dialog"] button, [role="alertdialog"] button')).map((btn) => ({
                text: (btn.textContent || '').trim().slice(0, 40),
                ariaLabel: btn.getAttribute('aria-label'),
                testId: btn.getAttribute('data-testid'),
              })),
              replyUrl: replyData.url,
            });
          }
        } else {
          debugWarn('[deleteReplies] Delete menu item not found in More menu', {
            menuItemTexts: Array.from(menuItems)
              .map((item) => (item.textContent || '').trim())
              .slice(0, 10),
            replyUrl: replyData.url,
          });
        }

        await delay(BUTTON_CLICK_DELAY);
      } catch (error) {
        console.error('Error during reply deletion:', error);
      }
    }

    // Load more tweets if no reply buttons found
    if (replyTweets.length === 0) {
      debugLog('[deleteReplies] No reply delete buttons found; scrolling to bottom');
      scrollToBottom();
    }

    // Wait before next iteration
    await delay(LOAD_NEW_TWEETS_DELAY);
    await process();
  };

  // Start the recursive process
  process();
}

/**
 * Starts manual-assist unfollow mode.
 * User clicks unfollow manually; observer confirms dialog when it appears.
 */
function startUnfollowing() {
  if (deletionInterval || actionInterval) {
    debugWarn('[unfollow] Ignored start request because an action is already running', {
      deletionInterval,
      actionInterval,
      currentAction,
    });
    return;
  }

  currentAction = 'unfollow';
  debugLog('[unfollow] Starting unfollow observer', {
    targetUsername: TARGET_USERNAME || '(empty)',
    url: location.href,
  });
  actionStats = { ...actionStats, unfollowed: 0, foundFollow: 0 };
  actionInterval = true;
  startUnfollowObserver();
}
