'use strict';

// "Trust" on a recent-activity row: which rows offer it, and undoing the one rule a click changed. The rule comes from the
// input content.js froze when the card was listed in Waiting (entry.waitingInput). A website row saves the Waiting list's
// site rule for that card (AAM.ruleChange); an action or upload row saves a rule with no title, which matches its
// permission type (and an upload's site, with or without www) only. Saving goes through the page's saveSettings
const AAT = (() => {
  const aam = typeof AAM !== 'undefined' ? AAM : require('./shared.js');

  const INPUT_FIELDS = ['key', 'host', 'chat', 'action', 'policy', 'site'];

  // The row's frozen Waiting-list input, or null: never listed in Waiting, written before it was kept, read differently
  // since (inputChanged), or not the row's own card
  function rowInput(entry) {
    const input = entry.waitingInput;
    if (!input || typeof input !== 'object' || entry.inputChanged) return null;
    if (!INPUT_FIELDS.every(f => typeof input[f] === 'string')) return null;
    if (input.key !== entry.key || input.key !== aam.cardKey(input)) return null;
    return input;
  }

  // The Waiting-list scope behind "Any chat" ('any') and "Only <chat>" ('only'); '' when the row has no such choice
  function scopeOf(input, pick) {
    if (pick !== 'any' && pick !== 'only') return '';
    if (pick === 'only' && !input.chat) return '';
    if (input.host) return pick === 'only' ? 'siteChat' : 'site';
    return pick === 'only' ? 'actionChat' : 'action';
  }

  function picks(entry) {
    return rowInput(entry)?.chat ? ['any', 'only'] : ['any'];
  }

  const listOf = input => (input.host ? 'sites' : 'actions');
  const duplicateIds = rules => new Set(rules.map(r => r.id)).size !== rules.length;

  // Only rows muse's data read as no purchase (rows logged before 1.5.0, and reads without data, have no purchase: false),
  // whose reads never disagreed. An action or upload row also needs its approval id and its permission type, the same on
  // the row and the input, an action title for the rule to match the card by, and an upload its site, so no site-less
  // upload rule is ever saved
  function eligible(entry) {
    const input = rowInput(entry);
    if (!input || entry.mixed || entry.purchase !== false || aam.isPurchase(entry) || aam.isPurchase(input)) return false;
    if (input.host) return true;
    if (!input.action || !input.policy || input.policy !== entry.policy || !entry.approvalId) return false;
    return input.policy !== aam.UPLOAD_POLICY || (!!input.site && input.site === entry.site);
  }

  // Whether the card would be clicked without asking today: the guard's mode rule (Allow everything covers websites and
  // uploads, and actions only with includeActions on) or a trust rule
  function covered(settings, entry) {
    const input = rowInput(entry);
    return (settings.mode === 'all' && !!(input.host || input.site || settings.includeActions)) || aam.isTrusted(settings, input);
  }

  // The patch for one scope: the Waiting list's site rule, or the permission-type rule (title '', policy, upload site,
  // chats [] or [chat])
  function rulePatch(settings, input, scope) {
    if (input.host) return aam.ruleChange(settings, input, scope);
    const chat = scope === 'actionChat' ? input.chat : '';
    return { actions: aam.addActionRule(settings.actions || [], '', { chat, policy: input.policy, site: input.site }) };
  }

  const canon = rule => JSON.stringify(Object.keys(rule).sort().map(k => [k, rule[k]]));

  // The settings patch for a scope and the record of the one rule it changed (prev null when it added the rule).
  // change is null only if the patch changed no rule
  function planFor(settings, input, scope, key) {
    const patch = rulePatch(settings, input, scope);
    const list = listOf(input);
    const before = settings[list] || [];
    const after = patch[list];
    if (duplicateIds(after)) return null;
    const i = after.findIndex((rule, j) => !before[j] || canon(before[j]) !== canon(rule));
    const change = i < 0 ? null : { key, list, id: after[i].id, prev: before[i] || null, after: after[i] };
    return { patch, change };
  }

  // Whether the row's permission type (its own or its Waiting-list input's) was ever seen on a purchase card. purchased lists
  // the types marked as seen on purchases. Covers what per-row history can lose: rows of one approval written by several tabs,
  // under other keys, or evicted from the log
  function boughtType(entry, purchased) {
    const list = purchased instanceof Set ? purchased : new Set(Array.isArray(purchased) ? purchased : []);
    return [entry.policy, rowInput(entry)?.policy].some(p => !!p && list.has(p));
  }

  // A list with duplicate ids (an imported file, say) can't tie Undo to one rule, so it gets no button. Nor does a row whose
  // "Any chat" would change no rule, or whose permission type was seen on a purchase card
  function trustable(settings, entry, purchased = []) {
    if (!eligible(entry) || covered(settings, entry) || boughtType(entry, purchased)) return false;
    const input = rowInput(entry);
    if (duplicateIds(settings[listOf(input)] || [])) return false;
    return !!planFor(settings, input, scopeOf(input, 'any'), entry.key)?.change;
  }

  // Newest first; only the newest entry of each card gets the button
  function offers(settings, log, purchased = []) {
    const bought = new Set(Array.isArray(purchased) ? purchased : []);
    const seen = new Set();
    const out = new Set();
    for (const entry of log) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      if (trustable(settings, entry, bought)) out.add(entry);
    }
    return out;
  }

  // The plan for a pick, or null when the row offers nothing for it
  function trustPlan(settings, entry, pick, purchased = []) {
    if (!trustable(settings, entry, purchased)) return null;
    const input = rowInput(entry);
    const scope = scopeOf(input, pick);
    return scope ? planFor(settings, input, scope, entry.key) : null;
  }

  // The inverse of one trust click, only while that rule is still exactly as the click left it; null otherwise
  function undoPatch(settings, change) {
    const rules = settings[change.list] || [];
    const hits = rules.filter(r => r.id === change.id);
    if (hits.length !== 1 || canon(hits[0]) !== canon(change.after)) return null;
    if (!change.prev) return { [change.list]: rules.filter(r => r.id !== change.id) };
    return { [change.list]: rules.map(r => (r.id === change.id ? change.prev : r)) };
  }

  // a.example and www.a.example are one site to the matcher, so the label drops the www. A host that still starts with
  // www after that (www.www.a.example) matches only itself and is shown as is
  function shownHost(host) {
    const b = aam.bareHost(host || '');
    return b.startsWith('www.') ? host : b;
  }

  // Action and upload rows keep main's label
  function rowLabel(entry, t) {
    return aam.cardLabel(entry.host ? { ...entry, host: shownHost(entry.host) } : entry, t);
  }

  // Per shown entry: 'trusted' (undo on the first shown row of the card, while the rule is untouched since the click),
  // 'offer' (open when its scope buttons show) or ''. Purchase rows sharing the card key never show Trusted
  function rowStates(settings, log, shown, { last = null, openKey = '', purchased = [] } = {}) {
    const offered = offers(settings, log, purchased);
    const undoable = !!last && !!undoPatch(settings, last);
    const out = new Map();
    let undoShown = false;
    for (const entry of shown) {
      if (last && entry.key === last.key && eligible(entry) && covered(settings, entry)) {
        out.set(entry, { state: 'trusted', undo: undoable && !undoShown });
        undoShown = true;
      } else if (offered.has(entry)) out.set(entry, { state: 'offer', open: entry.key === openKey });
      else out.set(entry, { state: '' });
    }
    return out;
  }

  // Row controls for the popup and the options page. settings() is the page's current copy, which its onChanged listener
  // keeps fresh; save is the page's saveSettings, the writer the Waiting list uses; purchased() is the page's current copy
  // of the purchase types and storedPurchased() reads them afresh. The undo record lives until the next trust click
  // or the page closes
  function controls({ t, settings, save, render, purchased = () => [], storedPurchased = async () => [] }) {
    let openKey = '';
    let last = null;
    let clickTimeBought = [];
    let unverified = [];
    const bought = () => [purchased(), clickTimeBought, unverified].flatMap(list => (Array.isArray(list) ? list : []));
    const button = (className, text, onClick) => {
      const b = document.createElement('button');
      b.className = className;
      b.textContent = text;
      b.addEventListener('click', onClick);
      return b;
    };

    const states = (current, log, shown) => rowStates(current, log, shown, { last, openKey, purchased: bought() });

    function trustButton(entry, open) {
      return button(open ? 'tb on' : 'tb', t('trust'), () => {
        openKey = openKey === entry.key ? '' : entry.key;
        render();
      });
    }

    async function pick(entry, choice) {
      openKey = '';
      // A tab may have stored the row's type moments ago, before the page's copy caught up: a listed type saves nothing
      try {
        clickTimeBought = await storedPurchased();
      } catch {
        // Fail closed: an unreadable list saves nothing, and the row's types count as purchases until the page closes
        unverified = [...unverified, entry.policy, rowInput(entry)?.policy].filter(Boolean);
        return render();
      }
      const plan = trustPlan(settings(), entry, choice, bought());
      if (!plan) return render();
      last = plan.change;
      await save(plan.patch);
      render();
    }

    function pickButtons(entry) {
      const wrap = document.createElement('div');
      const btns = document.createElement('div');
      btns.className = 'pick-btns';
      btns.append(button('btn', t('anyChat'), () => pick(entry, 'any')));
      const input = rowInput(entry);
      if (picks(entry).includes('only')) {
        const only = button('btn', t('onlyChat', input.chat), () => pick(entry, 'only'));
        only.title = t('onlyChat', input.chat);
        btns.append(only);
      }
      btns.append(button('btn link', t('cancel'), () => { openKey = ''; render(); }));
      wrap.append(btns);
      if (!input.host) {
        const note = document.createElement('small');
        note.className = 'muted pick-note';
        note.textContent = t(input.site ? 'trustUploadNote' : 'trustActionNote');
        wrap.append(note);
      }
      return wrap;
    }

    // Changed elsewhere since the click: nothing is written and the row keeps Trusted, without Undo
    function undoButton(className) {
      return button(className, t('undo'), async () => {
        const patch = last && undoPatch(settings(), last);
        if (!patch) return render();
        last = null;
        await save(patch);
        render();
      });
    }

    return { states, trustButton, pickButtons, undoButton };
  }

  return { rowInput, scopeOf, picks, eligible, covered, boughtType, trustable, offers, trustPlan, undoPatch, rowLabel, rowStates, controls };
})();

if (typeof module !== 'undefined') module.exports = AAT;
