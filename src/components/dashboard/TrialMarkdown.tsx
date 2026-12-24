import { memo, useMemo, useState } from "react";
import { MarkdownBlock } from "./MarkdownView";
import { parseMarkdown, type MdBlock } from "./markdownModel";

// C3f1 step 3 (DESIGN-C3 §8.1): the conversation view's Markdown. It parses with the dashboard's own
// parser and draws the same markup, but a block whose content did not change is not drawn again, so
// while a message streams only its last block is. While `streaming`, a block drawn for the first time
// fades in (`@starting-style`, TrialConversation.css); a finished message does not, so opening a
// conversation does not replay the fade. A `restored` message was already on the screen when the view
// opened: the blocks it had then are drawn as they are, and the fade starts with the first block added
// after (C3f1 stage review F1A-09; the stylesheet fades every child of a marked container, so the mark
// is put on in the same drawing that adds the block). A message that came by a status read carries the number of
// blocks it had then (`restoredBlocks`, C3f1 stage review, round 2, F1A2-07). What this view has seen is counted per
// row: a row that was on the screen when the view opened is drawn as it is whatever the store counted, and when the
// store counts again (a status read brought more of the message) the blocks up to that count are taken as seen before
// the live words are handled (round 3, F1A3-12).
const TrialMarkdownBlock = memo(
  function TrialMarkdownBlock({ block }: { block: MdBlock; content: string }) {
    return <MarkdownBlock block={block} context={null} listStart />;
  },
  (before, after) => before.content === after.content,
);

export function TrialMarkdown({ text, streaming = false, restored = false, restoredBlocks }: {
  text: string; streaming?: boolean; restored?: boolean; restoredBlocks?: number;
}) {
  // ponytail: the whole message is parsed and each block serialized on every change; parsing only
  // the text after the last closed block needs the parser's block ends (C3f3 measures 2,000 items).
  const blocks = useMemo(() => parseMarkdown(text).map(block => ({ block, content: JSON.stringify(block) })), [text]);
  const [kept, setKept] = useState(() => restored ? blocks.length : restoredBlocks ?? -1);
  const [counted, setCounted] = useState(restoredBlocks);
  let seen = kept;
  if (restoredBlocks !== counted) {
    setCounted(restoredBlocks);
    if (restoredBlocks !== undefined) {
      setKept(restoredBlocks);
      seen = restoredBlocks;
    }
  }
  const fading = streaming && (seen < 0 || blocks.length > seen);
  return <div className="cmux-dashboard-markdown" data-trial-markdown="" data-streaming={fading ? "" : undefined}>
    {blocks.map(({ block, content }, index) => <TrialMarkdownBlock key={index} block={block} content={content} />)}
  </div>;
}
