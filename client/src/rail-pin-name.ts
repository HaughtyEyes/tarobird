/** Room under a rail avatar, counted in Latin letters; a CJK character takes two. */
const ROOM = 6;
const LATIN = /^[\u0000-\u024f]$/;
const width = (text: string) => [...text].reduce((sum, char) => sum + (LATIN.test(char) ? 1 : 2), 0);

// Some Android builds expose Intl.Segmenter but omit its Chinese dictionary.
// If it returns only individual Han characters, avoid splitting a second
// two-character word in half. Keep short names and real word boundaries.
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : undefined;
function words(title: string): Array<{ text: string; word: boolean }> {
  if (!segmenter) return (title.match(/[\p{Script=Han}]+|[\p{Script=Latin}\p{N}]+|./gu) ?? []).map(text => ({ text, word: /[\p{L}\p{N}]/u.test(text) }));
  return [...segmenter.segment(title)].map(({ segment, isWordLike }) => ({ text: segment, word: !!isWordLike }));
}

/** The start of a word too long for the rail: TaroBird → Taro, Windows → Win, 人工智能 → 人工. */
function clip(word: string): string {
  if (/^\p{Script=Han}+$/u.test(word)) return [...word].slice(0, 2).join("");
  if (!LATIN.test(word[0]!)) return [...word].slice(0, ROOM / 2).join("");
  const part = /^(?:[A-Z]?[a-z]+|[A-Z]+(?![a-z]))/.exec(word)?.[0] ?? "";
  return part.length > 1 && part.length <= ROOM ? part : word.slice(0, 3).replace(/[^\p{L}\p{N}]+$/u, "");
}

/** A conversation title in the two or three characters that fit under a rail
 * avatar: whole words from its start, never an ellipsis. */
export function railPinName(title: string): string {
  let name = "", space = "";
  const parts = words(title.trim());
  for (const [index, { text, word }] of parts.entries()) {
    if (!word) {
      if (name && text.trim()) break;
      space = " ";
      continue;
    }
    if (!name) {
      if (parts.length >= index + 4 && parts.slice(index, index + 4).every(part => /^\p{Script=Han}$/u.test(part.text))) {
        return text + parts[index + 1]!.text;
      }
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
