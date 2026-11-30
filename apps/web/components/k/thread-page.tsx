import { stripSubjectPrefixes } from "@common/subject";
import React, { Suspense } from "react";
import {
	fetchIdentityMailboxList,
	fetchMailbox,
	fetchThreadExpiry,
	fetchThreadMailSubscriptions,
	fetchWebMailThreadDetail,
} from "@/lib/actions/mailbox";
import { fetchThreadMailbox } from "@/lib/thread-mailbox";
import { inboxIdForSpam } from "@/lib/not-spam";
import { threadOrder } from "@/lib/actions/thread-order";
import { kPinnedMap } from "@/lib/actions/k-pins";
import { getWorkspacePublicId } from "@/lib/actions/clients";
import KThreadItem from "@/components/k/thread-item";
import { MessageEntity } from "@db";
import { getPublicEnv } from "@schema";
import ThreadToolbar from "@/components/k/thread-toolbar";
import KExpiryNotice from "@/components/k/expiry-notice";
import KMovedNotice from "@/components/k/moved-notice";
import KFollowUpNotice from "@/components/k/follow-up-notice";
import { fetchThreadFollowUp } from "@/lib/actions/follow-up";
import { fetchThreadPlacements } from "@/lib/actions/thread-placement";
import { pickMovedPlacement } from "@/lib/thread-placement-pick";
import KThreadClients from "@/components/k/thread-clients";
import { ThreadProvider } from "@/components/k/thread-context";
import ThreadMessages from "@/components/k/thread-messages";
import ReplyDock from "@/components/k/reply-dock";
import MailUnsubscriber from "@/components/mailbox/default/mail-unsubscriber";
import { dedupeThreadMessages } from "@/lib/thread-dedupe";
import ThreadAttachments from "@/components/mailbox/default/thread-attachments";

