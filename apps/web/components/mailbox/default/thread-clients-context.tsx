"use client";

import React from "react";
import Link from "next/link";
import { Building2 } from "lucide-react";
import { fetchClientsForThreads } from "@/lib/actions/thread-clients";
import { chipsForThread, type ThreadClientChip } from "@/lib/thread-client-chips";

// ss2i : clients CRM des fils d'une liste, charges UNE fois par liste (jamais une requete par ligne) et
// lus par WebmailListItem pour la puce a cote de l'heure. Sans fournisseur, la ligne n'affiche rien.
const ThreadClientsContext = React.createContext<{
	byThread: Record<string, ThreadClientChip[]>;
	excludeCompanyId?: number;
} | null>(null);

export function ThreadClientsProvider({
	threadIds,
	identityPublicId,
	excludeCompanyId,
	children,
}: {
	threadIds: string[];
	identityPublicId: string;
	// Dossier d'un client : son propre client n'est pas repete sur chaque ligne.
	excludeCompanyId?: number;
	children: React.ReactNode;
}) {
	const [byThread, setByThread] = React.useState<Record<string, ThreadClientChip[]>>({});
	// Cle stable : la liste est rechargee quand ses fils changent, pas a chaque rendu.
	const key = threadIds.join(",");
	React.useEffect(() => {
		if (!key) {
			setByThread({});
			return;
		}
		let cancelled = false;
		fetchClientsForThreads(key.split(","), identityPublicId)
			.then((res) => {
				if (!cancelled) setByThread(res);
			})
			.catch(() => {
				// Puce facultative : un echec laisse les lignes sans puce.
			});
		return () => {
			cancelled = true;
		};
	}, [key, identityPublicId]);
	const value = React.useMemo(() => ({ byThread, excludeCompanyId }), [byThread, excludeCompanyId]);
	return <ThreadClientsContext.Provider value={value}>{children}</ThreadClientsContext.Provider>;
}

/** Puce du client d'un fil (premier client et « +N »), ou null sans fournisseur ou sans client. */
export function useThreadClients(threadId: string) {
	const ctx = React.useContext(ThreadClientsContext);
	return ctx ? chipsForThread(ctx.byThread[threadId], ctx.excludeCompanyId) : null;
}

// Puce compacte de la ligne : meme aspect que thread-client-chip.tsx (fil ouvert), en plus petit.
export function ThreadClientRowChip({
	chip,
	identityPublicId,
	workspacePublicId,
}: {
	chip: NonNullable<ReturnType<typeof useThreadClients>>;
	identityPublicId: string;
	workspacePublicId?: string;
}) {
	const body = (
		<>
			<Building2 className="h-3 w-3 shrink-0 opacity-70" />
			<span className="max-w-32 truncate">{chip.first.name}</span>
			{chip.more > 0 && <span className="shrink-0 opacity-70">+{chip.more}</span>}
		</>
	);
	const className =
		"inline-flex min-w-0 items-center gap-1 whitespace-nowrap rounded-full border bg-brand-200/40 px-2 py-0.5 text-xs font-normal dark:bg-neutral-800";
	if (!workspacePublicId) {
		return (
			<span className={className} title={chip.title}>
				{body}
			</span>
		);
	}
	return (
		<Link
			href={`/w/${workspacePublicId}/dashboard/mail/${identityPublicId}/clients/${chip.first.companyId}`}
			className={`${className} hover:underline`}
			title={chip.title}
			onClick={(e) => e.stopPropagation()}
		>
			{body}
		</Link>
	);
}
