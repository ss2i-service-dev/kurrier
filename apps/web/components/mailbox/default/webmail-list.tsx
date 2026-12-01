"use client";
import * as React from "react";
import { MailboxEntity, MailboxSyncEntity } from "@db";
import { PublicConfig } from "@schema";
import {
	FetchIdentityMailboxListResult, FetchMailboxResult,
	FetchMailboxThreadsResult,
} from "@/lib/actions/mailbox";
import {
	FetchLabelsResult,
	FetchMailboxThreadLabelsResult,
} from "@/lib/actions/labels";
import MailListHeader from "@/components/mailbox/default/mail-list-header";
import WebmailListItem from "@/components/mailbox/default/webmail-list-item";
import { DynamicContextProvider } from "@/hooks/use-dynamic-context";
import { useMediaQuery } from "@mantine/hooks";
import WebmailListItemMobile from "@/components/mailbox/default/webmail-list-item-mobile";
import { usePathname } from "next/navigation";
import {use} from "react";
import { useHiddenThreads } from "@/lib/pending-moves";
import { useListReturn } from "@/lib/list-return";
import { useListUnderThread } from "@/components/mailbox/default/list-under-thread-context";
import { useSendListRefresh } from "@/components/mailbox/default/draft-send-status";
import { inOutbox } from "@/lib/outbox-view";
import { ThreadClientsProvider } from "@/components/mailbox/default/thread-clients-context";

type WebListProps = {
	mailboxThreadPromise: Promise<{ mailboxThreads: FetchMailboxThreadsResult, labelsByThreadId: FetchMailboxThreadLabelsResult }>;
	publicConfig: PublicConfig;
	identityPublicId: string;
	identityMailboxesPromise: Promise<FetchIdentityMailboxListResult>;
	fetchMailboxPromise: Promise<FetchMailboxResult>;
	globalLabelsPromise: Promise<FetchLabelsResult>;
	workspacePublicId?: string;
	// ss2i : ids des envois visibles dans la Boite d'envoi (fetchOutboxIds), page du dossier seulement.
	outboxIdsPromise?: Promise<string[]>;
};

export default function WebmailList({
	mailboxThreadPromise,
	identityPublicId,
	publicConfig,
	identityMailboxesPromise,
	globalLabelsPromise,
	workspacePublicId,
	fetchMailboxPromise,
	outboxIdsPromise,
}: WebListProps) {
	const {labelsByThreadId, mailboxThreads: serverThreads} = use(mailboxThreadPromise)
	const globalLabels = use(globalLabelsPromise)
	const {mailboxSync, activeMailbox, count} = use(fetchMailboxPromise)
	const identityMailboxes = use(identityMailboxesPromise)
	const isMobile = useMediaQuery("(max-width: 768px)");
	// Chemin reel de l'URL : useParams garde l'ancien threadId apres un retour
	// a la liste depuis un fil ouvert (route parallele conservee).
	const pathname = usePathname();
	const onThread = /\/threads\/[^/]+/.test(pathname ?? "");
	// ss2i (20/11) : fil dans le panneau a defilement propre -> liste invisible et inert, jamais
	// display:none (la hauteur du document et son scrollY seraient perdus).
	const pane = useListUnderThread() === "hidden";
	// ss2i : les fils en cours de depart (corbeille, archive...) disparaissent des le clic.
	const isHidden = useHiddenThreads();
	const shownThreads = serverThreads.filter(
		(t) => !isHidden(String(t.mailboxId), String(t.threadId)),
	);
	// ss2i : dans Drafts, les brouillons dont l'envoi est en attente ou en cours n'y figurent plus :
	// ils sont dans la Boite d'envoi (OI 10519). Un envoi en echec retire sa marque (pipeline
	// markFailed) : le brouillon revient dans Drafts avec l'erreur, et reste aussi dans la Boite d'envoi.
	const outboxIds = new Set(outboxIdsPromise ? use(outboxIdsPromise) : []);
	const mailboxThreads =
		activeMailbox.kind === "drafts" ? shownThreads.filter((t) => !inOutbox(t.draftSend, outboxIds)) : shownThreads;
	// ss2i : position de la liste et repere du dernier fil consulte au retour d'un fil.
	const { ref: listRef, lastViewedId } = useListReturn(
		pathname,
		mailboxThreads.map((t) => String(t.threadId)),
		pane,
	);

	const renderItem = (mailboxThreadItem: (typeof mailboxThreads)[number]) =>
								isMobile ? (
									<WebmailListItemMobile
										key={
											mailboxThreadItem.threadId + mailboxThreadItem.mailboxId
										}
										mailboxThreadItem={mailboxThreadItem}
										activeMailbox={activeMailbox}
										identityPublicId={identityPublicId}
										mailboxSync={mailboxSync ?? undefined}
										labelsByThreadId={labelsByThreadId}
										lastViewed={String(mailboxThreadItem.threadId) === lastViewedId}
									/>
								) : (
									<WebmailListItem
										key={
											mailboxThreadItem.threadId + mailboxThreadItem.mailboxId
										}
										mailboxThreadItem={mailboxThreadItem}
										workspacePublicId={workspacePublicId}
										orderedThreadIds={mailboxThreads.map((t) => String(t.threadId))}
										activeMailbox={activeMailbox}
										identityPublicId={identityPublicId}
										mailboxSync={mailboxSync ?? undefined}
										globalLabels={globalLabels}
										labelsByThreadId={labelsByThreadId}
										lastViewed={String(mailboxThreadItem.threadId) === lastViewedId}
									/>
								);

	// ss2i : tant qu'un brouillon de la liste est en cours d'envoi, la liste est actualisee (y
	// compris ceux que la Boite d'envoi retire de la liste, pour les voir revenir en cas d'echec).
	useSendListRefresh(shownThreads.map((t) => t.draftSend));

	return (
		<div ref={listRef} className={onThread ? (pane ? "invisible" : "hidden") : ""} inert={onThread && pane} data-ss2i-mail-list="">
			<DynamicContextProvider
				initialState={{
					selectedThreadIds: new Set(),
					activeMailbox,
					identityPublicId,
				}}
			>
				{/* ss2i : puce client de chaque ligne, clients des fils charges en une requete. */}
				<ThreadClientsProvider
					threadIds={mailboxThreads.map((t) => String(t.threadId))}
					identityPublicId={identityPublicId}
				>
				{mailboxThreads.length === 0 ? (
					<div className="p-4 text-center text-base text-muted-foreground">
						No messages in{" "}
						<span className={"lowercase"}>{activeMailbox.name}</span>
					</div>
				) : (
					<div className="rounded-xl border bg-background/50 z-[50]">
						<MailListHeader
							mailboxThreads={mailboxThreads}
							mailboxSync={mailboxSync ?? undefined}
							publicConfig={publicConfig}
							identityMailboxes={identityMailboxes}
							activeMailbox={activeMailbox}
							// ss2i : « Select all » propose aussi les fils des autres pages ; count
							// compte les messages du dossier, d'ou « il y en a peut-etre d'autres ».
							selectAllScope={{ kind: "mailbox", mailboxId: String(activeMailbox.id) }}
							mayHaveMore={count > mailboxThreads.length}
						/>

						<ul role="list" className={`divide-y rounded-4xl`}>
							{mailboxThreads.map(renderItem)}
						</ul>
					</div>
				)}
				</ThreadClientsProvider>
			</DynamicContextProvider>
		</div>
	);
}
