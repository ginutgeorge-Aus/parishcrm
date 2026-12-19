"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { retrySundaySchoolCardPayment } from "@/lib/actions/sundaySchoolRegistration"
import { Button } from "@/components/ui/button"

/** Same guard as the form: only a same-site path or Stripe's hosted checkout is followed. */
function isSafeNext(next: string): boolean {
  return (next.startsWith("/") && !next.startsWith("//")) || next.startsWith("https://checkout.stripe.com/")
}

/**
 * "Try card payment again" button for a parent who backed out of Stripe. Sends only the signed token from the return
 * link; the server finds the registration and its fee itself.
 * @param token the signed `t` value from the cancel return URL
 */
export function RetryCardPayment({ token }: Readonly<{ token: string }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function retry() {
    setError(null)
    startTransition(async () => {
      try {
        const res = await retrySundaySchoolCardPayment(token)
        if (res && "error" in res) setError(res.error)
        else if (res && "next" in res && isSafeNext(res.next)) {
          if (res.next.startsWith("/")) router.push(res.next)
          else window.location.assign(res.next)
        } else if (res && "success" in res) {
          // Success without a checkout URL: the fee is already paid. Show the paid confirmation, not an error.
          router.push("/sundayschoolform/success?paid=1")
        }
      } catch {
        setError("Something went wrong. Please try again.")
      }
    })
  }

  return (
    <div className="mt-3 space-y-2">
      <Button type="button" onClick={retry} disabled={pending}>Try card payment again</Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  )
}
