'use strict';

// content script がユーザーを介さずにカードの許可ボタンをクリックしてよいかを決める
const AAG = (() => {
  const aam = typeof AAM !== 'undefined' ? AAM : require('./shared.js');

  // 「すべて許可」はウェブサイトカードを承認する。サイトへのブラウザアップロードを含む。投稿やその他の動作は公開され
  // 取り消しできないため、別のスイッチが要る。チェックアウトと購入は、ユーザーが「今回だけ」を選んだときにだけ承認される。
  // card.purchase は、bridge.js がそのカードについて新しい答えを出さなかった場合に null になる：その場合、動作カードはチェックアウトの
  // 可能性があり、その文言をテキストルールが見逃すことがあるため、通常のルールを保持するのはウェブサイトカードだけである
  function canAutoApprove(settings, card, onceOnly) {
    if (onceOnly) return true;
    if (aam.isPurchase(card)) return false;
    if (card.purchase == null && !card.host && !card.site) return false;
    return (settings.mode === 'all' && !!(card.host || card.site || settings.includeActions)) || aam.isTrusted(settings, card);
  }

  // まとめカードの項目とその親カードに対する新しい答えを組み合わせる（true、false、または答えなしの null）
  function combinePurchase(answers) {
    if (answers.includes(true)) return true;
    return answers.includes(null) ? null : false;
  }

  return { canAutoApprove, combinePurchase };
})();

if (typeof module !== 'undefined') module.exports = AAG;
