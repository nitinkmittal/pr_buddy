// Which PRs need you, under the dashboard's filters. Shared by the dashboard, the sidebar and the status bar count.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PrBuddyLogic = factory();
}(typeof self !== "undefined" ? self : this, () => {
  "use strict";

  const ATTENTION_STATUSES = new Set(["changes_requested", "conflict", "checks_failing", "approved"]);
  const TROUBLE_STATUSES = new Set(["changes_requested", "conflict", "checks_failing"]);
  const DEFAULT_FILTERS = {
    search: "", repos: [], authors: [], dateField: "updated_at", dateRange: "any",
    from: "", to: "", status: "all", hideBots: false, sort: "updated_desc", who: "needs_me",
  };

  function getAgeDays(iso) {
    return (Date.now() - new Date(iso).getTime()) / 86400000;
  }

  function getFilters(ui, tab) {
    return { ...DEFAULT_FILTERS, ...(ui?.filters?.[tab] || {}) };
  }

  // The lasting filters (repos, authors, bots, dates), not the search box or quick filters.
  function getScopeFilters(ui, tab) {
    return { ...getFilters(ui, tab), search: "", who: "all", status: "all" };
  }

  // Other people's PRs: those waiting on my review plus those I've already reviewed.
  function getOthersPrs(state) {
    if (!state) return [];
    const requested = state.to_review.map(pr => ({ ...pr, requested: true }));
    const ids = new Set(requested.map(pr => pr.id));
    return [...requested, ...(state.reviewed || []).filter(pr => !ids.has(pr.id)).map(pr => ({ ...pr, requested: false }))];
  }

  // Where I stand on someone else's PR, from my latest review and the conversations I started.
  function describeMyReview(pr, me) {
    const review = (pr.reviews || []).find(r => r.author === me);
    const mine = (pr.threads || []).filter(t => t.by === me);
    const open = mine.filter(t => !t.resolved);
    // Only replies since my latest review need me; older ones I've already seen and answered with that review.
    const reviewedAt = Date.parse(review?.submitted_at || "") || 0;
    const repliedSince = t => t.last_by === pr.author && (!t.last_at || Date.parse(t.last_at) > reviewedAt);
    const counts = {
      resolved: mine.length - open.length,
      replied: open.filter(t => t.last_by === pr.author).length,
      newReplies: open.filter(repliedSince).length,
      // Code under the comment changed: often fixed without a reply or "resolve".
      changed: open.filter(t => t.last_by !== pr.author && t.outdated).length,
    };
    counts.waiting = open.length - counts.replied - counts.changed;
    const newCommits = Boolean(review?.commit && pr.head_sha && review.commit !== pr.head_sha);
    let stage = "waiting";
    if (pr.requested) stage = review ? "rereview" : "requested";
    else if (counts.newReplies) stage = "replied";
    else if (review?.state === "APPROVED") stage = "approved";
    return { review, total: mine.length, counts, newCommits, stage, needsMe: pr.requested || counts.newReplies > 0 };
  }

  function checkWhoMatch(info, who) {
    if (who === "needs_me") return info.needsMe;
    if (who === "waiting") return !info.needsMe && info.stage !== "approved";
    if (who === "approved") return !info.needsMe && info.stage === "approved";
    return true;
  }

  function checkDateMatch(iso, f) {
    if (f.dateRange === "any" || !iso) return true;
    const age = getAgeDays(iso);
    if (f.dateRange === "older7") return age > 7;
    if (f.dateRange === "custom") {
      const t = new Date(iso).getTime();
      if (f.from && t < new Date(`${f.from}T00:00:00`).getTime()) return false;
      if (f.to && t > new Date(`${f.to}T23:59:59`).getTime()) return false;
      return true;
    }
    return age <= Number(f.dateRange);
  }

  function checkStatusMatch(item, status) {
    if (status === "all" || !item.status) return true;
    if (status === "needs_me") return ATTENTION_STATUSES.has(item.status);
    if (status === "trouble") return TROUBLE_STATUSES.has(item.status);
    return item.status === status;
  }

  // `skip` leaves one filter out, for the counts next to that filter's own options.
  function checkItemMatch(item, f, tab, me, skip) {
    if (f.search) {
      const q = f.search.trim().toLowerCase().replace(/^#/, "");
      const haystack = [item.title, item.repo, item.author, String(item.number), item.event?.message].join(" ").toLowerCase();
      if (q && !haystack.includes(q)) return false;
    }
    if (skip !== "repos" && f.repos.length && !f.repos.includes(item.repo)) return false;
    if (skip !== "authors" && f.authors.length && !f.authors.includes(item.author)) return false;
    if (tab === "others" && f.hideBots && item.is_bot) return false;
    if (!checkDateMatch(tab === "activity" ? item.created_at : item[f.dateField], f)) return false;
    if (tab === "others" && skip !== "who" && !checkWhoMatch(describeMyReview(item, me), f.who)) return false;
    return tab !== "mine" || checkStatusMatch(item, f.status);
  }

  // Others' PRs that need you, within the dashboard's filters, so every count agrees.
  function listNeedsYou(state, ui) {
    const f = getScopeFilters(ui, "others");
    const me = state?.viewer?.login;
    return getOthersPrs(state).filter(pr => checkItemMatch(pr, f, "others", me) && describeMyReview(pr, me).needsMe);
  }

  function listMine(state, ui) {
    const f = getScopeFilters(ui, "mine");
    return (state?.mine || []).filter(pr => checkItemMatch(pr, f, "mine", state?.viewer?.login));
  }

  function countAttention(state, ui) {
    return listMine(state, ui).filter(pr => ATTENTION_STATUSES.has(pr.status)).length;
  }

  return {
    ATTENTION_STATUSES, TROUBLE_STATUSES, DEFAULT_FILTERS, getAgeDays, getFilters, getScopeFilters, getOthersPrs, describeMyReview,
    checkWhoMatch, checkDateMatch, checkStatusMatch, checkItemMatch, listNeedsYou, listMine, countAttention,
  };
}));
