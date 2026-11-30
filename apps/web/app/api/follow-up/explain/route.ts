// ss2i : explication d'un cas « Reponse attendue ? » (docs/plans/archive-apres-envoi.md, MT38/MT39, C2) par une
// route plutot que par l'action serveur appelee directement : Next.js execute les actions d'un meme onglet une par
// une, si bien que l'appel du LLM (jusqu'a 20 s) retardait le pouls suivant, l'envoi et la sauvegarde du brouillon.
// Memes controles que l'action (elle est appelee telle quelle : utilisateur, workspace, cle, prise unique par RLS).
// La reponse ne porte que l'issue et le motif appris, jamais l'extrait du mail.
import { NextResponse } from "next/server";
import { isSignedIn } from "@/lib/actions/auth";
import { explainNextFollowUpCase } from "@/lib/actions/follow-up-explain";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function POST() {
	const user = await isSignedIn().catch(() => null);
	if (!user) return NextResponse.json({ outcome: "none" }, { status: 401, headers: NO_STORE });
	const res = await explainNextFollowUpCase();
	const body: { outcome: string; pattern?: string } = { outcome: res.outcome };
	if (typeof res.pattern === "string") body.pattern = res.pattern;
	return NextResponse.json(body, { headers: NO_STORE });
}
