'use strict';

// 最近の活動行での「Trust」：どの行がそれを提示するか、および1回のクリックが変更した1つのルールを取り消すこと。そのルールは、
// カードが待機リストに載ったときに content.js が凍結した入力（entry.waitingInput）から来る。ウェブサイト行はそのカードに対する待機リストの
// サイトルールを保存する（AAM.ruleChange）。動作行やアップロード行はタイトルなしのルールを保存し、その
// 権限種別（およびアップロードのサイト、www の有無を問わない）だけで照合する。保存はページの saveSettings を通る
const AAT = (() => {
  const aam = typeof AAM !== 'undefined' ? AAM : require('./shared.js');

  const INPUT_FIELDS = ['key', 'host', 'chat', 'action', 'policy', 'site'];

  // その行の凍結された待機リスト入力、または null：待機リストに載ったことがない、保持される前に書かれた、その後
  // 異なるように読まれた（inputChanged）、またはその行自身のカードではない
  function rowInput(entry) {
    const input = entry.waitingInput;
    if (!input || typeof input !== 'object' || entry.inputChanged) return null;
    if (!INPUT_FIELDS.every(f => typeof input[f] === 'string')) return null;
    if (input.key !== entry.key || input.key !== aam.cardKey(input)) return null;
    return input;
  }

  // 「任意のチャット」（'any'）と「<チャット> のみ」（'only'）の背後にある待機リストのスコープ。そのような選択肢がない行では ''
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

  // muse のデータが購入でないと読んだ行だけ（1.5.0 より前に記録された行や、データなしの読み取りには purchase: false がない）、
  // かつ読み取りが決して不一致でなかったもの。動作行やアップロード行には、その承認 id と権限種別も要り、それが
  // 行と入力で同じであり、ルールがカードと照合するための動作タイトル、アップロードにはそのサイトが要る。サイトなしの
  // アップロードルールが保存されることは決してない
  function eligible(entry) {
    const input = rowInput(entry);
    if (!input || entry.mixed || entry.purchase !== false || aam.isPurchase(entry) || aam.isPurchase(input)) return false;
    if (input.host) return true;
    if (!input.action || !input.policy || input.policy !== entry.policy || !entry.approvalId) return false;
    return input.policy !== aam.UPLOAD_POLICY || (!!input.site && input.site === entry.site);
  }

  // そのカードが今日、尋ねずにクリックされるかどうか：guard のモードルール（「すべて許可」はウェブサイトと
  // アップロードをカバーし、動作は includeActions がオンの場合だけ）または信頼ルール
  function covered(settings, entry) {
    const input = rowInput(entry);
    return (settings.mode === 'all' && !!(input.host || input.site || settings.includeActions)) || aam.isTrusted(settings, input);
  }

  // 1つのスコープに対するパッチ：待機リストのサイトルール、または権限種別ルール（タイトル ''、policy、アップロードのサイト、
  // chats [] または [chat]）
  function rulePatch(settings, input, scope) {
    if (input.host) return aam.ruleChange(settings, input, scope);
    const chat = scope === 'actionChat' ? input.chat : '';
    return { actions: aam.addActionRule(settings.actions || [], '', { chat, policy: input.policy, site: input.site }) };
  }

  const canon = rule => JSON.stringify(Object.keys(rule).sort().map(k => [k, rule[k]]));

  // あるスコープに対する設定パッチと、それが変更した1つのルールの記録（ルールを追加した場合は prev null）。
  // change が null なのは、パッチがどのルールも変更しなかった場合だけ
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

  // その行の権限種別（行自身の、または待機リスト入力のもの）が購入カードで見られたことがあるかどうか。purchased は
  // 購入として印付けられた種別を列挙する。行ごとの履歴が失い得るものをカバーする：複数のタブで、別のキーの下で書かれた1件の承認の行や、
  // ログから追い出された行
  function boughtType(entry, purchased) {
    const list = purchased instanceof Set ? purchased : new Set(Array.isArray(purchased) ? purchased : []);
    return [entry.policy, rowInput(entry)?.policy].some(p => !!p && list.has(p));
  }

  // 重複した id を持つリスト（インポートされたファイルなど）は Undo を1つのルールに結び付けられないため、ボタンを持たない。行の
  // 「任意のチャット」がどのルールも変更しない場合や、その権限種別が購入カードで見られた場合も同様
  function trustable(settings, entry, purchased = []) {
    if (!eligible(entry) || covered(settings, entry) || boughtType(entry, purchased)) return false;
    const input = rowInput(entry);
    if (duplicateIds(settings[listOf(input)] || [])) return false;
    return !!planFor(settings, input, scopeOf(input, 'any'), entry.key)?.change;
  }

  // 新しい順。各カードの最新の項目だけがボタンを持つ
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

  // 選択に対する計画、またはその行が何も提示しない場合は null
  function trustPlan(settings, entry, pick, purchased = []) {
    if (!trustable(settings, entry, purchased)) return null;
    const input = rowInput(entry);
    const scope = scopeOf(input, pick);
    return scope ? planFor(settings, input, scope, entry.key) : null;
  }

  // 1回の trust クリックの逆操作。そのルールがクリックが残した状態とまったく同じである間だけ。そうでなければ null
  function undoPatch(settings, change) {
    const rules = settings[change.list] || [];
    const hits = rules.filter(r => r.id === change.id);
    if (hits.length !== 1 || canon(hits[0]) !== canon(change.after)) return null;
    if (!change.prev) return { [change.list]: rules.filter(r => r.id !== change.id) };
    return { [change.list]: rules.map(r => (r.id === change.id ? change.prev : r)) };
  }

  // a.example と www.a.example はマッチャにとって1つのサイトなので、ラベルは www を落とす。その後もまだ
  // www で始まるホスト（www.www.a.example）はそれ自身とだけ一致し、そのまま表示される
  function shownHost(host) {
    const b = aam.bareHost(host || '');
    return b.startsWith('www.') ? host : b;
  }

  // 動作行とアップロード行は main のラベルを保持する
  function rowLabel(entry, t) {
    return aam.cardLabel(entry.host ? { ...entry, host: shownHost(entry.host) } : entry, t);
  }

  // 表示される項目ごと：'trusted'（そのカードの最初に表示される行での取り消し。クリック以来ルールが手付かずの場合）、
  // 'offer'（スコープボタンが表示されるとき開く）、または ''。カードキーを共有する購入行は Trusted を決して表示しない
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

  // ポップアップと設定ページのための行コントロール。settings() はページの現在のコピーで、その onChanged リスナーが
  // 最新に保つ。save はページの saveSettings で、待機リストが使う書き手。purchased() はページの現在のコピーで、
  // storedPurchased() はそれらを新たに読み取る。取り消し記録は次の trust クリックまで、
  // またはページが閉じるまで存続する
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
      // あるタブが、その行の種別をほんの少し前に保存した可能性があり、ページのコピーが追いつく前である：列挙された種別は何も保存しない
      try {
        clickTimeBought = await storedPurchased();
      } catch {
        // フェイルクローズ：読み取れないリストは何も保存せず、その行の種別はページが閉じるまで購入として数える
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

    // クリック以降に別の場所で変更された：何も書かれず、その行は Undo なしで Trusted のままになる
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
