"use client";
// ss2i : encart en haut d'un fil ouvert sous un dossier qu'il a quitte (archive apres envoi, plan
// archive-apres-envoi.md) : dit ou le fil est range et y mene. Le fil reste affiche tel quel (une
// URL ne bloque jamais, F5 suffit), les actions visent deja le dossier d'arrivee.
import React from "react";
import Link from "next/link";
import { FolderInput } from "lucide-react";
import { useK, useNouvelle } from "@/components/k/ui-context";
import { kHref } from "@/components/k/href";

export default function KMovedNotice({
	name,
	href,
	className = "mx-4 mt-3 lg:mx-7",
}: {
	name: string;
	/** Adresse du fil sous le dossier d'arrivee ; absente si ce dossier n'a pas de slug. */
	href?: string | null;
	/** Marges du conteneur, au choix de l'appelant. */
	className?: string;
}) {
	const k = useK();
	// Les jetons --k-* n'existent que dans la nouvelle interface : couleurs Tailwind standard en classique.
	const nouvelle = useNouvelle();
	return (
		<div
			role="status"
			className={`${className} flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-[13px] ${
				nouvelle ? "rounded-k bg-k-accent-soft text-k-ink-2" : "rounded-md bg-blue-50 text-blue-900 dark:bg-blue-950/40 dark:text-blue-200"
			}`}
		>
			<FolderInput className={`h-4 w-4 shrink-0 ${nouvelle ? "text-k-accent" : "text-blue-600 dark:text-blue-400"}`} />
			<span className="min-w-0 flex-1">
				{k(`This conversation is now in “${name}”.`, `Ce fil est maintenant rangé dans « ${name} ».`)}
			</span>
			{href && (
				<Link
					href={kHref(href)}
					className={`k-focus inline-flex h-7 items-center px-2.5 text-[12.5px] font-medium ${
						nouvelle ? "rounded-k-sm text-k-accent hover:bg-k-accent-soft" : "rounded text-primary hover:bg-muted"
					}`}
				>
					{k("Open it there", "L'ouvrir dans ce dossier")}
				</Link>
			)}
		</div>
	);
}
