"use client"

import { useActionState, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { Eye, EyeOff } from "lucide-react"
import { createFirstAdmin, type SetupField } from "@/lib/actions/setup"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { PASSWORD_HINT, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/passwordPolicy"

// React 19 resets the form after every action, so non-secret fields (and the
// long token) are echoed back as defaultValues; passwords are left to clear.
type Values = { token: string; name: string; email: string }
type State = { error?: string; field?: SetupField; success?: true; values?: Values } | undefined

/** Eye toggle beside a password input, same markup as the login page's. */
function ShowPasswordToggle({ shown, onToggle }: Readonly<{ shown: boolean; onToggle: () => void }>) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={shown ? "Hide password" : "Show password"}
      aria-pressed={shown}
      className="absolute inset-y-0 right-0 flex items-center pr-3 text-muted-foreground hover:text-foreground"
    >
      {shown ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  )
}

export function SetupForm() {
  const [showPw, setShowPw] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [state, action, pending] = useActionState(async (_prev: State, formData: FormData): Promise<State> => {
    const values: Values = {
      token: String(formData.get("token") ?? ""),
      name: String(formData.get("name") ?? ""),
      email: String(formData.get("email") ?? ""),
    }
    if (formData.get("password") !== formData.get("confirm")) {
      return { error: "Passwords do not match.", field: "confirm", values }
    }
    try {
      return { ...(await createFirstAdmin(formData)), values }
    } catch {
      return { error: "Something went wrong. Please try again.", values }
    }
  }, undefined)
  const router = useRouter()
  useEffect(() => {
    if (state?.success) router.push("/login?setup=1")
  }, [state, router])
  // aria-invalid + aria-describedby only on the field the error is about.
  const errProps = (f: SetupField) =>
    state?.error && state.field === f ? { "aria-invalid": true, "aria-describedby": "setup-error" } : {}

  return (
    <form action={action} className="space-y-4">
      <div className="space-y-1">
        <Label htmlFor="token">Setup token</Label>
        <Input id="token" name="token" type="password" required autoComplete="off"
          defaultValue={state?.values?.token} {...errProps("token")} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="name">Your name</Label>
        <Input id="name" name="name" required autoComplete="name" maxLength={200}
          defaultValue={state?.values?.name} {...errProps("name")} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" required autoComplete="email" maxLength={254}
          defaultValue={state?.values?.email} {...errProps("email")} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="password">Password</Label>
        <div className="relative">
          <Input id="password" name="password" type={showPw ? "text" : "password"} required autoComplete="new-password"
            minLength={PASSWORD_MIN_LENGTH} maxLength={PASSWORD_MAX_LENGTH} {...errProps("password")}
            aria-describedby={state?.field === "password" ? "password-help setup-error" : "password-help"} className="pr-10" />
          <ShowPasswordToggle shown={showPw} onToggle={() => setShowPw((v) => !v)} />
        </div>
        <p id="password-help" className="text-xs text-muted-foreground">
          {PASSWORD_HINT}
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="confirm">Confirm password</Label>
        <div className="relative">
          <Input id="confirm" name="confirm" type={showConfirm ? "text" : "password"} required autoComplete="new-password" maxLength={PASSWORD_MAX_LENGTH}
            {...errProps("confirm")} className="pr-10" />
          <ShowPasswordToggle shown={showConfirm} onToggle={() => setShowConfirm((v) => !v)} />
        </div>
      </div>
      <FormFeedback state={{ error: state?.error }} id="setup-error" />
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Creating…" : "Create administrator"}
      </Button>
    </form>
  )
}
