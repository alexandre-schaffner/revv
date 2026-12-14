// Property tests (tear PBT) for the typewriter re-chunking of agent text.

import { describe } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { splitForFluidStream } from "./fluid-chunker";

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// Words, punctuation and characters outside the BMP (two UTF-16 units each).
const text = gen.stringOf(
  gen.constantFrom("a", "word", " ", ".", "\n", "é", "😀", "👍🏽", "𝔘", "—"),
  {
    maxLength: 60,
  },
);

describe("splitForFluidStream", () => {
  propTest(
    "re-chunks text losslessly, never inside a surrogate pair",
    property(text, gen.int(1, 16), (input, targetLen) => {
      const chunks = splitForFluidStream(input, targetLen);
      if (chunks.join("") !== input) throw new Error("chunks don't rebuild the text");
      for (const chunk of chunks) {
        if (chunk.length === 0) throw new Error("empty chunk");
        // Each chunk is sent as its own text delta: half an emoji renders as U+FFFD.
        if (isHigh(chunk.charCodeAt(chunk.length - 1)))
          throw new Error(`chunk ends mid-character: ${JSON.stringify(chunk)}`);
        if (isLow(chunk.charCodeAt(0)))
          throw new Error(`chunk starts mid-character: ${JSON.stringify(chunk)}`);
      }
    }),
  );
});
