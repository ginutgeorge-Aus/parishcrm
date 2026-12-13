"use client"

import { useTransition } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { useConfirm } from "@/components/shared/useConfirm"
import { deleteDraftInvoice } from "@/lib/actions/invoice"

/** Delete button for an unnumbered draft invoice. */
export function DeleteDraftButton({ id, name }: Readonly<{ id: number; name: string }>) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const { confirm, dialog } = useConfirm()
  return (
    <>
    <Button
      type="button"
      variant="destructive"
      disabled={pending}
      onClick={async () => {
        if (!(await confirm({ title: `Delete the draft invoice for ${name}?`, confirmLabel: "Delete" }))) return
        start(async () => {
          const res = await deleteDraftInvoice(id)
          if ("error" in res) {
            toast.error(res.error)
            return
          }
          router.push("/accounting/invoices")
        })
      }}
    >
      Delete draft
    </Button>
    {dialog}
    </>
  )
}
