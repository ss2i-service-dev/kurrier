import React from "react";
import SettingsGeneral from "@/components/mailbox/settings/settings-general";
import SettingsSignature from "@/components/mailbox/settings/settings-signature";
import SettingsUnreadPanel from "@/components/mailbox/settings/settings-unread-panel";
import SettingsComposeStyle from "@/components/mailbox/settings/settings-compose-style";
import { unreadPanelEnabled } from "@/lib/actions/unread-panel";
import { listPreviewMode } from "@/lib/actions/list-preview";
import { threadOrder } from "@/lib/actions/thread-order";
import { listUnderThread } from "@/lib/actions/list-under-thread";
import { rfcStyleEnabled } from "@/lib/actions/rfc-style";
import { undoSendSeconds } from "@/lib/actions/undo-send";
import { archiveOnSendEnabled } from "@/lib/actions/archive-on-send";
import { followUpOnSendEnabled } from "@/lib/actions/follow-up";
import SettingsFollowUpCases from "@/components/mailbox/settings/settings-follow-up-cases";
import { listFollowUpCases, listLearnedFollowUpRules } from "@/lib/actions/follow-up-cases";
import SettingsInterface from "@/components/mailbox/settings/settings-interface";
import { interfaceMode, isNouvelleInterface } from "@/lib/actions/interface-pref";
import { FormState, handleAction } from "@schema";
import { decode } from "decode-formdata";
import { rlsClient } from "@/lib/actions/clients";
import { identities } from "@db";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";


async function Page({params}: {params: Promise<Record<string, string>>}) {

    const paramsResolved = await params;
    // ss2i : messages renvoyes par les actions, en francais dans la nouvelle interface.
    const nv = await isNouvelleInterface();
    // ss2i : option du panneau des non-lus (par utilisateur, cote serveur).
    const unreadPanelOn = await unreadPanelEnabled();
    const listPreview = await listPreviewMode();
    const conversationOrder = await threadOrder();
    const listUnder = await listUnderThread();
    // ss2i : style RFC a l'envoi (par utilisateur, cote serveur).
    const rfcStyle = await rfcStyleEnabled();
    // ss2i : delai d'annulation de l'envoi (par utilisateur).
    const undoSeconds = await undoSendSeconds();
    // ss2i : interface classique ou nouvelle (par utilisateur).
    const uiMode = await interfaceMode();
    const rls = await rlsClient();
    const [identity] = await rls((tx) =>
        tx
            .select()
            .from(identities)
            .where(eq(identities.publicId, paramsResolved.identityPublicId))
    );
    // ss2i : archivage du fil apres l'envoi d'une reponse (par utilisateur et par identite, cote serveur).
    const archiveOnSend = await archiveOnSendEnabled(identity.id);
    // ss2i : relance sans reponse des fils archives apres envoi (par utilisateur, cote serveur).
    const followUpOnSend = await followUpOnSendEnabled();
    // ss2i : cas corriges sur le bouton « Reponse attendue ? » (les siens) et regles apprises du workspace.
    const followUpCaseList = await listFollowUpCases();
    const followUpRuleList = await listLearnedFollowUpRules();

    const updateName = async (_prev: FormState, formData: FormData): Promise<FormState> => {
        "use server";
        return handleAction(async () => {
            const decodedForm = decode(formData);
            const rls = await rlsClient();
            await rls((tx) =>
                tx
                    .update(identities)
                    .set({
                        displayName: decodedForm.displayName as string,
                    })
                    .where(eq(identities.id, decodedForm.id as string)),
            );
            revalidatePath(String(decodedForm.pathname))
            return {success: true, message: nv ? "Nom affiché mis à jour." : "Display name updated."};
        })
    }

    const updateSignature = async (_prev: FormState, formData: FormData): Promise<FormState> => {
        "use server";
        return handleAction(async () => {
            const decodedForm = decode(formData);
            const signatureHtml = String(decodedForm.signatureHtml ?? "").trim();
            const rls = await rlsClient();
            await rls(async (tx) => {
                const [current] = await tx
                    .select({ metaData: identities.metaData })
                    .from(identities)
                    .where(eq(identities.id, decodedForm.id as string));
                const meta = { ...((current?.metaData as Record<string, unknown>) ?? {}) };
                if (signatureHtml) meta.signatureHtml = signatureHtml;
                else delete meta.signatureHtml;
                await tx
                    .update(identities)
                    .set({ metaData: meta })
                    .where(eq(identities.id, decodedForm.id as string));
            });
            revalidatePath(String(decodedForm.pathname))
            return {success: true, message: nv ? "Signature mise à jour." : "Signature updated."};
        })
    }

    return <>
        <SettingsGeneral updateName={updateName} identity={identity} />
        <SettingsSignature updateSignature={updateSignature} identity={identity} />
        <SettingsUnreadPanel enabled={unreadPanelOn} listPreview={listPreview} threadOrder={conversationOrder} listUnderThread={listUnder} />
        <SettingsComposeStyle enabled={rfcStyle} undoSeconds={undoSeconds} archiveOnSend={archiveOnSend} followUpOnSend={followUpOnSend} identityId={identity.id} />
        <SettingsFollowUpCases cases={followUpCaseList} rules={followUpRuleList} />
        <SettingsInterface mode={uiMode} />
    </>
}

export default Page;
