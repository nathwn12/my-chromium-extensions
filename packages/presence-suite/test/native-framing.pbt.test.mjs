import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { createDecoder, encodeMessage } from "../native/native-framing.mjs";

propTest(
  "framing-roundtrip-length-prefix: the length prefix is the JSON byte length and the frame round-trips",
  property(gen.int({ min: 0, max: 64 }), (n) => {
    const message = { t: "pbt", s: "x".repeat(n) };
    const frame = encodeMessage(message);
    const bodyLength = Buffer.byteLength(JSON.stringify(message), "utf8");
    assert.equal(frame.readUInt32LE(0), bodyLength, `framing-roundtrip-length-prefix: prefix for n=${n}`);
    assert.equal(frame.length, 4 + bodyLength, `framing-roundtrip-length-prefix: frame length for n=${n}`);
    assert.deepEqual(createDecoder().push(frame), [message], `framing-roundtrip-length-prefix: round-trip for n=${n}`);
  }),
);