// SS2i (nouvelle interface) : panneau de lecture. Barre d'actions, objet, messages a plat (les
// anciens replies et regroupes), reponse ancree en bas.
export default async function KThreadPage({
	params,
}: {
	params: Promise<{
		identityPublicId: string;
		mailboxSlug: string;
		threadId: string;
	}>;
}) {
	const { threadId, identityPublicId, mailboxSlug } = await params;
	const [activeThread, identityMailboxes, sent, workspacePublicId, order0, pins] = await Promise.all([
		fetchWebMailThreadDetail(threadId),
		fetchIdentityMailboxList(),
		fetchMailbox(identityPublicId, "sent").catch(() => null),
		getWorkspacePublicId(),
		threadOrder(),
		kPinnedMap(),
	]);
	const allMessages: MessageEntity[] = activeThread?.messages ?? [];
	// Dossier reel du fil (un fil ouvert depuis la vue Clients n'est pas dans le dossier de l'URL).
	const { activeMailbox, mailboxSync } = await fetchThreadMailbox(identityPublicId, mailboxSlug, allMessages);
	// ss2i : un mail present dans deux dossiers (Sent et Inbox) ne s'affiche qu'une fois (thread-dedupe.ts).
	const messages = dedupeThreadMessages(allMessages);
	// ss2i : fil range ailleurs que sous l'URL (archive apres envoi) : on le montre la ou il est
	// (jamais de blocage, F5 suffit) et les actions visent ce dossier (`here`), sinon Archive ou
	// Corbeille cliques sur ce fil ne feraient rien (thread-placement-pick.ts).
	const moved = pickMovedPlacement(activeMailbox.id, await fetchThreadPlacements(threadId, activeMailbox.identityId));
	const here = moved?.mailboxId ?? activeMailbox.id;
	const hereKind = moved?.kind ?? String(activeMailbox.kind);
	const movedHref = moved?.slug ? `/w/${workspacePublicId}/dashboard/mail/${identityPublicId}/${moved.slug}/threads/${threadId}` : null;
	const [{ byMessageId }, expiry, followUp] = await Promise.all([
		fetchThreadMailSubscriptions({
			ownerId: activeMailbox.ownerId,
			messages: messages.map((m) => ({ id: m.id, headersJson: m.headersJson, from: m.from })),
		}),
		fetchThreadExpiry(threadId, here).catch(() => ({ expiresAt: null, starred: false })),
		// ss2i : relance sans reponse du fil (encart « Relance le JJ/MM », « Pas de reponse depuis »).
		fetchThreadFollowUp(threadId, activeMailbox.identityId),
	]);

	if (!messages.length) {
		return (
			<div className="flex flex-1 items-center justify-center text-[13px] text-k-ink-3">
				Ce fil n'existe plus ou a été déplacé.
			</div>
		);
	}

	const first = messages[0];
	const last = messages[messages.length - 1];
	// Deplies par defaut : le dernier message et les non lus.
	const expanded = messages.map((m, i) => i === messages.length - 1 || !m.seen);
	// Ordre du fil au choix de l'utilisateur (patch 0080, thread-order.ts) : le plus
	// recent en haut ou en bas. threadIndex reste l'index chronologique.
	const newestFirst = order0 === "newest_first";
	const order = messages.map((_, i) => i);
	if (newestFirst) order.reverse();
	const participants = new Set(
		messages.flatMap((m: any) => [m.from, m.to, m.cc].flatMap((v) => (v?.value ?? []).map((a: any) => a.address))),
	).size;
	const publicConfig = getPublicEnv();

	return (
		<ThreadProvider
			threadId={threadId}
			activeMailboxId={here}
			activeMailboxKind={hereKind}
			markSmtp={!!mailboxSync}
		>
			<div className="flex min-h-0 flex-1 flex-col">
				<ThreadToolbar
					threadId={threadId}
					activeMailboxId={here}
					activeMailboxKind={hereKind}
					markSmtp={!!mailboxSync}
					hasUnread={messages.some((m) => !m.seen)}
					pinned={!!pins[threadId]}
					starred={expiry.starred}
					identityPublicId={identityPublicId}
					inboxMailboxId={inboxIdForSpam(identityMailboxes, here)}
				/>
				<div className="k-scroll min-h-0 flex-1 overflow-y-auto" data-k-thread-scroll>
					<div className="w-full px-5 pb-10 pt-6 md:px-8">
						{moved && <KMovedNotice name={moved.name ?? moved.slug ?? moved.kind} href={movedHref} className="mb-4" />}
						<KFollowUpNotice pending={followUp.pending} noReplySince={followUp.noReplySince} className="mb-4" />
						{expiry.expiresAt && <KExpiryNotice threadId={threadId} mailboxId={here} expiresAt={expiry.expiresAt} />}
						<div className="mb-4">
							{/* Objet, et a droite sur la meme ligne les societes rattachees au fil */}
							<div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
								<h1 className="min-w-0 flex-1 basis-[320px] text-[21px] font-semibold leading-snug tracking-[-0.015em] text-k-ink">
									{stripSubjectPrefixes(first.subject) || "(sans objet)"}
								</h1>
								<Suspense fallback={null}>
									<KThreadClients threadId={threadId} identityPublicId={identityPublicId} workspacePublicId={workspacePublicId} />
								</Suspense>
							</div>
							<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-k-ink-3">
								<span>
									{messages.length} message{messages.length > 1 ? "s" : ""}
								</span>
								<span aria-hidden>·</span>
								<span>
									{participants} participant{participants > 1 ? "s" : ""}
								</span>
								<MailUnsubscriber mailSubscription={byMessageId.get(first.id) ?? null} message={first} />
							</div>
						</div>

						<Suspense fallback={null}>
							<ThreadAttachments messages={messages} className="mb-4" />
						</Suspense>

						<ThreadMessages expanded={order.map((i) => expanded[i])}>
							{order.map((threadIndex) => messages[threadIndex]).map((message) => {
								const threadIndex = messages.indexOf(message);
								return (
								<Suspense
									key={message.id}
									fallback={<div className="my-3 h-14 animate-pulse rounded-k bg-k-surface-2" />}
								>
									<KThreadItem
										message={message}
										threadIndex={threadIndex}
										numberOfMessages={messages.length}
										threadId={threadId}
										activeMailboxId={here}
										markSmtp={!!mailboxSync}
										identityPublicId={identityPublicId}
										mailSubscription={byMessageId.get(message.id) ?? null}
										defaultExpanded={expanded[threadIndex]}
										identityMailboxes={identityMailboxes}
									/>
								</Suspense>
								);
							})}
						</ThreadMessages>
					</div>
				</div>
				{/* Un brouillon en fin de fil s'edite deja en place : pas de zone de reponse. */}
				{!last.draft && <ReplyDock
					lastMessageId={last.id}
					publicConfig={publicConfig}
					identityMailboxes={identityMailboxes}
					sentMailboxId={sent?.activeMailbox?.id}
				/>}
			</div>
		</ThreadProvider>
	);
}

