// Run with: npm test
//
// Uses the Node test runner and Node's native type stripping, same as
// soundGovernor.test.ts -- this repo keeps two lockfiles, so a devDependency
// would update one and leave the other to drift.
//
// WHAT THESE PROTECT. The board's QR carries this URL, and a venue screen is
// the one surface where nobody can see what a code resolves to before they
// scan it. The shape therefore has to be pinned, not inspected: a wrong host
// or a dashed path reads as a working QR and lands a whole room nowhere.
import assert from "node:assert/strict";
import { test } from "node:test";

import { FAN_BASE, fanSetlistUrl } from "./fanLink.ts";

test("the fan base is the voting host, not the webpage or the board", () => {
  // Three surfaces share the product and none of the slugs are
  // interchangeable: www/<webRoute> is the artist's webpage, tv/<code> is
  // what the room watches, web/<code> is the phone in front of it.
  assert.equal(FAN_BASE, "https://web.tellmewhat2play.com");
});

test("a code becomes that act's fan setlist url", () => {
  assert.equal(fanSetlistUrl("2TZQYS"), "https://web.tellmewhat2play.com/2TZQYS");
});

test("the dash a board displays never reaches the url", () => {
  // The board shows ABC-123 so it reads from across a room. The link has to
  // be the canonical form, because this is also the string the app's own
  // share buttons emit -- client/src/config/fanLink.ts -- and two spellings
  // of one act's link is how a "shared link" stops matching a scanned one.
  assert.equal(fanSetlistUrl("2TZ-QYS"), "https://web.tellmewhat2play.com/2TZQYS");
});

test("lower case and spaces normalise, because codes get typed and written down", () => {
  assert.equal(fanSetlistUrl("2tz qys"), "https://web.tellmewhat2play.com/2TZQYS");
});

test("the path is exactly one segment, so the web app's own gate accepts it", () => {
  // ArtistLinkGate.slugFromPath in the client takes the FIRST segment only and
  // returns null for a deeper path. A trailing slash or an extra segment here
  // would produce a link that refuses with NoEntry.
  const url = new URL(fanSetlistUrl("2TZQYS"));
  assert.deepEqual(url.pathname.split("/").filter(Boolean), ["2TZQYS"]);
});
