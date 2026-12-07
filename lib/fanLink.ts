// lib/fanLink.ts
// THE LINK A FAN SCANS OFF THE VENUE SCREEN.
//
// Pure, no QR and no Firebase, so it is safe in a client component and
// testable on its own — lib/qr.ts renders it, and lib/board.ts is split the
// same way for the same reason.
//
// Mirrors client/src/config/fanLink.ts in the TellMeWhatToPlay client repo,
// which builds this same URL for every share inside the app. Keep the two in
// step, the way this repo's lib/board.ts is kept in step with
// functions/src/tvBoard/boardCode.js.
//
// THREE SURFACES, and the slugs are NOT interchangeable:
//
//   www.tellmewhat2play.com/<webRoute>  the artist's WEBPAGE — bio, gig
//                                       calendar. A different product.
//   tv.tellmewhat2play.com/<code>       the BOARD. What the room WATCHES,
//                                       which is the page this lives on.
//   web.tellmewhat2play.com/<code>      the fan's own phone, VOTING. What
//                                       the QR on that board now points at.
//
// The last two share `artist.tvBoardCode`, which is why one code on a table
// tent serves the screen and the phones in front of it.
import { normalizeBoardCode } from "./board.ts";

export const FAN_BASE = "https://web.tellmewhat2play.com";

// NON-NULL IN, NON-NULL OUT, deliberately. The client's version returns null
// for an act with no code yet, because it is called from a share button that
// has to decide what to do with nothing. Here both callers have already
// refused without a code — /tv/[code] renders BoardNotFound, and the stage
// board renders its holding screen — so there is no third state to model, and
// a fallback branch nothing can reach is a branch nothing can test.
export const fanSetlistUrl = (code: string): string =>
  `${FAN_BASE}/${normalizeBoardCode(code)}`;
