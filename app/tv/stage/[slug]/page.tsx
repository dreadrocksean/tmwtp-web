import { Metadata } from "next";

import { getStageTarget } from "@/lib/gcp/stage";
import { getBoardByCode } from "@/lib/gcp/board";
import { normalizeStageSlug } from "@/lib/stage";
import SoundHost from "../../[code]/SoundHost";
import StageBoard from "./StageBoard";

export const dynamic = "force-dynamic";

interface StagePageProps {
  params: { slug: string };
}

export const generateMetadata = async ({
  params,
}: StagePageProps): Promise<Metadata> => ({
  title: "Live Requests",
  // Same as the per-artist board: a venue screen is not a page anybody should
  // reach from a search result.
  robots: { index: false, follow: false },
});

// A STAGE, NOT AN ARTIST.
//
// /tv/{code} is one artist's board and is not changing — it is the right
// answer for virtually every gig, and artists have that URL written down.
// This is the second door, for a night with a rotating bill: the TV sits here
// all night and the host chooses who is on it.
//
// Why this is a separate route rather than a mode of the other one: the
// per-artist board must keep working exactly as it does even if everything
// here is wrong. If this page misbehaves at a gig, the fallback is the
// bookmark the venue already has.
const StagePage = async ({ params }: StagePageProps) => {
  const slug = normalizeStageSlug(params.slug);

  // Resolved on the server so the first frame is already the right act rather
  // than a holding screen that corrects itself a moment later.
  const target = slug ? await getStageTarget(slug) : null;
  const board = target ? await getBoardByCode(target.code) : null;

  // THE QR IS NO LONGER GENERATED HERE, and that is the point.
  //
  // It used to carry tellmewhat2play.com/go for every act -- a UA sniff that
  // bounced the phone to a store -- so one SVG built once on the server
  // survived every swap, and "scan the screen to join the act that is on it"
  // was something this route could never offer.
  //
  // Now the code points at that act's own fan setlist (lib/qr.ts), so the QR
  // changes when the host changes who is on the wall. A server-rendered one
  // would go stale at the first changeover, because the swap happens in the
  // browser without a navigation -- that is the whole design of this route.
  // StageBoard builds it from the code it is already watching.
  return (
    <SoundHost>
      <StageBoard slug={slug} initialTarget={target} initialBoard={board} />
    </SoundHost>
  );
};

export default StagePage;
