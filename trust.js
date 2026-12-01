'use strict';

// "Trust" on a recent-activity row: which rows offer it, and undoing the one rule a click changed. The rule itself is
// AAM.ruleChange on the input content.js froze when the card was listed in Waiting (entry.waitingInput), so it is the rule
// the Waiting list showed for that card; saving goes through the page's saveSettings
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

  // Rows logged before 1.5.0 have no purchase field and stay without the button. The input needs a host (website) or an
  // action title (action, upload), and an upload its site, so no site-less upload rule is ever saved
  function eligible(entry) {
    if (!Object.prototype.hasOwnProperty.call(entry, 'purchase')) return false;
    const input = rowInput(entry);
    if (!input || entry.purchase === true || aam.isPurchase(entry) || aam.isPurchase(input)) return false;
    if (input.policy === aam.UPLOAD_POLICY && !input.site) return false;
    return !!(input.host || input.action);
  }

  // Whether the card would be clicked without asking today: the guard's mode rule (Allow everything covers websites and
  // uploads, and actions only with includeActions on) or a trust rule
  function covered(settings, entry) {
    const input = rowInput(entry);
    return (settings.mode === 'all' && !!(input.host || input.site || settings.includeActions)) || aam.isTrusted(settings, input);
  }

  // A list with duplicate ids (an imported file, say) can't tie Undo to one rule, so it gets no button
  function trustable(settings, entry) {
    return eligible(entry) && !covered(settings, entry) && !duplicateIds(settings[listOf(rowInput(entry))] || []);
  }

  // Newest first; only the newest entry of each card gets the button
  function offers(settings, log) {
    const seen = new Set();
    const out = new Set();
    for (const entry of log) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      if (trustable(settings, entry)) out.add(entry);
    }
    return out;
  }

  const canon = rule => JSON.stringify(Object.keys(rule).sort().map(k => [k, rule[k]]));

  // The settings patch for a pick and the record of the one rule it changed (prev null when it added the rule), or null
  // when the row offers nothing for this pick. change is null only if the patch changed no rule
  function trustPlan(settings, entry, pick) {
    if (!trustable(settings, entry)) return null;
    const input = rowInput(entry);
    const scope = scopeOf(input, pick);
    if (!scope) return null;
    const patch = aam.ruleChange(settings, input, scope);
    const list = listOf(input);
    const before = settings[list] || [];
    const after = patch[list];
    if (duplicateIds(after)) return null;
    const i = after.findIndex((rule, j) => !before[j] || canon(before[j]) !== canon(rule));
    const change = i < 0 ? null : { key: entry.key, list, id: after[i].id, prev: before[i] || null, after: after[i] };
    return { patch, change };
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
  function rowStates(settings, log, shown, { last = null, openKey = '' } = {}) {
    const offered = offers(settings, log);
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
  // keeps fresh; save is the page's saveSettings, the writer the Waiting list uses. The undo record lives until the next
  // trust click or the page closes
  function controls({ t, settings, save, render }) {
    let openKey = '';
    let last = null;
    const button = (className, text, onClick) => {
      const b = document.createElement('button');
      b.className = className;
      b.textContent = text;
      b.addEventListener('click', onClick);
      return b;
    };

    const states = (current, log, shown) => rowStates(current, log, shown, { last, openKey });

    function trustButton(entry, open) {
      return button(open ? 'tb on' : 'tb', t('trust'), () => {
        openKey = openKey === entry.key ? '' : entry.key;
        render();
      });
    }

    async function pick(entry, choice) {
      openKey = '';
      const plan = trustPlan(settings(), entry, choice);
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
        note.textContent = t('trustActionNote');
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

  return { rowInput, scopeOf, picks, eligible, covered, trustable, offers, trustPlan, undoPatch, rowLabel, rowStates, controls };
})();

if (typeof module !== 'undefined') module.exports = AAT;
