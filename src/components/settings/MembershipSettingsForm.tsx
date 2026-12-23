"use client"

import { updateMembershipSettings } from "@/lib/actions/settings"
import type { MembershipSettings } from "@/lib/membershipSettings"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { FormError } from "@/components/shared/FormError"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { useKeepFormValues } from "@/components/shared/useKeepFormValues"
import { useFormDirty } from "./unsavedChanges"
import { SettingsCard } from "./ui/SettingsCard"
import { SettingsRow } from "./ui/SettingsRow"

/**
 * Public membership form options card.
 * @param props.settings the stored membership settings
 */
export function MembershipSettingsForm({ settings }: Readonly<{ settings: MembershipSettings }>) {
  const [state, formAction, isPending, keep, keepChecked, errorSeq] = useKeepFormValues(updateMembershipSettings)
  const { ref } = useFormDirty(state)

  return (
    // key remounts the uncontrolled inputs (and the dirty baseline) when revalidated props change
    <form ref={ref} action={formAction} key={JSON.stringify(settings)}>
      <SettingsCard
        title="Membership"
        description="Public membership form options."
        footer={<Button type="submit" disabled={isPending}>{isPending ? "Saving…" : "Save membership settings"}</Button>}
      >
        <SettingsRow
          label="Ask for previous church, transfer letter and spouse's church"
          htmlFor="membershipParishFields"
        >
          <input
            id="membershipParishFields"
            name="membershipParishFields"
            type="checkbox"
            defaultChecked={keepChecked("membershipParishFields", settings.parishFields)}
            className="size-4"
          />
        </SettingsRow>
        <SettingsRow
          label="Minimum monthly dues ($)"
          htmlFor="membershipMinDues"
          description="Also pre-fills dues when adding a family."
        >
          {(descId) => (
          <Input
            id="membershipMinDues"
            aria-describedby={descId}
            name="membershipMinDues"
            inputMode="decimal"
            maxLength={20}
            defaultValue={keep("membershipMinDues", settings.minDues ?? "")}
            placeholder="Blank = no minimum"
            className="md:w-80"
          />
          )}
        </SettingsRow>
        <SettingsRow label="Overseas / home-country address field label" htmlFor="membershipHomeAddressLabel">
          <Input
            id="membershipHomeAddressLabel"
            name="membershipHomeAddressLabel"
            maxLength={80}
            defaultValue={keep("membershipHomeAddressLabel", settings.homeAddressLabel)}
            placeholder="Blank = don't ask (e.g. Address in India)"
            className="md:w-80"
          />
        </SettingsRow>
        <SettingsRow label="Arrival date field label" htmlFor="membershipArrivalDateLabel">
          <Input
            id="membershipArrivalDateLabel"
            name="membershipArrivalDateLabel"
            maxLength={80}
            defaultValue={keep("membershipArrivalDateLabel", settings.arrivalDateLabel)}
            placeholder="Blank = don't ask (e.g. Date of arrival in Australia)"
            className="md:w-80"
          />
        </SettingsRow>
        <FormError error={state?.error} errorKey={errorSeq} />
        {/* error shows in FormError above; this keeps a warning (which suppresses the toast) and its success line visible */}
        <FormFeedback state={{ success: state?.success, warning: state?.warning }} hideSuccess />
      </SettingsCard>
    </form>
  )
}
