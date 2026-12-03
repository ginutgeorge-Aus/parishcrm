"use client";

import { useState } from "react";
import Link from "next/link";
import { sendDgrReceipt, deleteDgrReceipt } from "@/lib/actions/dgrReceipt";
import { Button } from "@/components/ui/button";
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton";
import { isDgrReceiptEditable, isDgrReceiptDeletable } from "@/lib/dgr";
import type { DgrReceiptStatus } from "@/lib/generated/prisma/enums";

type Props = {
  id: number;
  receiptNo: string;
  /** Donor name + email, shown in the send confirm. */
  donorName?: string;
  donorEmail?: string | null;
  status: DgrReceiptStatus;
  /** Computed on the server (dgrSendAction) so a skewed browser clock cannot show or hide Send/Resend. */
  canSend: boolean;
  sendVerb: "Send" | "Resend";
  canManage: boolean;
};

export function DgrReceiptRowActions({
  id,
  receiptNo,
  donorName,
  donorEmail,
  status,
  canSend,
  sendVerb,
  canManage,
}: Readonly<Props>) {
  const [error, setError] = useState<string | null>(null);

  /** Sends (or resends) the receipt to the confirmed email; runs inside the confirm dialog so errors show there. */
  async function handleSend(): Promise<{ error?: string } | void> {
    setError(null);
    const res = await sendDgrReceipt(id, donorEmail);
    if (res && "error" in res) return { error: res.error };
  }

  const toDonor = donorName ? ` to ${donorName}` : "";
  const atEmail = donorEmail ? ` (${donorEmail})` : "";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button asChild variant="outline" size="sm">
        <Link
          href={`/accounting/dgr-receipts/${id}/pdf`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Preview PDF
        </Link>
      </Button>
      {canManage && (
        <>
          {/* Only DRAFT/FAILED are editable — SENT, UNKNOWN and SENDING (live or
              stale, possibly delivered) are frozen. Matches updateDgrReceipt's guard. */}
          {isDgrReceiptEditable(status) && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/accounting/dgr-receipts/${id}/edit`}>Edit</Link>
            </Button>
          )}
          {canSend && (
            <DeleteConfirmButton
              onConfirm={handleSend}
              title={`${sendVerb} this receipt?`}
              description={`${sendVerb} receipt ${receiptNo}${toDonor}${atEmail} by email? After sending, this receipt can no longer be edited or deleted.`}
              triggerLabel={sendVerb}
              triggerVariant="outline"
              triggerSize="sm"
              triggerClassName=""
              confirmLabel={sendVerb}
              pendingLabel="Sending…"
            />
          )}
          {isDgrReceiptDeletable(status) && (
            <DeleteConfirmButton
              onConfirm={async () => {
                const res = await deleteDgrReceipt(id);
                return "error" in res ? res : undefined;
              }}
              title="Delete this receipt?"
              description={`Delete receipt ${receiptNo}? This cannot be undone.`}
              triggerVariant="ghost"
              triggerSize="sm"
            />
          )}
        </>
      )}
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
