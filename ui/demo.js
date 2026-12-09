// 右側範例句：從 demo_sentences.json 取句子（點了填進輸入框）。

/** 右側範例清單：demo_sentences.json 的句子，照編號排。 */
export function exampleSentences(json) {
  return [...json.sentences].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, text }) => ({ id, text }));
}
