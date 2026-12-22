/** Room under a rail avatar, counted in Latin letters; a CJK character takes two. */
const ROOM = 6;
const LATIN = /^[\u0000-\u024f]$/;
const width = (text: string) => [...text].reduce((sum, char) => sum + (LATIN.test(char) ? 1 : 2), 0);

function words(title: string): Array<{ text: string; word: boolean }> {
  if (typeof Intl.Segmenter !== "function") return (title.match(/[\u0000-\u024f]+|[^\u0000-\u024f]/gu) ?? []).map(text => ({ text, word: /[\p{L}\p{N}]/u.test(text) }));
  return [...new Intl.Segmenter("zh", { granularity: "word" }).segment(title)].map(({ segment, isWordLike }) => ({ text: segment, word: !!isWordLike }));
}

/** The start of a word too long for the rail: TaroBird → Taro, Windows → Win, 人工智能 → 人工. */
function clip(word: string): string {
  if (/^\p{Script=Han}+$/u.test(word)) return word.slice(0, 2);
  if (!LATIN.test(word[0]!)) return [...word].slice(0, ROOM / 2).join("");
  const part = /^(?:[A-Z]?[a-z]+|[A-Z]+(?![a-z]))/.exec(word)?.[0] ?? "";
  return part.length > 1 && part.length <= ROOM ? part : word.slice(0, 3).replace(/[^\p{L}\p{N}]+$/u, "");
}

/** A conversation title in the two or three characters that fit under a rail
 * avatar: whole words from its start, never an ellipsis. */
export function railPinName(title: string): string {
  let name = "", space = "";
  for (const { text, word } of words(title.trim())) {
    if (!word) {
      if (name && text.trim()) break;
      space = " ";
      continue;
    }
    if (!name) {
      if (width(text) > ROOM) return clip(text);
      name = text;
    } else {
      // A space matters between two Latin words only.
      const next = name + (space && LATIN.test(name.at(-1)!) && LATIN.test(text[0]!) ? space : "") + text;
      if (width(next) > ROOM) break;
      name = next;
    }
    space = "";
  }
  return name || [...title.trim()].slice(0, 2).join("");
}
