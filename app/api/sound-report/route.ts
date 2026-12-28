// WHY A BOARD IN A VENUE CAN BE DIAGNOSED FROM A DESK.
//
// A TV board is a screen on a wall with a cable to the PA and nobody at the
// keyboard. When it goes silent there is no console to read, and the three
// ways it can be silent -- the context never reached "running", the takes
// never decoded, the audio device died -- look identical on screen. Two
// evenings went on asking Adrian what he could hear in order to tell them
// apart, and the answers could only ever be about what came out of the
// speakers, never about which of the three it was.
//
// So the board says it itself. This logs to the Vercel runtime log, which is
// readable with `vercel logs`, and stores nothing: no database, no rules to
// change, no auth to arrange, and nothing kept once the log rolls off.
//
// Deliberately NOT a Firestore write. The board's audio health is operational
// data about one screen, not show state, and putting it on the show doc would
// put a write on the hot path of every board in the room.

export const runtime = "nodejs";
// Never cached: every report is new, and a cached 200 would hide a silent
// board behind a report from an hour ago.
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    // A board that cannot even frame its report is still worth hearing from.
    body = { parseError: true };
  }
  // One line, prefixed so `vercel logs | grep` finds it among the noise.
  console.log("SOUND-REPORT", JSON.stringify(body));
  return new Response(null, { status: 204 });
}
