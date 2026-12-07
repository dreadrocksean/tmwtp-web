// lib/qr.ts
// THE ONE QR OPTION SET, so the code on every board scans the same from the
// back of the same room. Both board routes render it — the per-artist board on
// the server, the stage board in the browser, because there the code changes
// under the screen when the host swaps acts.
//
// Generated here rather than fetched from a QR image service: this is the one
// thing on a venue screen that has to work, and a gig is no place to discover
// a third party is down.
import QRCode from "qrcode-svg";

import { fanSetlistUrl } from "./fanLink.ts";

// WHAT THE QR CARRIES: the act's own fan setlist, not the app store.
//
// Adrian, 2026-12-07: "the board's qrcode should now send the fan to the
// artist's fan setlist url."
//
// It used to carry www.tellmewhat2play.com/go, a UA sniff that bounced the
// phone to the App Store or Play Store. That made the board's own invitation
// untrue — it reads "Scan to join in / Request songs, react and tip the band
// — live", and what the scan actually produced was a store listing and a
// download before anyone could vote on anything.
//
// The store funnel is not lost, only moved one hop later: the fan web build
// carries the store row itself (client/src/containers/InviteFans, under
// IS_FAN_ONLY_WEB), so a scan now reads "vote now, download if you want it"
// instead of "download first".
//
// svg-viewbox so it scales to whatever box the layout gives it.
export const fanQrSvg = (code: string): string =>
  new QRCode({
    content: fanSetlistUrl(code),
    padding: 1,
    width: 512,
    height: 512,
    color: "#06062a",
    background: "#ffffff",
    ecl: "M",
    join: true,
    container: "svg-viewbox",
    xmlDeclaration: false,
  }).svg();
